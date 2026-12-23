"""Run the baseline task set on two (or more) models and write RESULTS.md.

  python python/benchmark.py                                   # gemini-3.5-flash-lite vs gemma-4-26b-a4b-it
  python python/benchmark.py --sources swa-paper,rag --delay 2  # quick partial run
  python python/benchmark.py --native-schema                     # also use Gemini's schema enforcement

Every call streams, every reply is validated (JSON -> schema -> grounding), and a failed reply is retried once
with the validation errors. Free tier note: keep --delay at 4+ seconds to stay under the per-minute limits.
"""
import argparse
import datetime as dt
import json
import statistics
import sys
import time
from pathlib import Path

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).parent))
import core  # noqa: E402

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")


def run_one(src, mode, model, native, delay_on_429=35):
    for tries in (1, 2):
        try:
            rep = core.structured_call(mode, src["text"], title=src["title"], model=model, native_schema=native)
            rep["api_error"] = None
            return rep
        except Exception as e:  # never let one task stop the whole benchmark
            if getattr(e, "status", None) == 429 and tries == 1:
                print(f"    rate limited, waiting {delay_on_429}s…", flush=True)
                time.sleep(delay_on_429)
                continue
            return {"mode": mode, "model": model, "ok": False, "api_error": str(e), "attempts": [], "valid_first": False,
                    "retries": 0, "ttft_s": None, "total_s": None, "usage": {"input": 0, "output": 0}}


def pct(a, b):
    return f"{round(100 * a / b)}%" if b else "n/a"


def secs(x):
    return "n/a" if x is None else f"{x:.2f} s"


def summarize(runs, model):
    rs = [r for r in runs if r["model"] == model]
    replied = [r for r in rs if not r["api_error"]]
    first = [r["attempts"][0] for r in replied]
    usage_in = sum(r["usage"]["input"] for r in replied)
    usage_out = sum(r["usage"]["output"] for r in replied)
    cost = core.cost_usd(model, {"input": usage_in, "output": usage_out})
    succ = sum(r["ok"] for r in rs)
    return {
        "model": model, "runs": len(rs), "success": succ, "replied": len(replied),
        "parse_first": sum(a["parse_ok"] for a in first), "schema_first": sum(a["schema_ok"] for a in first),
        "valid_first": sum(a["ok"] for a in first), "valid_final": sum(r["ok"] for r in replied),
        "retries": sum(r["retries"] for r in replied), "api_errors": len(rs) - len(replied),
        "fallbacks": sum(1 for a in first if a.get("fallback_reason")),
        "json_mode": sum(1 for a in first if a["json_mode"]),
        "median_ttft": statistics.median([r["ttft_s"] for r in replied]) if replied else None,
        "mean_total": statistics.mean([r["total_s"] for r in replied]) if replied else None,
        "p95_total": sorted(r["total_s"] for r in replied)[max(0, int(len(replied) * 0.95) - 1)] if replied else None,
        "tokens_in": usage_in, "tokens_out": usage_out, "cost": cost,
        "by_mode": {m: (sum(r["ok"] for r in rs if r["mode"] == m), sum(1 for r in rs if r["mode"] == m)) for m in core.MODES},
    }


