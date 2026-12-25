# Paper Scout: an arXiv research agent (EAG V4, Session 3)

A Chrome extension (plus a Python CLI) that turns an LLM into an **agent**. You ask a research question; the agent decides which tool to call, sees the result, and keeps going in a loop until it can answer. Every step is shown: the model's **reasoning**, the **tool call** and the **tool result**.

Built on Session 2 (Paper Skim): the same Gemini streaming client, JSON replies and schema validation, now used for tool calls.

**Why an agent is needed here:** an LLM alone cannot know recent arXiv papers, exact paper details or today's date, and it guesses at date maths. Paper Scout gets those from tools, so nothing in the answer is invented.

- Demo video: *(add YouTube link)*
- Agent logs: [`logs/`](logs/) · index of runs and tools used: [`logs/INDEX.md`](logs/INDEX.md)

## The 4 custom tools

Defined once in [`extension/agent/tools.json`](extension/agent/tools.json) (name, description, JSON schema, return shape, example). Both the extension and the Python CLI build the system prompt from this file.

| Tool | What it does | Arguments (schema) | Why the LLM can't do it alone |
|---|---|---|---|
| `search_arxiv` | Searches arXiv and returns real papers: id, title, first authors, date, short abstract | `query` (2-200 chars), `max_results` (1-10, default 5), `sort_by` (`relevance` \| `newest`) | It doesn't know recent papers |
| `get_arxiv_paper` | Full details of one paper: all authors, dates, categories, full abstract, PDF link | `arxiv_id` (e.g. `1706.03762`; a link or `v2` also works) | It would guess or misremember details |
| `days_between` | Exact days between two dates, or between a date and **today** | `start_date`, `end_date` (YYYY-MM-DD or `today`, default `today`) | It doesn't know today's date and is unreliable at date maths |
| `save_reading_list` | An action: saves papers to a named reading list, skipping duplicates | `list_name`, `papers`: 1-10 × {`arxiv_id`, `title`, `note`?} | It can't store anything |

**Helpful errors:** a tool never crashes the loop. Bad arguments come back to the model as `{"error": ..., "hint": ...}`, for example:

```json
{"error": "start_date \"12-06-2017\" is not a valid date.",
 "hint": "Use YYYY-MM-DD, e.g. \"2017-06-12\", or \"today\". Copy dates from the \"published\" field of a paper."}
```

Arguments are first checked against the tool's JSON schema (unknown tool, missing field, wrong type, out of range, extra keys); then the tool itself checks things like the arXiv id format, whether the paper exists, and network problems. The model reads the hint and fixes its call in the next step.

## How the agent loop works

```
history = [user query]
repeat (max 10 steps):
    reply = LLM(system prompt + the FULL history)        # every call carries all past steps
    reply not valid JSON / wrong shape -> send the errors back, loop
    {"reasoning", "answer"}            -> done
    {"reasoning", "tool_name", "tool_arguments"}
                                       -> check args against the schema, run the tool,
                                          append (LLM reply + tool result) to history, loop
```

So call 1 gets the query; call 2 gets query + reply 1 + tool result 1; call 3 gets all of that + reply 2 + tool result 2; and so on. The panel shows how many messages each call sent ("sent the system prompt + 5 messages of history").

## Where the code is

