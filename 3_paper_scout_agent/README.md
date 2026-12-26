# Paper Scout: an arXiv research agent

A Chrome extension (plus a Python CLI) that turns an LLM into an **agent**. You ask a research question; the agent decides which tool to call, sees the result, and keeps going in a loop until it can answer. Every step is shown: the model's **reasoning**, the **tool call** and the **tool result**.

I built it to keep up with research in my own areas: **what's new this week** in LLM agents, LLMs, data science or AI in retail (or any topic I type), **which papers are actually cited**, and **which papers a Medium post or blog is built on**. A **weekly Chrome alarm** checks arXiv for new papers on my last searched topic and sends a notification.

Built on Paper Skim, my earlier extension: the same Gemini streaming client and JSON-schema validation, now used for tool calls, and its whole validate-and-retry pipeline is one of the agent's tools (`skim_paper`).

**Why an agent is needed here:** an LLM alone cannot know this week's papers, citation counts, what a web page says, or today's date, and it guesses at date maths. Paper Scout gets all of that from tools, so nothing in the answer is invented.

- Demo video: *(add YouTube link)*
- Agent logs: [`logs/`](logs/) · index of runs and tools used: [`logs/INDEX.md`](logs/INDEX.md)

## The 8 custom tools

Defined once in [`extension/agent/tools.json`](extension/agent/tools.json) (name, description, JSON schema, return shape, example). Both the extension and the Python CLI build the system prompt from this file.

| Tool | What it does | Arguments (schema) | Why the LLM can't do it alone |
|---|---|---|---|
| `search_arxiv` | Best-matching arXiv papers for a topic | `query`, `max_results` (1-10), `sort_by` (`relevance` \| `newest`) | It doesn't know recent papers |
| `latest_papers` | **Newest** papers from the last N days, by preset area **or any topic** | `area` (`llm_agents` \| `llms` \| `data_science` \| `retail_ecommerce` \| `ml_general`) **or** `topic` (free text), `days_back` (1-30), `keywords`, `max_results` (1-20) | It has no idea what was published this week |
| `get_arxiv_paper` | Full details of one paper: authors, dates, categories, abstract, PDF | `arxiv_id` | It would misremember details |
| `get_citation_counts` | Citation and influential-citation counts from Semantic Scholar | `arxiv_ids` (1-20) | Citation counts change daily; it would invent them |
| `read_page` | Reads a web page (e.g. a Medium post): title, text, and every arXiv paper it links to or mentions | `url` (`current_page` = the tab you opened Paper Scout from, or an https link) | It can't see web pages |
| `skim_paper` | Validated summary card of a paper: the Paper Skim pipeline (JSON → schema → quotes grounded in the abstract, one retry with the errors) | `arxiv_id` | Structured output needs checking; this tool validates it |
| `days_between` | Exact days between two dates, or a date and **today** | `start_date`, `end_date` (YYYY-MM-DD or `today`) | It doesn't know today's date |
| `save_reading_list` | An action: saves papers to a named reading list, skipping duplicates | `list_name`, `papers`: 1-10 × {`arxiv_id`, `title`, `note`?} | It can't store anything |

**Helpful errors:** a tool never crashes the loop. Problems come back to the model as `{"error": ..., "hint": ...}`, for example:

```json
{"error": "The site refused the request (HTTP 403); some sites, like Medium, block scripts.",
 "hint": "Tell the user to open the page in Chrome, click the Paper Scout icon on that tab and ask about \"current_page\"."}
```

Arguments are first checked against the tool's JSON schema (unknown tool, missing field, wrong type, out of range, extra keys); then each tool checks its own rules (arXiv id format, area *or* topic, valid dates, rate limits, network errors). The model reads the hint and fixes its next call.

## Weekly digest (Chrome alarms + notifications)

- Every search the agent makes (`latest_papers` or `search_arxiv`) is remembered as your **last topic**. You can also type a topic in the *Weekly digest* box.
- A `chrome.alarms` alarm fires **every 7 days** in [`background.js`](extension/background.js). It asks arXiv for papers from the **last 7 days** on that topic and shows a **Chrome notification** ("6 new papers on llm agents in the last 7 days").
- Clicking the notification opens Paper Scout on the digest list; **Ask the agent about these** hands the topic to the agent, which adds citation counts, picks the best three and saves them.
- **Run now** does the same check immediately (for testing and for the demo).

## Guardrails

| Guardrail | What it prevents |
|---|---|
| **Step limit** (12 LLM calls per run) | An agent that loops forever |
| **Repeat-call guard**: the same tool with the same arguments runs at most twice per run; a third try is not run and the model is told to answer with what it has | Wasting free-tier quota on a stuck loop |
| **Public https pages only** for `read_page`: no `http:`, `file:`, `localhost`, `.local`/`.internal` names or private/loopback/link-local IPs (Python also checks what the name resolves to and re-checks every redirect) | The agent being used to read local files or internal network pages |
| **Tool allow-list + JSON-schema checks** on every call | Unknown tools, wrong types, out-of-range values, extra fields |
| **Reply format checks** (JSON, reasoning, exactly one of tool call or answer) | Unusable replies; the errors are sent back so the model fixes them |
| **Grounding** in `skim_paper` (evidence quotes must be in the abstract) | Invented evidence |
| **"Only tool data" rule** in the system prompt; the only action (saving to a reading list) is harmless and skips duplicates | Invented papers and risky actions |
| **API key** in a git-ignored `.env` that web pages cannot read; throttled arXiv / Semantic Scholar calls | Leaked keys and abusing free APIs |

