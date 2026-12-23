"""Paper Skim core: Gemini streaming, JSON-schema validation and one corrective retry.

Standard library only (no pip install needed). The same logic runs in the Chrome
extension (extension/lib/*.js); both use the schemas in extension/schemas/.
"""
from __future__ import annotations

import json
import os
import re
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Callable, Iterator

sys.dont_write_bytecode = True  # keep __pycache__ out of the project

ROOT = Path(__file__).resolve().parent.parent
EXT = ROOT / "extension"
SCHEMA_DIR = EXT / "schemas"
MODES = {
    "paper": "paper_skim.schema.json",
    "glossary": "glossary.schema.json",
    "quiz": "quiz.schema.json",
}
DEFAULT_MODEL = "gemini-3.5-flash-lite"
WEAK_MODEL = "gemma-4-26b-a4b-it"
MAX_SOURCE_CHARS = 30000

# Paid-tier list prices, USD per 1M tokens. Gemma on the Gemini API has no paid price listed (free).
PRICES = {
    "gemini-3.5-flash-lite": {"in": 0.30, "out": 2.50},
    "gemini-3.5-flash": {"in": 0.75, "out": 3.75},
    "gemma-4-26b-a4b-it": None,
    "gemma-4-31b-it": None,
}


# ---------------------------------------------------------------- config / .env
def load_env() -> dict:
    """Read KEY=VALUE lines from extension/.env (the single key file), then ./.env, then the environment."""
    env: dict = {}
    for path in (EXT / ".env", ROOT / ".env"):
        if path.exists():
            for line in path.read_text(encoding="utf-8").splitlines():
                line = line.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                k, v = line.split("=", 1)
                env.setdefault(k.strip(), v.strip().strip('"').strip("'"))
    for k in ("GEMINI_API_KEY", "GEMINI_BASE_URL"):
        if os.environ.get(k):
            env[k] = os.environ[k]
    return env


def load_schema(mode: str) -> dict:
    return json.loads((SCHEMA_DIR / MODES[mode]).read_text(encoding="utf-8"))


# ---------------------------------------------------------------- prompts
TASKS = {
    "paper": "Summarise the source as a paper-skim card: what problem it tackles, the method, up to 5 key results "
             "(each with a numeric value when the source gives one, and an evidence_quote copied word for word from the source), "
             "limitations, difficulty, estimated reading time of the full source in minutes, and 1-6 short tags.",
    "glossary": "Extract 4 to 10 key terms a learner must know. Define each in plain words and copy a supporting quote "
                "word for word from the source. Each term must appear in the source.",
    "quiz": "Write exactly 5 multiple-choice questions that test understanding (not trivia). Each has exactly 4 options, "
            "answer_index (0-3) of the correct option, a short explanation, and a quote copied word for word from the source.",
}

SYSTEM = (
    "You are a precise research assistant that returns structured data.\n"
    "Rules: use only facts from the SOURCE; copy quotes word for word; reply with ONE JSON object that matches the "
    "JSON Schema exactly (no extra keys, all required keys present, enums spelled exactly); no markdown fences and "
    "no text before or after the JSON."
)


def build_prompt(mode: str, source: str, title: str = "") -> str:
    schema = load_schema(mode)
    clipped = source if len(source) <= MAX_SOURCE_CHARS else source[:MAX_SOURCE_CHARS] + "\n[...truncated]"
    return (
        f"TASK: {TASKS[mode]}\n\n"
        f"JSON SCHEMA (your reply must validate against it):\n{json.dumps(schema, indent=1)}\n\n"
        f"SOURCE TITLE: {title or 'untitled'}\nSOURCE:\n\"\"\"\n{clipped}\n\"\"\""
    )


# ---------------------------------------------------------------- JSON-schema validator
def _type_of(v) -> str:
    if v is None:
        return "null"
    if isinstance(v, bool):
        return "boolean"
    if isinstance(v, int):
        return "integer"
    if isinstance(v, float):
        return "number"
    if isinstance(v, str):
        return "string"
    if isinstance(v, list):
        return "array"
    if isinstance(v, dict):
        return "object"
    return type(v).__name__