| What | Python CLI | Chrome extension |
|---|---|---|
| The agent loop | [`run_agent()`](python/agent.py#L141-L190) | [`runAgent()`](extension/lib/agent.js#L68-L115) |
| Check each LLM reply (JSON, reasoning, tool call or answer) | [`parse_agent_reply()`](python/agent.py#L83-L105) | [`parseAgentReply()`](extension/lib/agent.js#L31-L46) |
| Validate arguments, run the tool, turn errors into error + hint | [`run_tool()`](python/agent.py#L115-L133) | [`runTool()`](extension/lib/agent.js#L52-L64) |
| System prompt built from the tool schemas | [`tools_block()`](python/agent.py#L62-L79) + [`system_prompt.txt`](extension/agent/system_prompt.txt) | [`toolsBlock()`](extension/lib/agent.js#L18-L28) |
| `search_arxiv` | [tools.py](python/tools.py#L110-L132) | [tools.js](extension/lib/tools.js#L92-L106) |
| `get_arxiv_paper` | [tools.py](python/tools.py#L136-L145) | [tools.js](extension/lib/tools.js#L109-L115) |
| `days_between` | [tools.py](python/tools.py#L149-L167) | [tools.js](extension/lib/tools.js#L118-L123) |
| `save_reading_list` | [tools.py](python/tools.py#L171-L202) | [tools.js](extension/lib/tools.js#L126-L146) |
| Gemini streaming + retries on 503/429/timeouts | [`llm.py`](python/llm.py) | [`gemini.js`](extension/lib/gemini.js) |
| Logs (markdown + JSON) and `logs/INDEX.md` | [`save_log()`, `write_index()`](python/agent.py#L198-L269) | Download / Copy log buttons in [`panel.js`](extension/panel.js) |

Both versions send the model the identical system prompt (checked by a test).

## Examples and the tools the agent used

The four built-in examples (in [`extension/agent/examples.json`](extension/agent/examples.json)) each need several tool calls. The exact sequence for every real run is in [`logs/INDEX.md`](logs/INDEX.md), with a full log per run.

| # | Query (short) | Tools the agent used (real run, in order of first use) | LLM calls |
|---|---|---|---:|
| 1 | 3 newest papers on speculative decoding, days since each was published, save to a reading list | `search_arxiv` → `days_between` → `save_reading_list` (all 3 papers had the same date, so one `days_between` call was enough) | 4 |
| 2 | Which is older, 1706.03762 or 1810.04805, by how many days, and how many years ago was the older one published | `get_arxiv_paper` ×2 → `days_between` ×2 | 5 |
| 3 | Most relevant RAG paper, 3-bullet summary, save it with a note | `search_arxiv` → `get_arxiv_paper` → `save_reading_list` | 4 |
| 4 | Title and age of "1706.3762" (a wrong id) | `get_arxiv_paper` ×2, `search_arxiv` ×3, `days_between` (recovers from the bad id instead of guessing) | 7 |

All four runs answered; full logs are linked from [`logs/INDEX.md`](logs/INDEX.md).

## Run it

**1. API key (never committed).** Copy `extension/.env.example` to `extension/.env` and put your free Gemini key after `GEMINI_API_KEY=`. `.gitignore` excludes every `.env`.

**2. Chrome extension.** Open `chrome://extensions`, turn on Developer mode, click **Load unpacked** and choose the `extension` folder. Click the Paper Scout icon: the agent opens in a tab. Pick an example or type a question. If you click the icon while on an arXiv paper page, you get an extra example about that paper.

**3. Python CLI** (standard library only, nothing to install):

```bash
python python/agent.py --example 1          # run example 1 (1-4)
python python/agent.py "Find 2 recent papers on mixture of experts and tell me how old each is"
python python/agent.py --index              # rebuild logs/INDEX.md
python python/agent.py --show-prompt        # print the system prompt the model gets
```

Every CLI run saves `logs/<time>_<query>.md` (reasoning chain, final answer and the full conversation the model saw) plus a `.json`, and updates `logs/INDEX.md`. Logs downloaded from the extension can go into `logs/` too; then run `--index`.

**4. Tests** (offline: a scripted fake LLM and a sample arXiv feed):

```bash
python python/test_agent.py
node --no-warnings tests/extension.test.mjs
```

## Project layout

```
extension/
  manifest.json, background.js     MV3; the icon opens the agent tab
  panel.html, panel.js, style.css   the UI: query, live steps, final answer, reading lists, logs
  agent/tools.json                  the 4 tool schemas (shared with Python)
  agent/system_prompt.txt           the agent's instructions (shared with Python)
  agent/examples.json               example queries (shared with Python)
  lib/agent.js                      agent loop, reply checks, run_tool, log markdown
  lib/tools.js                      the 4 tools
  lib/gemini.js, env.js, validate.js
python/
  agent.py                          agent loop + CLI + logs
  tools.py                          the 4 tools
  llm.py, validate.py
  test_agent.py
tests/extension.test.mjs
logs/                               real agent runs (markdown + JSON) and INDEX.md
```

Model: `gemini-3.5-flash-lite` on the free tier (switchable in the panel or with `--model`).