## How the agent loop works

```
history = [user query]
repeat (max 12 steps):
    reply = LLM(system prompt + the FULL history)        # every call carries all past steps
    reply not valid JSON / wrong shape -> send the errors back, loop
    {"reasoning", "answer"}            -> done
    {"reasoning", "tool_name", "tool_arguments"}
                                       -> check args against the schema, run the tool,
                                          append (LLM reply + tool result) to history, loop
```

So call 1 gets the query; call 2 gets query + reply 1 + tool result 1; and so on. The panel shows how many messages each call sent.

## Where the code is

| What | Python CLI | Chrome extension |
|---|---|---|
| The agent loop | [`run_agent()`](python/agent.py#L155-L214) | [`runAgent()`](extension/lib/agent.js#L72-L122) |
| Check each LLM reply (JSON, reasoning, tool call or answer) | [`parse_agent_reply()`](python/agent.py#L89-L111) | [`parseAgentReply()`](extension/lib/agent.js#L31-L46) |
| Validate arguments, run the tool, turn errors into error + hint | [`run_tool()`](python/agent.py#L121-L139) | [`runTool()`](extension/lib/agent.js#L52-L64) |
| System prompt built from the tool schemas | [`tools_block()`](python/agent.py#L68-L85) + [`system_prompt.txt`](extension/agent/system_prompt.txt) | [`toolsBlock()`](extension/lib/agent.js#L18-L28) |
| `search_arxiv` | [tools.py](python/tools.py#L211-L234) | [tools.js](extension/lib/tools.js#L170-L185) |
| `latest_papers` (areas, topic, date window) | [tools.py](python/tools.py#L237-L289) | [tools.js](extension/lib/tools.js#L187-L207) |
| `get_arxiv_paper` | [tools.py](python/tools.py#L292-L302) | [tools.js](extension/lib/tools.js#L209-L216) |
| `get_citation_counts` | [tools.py](python/tools.py#L305-L336) | [tools.js](extension/lib/tools.js#L218-L236) |
| `read_page` | [tools.py](python/tools.py#L339-L395) | [tools.js](extension/lib/tools.js#L238-L254) + `readTab()` in [`panel.js`](extension/panel.js) |
| `skim_paper` → Paper Skim validation + retry | [tools.py](python/tools.py#L398-L407) + [`skim.py`](python/skim.py) | [tools.js](extension/lib/tools.js#L256-L263) + [`skim.js`](extension/lib/skim.js) |
| `days_between` | [tools.py](python/tools.py#L410-L429) | [tools.js](extension/lib/tools.js#L265-L271) |
| `save_reading_list` | [tools.py](python/tools.py#L432-L464) | [tools.js](extension/lib/tools.js#L273-L294) |
| Guardrail: repeat-call limit | [`repeat_guard()` + loop](python/agent.py#L142-L147) | [`repeatGuard`](extension/lib/agent.js#L66-L68) |
| Guardrail: public https pages only | [`check_public_url()`, `_SafeRedirect`](python/tools.py#L112-L142) | [`checkPublicUrl()`](extension/lib/tools.js#L134-L149) |
| Weekly alarm + notification | | [`background.js`](extension/background.js) |
| Gemini client: `load_dotenv` + `google-genai` streaming (as in the class code), retries on 503/429/timeouts | [`llm.py`](python/llm.py) | [`gemini.js`](extension/lib/gemini.js) (the browser can't use Python packages, so it calls the same Gemini REST endpoint with `fetch`) |
| Debugging: `pdb.set_trace()` before each tool call (`--debug`) | [`run_agent()`](python/agent.py#L193-L198) | Chrome DevTools |
| Logs (markdown + JSON) and `logs/INDEX.md` | [`save_log()`, `write_index()`](python/agent.py#L222-L293) | Download / Copy log buttons in [`panel.js`](extension/panel.js) |

Both versions send the model the identical system prompt and build identical arXiv queries (checked by tests).

## Examples and the tools the agent used

The built-in examples are in [`extension/agent/examples.json`](extension/agent/examples.json). The exact tool sequence of every real run is in [`logs/INDEX.md`](logs/INDEX.md), with a full log per run.

| # | Query (short) | Tools the agent used (real runs) | LLM calls | What happened |
|---|---|---|---:|---|
| 1 | What's new this week in LLM agents, top 5 with one line each, save them | `latest_papers` → `save_reading_list` | 3 | Picked 5 of this week's agent papers and saved them |
| 2 | New AI papers in retail / e-commerce (last 14 days), age of each, save the best 3 | `latest_papers` → `days_between` → `save_reading_list` | 4 | Found new recommender / e-commerce papers, all 1 day old, saved 3 |
| 5 | Validated summary card of the RAG paper + its citation count | `skim_paper` → `get_citation_counts` ×2 | 4 | Card passed the Paper Skim checks; Semantic Scholar rate-limited twice, so the agent retried once (as the hint said) and then answered without the count |
| 6 | Lilian Weng's agents blog → the arXiv papers it cites → citations → save the top 3 | `read_page` → `get_citation_counts` → `save_reading_list` | 5 | Found 18 cited papers; top 3 by citations: Chain of Thought (25,573), Reflexion (7,861), Tree of Thoughts (5,734). One reply was rejected as invalid JSON and fixed on the next step |
| – | 3 newest papers on speculative decoding, age, save (first version) | `search_arxiv` → `days_between` → `save_reading_list` | 4 | Answered |
| – | Which is older, Transformer or BERT, by how many days | `get_arxiv_paper` ×2 → `days_between` ×2 | 5 | Answered |
| – | Most relevant RAG paper, 3 bullets, save | `search_arxiv` → `get_arxiv_paper` → `save_reading_list` | 4 | Answered |
| 7 | Title and age of "1706.3762" (a wrong id) | `get_arxiv_paper` ×2, `search_arxiv` ×3, `days_between` | 7 | Recovered from the bad id by searching instead of guessing |

Examples 3 and 4 and the extension's "page you came from" (Medium) run the same way; every run is listed in [`logs/INDEX.md`](logs/INDEX.md).

## Run it

**1. API key (never committed).** Copy `extension/.env.example` to `extension/.env` and put your free Gemini key after `GEMINI_API_KEY=`. `.gitignore` excludes every `.env`.

**2. Chrome extension.** Open `chrome://extensions`, turn on Developer mode, click **Load unpacked** and choose the `extension` folder. Click the Paper Scout icon: the agent opens in a tab.
- Paste **any blog post or web page link** into *Papers in a blog post or web page* and click **Find papers**, or click the icon **while on a Medium post or any blog** to ask about that page.
- Click it on an arXiv paper page to get an example about that paper.
- The *Weekly digest* box shows the topic, the next check and the last results; **Run now** tests it.

**3. Python CLI.** Same libraries as the class code:

```bash
pip install google-genai python-dotenv     # on Windows also: pip install truststore (arXiv certificate fix)
```

(If they are missing, the CLI still runs: it reads `.env` itself and calls the same Gemini REST API with the standard library.)

```bash
python python/agent.py --example 1          # run a built-in example (1-7)
python python/agent.py "What's new in the last 7 days on dynamic pricing? Get citation counts and save the top 3"
python python/agent.py --index              # rebuild logs/INDEX.md
python python/agent.py --page https://some-blog.com/post   # papers in any blog post or web page
python python/agent.py --show-prompt        # print the system prompt the model gets
python python/agent.py --example 1 --debug  # stop in pdb before each tool call
```

With `--debug`, the loop pauses with `pdb.set_trace()` right after the model picks a tool and before it runs. Try `p name, args`, `p reply["reasoning"]`, `p len(history)`, `p run_tool(name, args)` to run the tool by hand, then `c` to continue or `q` to quit.

Every CLI run saves `logs/<time>_<query>.md` (reasoning chain, final answer and the full conversation the model saw) plus a `.json`, and updates `logs/INDEX.md`.

**4. Tests** (offline: a scripted fake LLM, a sample arXiv feed, a sample blog page and fake citation data):

```bash
python python/test_agent.py
node --no-warnings tests/extension.test.mjs
```

## Project layout

```
extension/
  manifest.json                     MV3: activeTab, scripting, storage, alarms, notifications
  background.js                     opens the agent tab; weekly alarm + notification
  panel.html, panel.js, style.css   the UI: query, live steps, answer, reading lists, weekly digest, logs
  agent/tools.json                  the 8 tool schemas (shared with Python)
  agent/system_prompt.txt           the agent's instructions (shared with Python)
  agent/examples.json               example queries (shared with Python)
  agent/paper_skim.schema.json      the Paper Skim card schema used by skim_paper
  lib/agent.js                      agent loop, reply checks, run_tool, log markdown
  lib/tools.js                      the 8 tools
  lib/skim.js                       Paper Skim validation + retry
  lib/gemini.js, env.js, validate.js
python/
  agent.py                          agent loop + CLI + logs
  tools.py                          the 8 tools
  skim.py                           Paper Skim validation + retry
  llm.py                            Gemini client (load_dotenv + google-genai)
  validate.py
  test_agent.py
tests/extension.test.mjs
logs/                               real agent runs (markdown + JSON) and INDEX.md
outputs/                            reading lists saved by the CLI
```

Model: `gemini-3.5-flash-lite` on the free tier (switchable in the panel or with `--model`). Citation data: Semantic Scholar's free API.
