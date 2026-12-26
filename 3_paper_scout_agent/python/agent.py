"""Paper Scout: an arXiv research agent.

The agent loop (same pattern as the class demo 10_full_agent.py):

    history = [user query]
    repeat (max 12 steps):
        reply = LLM(system prompt + the FULL history)            <- every call carries all past steps
        if reply is not valid JSON in the required shape -> tell the model what is wrong, loop
        if reply has "answer"                            -> done
        if reply has "tool_name"                         -> validate arguments, run the tool,
                                                            append (reply + tool result) to history, loop

Usage
  python python/agent.py "Find the 3 newest papers on speculative decoding and save them"
  python python/agent.py --example 1          # the README examples (1-4)
  python python/agent.py --index              # rebuild logs/INDEX.md from the saved logs
  python python/agent.py --page https://some-blog.com/post   # papers in any blog post or web page
  python python/agent.py --example 1 --debug  # stop in pdb before every tool call (class demo 03_pdb_basic.py)

Every run is saved to logs/ as markdown (to read) and JSON (to process), and logs/INDEX.md lists
which tools the agent used for each query.
"""
from __future__ import annotations

import argparse
import json
import pdb
import re
import sys
import time
from datetime import datetime
from pathlib import Path
from typing import Callable

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).parent))

import llm  # noqa: E402
import tools  # noqa: E402
from validate import apply_defaults, parse_json_reply, validate  # noqa: E402

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")

AGENT_DIR = llm.EXT / "agent"
LOG_DIR = llm.ROOT / "logs"
MAX_STEPS = 12
DEBUG = False  # --debug: pause in pdb before each tool call

PAGE_QUERY = ("Read this page: {url} - find the arXiv papers it mentions, get their citation counts, "
              "and save the 3 most cited to a reading list called 'From this page'.")
EXAMPLES = [e["query"] for e in json.loads((AGENT_DIR / "examples.json").read_text(encoding="utf-8"))["examples"]]


# ---------------------------------------------------------------- system prompt, built from tools.json
def load_tool_specs() -> list[dict]:
    return json.loads((AGENT_DIR / "tools.json").read_text(encoding="utf-8"))["tools"]


TOOL_SPECS = load_tool_specs()
SPEC_BY_NAME = {t["name"]: t for t in TOOL_SPECS}


def _compact(v) -> str:
    return json.dumps(v, separators=(",", ":"), ensure_ascii=False)


def tools_block(specs: list[dict]) -> str:
    """Same text as toolsBlock() in extension/lib/agent.js, so both send the model an identical prompt."""
    out = []
    for i, t in enumerate(specs, 1):
        out.append(f"{i}. {t['name']}\n"
                   f"   What it does: {t['description']}\n"
                   f"   Arguments (JSON schema): {_compact(t['parameters'])}\n"
                   f"   Returns: {t['returns']}\n"
                   f"   Example call: {_compact({'tool_name': t['name'], 'tool_arguments': t['example']})}")
    return "\n\n".join(out)


def build_system_prompt() -> str:
    template = (AGENT_DIR / "system_prompt.txt").read_text(encoding="utf-8")
    return template.replace("{{TOOLS}}", tools_block(TOOL_SPECS)).replace("{{MAX_STEPS}}", str(MAX_STEPS))


SYSTEM_PROMPT = build_system_prompt()


# ---------------------------------------------------------------- check the model's reply
def parse_agent_reply(raw: str):
    """-> (reply_dict, errors). The reply must be {reasoning, tool_name, tool_arguments} or {reasoning, answer}."""
    obj, err = parse_json_reply(raw)
    if err:
        return None, [err]
    if not isinstance(obj, dict):
        return None, ["The reply must be a JSON object, not a list or a value."]
    errors = []
    if not isinstance(obj.get("reasoning"), str) or not obj["reasoning"].strip():
        errors.append('"reasoning" is required: one short sentence explaining this step.')
    has_tool, has_answer = "tool_name" in obj, "answer" in obj
    if has_tool == has_answer:
        errors.append('Use exactly one of "tool_name" (to call a tool) or "answer" (to finish), not '
                      + ("both." if has_tool else "neither."))
    if has_tool:
        if not isinstance(obj["tool_name"], str) or not obj["tool_name"].strip():
            errors.append('"tool_name" must be the name of a tool, as a string.')
        obj.setdefault("tool_arguments", {})
        if not isinstance(obj["tool_arguments"], dict):
            errors.append('"tool_arguments" must be a JSON object like {"query": "..."}.')
    if has_answer and (not isinstance(obj["answer"], str) or not obj["answer"].strip()):
        errors.append('"answer" must be a non-empty string.')
    return (obj if not errors else None), errors


