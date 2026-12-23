# Paper Skim: streaming, structured output and validation

EAG V4 · Session 2 assignment. A Chrome extension and a Python toolkit that turn a paper or article into **structured JSON**. The reply **streams token by token**, **every reply is validated** against a JSON Schema, and a failed reply is **retried once with the validation errors**. A benchmark compares two models and writes [RESULTS.md](RESULTS.md).

🎥 Demo: _add your YouTube link here_

## ⭐ Where the code is: JSON output, validation and retry

The same logic is implemented in **Python** (`python/core.py`) and in **JavaScript** for the Chrome extension (`extension/lib/`). Each link opens the exact lines.

| Step | What it does | Python | JavaScript (extension) |
|---|---|---|---|
| **1. The schemas** | The contract every reply must follow (3 variants) | [`extension/schemas/*.schema.json`](extension/schemas/) (shared by both) | same files, loaded by [`loadSchema()`](extension/lib/skim.js#L23-L25) |
| **2. Ask for JSON** | The prompt includes the schema; the request sets `responseMimeType: application/json`, plus `responseJsonSchema` when native schema mode is on | [`build_prompt()`](python/core.py#L82-L89) · [request config](python/core.py#L313-L317) | [`buildPrompt()`](extension/lib/skim.js#L27-L30) · [request config](extension/lib/gemini.js#L56-L60) |
| **3. Stream the reply** | Reads server-sent events and passes each chunk on as it arrives | [`stream_generate()`](python/core.py#L277-L383) · [`_sse_lines()`](python/core.py#L265-L274) | [`streamGenerate()`](extension/lib/gemini.js#L39-L112) · [`sse()`](extension/lib/gemini.js#L15-L31) |
| **4a. Parse JSON** | Pulls the JSON object out of the reply; reports "not JSON" or "cut off" | [`parse_json_reply()`](python/core.py#L217-L230) | [`parseJsonReply()`](extension/lib/validate.js#L82-L90) |
| **4b. Validate against the schema** | Checks types, required fields, enums, lengths, ranges, array sizes and extra keys, with error paths like `$.terms[2].quote: is required` | [`validate()`](python/core.py#L120-L160) | [`validate()`](extension/lib/validate.js#L6-L36) |
| **4c. Grounding checks** | Quotes must appear in the source; terms must be real and unique; quiz options must differ and `answer_index` must be valid | [`semantic_checks()`](python/core.py#L188-L214) · [`is_grounded()`](python/core.py#L174-L185) | [`semanticChecks()`](extension/lib/validate.js#L56-L80) · [`isGrounded()`](extension/lib/validate.js#L43-L54) |
| **4. All checks together** | Parse → schema → grounding; returns the errors and the stage that failed | [`check_reply()`](python/core.py#L233-L242) | [`checkReply()`](extension/lib/validate.js#L93-L100) |
| **5. Retry once with the errors** | Validates every reply; on failure sends the model its own reply plus the exact errors, once; gives up if the second reply also fails | [`structured_call()`](python/core.py#L400-L426) · [`retry_message()`](python/core.py#L391-L397) | [`structuredCall()`](extension/lib/skim.js#L38-L53) · [`retryMessage()`](extension/lib/skim.js#L32-L36) |
| **Fallback** | If a model rejects JSON mode (e.g. Gemma), retries the request without it and remembers that for the run | [request plans](python/core.py#L360-L383) | [request plans](extension/lib/gemini.js#L93-L112) |
| **Network retry** | Waits and tries again on 503 "high demand", 429 and timeouts (5 s, 15 s, then 30 s), separate from the single validation retry | [`stream_generate()`](python/core.py#L277-L297) | [`streamGenerate()`](extension/lib/gemini.js#L36-L48) |
| **Proof it works** | 14 offline tests: broken JSON, schema errors, invented quotes, and that the retry sends the errors | [`test_core.py`](python/test_core.py) | — |

The heart of it, the validate-and-retry loop in [`python/core.py`](python/core.py#L407-L426):

```python
for n in (1, 2):                                                  # at most 2 attempts = 1 retry
    r = stream_generate(model, SYSTEM, messages, schema=schema, ...)   # streamed reply
    obj, errors, stage = check_reply(mode, r["text"], source)    # parse -> schema -> grounding
    ...
    if not errors:
        return _report(mode, model, attempts, obj)               # valid: done
    if n == 1:                                                   # invalid: send the reply + errors back
        messages += [{"role": "model", "text": r["text"]},
                     {"role": "user",  "text": retry_message(errors)}]
return _report(mode, model, attempts, None)                       # still invalid after 1 retry: give up
```

## Three variants, three schemas

| Mode | Schema | What the model must return |
|---|---|---|
| **Paper skim** | [`paper_skim.schema.json`](extension/schemas/paper_skim.schema.json) | `title`, `tldr` (20–300 chars), `problem`, `method`, 1–5 `key_results` (`claim`, optional numeric `value`, word-for-word `evidence_quote`), `limitations`, `difficulty` ∈ {beginner, intermediate, advanced}, `read_time_min` (integer 1–180), 1–6 `tags` |
| **Glossary** | [`glossary.schema.json`](extension/schemas/glossary.schema.json) | `topic`, 4–10 `terms` (`term`, `definition`, `quote`, `category` ∈ {concept, method, metric, tool, other}) |
| **Quiz** | [`quiz.schema.json`](extension/schemas/quiz.schema.json) | `topic`, exactly 5 `questions` (exactly 4 `options`, `answer_index` 0–3, `explanation`, `quote`) |

The schemas cover required fields, types, enums, string lengths, number ranges, exact array sizes, nested objects and `additionalProperties: false`. The JS extension and the Python tools load the **same schema files**.

## How each reply is checked

```
stream reply ──► 1. parse JSON ──► 2. validate against the JSON Schema ──► 3. grounding checks ──► ✓ show / save
                     │                      │                                     │
                     └──────────── any errors ─────────────────────────────────────┘
                                            ▼
              retry ONCE: send the model its own reply + the exact errors, e.g.
              "$.difficulty: must be one of beginner, intermediate, advanced (got "medium")"
              "$.key_results[1].evidence_quote: not found in the source text"
                                            ▼
                            still invalid → give up and show the errors
```

The **grounding checks** catch what a schema can't: every quote must actually appear in the source, glossary terms must appear in the source and be unique, quiz options must differ from each other, and `answer_index` must point at one of the options.

The validator is written twice, in [`extension/lib/validate.js`](extension/lib/validate.js) and [`python/core.py`](python/core.py), and both give identical errors on the same input. We never trust the model's output without checking it, even when the API's own schema mode is switched on.

## Two models

| | Model | Role |
|---|---|---|
| A | `gemini-3.5-flash-lite` | Default. Fast, cheap, supports JSON mode and native schema mode |
| B | `gemma-4-26b-a4b-it` | Weaker open model, served free through the same Gemini API key |

Why two? The point is to show that a weaker or cheaper model breaks the schema more often, and that validation plus a retry is what keeps the app working. If a model rejects JSON mode (older Gemma versions answered `Json mode is not enabled`), the client falls back automatically to asking for JSON in the prompt only, and records that.

## Project layout

```
2_paper_skim_streaming_json/
├── extension/                  ← load this folder in Chrome
│   ├── .env                    ← YOUR KEY (git-ignored, you create it)
│   ├── .env.example            ← template (committed)
│   ├── manifest.json, popup.*, panel.*, style.css
│   ├── lib/  gemini.js (streaming SSE client) · validate.js (schema + grounding) · skim.js (prompts + retry) · env.js
│   └── schemas/  paper_skim / glossary / quiz .schema.json
├── python/
│   ├── core.py                 ← streaming client, validator, grounding, retry (standard library only)
│   ├── skim.py                 ← watch a skim stream in the terminal
│   ├── benchmark.py            ← runs the task set on two models → RESULTS.md
│   ├── list_models.py          ← which models your key can use
│   └── test_core.py            ← offline tests (no key needed)
├── tasks/tasks.json            ← baseline task set: 8 sources × 3 modes
├── RESULTS.md                  ← benchmark table (generated)
└── .gitignore                  ← keeps .env and outputs/ out of git
```

## Setup (5 minutes)

1. **Key:** get a free key at <https://aistudio.google.com/apikey>. Copy `extension/.env.example` to `extension/.env` and paste it:
   ```
   GEMINI_API_KEY=your_key_here
   ```
   This one file is used by both the extension and the Python scripts. It's in `.gitignore`, so it is never committed. Web pages can't read it either, because it isn't a web-accessible resource.
2. **Extension:** open `chrome://extensions`, turn on Developer mode, click **Load unpacked** and choose the `extension` folder. Pin **Paper Skim**.
3. **Python:** Python 3.9+ with no packages to install. From the project folder:
   ```bash
   python python/test_core.py                     # 14 offline tests
   python python/list_models.py                   # check both models are available to your key
   python python/skim.py --task swa-paper         # watch a paper skim stream in
   python python/skim.py https://arxiv.org/abs/1706.03762 --mode glossary
   python python/skim.py --task rag --mode quiz --model gemma-4-26b-a4b-it
   python python/benchmark.py                     # full run, about 6–8 minutes on the free tier
   ```

## Using the extension

Open an arXiv abstract page or any article, or select some text. Click **Paper Skim**, pick **Paper skim / Glossary / Quiz** and a model, then click **Skim this page**. A panel opens and shows:
- **Live stream:** the raw JSON arriving token by token, with time to first token, elapsed time and tokens.
- **Result:** the card, glossary or quiz, building up as each part of the JSON completes. Quiz questions can be answered.
- **Validation banner:** ✓ valid on the first try, ✗ a list of errors plus *retrying…*, or *gave up after one retry*.
- **Validated JSON** and **Validation log** tabs: every attempt, its errors, timing, tokens and request mode (JSON mode, native schema or prompt only).
- **Run again with the other model**, for a quick side-by-side comparison.

## Results

Full report: **[RESULTS.md](RESULTS.md)** (raw data in [`results/`](results/)). Run on 2026-12-22, 8 sources × 3 schemas = 24 tasks per model, free tier:

| Metric | `gemini-3.5-flash-lite` (better) | `gemini-3.1-flash-lite-preview` (weaker, older) |
| --- | ---: | ---: |
| Task success (valid + grounded, ≤1 retry) | 24/24 (100%) | 24/24 (100%) |
| Valid JSON on the 1st try (parse + schema + grounding) | 96% | 96% |
| Retries needed | 1 (invalid JSON) | 1 (glossary term not in the source) |
| Median time to first token | 0.97 s | 0.95 s |
| Mean latency per task | **3.92 s** | 11.03 s |
| Cost at paid-tier price | $0.0435 for 24 tasks | not measured (preview model) |

**What it shows:** each model failed validation once on the first try, for different reasons (one broken JSON, one invented glossary term). The retry with the exact error fixed both, which took first-try 96% to 100%. The newer model was about 3× faster. Without validation, both failures would have reached the user.

> Earlier attempts with `gemini-3.5-flash` and `gemma-4-26b-a4b-it` hit constant 503 "high demand" errors on the free tier, so the code waits and retries on 503s and timeouts (see the table above), and `python/probe_models.py` checks which models are answering before a run.

For each model, RESULTS.md reports:
- task success
- parsable, schema-valid and fully valid JSON on the first try, and validity after the retry
- retries used
- time to first token and latency
- tokens
- cost at paid-tier prices (everything actually runs on the free tier, so the real cost is $0)

It also breaks success down by mode and by task, and lists the validation errors that triggered retries.