def _type_ok(expected: str, v) -> bool:
    t = _type_of(v)
    if expected == "number":
        return t in ("number", "integer")
    if expected == "integer":  # JSON 3.0 counts as an integer, same as in JavaScript
        return t == "integer" or (t == "number" and float(v).is_integer())
    return t == expected


def validate(schema: dict, value, path: str = "$", errors: list | None = None) -> list[str]:
    """Return readable errors like '$.terms[2].quote: is required'. Supports the keywords our schemas use."""
    errors = [] if errors is None else errors
    if "type" in schema:
        types = schema["type"] if isinstance(schema["type"], list) else [schema["type"]]
        if not any(_type_ok(t, value) for t in types):
            errors.append(f"{path}: expected {' or '.join(types)}, got {_type_of(value)}")
            return errors
    if "enum" in schema and value not in schema["enum"]:
        errors.append(f"{path}: must be one of {', '.join(map(str, schema['enum']))} (got {json.dumps(value)})")
    if isinstance(value, str):
        n = len(value.strip())
        if "minLength" in schema and n < schema["minLength"]:
            errors.append(f"{path}: must not be empty" if n == 0 else f"{path}: too short (min {schema['minLength']} chars)")
        if "maxLength" in schema and len(value) > schema["maxLength"]:
            errors.append(f"{path}: too long (max {schema['maxLength']} chars)")
    if _type_of(value) in ("integer", "number"):
        if "minimum" in schema and value < schema["minimum"]:
            errors.append(f"{path}: must be >= {schema['minimum']}")
        if "maximum" in schema and value > schema["maximum"]:
            errors.append(f"{path}: must be <= {schema['maximum']}")
    if isinstance(value, list):
        if "minItems" in schema and len(value) < schema["minItems"]:
            errors.append(f"{path}: has {len(value)} items, needs at least {schema['minItems']}")
        if "maxItems" in schema and len(value) > schema["maxItems"]:
            errors.append(f"{path}: has {len(value)} items, allowed at most {schema['maxItems']}")
        for i, item in enumerate(value):
            validate(schema.get("items", {}), item, f"{path}[{i}]", errors)
    if isinstance(value, dict):
        for k in schema.get("required", []):
            if k not in value:
                errors.append(f"{path}.{k}: is required")
        props = schema.get("properties", {})
        for k, sub in props.items():
            if k in value:
                validate(sub, value[k], f"{path}.{k}", errors)
        if schema.get("additionalProperties") is False:
            for k in value:
                if k not in props:
                    errors.append(f"{path}.{k}: unexpected property")
    return errors


# ---------------------------------------------------------------- grounding (checks a schema can't express)
def _norm(s: str) -> str:
    s = s.lower().replace("\u201c", '"').replace("\u201d", '"').replace("\u2019", "'").replace("\u2018", "'")
    s = s.replace("\u2013", "-").replace("\u2014", "-")
    return re.sub(r"\s+", " ", s).strip().strip('"').strip("'").strip()


def _words(s: str) -> list[str]:
    return re.findall(r"[a-z0-9]+", _norm(s))


def is_grounded(quote: str, source: str) -> bool:
    """True if the quote appears in the source (ignoring case, whitespace and quote style),
    or if at least 60% of its 4-word sequences do (tolerates a trimmed or slightly edited quote)."""
    q, src = _norm(quote).rstrip("."), _norm(source)
    if q and q in src:
        return True
    qw, sw = _words(quote), _words(source)
    if len(qw) < 6:
        return False
    grams = {tuple(sw[i:i + 4]) for i in range(len(sw) - 3)}
    qg = [tuple(qw[i:i + 4]) for i in range(len(qw) - 3)]
    return sum(g in grams for g in qg) / len(qg) >= 0.6