def format_error_message(errors: list[str]) -> str:
    return ("FORMAT ERROR: your last reply could not be used:\n" + "\n".join(f"- {e}" for e in errors) +
            '\nReply again with ONE JSON object, either {"reasoning": "...", "tool_name": "...", "tool_arguments": {...}} '
            'or {"reasoning": "...", "answer": "..."}.')


# ---------------------------------------------------------------- run one tool safely
def run_tool(name: str, args: dict) -> dict:
    """Validate the arguments against the tool's schema, then run it. Errors come back as
    {"error", "hint"} for the model to read; they never crash the loop."""
    spec = SPEC_BY_NAME.get(name)
    if spec is None:
        return {"error": f'Unknown tool "{name}".',
                "hint": f"Available tools: {', '.join(SPEC_BY_NAME)}. Use one of these names exactly."}
    errors = validate(spec["parameters"], args, "tool_arguments")
    if errors:
        return {"error": f"Invalid arguments for {name}: " + "; ".join(errors),
                "hint": f"Expected arguments (JSON schema): {_compact(spec['parameters'])}. "
                        f"Example: {_compact(spec['example'])}"}
    try:
        return tools.FUNCTIONS[name](**apply_defaults(spec["parameters"], args))
    except tools.ToolError as e:
        return {"error": str(e), "hint": e.hint}
    except Exception as e:  # a bug or surprise inside the tool: still report it, never crash
        return {"error": f"{name} failed unexpectedly: {type(e).__name__}: {e}",
                "hint": "Try again with different arguments, or explain the problem to the user."}


MAX_SAME_CALL = 2  # guardrail: the same tool with the same arguments runs at most twice per run


def repeat_guard(name: str, args: dict) -> dict:
    return {"error": f"You already called {name} with exactly these arguments {MAX_SAME_CALL} times; it was not run again.",
            "hint": "Do not repeat this call. Use the results you already have (or try different arguments) and give your answer."}


def tool_result_message(name: str, args: dict, result: dict) -> str:
    return f"TOOL RESULT for {name}({_compact(args)}):\n{json.dumps(result, ensure_ascii=False)}"


# ---------------------------------------------------------------- the agent loop
def run_agent(query: str, *, model: str = llm.DEFAULT_MODEL, max_steps: int = MAX_STEPS,
              call_llm: Callable | None = None, on_event: Callable[[dict], None] | None = None) -> dict:
    emit = on_event or (lambda e: None)
    tools.CONTEXT["model"] = model  # skim_paper uses the same model
    call_llm = call_llm or (lambda history, on_text, on_busy: llm.stream_generate(
        model, SYSTEM_PROMPT, history, on_text=on_text, on_busy=on_busy))
    history = [{"role": "user", "text": f"USER QUERY: {query}"}]
    calls_seen: dict[str, int] = {}
    run = {"query": query, "model": model, "started": datetime.now().isoformat(timespec="seconds"),
           "status": "running", "answer": None, "steps": [], "history": history}
    t0 = time.perf_counter()

    for n in range(1, max_steps + 1):
        emit({"type": "step_start", "step": n})
        r = call_llm(history, lambda chunk: emit({"type": "text", "step": n, "chunk": chunk}),
                     lambda why, wait: emit({"type": "busy", "step": n, "why": why, "wait": wait}))
        step = {"step": n, "raw": r["text"], "usage": r["usage"], "ttft_s": r["ttft_s"], "total_s": r["total_s"]}
        run["steps"].append(step)
        history.append({"role": "model", "text": r["text"]})

        reply, errors = parse_agent_reply(r["text"])
        if errors:
            step.update(kind="format_error", errors=errors)
            history.append({"role": "user", "text": format_error_message(errors)})
            emit({"type": "format_error", "step": n, "errors": errors})
            continue

        step["reasoning"] = reply["reasoning"].strip()
        emit({"type": "reasoning", "step": n, "reasoning": step["reasoning"]})

        if "answer" in reply:
            step.update(kind="answer", answer=reply["answer"].strip())
            run.update(status="answered", answer=step["answer"])
            emit({"type": "answer", "step": n, "answer": step["answer"]})
            break

        name, args = reply["tool_name"].strip(), reply["tool_arguments"]
        emit({"type": "tool_call", "step": n, "tool": name, "args": args})
        if DEBUG:
            # The model has decided on a tool and we are about to run it: the best place to inspect the loop.
            # Try:  p name, args   |  p reply["reasoning"]  |  p len(history)  |  p history[-1]["text"]
            #       p run_tool(name, args)  (try the tool by hand)  |  n (next line)  |  c (continue)  |  q (quit)
            print(f"\n[debug] step {n}: about to run {name}. Inspect name, args, reply, history; 'c' continues.")
            pdb.set_trace()
        key = f"{name}:{json.dumps(args, sort_keys=True)}"
        calls_seen[key] = calls_seen.get(key, 0) + 1
        result = run_tool(name, args) if calls_seen[key] <= MAX_SAME_CALL else repeat_guard(name, args)
        step.update(kind="tool", tool=name, args=args, result=result, tool_error="error" in result)
        history.append({"role": "user", "text": tool_result_message(name, args, result)})
        emit({"type": "tool_result", "step": n, "tool": name, "result": result})
    else:
        run["status"] = "gave_up"
        emit({"type": "gave_up", "steps": max_steps})

    usage = {"input": sum(s["usage"]["input"] for s in run["steps"]), "output": sum(s["usage"]["output"] for s in run["steps"])}
    run["totals"] = {"llm_calls": len(run["steps"]), "tool_calls": sum(1 for s in run["steps"] if s.get("kind") == "tool"),
                     "tools_used": [s["tool"] for s in run["steps"] if s.get("kind") == "tool"],
                     "tokens": usage, "cost_usd": llm.cost_usd(model, usage),
                     "seconds": round(time.perf_counter() - t0, 1)}
    return run