METRICS = [
    ("Task success (valid + grounded, ≤1 retry)", lambda s: f"{s['success']}/{s['runs']} ({pct(s['success'], s['runs'])})", lambda s: s["success"] / s["runs"] if s["runs"] else None, "high"),
    ("Parsable JSON, 1st try", lambda s: pct(s["parse_first"], s["replied"]), lambda s: s["parse_first"] / s["replied"] if s["replied"] else None, "high"),
    ("Schema-valid JSON, 1st try", lambda s: pct(s["schema_first"], s["replied"]), lambda s: s["schema_first"] / s["replied"] if s["replied"] else None, "high"),
    ("Fully valid incl. grounding, 1st try", lambda s: pct(s["valid_first"], s["replied"]), lambda s: s["valid_first"] / s["replied"] if s["replied"] else None, "high"),
    ("Fully valid after 1 retry", lambda s: pct(s["valid_final"], s["replied"]), lambda s: s["valid_final"] / s["replied"] if s["replied"] else None, "high"),
    ("Retries used", lambda s: str(s["retries"]), lambda s: s["retries"], "low"),
    ("API errors", lambda s: str(s["api_errors"]), lambda s: s["api_errors"], "low"),
    ("Median time to first token", lambda s: secs(s["median_ttft"]), lambda s: s["median_ttft"], "low"),
    ("Mean latency per task (incl. retry)", lambda s: secs(s["mean_total"]), lambda s: s["mean_total"], "low"),
    ("p95 latency per task", lambda s: secs(s["p95_total"]), lambda s: s["p95_total"], "low"),
    ("Tokens in / out", lambda s: f"{s['tokens_in']:,} / {s['tokens_out']:,}", None, None),
    ("Cost (paid-tier list price)", lambda s: "free model" if s["cost"] is None else f"${s['cost']:.4f}", None, None),
    ("Cost on the free tier", lambda s: "$0", None, None),
]


def metric_rows(summaries):
    rows = []
    for name, show, val, better in METRICS:
        vals = [val(s) if val else None for s in summaries]
        ok = [v for v in vals if v is not None]
        best = (max(ok) if better == "high" else min(ok)) if better and len(ok) > 1 and len(set(ok)) > 1 else None
        rows.append([name] + [f"**{show(s)}**" if best is not None and vals[i] == best else show(s) for i, s in enumerate(summaries)])
    return rows


def md_table(header, rows, align=None):
    align = align or ["---"] * len(header)
    return "\n".join(["| " + " | ".join(header) + " |", "| " + " | ".join(align) + " |"] + ["| " + " | ".join(r) + " |" for r in rows])