def semantic_checks(mode: str, obj: dict, source: str) -> list[str]:
    errs: list[str] = []
    if mode == "paper":
        for i, r in enumerate(obj.get("key_results", [])):
            if not is_grounded(r.get("evidence_quote", ""), source):
                errs.append(f"$.key_results[{i}].evidence_quote: not found in the source text (copy it word for word)")
    elif mode == "glossary":
        seen = set()
        for i, t in enumerate(obj.get("terms", [])):
            term = t.get("term", "")
            if term.lower() in seen:
                errs.append(f"$.terms[{i}].term: duplicate term \"{term}\"")
            seen.add(term.lower())
            if term and _norm(term) not in _norm(source):
                errs.append(f"$.terms[{i}].term: \"{term}\" does not appear in the source")
            if not is_grounded(t.get("quote", ""), source):
                errs.append(f"$.terms[{i}].quote: not found in the source text (copy it word for word)")
    elif mode == "quiz":
        for i, q in enumerate(obj.get("questions", [])):
            opts = q.get("options", [])
            if len({_norm(o) for o in opts}) != len(opts):
                errs.append(f"$.questions[{i}].options: options must be different from each other")
            if isinstance(q.get("answer_index"), int) and q["answer_index"] >= len(opts):
                errs.append(f"$.questions[{i}].answer_index: {q['answer_index']} but only {len(opts)} options")
            if not is_grounded(q.get("quote", ""), source):
                errs.append(f"$.questions[{i}].quote: not found in the source text (copy it word for word)")
    return errs


def parse_json_reply(raw: str):
    """Return (obj, None) or (None, error). Tolerates ```json fences and chatter around the object."""
    if not raw or not raw.strip():
        return None, "The reply was empty."
    s = re.sub(r"^```(?:json)?\s*|```\s*$", "", raw.strip(), flags=re.I)
    start, end = s.find("{"), s.rfind("}")
    if start == -1:
        return None, "The reply did not contain a JSON object."
    if end <= start:
        return None, "The JSON object is incomplete (no closing brace); the reply looks cut off."
    try:
        return json.loads(s[start:end + 1]), None
    except json.JSONDecodeError as e:
        return None, f"The reply was not valid JSON ({e.msg} at line {e.lineno} column {e.colno})."


def check_reply(mode: str, raw: str, source: str):
    """Returns (obj, errors, failed_stage) where failed_stage is 'parse', 'schema', 'grounding' or None."""
    obj, err = parse_json_reply(raw)
    if err:
        return None, [err], "parse"
    errors = validate(load_schema(mode), obj)
    if errors:
        return obj, errors, "schema"
    errors = semantic_checks(mode, obj, source)
    return obj, errors, ("grounding" if errors else None)


# ---------------------------------------------------------------- streaming Gemini client
class ApiError(Exception):
    def __init__(self, status: int, message: str):
        super().__init__(f"API error {status}: {message}")
        self.status = status


# Keywords Gemini's native schema mode may reject; our validator still checks all of them.
NATIVE_DROP = {"additionalProperties", "minLength", "maxLength", "$schema", "title", "description"}


def _strip(schema):
    if isinstance(schema, dict):
        return {k: (_strip(v) if k != "properties" else {pk: _strip(pv) for pk, pv in v.items()})
                for k, v in schema.items() if k not in NATIVE_DROP}
    if isinstance(schema, list):
        return [_strip(s) for s in schema]
    return schema


def _sse_lines(resp) -> Iterator[dict]:
    for raw in resp:
        line = raw.decode("utf-8", errors="replace").strip()
        if line.startswith("data:"):
            data = line[5:].strip()
            if data and data != "[DONE]":
                try:
                    yield json.loads(data)
                except json.JSONDecodeError:
                    continue


TRANSIENT = {429, 500, 502, 503, 504}   # overloaded / rate-limited: worth waiting and trying again
BACKOFF_S = (5, 15, 30) + (30,) * 7   # 11 tries in total, then give up


