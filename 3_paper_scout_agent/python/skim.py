"""The Paper Skim pipeline (from my earlier extension), reused by the skim_paper tool.

Ask the LLM for JSON that follows extension/agent/paper_skim.schema.json, then check EVERY reply:
  1. is it JSON?  2. does it match the schema?  3. are the evidence quotes really in the source (grounding)?
If a check fails, send the model its reply plus the exact errors and retry once; then give up.
"""
from __future__ import annotations

import json
import re
from typing import Callable

from llm import EXT
from validate import parse_json_reply, validate

SCHEMA = json.loads((EXT / "agent" / "paper_skim.schema.json").read_text(encoding="utf-8"))
TASK = ("Summarise the source as a paper-skim card: what problem it tackles, the method, up to 5 key results "
        "(each with a numeric value when the source gives one, and an evidence_quote copied word for word from the source), "
        "limitations, difficulty, estimated reading time of the full paper in minutes, and 1-6 short tags.")
SYSTEM = ("You are a precise research assistant that returns structured data.\n"
          "Rules: use only facts from the SOURCE; copy quotes word for word; reply with ONE JSON object that matches the "
          "JSON Schema exactly (no extra keys, all required keys present, enums spelled exactly); no markdown fences and "
          "no text before or after the JSON.")


def build_prompt(title: str, source: str) -> str:
    return (f"TASK: {TASK}\n\nJSON SCHEMA (your reply must validate against it):\n{json.dumps(SCHEMA, indent=1)}\n\n"
            f"SOURCE TITLE: {title or 'untitled'}\nSOURCE:\n\"\"\"\n{source[:30000]}\n\"\"\"")


def _norm(s: str) -> str:
    s = s.lower().replace("\u201c", '"').replace("\u201d", '"').replace("\u2019", "'").replace("\u2018", "'")
    s = s.replace("\u2013", "-").replace("\u2014", "-")
    return re.sub(r"\s+", " ", s).strip().strip('"').strip("'").strip()


def _words(s: str) -> list[str]:
    return re.findall(r"[a-z0-9]+", _norm(s))


def is_grounded(quote: str, source: str) -> bool:
    """The quote appears in the source (ignoring case, spacing and quote style), or 60%+ of its 4-word runs do."""
    q, src = _norm(quote).rstrip("."), _norm(source)
    if q and q in src:
        return True
    qw, sw = _words(quote), _words(source)
    if len(qw) < 6:
        return False
    grams = {tuple(sw[i:i + 4]) for i in range(len(sw) - 3)}
    qg = [tuple(qw[i:i + 4]) for i in range(len(qw) - 3)]
    return sum(g in grams for g in qg) / len(qg) >= 0.6


def check_reply(raw: str, source: str):
    """-> (obj, errors, failed_stage) with failed_stage 'parse' | 'schema' | 'grounding' | None."""
    obj, err = parse_json_reply(raw)
    if err:
        return None, [err], "parse"
    errors = validate(SCHEMA, obj)
    if errors:
        return obj, errors, "schema"
    errors = [f"$.key_results[{i}].evidence_quote: not found in the source text (copy it word for word)"
              for i, r in enumerate(obj.get("key_results", [])) if not is_grounded(r.get("evidence_quote", ""), source)]
    return obj, errors, ("grounding" if errors else None)


def retry_message(errors: list[str]) -> str:
    return ("Your previous reply failed validation against the required JSON schema.\nValidation errors:\n"
            + "\n".join(f"- {e}" for e in errors[:12])
            + "\n\nReply again with the complete, corrected JSON object only. Keep everything that was already correct, "
              "fix every error listed, and do not add any text outside the JSON.")


def skim_source(title: str, source: str, call_llm: Callable[[str, list], str]) -> dict:
    """call_llm(system, messages) -> reply text. Returns {valid, card, attempts, first_try_errors, errors}."""
    messages = [{"role": "user", "text": build_prompt(title, source)}]
    first_errors = []
    for n in (1, 2):
        raw = call_llm(SYSTEM, messages)
        obj, errors, stage = check_reply(raw, source)
        if not errors:
            return {"valid": True, "card": obj, "attempts": n, "first_try_errors": first_errors, "errors": []}
        if n == 1:
            first_errors = [f"[{stage}] {e}" for e in errors]
            messages += [{"role": "model", "text": raw or "(empty reply)"}, {"role": "user", "text": retry_message(errors)}]
    return {"valid": False, "card": None, "attempts": 2, "first_try_errors": first_errors, "errors": [f"[{stage}] {e}" for e in errors]}
