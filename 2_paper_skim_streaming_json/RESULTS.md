# Paper Skim: model benchmark results

Run 2026-12-22 13:42 on the **Paper Skim baseline task set** (8 sources × 3 modes = 24 tasks per model).
Every call **streams**, every reply is **validated** (parse JSON → JSON Schema → grounding checks), and a failed reply is **retried once** with the validation errors.
Native schema enforcement: **off** (the models had to follow the schema from the prompt).

## Summary

| Metric | `gemini-3.5-flash-lite` | `gemini-3.1-flash-lite-preview` |
| --- | ---: | ---: |
| Task success (valid + grounded, ≤1 retry) | 24/24 (100%) | 24/24 (100%) |
| Parsable JSON, 1st try | 96% | **100%** |
| Schema-valid JSON, 1st try | 96% | **100%** |
| Fully valid incl. grounding, 1st try | 96% | 96% |
| Fully valid after 1 retry | 100% | 100% |
| Retries used | 1 | 1 |
| API errors | 0 | 0 |
| Median time to first token | 0.97 s | **0.95 s** |
| Mean latency per task (incl. retry) | **3.92 s** | 11.03 s |
| p95 latency per task | **7.79 s** | 14.74 s |
| Tokens in / out | 23,408 / 14,589 | 22,711 / 13,675 |
| Cost (paid-tier list price) | $0.0435 | not measured (preview) |
| Cost on the free tier | $0 | $0 |

Bold marks the better model on that metric.

## Success by mode

| Mode (schema) | `gemini-3.5-flash-lite` | `gemini-3.1-flash-lite-preview` |
| --- | ---: | ---: |
| paper | 8/8 | 8/8 |
| glossary | 8/8 | 8/8 |
| quiz | 8/8 | 8/8 |

## Per task

| Source · mode | `gemini-3.5-flash-lite` | `gemini-3.1-flash-lite-preview` |
| --- | --- | --- |
| dropout · paper | ✅ valid 1st try · 10.7s | ✅ valid 1st try · 13.9s |
| dropout · glossary | ✅ valid 1st try · 1.9s | ✅ valid 1st try · 3.5s |
| dropout · quiz | ✅ valid 1st try · 7.8s | ✅ valid 1st try · 6.6s |
| attention · paper | ✅ valid 1st try · 1.9s | ✅ valid 1st try · 7.2s |
| attention · glossary | ✅ valid 1st try · 3.1s | ✅ valid 1st try · 1.9s |
| attention · quiz | ✅ valid 1st try · 3.1s | ✅ valid 1st try · 2.8s |
| spacing · paper | ✅ valid 1st try · 2.5s | ✅ valid 1st try · 28.6s |
| spacing · glossary | ✅ valid 1st try · 6.5s | ✅ valid 1st try · 130.8s |
| spacing · quiz | ✅ valid 1st try · 2.8s | ✅ valid 1st try · 14.7s |
| transcript · paper | ✅ valid 1st try · 6.0s | ✅ valid 1st try · 2.0s |
| transcript · glossary | ✅ valid 1st try · 5.0s | ✅ valid 1st try · 5.4s |
| transcript · quiz | ✅ valid 1st try · 8.2s | ✅ valid 1st try · 11.6s |
| monsoon · paper | ✅ valid 1st try · 1.9s | ✅ valid 1st try · 5.8s |
| monsoon · glossary | ✅ valid 1st try · 1.8s | ✅ valid 1st try · 5.2s |
| monsoon · quiz | ✅ valid 1st try · 4.2s | ✅ valid 1st try · 2.9s |
| rag · paper | ✅ valid 1st try · 1.7s | ✅ valid 1st try · 1.5s |
| rag · glossary | ✅ valid 1st try · 2.0s | ✅ valid 1st try · 1.8s |
| rag · quiz | ✅ valid 1st try · 3.5s | ✅ valid 1st try · 2.9s |
| swa-paper · paper | ✅ fixed by retry · 5.9s · 1st: parse | ✅ valid 1st try · 2.1s |
| swa-paper · glossary | ✅ valid 1st try · 1.4s | ✅ valid 1st try · 1.7s |
| swa-paper · quiz | ✅ valid 1st try · 3.3s | ✅ valid 1st try · 3.0s |
| distill-paper · paper | ✅ valid 1st try · 2.4s | ✅ valid 1st try · 1.9s |
| distill-paper · glossary | ✅ valid 1st try · 2.8s | ✅ fixed by retry · 3.7s · 1st: grounding |
| distill-paper · quiz | ✅ valid 1st try · 3.5s | ✅ valid 1st try · 3.0s |

## Validation errors that triggered a retry
- **gemini-3.5-flash-lite · swa-paper · paper** (fixed by the retry): The reply was not valid JSON (Expecting property name enclosed in double quotes at line 38 column 2).
- **gemini-3.1-flash-lite-preview · distill-paper · glossary** (fixed by the retry): $.terms[0].term: "Distillation" does not appear in the source


## Method

- **Models:** `gemini-3.5-flash-lite`, `gemini-3.1-flash-lite-preview` through the Gemini API (`streamGenerateContent?alt=sse`), temperature 0.3, free tier.
- **Schemas** (`extension/schemas/`): `paper_skim` (card with typed fields, an enum, an integer range and nested `key_results`), `glossary` (4–10 terms with a category enum) and `quiz` (exactly 5 questions × 4 options, `answer_index` 0–3).
- **Checks after the schema:** every quote must appear in the source; glossary terms must appear in the source and be unique; quiz options must be distinct and `answer_index` must point at one of them.
- **Success** = the final reply passed all checks within one retry. **Latency** includes the retry. **Cost** = tokens × paid-tier list price (Gemini 3.5 Flash-Lite $0.30 in / $2.50 out per 1M tokens; the 3.1 preview model has no list price here, so its cost is not shown). Everything ran on the free tier, so the actual cost was $0.
- Code: `python/core.py` (client, validator, retry), `python/benchmark.py` (this report).