def stream_generate(model: str, system: str, messages: list[dict], *, schema: dict | None = None, **kw) -> dict:
    """stream_generate with automatic waits on temporary server errors (503 "high demand", 429 rate limit).
    These network retries are separate from the single *validation* retry in structured_call()."""
    for i, wait in enumerate((0,) + BACKOFF_S):
        if wait:
            print(f"\n  [server busy ({last.status}), waiting {wait}s and trying again...]", file=sys.stderr, flush=True)
            time.sleep(wait)
        try:
            return _stream_generate_once(model, system, messages, schema=schema, **kw)
        except ApiError as e:
            if e.status not in TRANSIENT or i == len(BACKOFF_S):
                raise
            last = e
        except OSError as e:  # timeout or dropped connection: also worth another try
            if i == len(BACKOFF_S):
                raise ApiError(0, f"network error: {e}") from e
            last = ApiError("timeout", str(e))


def _stream_generate_once(model: str, system: str, messages: list[dict], *, schema: dict | None = None,
                    json_mode: bool = True, native_schema: bool = False, env: dict | None = None,
                    on_text: Callable[[str], None] | None = None, timeout: int = 180) -> dict:
    """One streamed call to Gemini's streamGenerateContent (server-sent events).
    messages: [{"role": "user"|"model", "text": "..."}]. Returns text, usage, timings and what modes were used."""
    env = env or load_env()
    key = env.get("GEMINI_API_KEY", "")
    if not key:
        raise ApiError(0, "No GEMINI_API_KEY. Put it in extension/.env (see .env.example).")
    base = env.get("GEMINI_BASE_URL", "https://generativelanguage.googleapis.com").rstrip("/")
    url = f"{base}/v1beta/models/{model}:streamGenerateContent?alt=sse"

    def attempt(use_json: bool, use_native: bool, use_system: bool):
        gen = {"temperature": 0.3}
        if use_json:
            gen["responseMimeType"] = "application/json"
            if use_native and schema:
                gen["responseJsonSchema"] = _strip(schema)
        contents = [{"role": m["role"], "parts": [{"text": m["text"]}]} for m in messages]
        body = {"contents": contents, "generationConfig": gen}
        if use_system:
            body["systemInstruction"] = {"parts": [{"text": system}]}
        else:  # models without system instructions: put the rules in the first user turn
            contents[0]["parts"][0]["text"] = system + "\n\n" + contents[0]["parts"][0]["text"]
        req = urllib.request.Request(url, data=json.dumps(body).encode(), method="POST",
                                     headers={"Content-Type": "application/json", "x-goog-api-key": key})
        t0 = time.perf_counter()
        ttft = None
        text = ""
        usage = {"input": 0, "output": 0}
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                for d in _sse_lines(resp):
                    if "error" in d:
                        raise ApiError(d["error"].get("code", 0), d["error"].get("message", "stream error"))
                    parts = (d.get("candidates") or [{}])[0].get("content", {}).get("parts", [])
                    chunk = "".join(p.get("text", "") for p in parts if not p.get("thought"))
                    if chunk:
                        if ttft is None:
                            ttft = time.perf_counter() - t0
                        text += chunk
                        if on_text:
                            on_text(chunk)
                    u = d.get("usageMetadata")
                    if u:
                        usage["input"] = u.get("promptTokenCount", usage["input"])
                        usage["output"] = (u.get("candidatesTokenCount", 0) + u.get("thoughtsTokenCount", 0)) or usage["output"]
        except urllib.error.HTTPError as e:
            try:
                msg = json.loads(e.read().decode()).get("error", {}).get("message", e.reason)
            except Exception:
                msg = str(e.reason)
            raise ApiError(e.code, msg) from None
        total = time.perf_counter() - t0
        if not usage["output"] and text:
            usage["output"] = len(text) // 4  # estimate if the stream had no usage block
        return {"text": text, "usage": usage, "ttft_s": round(ttft if ttft is not None else total, 3),
                "total_s": round(total, 3), "json_mode": use_json, "native_schema": use_json and use_native and bool(schema),
                "system_instruction": use_system}

    # Try the richest request first, then fall back if the model rejects a feature (e.g. Gemma: JSON mode).
    # What a model refused is remembered for the rest of the run, so we don't ask again on every call.
    plans = [(json_mode, native_schema, True), (json_mode, False, True), (False, False, True), (False, False, False)]
    start = _REFUSED.get(model, 0)
    seen, last = set(), None
    for idx, plan in enumerate(plans):
        if idx < start or plan in seen:
            continue
        seen.add(plan)
        try:
            r = attempt(*plan)
            if last is not None:
                _REFUSED[model] = idx
                r["fallback_reason"] = str(last)
            elif start:
                r["fallback_reason"] = _REFUSED_WHY.get(model)
            if last is not None:
                _REFUSED_WHY[model] = str(last)
            return r
        except ApiError as e:
            if e.status != 400:
                raise
            last = e
    raise last