def write_results(runs, models, args, started):
    sums = [summarize(runs, m) for m in models]
    head = ["Metric"] + [f"`{m}`" for m in models]
    mode_rows = [[m] + [f"{s['by_mode'][m][0]}/{s['by_mode'][m][1]}" for s in sums] for m in core.MODES]
    task_rows = []
    for src_id in dict.fromkeys(r["source"] for r in runs):
        for mode in core.MODES:
            row = [f"{src_id} · {mode}"]
            for m in models:
                r = next((x for x in runs if x["source"] == src_id and x["mode"] == mode and x["model"] == m), None)
                if not r:
                    row.append("—")
                elif r["api_error"]:
                    row.append(f"⚠️ API error")
                else:
                    a0 = r["attempts"][0]
                    how = "valid 1st try" if r["valid_first"] else ("fixed by retry" if r["ok"] else f"failed ({r['attempts'][-1]['failed_stage']})")
                    row.append(f"{'✅' if r['ok'] else '❌'} {how} · {r['total_s']:.1f}s" + ("" if a0["ok"] else f" · 1st: {a0['failed_stage']}"))
            task_rows.append(row)
    fails = [(r, r["attempts"][0]) for r in runs if r["attempts"] and not r["attempts"][0]["ok"]]
    fb = sorted({a.get("fallback_reason") for r in runs for a in r["attempts"] if a.get("fallback_reason")})
    md = f"""# Paper Skim: model benchmark results

Run {started:%Y-%m-%d %H:%M} on the **Paper Skim baseline task set** ({len({r['source'] for r in runs})} sources × {len(args.modes)} modes = {len(runs) // len(models)} tasks per model).
Every call **streams**, every reply is **validated** (parse JSON → JSON Schema → grounding checks), and a failed reply is **retried once** with the validation errors.
Native schema enforcement: **{'on' if args.native_schema else 'off'}** (the models had to follow the schema from the prompt).

## Summary

{md_table(head, metric_rows(sums), ['---'] + ['---:'] * len(models))}

Bold marks the better model on that metric.

## Success by mode

{md_table(['Mode (schema)'] + [f'`{m}`' for m in models], mode_rows, ['---'] + ['---:'] * len(models))}

## Per task

{md_table(['Source · mode'] + [f'`{m}`' for m in models], task_rows)}

## Validation errors that triggered a retry
{chr(10).join(f"- **{r['model']} · {r['source']} · {r['mode']}** ({'fixed by the retry' if r['ok'] else 'still failing'}): " + '; '.join(a['errors'][:3]) for r, a in fails) or '_None: every first reply was valid._'}
{('''
## Request fallbacks
''' + chr(10).join(f'- {x}' for x in fb)) if fb else ''}

## Method

- **Models:** {', '.join(f'`{m}`' for m in models)} through the Gemini API (`streamGenerateContent?alt=sse`), temperature 0.3, free tier.
- **Schemas** (`extension/schemas/`): `paper_skim` (card with typed fields, an enum, an integer range and nested `key_results`), `glossary` (4–10 terms with a category enum) and `quiz` (exactly 5 questions × 4 options, `answer_index` 0–3).
- **Checks after the schema:** every quote must appear in the source; glossary terms must appear in the source and be unique; quiz options must be distinct and `answer_index` must point at one of them.
- **Success** = the final reply passed all checks within one retry. **Latency** includes the retry. **Cost** = tokens × paid-tier list price (Gemini 3.5 Flash-Lite $0.30 in / $2.50 out per 1M tokens; Gemma has no paid price on the Gemini API). Everything ran on the free tier, so the actual cost was $0.
- Code: `python/core.py` (client, validator, retry), `python/benchmark.py` (this report).
"""
    (core.ROOT / "RESULTS.md").write_text(md, encoding="utf-8")
    out = core.ROOT / "results"
    out.mkdir(exist_ok=True)
    (out / f"{started:%Y-%m-%d_%H%M}_{'_vs_'.join(models)}.json").write_text(json.dumps({"models": models, "summaries": sums, "runs": runs}, indent=1, default=str), encoding="utf-8")
    return sums


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--models", default=f"{core.DEFAULT_MODEL},{core.WEAK_MODEL}")
    ap.add_argument("--modes", default=",".join(core.MODES))
    ap.add_argument("--sources", default="", help="comma-separated source ids (default: all)")
    ap.add_argument("--delay", type=float, default=4.0, help="seconds between calls (free-tier friendly)")
    ap.add_argument("--native-schema", action="store_true")
    args = ap.parse_args()
    args.modes = [m for m in args.modes.split(",") if m]
    models = [m for m in args.models.split(",") if m]
    tasks = json.loads((core.ROOT / "tasks" / "tasks.json").read_text(encoding="utf-8"))
    sources = [s for s in tasks["sources"] if not args.sources or s["id"] in args.sources.split(",")]
    if not core.load_env().get("GEMINI_API_KEY"):
        sys.exit("No GEMINI_API_KEY found. Put it in extension/.env (see extension/.env.example).")

    total = len(sources) * len(args.modes) * len(models)
    print(f"Running {total} tasks: {len(sources)} sources × {len(args.modes)} modes × {len(models)} models\n")
    started, runs, i = dt.datetime.now(), [], 0
    for src in sources:
        for mode in args.modes:
            for model in models:
                i += 1
                print(f"[{i:>2}/{total}] {model:24} {src['id']:14} {mode:9}", end=" ", flush=True)
                r = run_one(src, mode, model, args.native_schema)
                r["source"] = src["id"]
                runs.append(r)
                if r["api_error"]:
                    print(f"⚠️  {r['api_error'][:90]}")
                else:
                    tag = "valid 1st try" if r["valid_first"] else ("fixed by retry" if r["ok"] else "FAILED after retry")
                    print(f"{'✓' if r['ok'] else '✗'} {tag:18} {r['total_s']:5.1f}s  {r['usage']['output']:>5} out tokens")
                write_results(runs, models, args, started)  # keep RESULTS.md current even if you stop early
                if i < total and args.delay:
                    time.sleep(args.delay)
    sums = write_results(runs, models, args, started)
    print("\nSummary")
    for s in sums:
        print(f"  {s['model']:24} success {s['success']}/{s['runs']} · valid 1st try {pct(s['valid_first'], s['replied'])} · "
              f"mean {secs(s['mean_total'])}")
    print(f"\nWrote RESULTS.md and results/{started:%Y-%m-%d_%H%M}_{'_vs_'.join(models)}.json")


if __name__ == "__main__":
    main()
