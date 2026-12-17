"""Skim a paper/article from the terminal and watch the JSON stream in token by token.

Examples:
  python python/skim.py tasks/swa.txt                       # file, paper mode, Gemini 3.5 Flash-Lite
  python python/skim.py https://arxiv.org/abs/1706.03762 --mode glossary
  python python/skim.py --task swa-paper --mode quiz --model gemma-4-26b-a4b-it
"""
import argparse
import html
import json
import re
import sys
import urllib.request
from pathlib import Path

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).parent))
import core  # noqa: E402

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")

DIM, CYAN, GREEN, YELLOW, RED, BOLD, RESET = "\033[2m", "\033[36m", "\033[32m", "\033[33m", "\033[31m", "\033[1m", "\033[0m"


def fetch_url(url: str) -> tuple[str, str]:
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0 PaperSkim"})
    page = urllib.request.urlopen(req, timeout=30).read().decode("utf-8", errors="replace")
    title = html.unescape((re.search(r"<title>(.*?)</title>", page, re.S | re.I) or [None, url])[1]).strip()
    body = re.sub(r"(?is)<(script|style|nav|header|footer)[^>]*>.*?</\1>", " ", page)
    text = html.unescape(re.sub(r"(?s)<[^>]+>", " ", body))
    return title, re.sub(r"\s+", " ", text).strip()


def load_source(args) -> tuple[str, str]:
    if args.task:
        tasks = json.loads((core.ROOT / "tasks" / "tasks.json").read_text(encoding="utf-8"))
        src = next((s for s in tasks["sources"] if s["id"] == args.task), None)
        if not src:
            sys.exit(f"Unknown task id. Choose from: {', '.join(s['id'] for s in tasks['sources'])}")
        return src["title"], src["text"]
    if not args.source:
        sys.exit("Give a file path, a URL, or --task <id>.")
    if re.match(r"https?://", args.source):
        return fetch_url(args.source)
    p = Path(args.source)
    return p.stem, p.read_text(encoding="utf-8")


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("source", nargs="?", help="text file or URL")
    ap.add_argument("--task", help="use a source from tasks/tasks.json by id")
    ap.add_argument("--mode", choices=list(core.MODES), default="paper")
    ap.add_argument("--model", default=core.DEFAULT_MODEL)
    ap.add_argument("--native-schema", action="store_true", help="also send the schema to Gemini's native structured-output mode")
    args = ap.parse_args()

    title, text = load_source(args)
    print(f"{BOLD}Paper Skim{RESET} · mode={args.mode} · model={args.model} · {len(text):,} chars from “{title[:70]}”\n")

    def on_event(ev):
        if ev["type"] == "attempt_start":
            label = "streaming reply" if ev["attempt"] == 1 else "retry: streaming corrected reply"
            print(f"{DIM}── attempt {ev['attempt']}: {label} ──{RESET}")
        else:
            print()
            if ev.get("fallback_reason"):
                print(f"{YELLOW}! model rejected a request option, fell back: {ev['fallback_reason']}{RESET}")
            mode_used = "native schema" if ev["native_schema"] else ("JSON mode" if ev["json_mode"] else "prompt only")
            print(f"{DIM}first token {ev['ttft_s']:.2f}s · total {ev['total_s']:.2f}s · "
                  f"{ev['usage']['input']:,} in / {ev['usage']['output']:,} out tokens · {mode_used}{RESET}")
            if ev["ok"]:
                print(f"{GREEN}✓ attempt {ev['attempt']} is valid against {core.MODES[args.mode]} and grounded in the source{RESET}\n")
            else:
                print(f"{RED}✗ attempt {ev['attempt']} failed validation ({len(ev['errors'])} errors):{RESET}")
                for e in ev["errors"][:12]:
                    print(f"  {RED}{e}{RESET}")
                if ev["attempt"] == 1:
                    print(f"{YELLOW}↻ retrying once and sending these errors back to the model…{RESET}\n")

    try:
        report = core.structured_call(args.mode, text, title=title, model=args.model, native_schema=args.native_schema,
                                      on_text=lambda chunk, n: (sys.stdout.write(CYAN + chunk + RESET), sys.stdout.flush()),
                                      on_event=on_event)
    except core.ApiError as e:
        sys.exit(f"{RED}{e}{RESET}")

    if not report["ok"]:
        print(f"{RED}{BOLD}Gave up: the reply still failed validation after one retry. Nothing was saved.{RESET}")
        sys.exit(1)

    out_dir = core.ROOT / "outputs"
    out_dir.mkdir(exist_ok=True)
    slug = re.sub(r"[^a-z0-9]+", "-", title.lower()).strip("-")[:40] or "source"
    out = out_dir / f"{slug}.{args.mode}.{args.model}.json"
    out.write_text(json.dumps(report["data"], indent=2, ensure_ascii=False), encoding="utf-8")
    cost = core.cost_usd(args.model, report["usage"])
    print(f"{BOLD}Validated JSON{RESET} saved to {out.relative_to(core.ROOT)}")
    print(f"total {report['total_s']:.2f}s · retries {report['retries']} · "
          f"cost {'free model' if cost is None else f'${cost:.5f} at paid-tier prices ($0 on the free tier)'}")


if __name__ == "__main__":
    main()