_REFUSED: dict = {}      # model -> index of the first request plan that worked
_REFUSED_WHY: dict = {}  # model -> the API error that caused the fallback


# ---------------------------------------------------------------- validate every reply, retry once
def retry_message(errors: list[str]) -> str:
    shown = "\n".join(f"- {e}" for e in errors[:12])
    more = f"\n- ...and {len(errors) - 12} more" if len(errors) > 12 else ""
    return ("Your previous reply failed validation against the required JSON schema.\n"
            f"Validation errors:\n{shown}{more}\n\n"
            "Reply again with the complete, corrected JSON object only. Keep everything that was already correct, "
            "fix every error listed, and do not add any text outside the JSON.")


def structured_call(mode: str, source: str, *, title: str = "", model: str = DEFAULT_MODEL, native_schema: bool = False,
                    env: dict | None = None, on_text: Callable[[str, int], None] | None = None,
                    on_event: Callable[[dict], None] | None = None) -> dict:
    """Ask for JSON, validate EVERY reply (schema + grounding checks), retry once with the errors, then give up."""
    schema = load_schema(mode)
    messages = [{"role": "user", "text": build_prompt(mode, source, title)}]
    attempts = []
    for n in (1, 2):
        if on_event:
            on_event({"type": "attempt_start", "attempt": n})
        r = stream_generate(model, SYSTEM, messages, schema=schema, native_schema=native_schema, env=env,
                            on_text=(lambda c, n=n: on_text(c, n)) if on_text else None)
        obj, errors, stage = check_reply(mode, r["text"], source)
        a = {"attempt": n, "ok": not errors, "errors": errors, "failed_stage": stage,
             "parse_ok": stage != "parse", "schema_ok": stage not in ("parse", "schema"),
             "ttft_s": r["ttft_s"], "total_s": r["total_s"],
             "usage": r["usage"], "json_mode": r["json_mode"], "native_schema": r["native_schema"],
             "fallback_reason": r.get("fallback_reason")}
        attempts.append(a)
        if on_event:
            on_event({"type": "attempt_end", **a})
        if not errors:
            return _report(mode, model, attempts, obj)
        if n == 1:  # send the model its own reply plus the exact errors
            messages += [{"role": "model", "text": r["text"][:30000] or "(empty reply)"},
                         {"role": "user", "text": retry_message(errors)}]
    return _report(mode, model, attempts, None)


def _report(mode, model, attempts, obj):
    return {
        "mode": mode, "model": model, "ok": obj is not None, "data": obj, "attempts": attempts,
        "valid_first": attempts[0]["ok"], "retries": len(attempts) - 1,
        "ttft_s": attempts[0]["ttft_s"], "total_s": round(sum(a["total_s"] for a in attempts), 3),
        "usage": {"input": sum(a["usage"]["input"] for a in attempts), "output": sum(a["usage"]["output"] for a in attempts)},
    }


def cost_usd(model: str, usage: dict):
    p = PRICES.get(model)
    if p is None:
        return None
    return (usage["input"] * p["in"] + usage["output"] * p["out"]) / 1e6