# ---------------------------------------------------------------- logs
def _slug(text: str) -> str:
    return re.sub(r"[^a-z0-9]+", "-", text.lower()).strip("-")[:50] or "run"


def run_to_markdown(run: dict) -> str:
    t = run["totals"]
    cost = "n/a" if t["cost_usd"] is None else f"${t['cost_usd']:.5f} at paid-tier prices ($0 on the free tier)"
    lines = [f"# Paper Scout log: {run['query']}", "",
             f"- **When:** {run['started']}",
             f"- **Model:** `{run['model']}`",
             f"- **Status:** {run['status']}",
             f"- **LLM calls:** {t['llm_calls']} · **tool calls:** {t['tool_calls']}",
             f"- **Tools used (in order):** {', '.join(f'`{x}`' for x in t['tools_used']) or 'none'}",
             f"- **Tokens:** {t['tokens']['input']:,} in / {t['tokens']['output']:,} out · **cost:** {cost}",
             f"- **Time:** {t['seconds']} s", "",
             "## Reasoning chain", ""]
    for s in run["steps"]:
        if s.get("kind") == "tool":
            flag = " (returned an error)" if s["tool_error"] else ""
            lines.append(f"{s['step']}. *{s['reasoning']}* → `{s['tool']}({_compact(s['args'])})`{flag}")
        elif s.get("kind") == "answer":
            lines.append(f"{s['step']}. *{s['reasoning']}* → **final answer**")
        else:
            lines.append(f"{s['step']}. reply rejected: {'; '.join(s.get('errors', []))}")
    lines += ["", "## Final answer", "", run["answer"] or "_The agent stopped without an answer._", "",
              "## Full conversation (exactly what the model saw, in order)", "",
              "Every LLM call received the system prompt plus all messages above it.", ""]
    for i, m in enumerate(run["history"], 1):
        if m["role"] == "model":
            label = "LLM reply"
        elif m["text"].startswith("TOOL RESULT"):
            label = "Tool result"
        elif m["text"].startswith("FORMAT ERROR"):
            label = "Format error sent back to the model"
        else:
            label = "User"
        lines += [f"### {i}. {label}", "", "```", m["text"], "```", ""]
    lines += ["<details><summary>System prompt</summary>", "", "```", SYSTEM_PROMPT, "```", "", "</details>", ""]
    return "\n".join(lines)


def save_log(run: dict) -> Path:
    LOG_DIR.mkdir(exist_ok=True)
    stem = f"{run['started'][:19].replace(':', '').replace('T', '_')}_{_slug(run['query'])}"
    (LOG_DIR / f"{stem}.json").write_text(json.dumps(run, indent=1, ensure_ascii=False), encoding="utf-8")
    md = LOG_DIR / f"{stem}.md"
    md.write_text(run_to_markdown(run), encoding="utf-8")
    write_index()
    return md


def write_index() -> Path:
    """logs/INDEX.md: one row per run with the tools the agent used. Linked from the README."""
    rows = []
    for f in sorted(LOG_DIR.glob("*.json")):
        try:
            run = json.loads(f.read_text(encoding="utf-8"))
        except (json.JSONDecodeError, OSError):
            continue
        if "totals" not in run:
            continue
        tools_used = run["totals"]["tools_used"]
        counts = {}
        for x in tools_used:
            counts[x] = counts.get(x, 0) + 1
        summary = ", ".join(f"`{k}`" + (f" ×{v}" if v > 1 else "") for k, v in counts.items()) or "none"
        q = run["query"].replace("|", "/")
        rows.append(f"| {run['started'][:16].replace('T', ' ')} | {q} | {summary} | {run['totals']['llm_calls']} "
                    f"| {run['status']} | [log]({f.stem}.md) |")
    text = ("# Agent runs\n\nGenerated by `python python/agent.py --index` (also updated after every run).\n\n"
            "| When | Query | Tools the agent used | LLM calls | Result | Log |\n|---|---|---|---:|---|---|\n"
            + "\n".join(rows) + "\n")
    LOG_DIR.mkdir(exist_ok=True)
    path = LOG_DIR / "INDEX.md"
    path.write_text(text, encoding="utf-8")
    return path


# ---------------------------------------------------------------- terminal view
DIM, CYAN, GREEN, YELLOW, RED, BOLD, RESET = "\033[2m", "\033[36m", "\033[32m", "\033[33m", "\033[31m", "\033[1m", "\033[0m"


def _short(v, n=700) -> str:
    s = json.dumps(v, ensure_ascii=False)
    return s if len(s) <= n else s[:n] + f"... ({len(s):,} chars)"


def print_event(e: dict):
    t = e["type"]
    if t == "step_start":
        print(f"\n{BOLD}── Step {e['step']} ──{RESET} {DIM}LLM call with the full history{RESET}\n{DIM}", end="", flush=True)
    elif t == "text":
        print(e["chunk"], end="", flush=True)
    elif t == "busy":
        print(f"{RESET}\n{YELLOW}  [server busy: {e['why'][:60]}; waiting {e['wait']}s and trying again]{RESET}{DIM}", flush=True)
    elif t == "reasoning":
        print(f"{RESET}\n{CYAN}  Reasoning:{RESET} {e['reasoning']}")
    elif t == "format_error":
        print(f"{RESET}\n{RED}  Reply rejected:{RESET} " + "; ".join(e["errors"]) + f"\n  {DIM}(told the model what to fix){RESET}")
    elif t == "tool_call":
        print(f"{GREEN}  → Tool call:{RESET} {e['tool']}({_compact(e['args'])})")
    elif t == "tool_result":
        r = e["result"]
        papers = [p for p in r.get("papers", []) if isinstance(p, dict) and p.get("arxiv_id") and p.get("title")]
        if "error" in r or not papers:
            print(f"{RED if 'error' in r else GREEN}  ← Result:{RESET} {_short(r)}")
        else:  # a list of papers: show each one with its link
            print(f"{GREEN}  ← Result: {len(papers)} papers{RESET}")
            for p in papers:
                extra = f" · {p['citation_count']:,} citations" if isinstance(p.get("citation_count"), int) else ""
                print(f"     • {p['title']} ({p.get('published', '')}{extra})\n       https://arxiv.org/abs/{p['arxiv_id']}")
    elif t == "answer":
        print(f"\n{BOLD}{GREEN}Final answer:{RESET}\n{e['answer']}")
    elif t == "gave_up":
        print(f"\n{RED}Stopped after {e['steps']} steps without a final answer.{RESET}")


def main():
    ap = argparse.ArgumentParser(description="Paper Scout: an arXiv research agent with 4 custom tools.")
    ap.add_argument("query", nargs="?", help="what to ask the agent")
    ap.add_argument("--example", type=int, choices=range(1, len(EXAMPLES) + 1), help="run one of the README examples")
    ap.add_argument("--page", metavar="URL", help="find the arXiv papers in any blog post or web page, rank them by citations and save the top 3")
    ap.add_argument("--model", default=llm.DEFAULT_MODEL)
    ap.add_argument("--index", action="store_true", help="only rebuild logs/INDEX.md")
    ap.add_argument("--show-prompt", action="store_true", help="print the system prompt and exit")
    ap.add_argument("--debug", action="store_true", help="stop in pdb before each tool call to inspect the loop")
    args = ap.parse_args()
    global DEBUG
    DEBUG = args.debug
    if args.show_prompt:
        print(SYSTEM_PROMPT)
        return
    if args.index:
        print(f"Wrote {write_index().relative_to(llm.ROOT)}")
        return
    query = EXAMPLES[args.example - 1] if args.example else args.query
    if args.page:
        query = PAGE_QUERY.format(url=args.page.strip())
    if not query:
        ap.print_help()
        print("\nExamples:\n" + "\n".join(f"  {i}. {q}" for i, q in enumerate(EXAMPLES, 1)))
        return
    print(f"{BOLD}Paper Scout{RESET} · model {args.model}\n{BOLD}Query:{RESET} {query}")
    try:
        run = run_agent(query, model=args.model, on_event=print_event)
    except llm.ApiError as e:
        print(f"{RESET}\n{RED}{e}{RESET}")
        sys.exit(1)
    t = run["totals"]
    print(f"{DIM}\n{t['llm_calls']} LLM calls · {t['tool_calls']} tool calls · "
          f"{t['tokens']['input']:,} in / {t['tokens']['output']:,} out tokens · {t['seconds']} s{RESET}")
    print(f"Log saved: {save_log(run).relative_to(llm.ROOT)}  (index: logs/INDEX.md)")


if __name__ == "__main__":
    main()
