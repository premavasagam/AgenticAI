"""Gemini client for Paper Scout: reads the key from extension/.env and streams replies.

Same building blocks as the class code (10_full_agent.py):
    from dotenv import load_dotenv      -> load_dotenv(extension/.env), os.getenv("GEMINI_API_KEY")
    from google import genai            -> client.models.generate_content_stream(...)
    pip install google-genai python-dotenv

Added on top (carried over from Paper Skim): streaming, JSON mode, and automatic waits on temporary
server errors (503 "high demand", 429 rate limit, timeouts). If google-genai is not installed, the
same request goes to the Gemini REST API with the standard library, so the CLI still runs.
"""
from __future__ import annotations

import json
import os
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Callable, Iterator

sys.dont_write_bytecode = True

try:  # class code: pip install python-dotenv
    from dotenv import load_dotenv
except ImportError:
    load_dotenv = None
try:  # class code: pip install google-genai
    from google import genai
    from google.genai import errors as genai_errors
    from google.genai import types as genai_types
except ImportError:
    genai = None

ROOT = Path(__file__).resolve().parent.parent
EXT = ROOT / "extension"
DEFAULT_MODEL = "gemini-3.5-flash-lite"

# Paid-tier list prices in USD per 1M tokens (everything here runs on the free tier, so the real cost is $0).
PRICES = {"gemini-3.5-flash-lite": {"in": 0.30, "out": 2.50}}


def load_env() -> dict:
    """GEMINI_API_KEY from extension/.env (the one key file, never committed), like the class code:
    load_dotenv() then os.getenv(). Falls back to reading the file directly if python-dotenv is missing."""
    if load_dotenv is not None:
        for path in (EXT / ".env", ROOT / ".env"):
            if path.exists():
                load_dotenv(path)
        return {k: os.getenv(k) for k in ("GEMINI_API_KEY", "GEMINI_BASE_URL") if os.getenv(k)}
    env: dict = {}
    for path in (EXT / ".env", ROOT / ".env"):
        if path.exists():
            for line in path.read_text(encoding="utf-8-sig").splitlines():
                line = line.strip()
                if line and not line.startswith("#") and "=" in line:
                    k, v = line.split("=", 1)
                    env.setdefault(k.strip(), v.strip().strip('"').strip("'"))
    for k in ("GEMINI_API_KEY", "GEMINI_BASE_URL"):
        if os.environ.get(k):
            env[k] = os.environ[k]
    return env


class ApiError(Exception):
    def __init__(self, status, message: str):
        super().__init__(f"API error {status}: {message}")
        self.status = status


def cost_usd(model: str, usage: dict):
    p = PRICES.get(model)
    return None if p is None else (usage["input"] * p["in"] + usage["output"] * p["out"]) / 1e6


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


TRANSIENT = {429, 500, 502, 503, 504}   # overloaded or rate limited: worth waiting and trying again
BACKOFF_S = (5, 15, 30, 30)             # waits before the 2nd..5th try


def stream_generate(model: str, system: str, messages: list[dict], *, env: dict | None = None,
                    on_text: Callable[[str], None] | None = None,
                    on_busy: Callable[[str, int], None] | None = None, timeout: int = 120) -> dict:
    """One LLM call (streamed). messages: [{"role": "user"|"model", "text": ...}], the FULL history.
    Waits and retries on 503/429/timeouts; these network retries are not agent steps."""
    last = None
    for i, wait in enumerate((0,) + BACKOFF_S):
        if wait:
            if on_busy:
                on_busy(str(last), wait)
            time.sleep(wait)
        try:
            return _stream_once(model, system, messages, env=env or load_env(), on_text=on_text, timeout=timeout)
        except ApiError as e:
            if (e.status not in TRANSIENT and e.status not in ("timeout", "network")) or i == len(BACKOFF_S):
                raise
            last = e
        except OSError as e:  # timeout or dropped connection
            if i == len(BACKOFF_S):
                raise ApiError(0, f"network error: {e}") from e
            last = ApiError("timeout", str(e))


_PLAN: dict = {}  # model -> index of the request plan that works (e.g. Gemma rejects JSON mode)


_CLIENTS: dict = {}


def _sdk_stream(model, system, messages, *, key, base, use_json, use_system, on_text) -> dict:
    """The class-code way: google-genai's client.models.generate_content_stream()."""
    client = _CLIENTS.get((key, base))
    if client is None:
        opts = genai_types.HttpOptions(base_url=base) if base else None
        client = _CLIENTS[(key, base)] = genai.Client(api_key=key, http_options=opts)
    contents = [genai_types.Content(role=m["role"], parts=[genai_types.Part(text=m["text"])]) for m in messages]
    if not use_system:
        contents[0] = genai_types.Content(role="user", parts=[genai_types.Part(text=system + "\n\n" + messages[0]["text"])])
    config = genai_types.GenerateContentConfig(temperature=0.2, system_instruction=system if use_system else None,
                                               response_mime_type="application/json" if use_json else None)
    t0, ttft, text, usage = time.perf_counter(), None, "", {"input": 0, "output": 0}
    try:
        for chunk in client.models.generate_content_stream(model=model, contents=contents, config=config):
            parts = (chunk.candidates[0].content.parts if chunk.candidates and chunk.candidates[0].content else None) or []
            piece = "".join(p.text or "" for p in parts if not getattr(p, "thought", False))
            if piece:
                ttft = ttft if ttft is not None else time.perf_counter() - t0
                text += piece
                if on_text:
                    on_text(piece)
            u = chunk.usage_metadata
            if u:
                usage["input"] = u.prompt_token_count or usage["input"]
                usage["output"] = ((u.candidates_token_count or 0) + (u.thoughts_token_count or 0)) or usage["output"]
    except genai_errors.APIError as e:
        raise ApiError(e.code or 0, e.message or str(e)) from None
    except Exception as e:  # httpx network errors and timeouts
        if type(e).__module__.startswith(("httpx", "httpcore")):
            raise ApiError("network", f"{type(e).__name__}: {e}") from None
        raise
    total = time.perf_counter() - t0
    if not usage["output"] and text:
        usage["output"] = len(text) // 4
    return {"text": text, "usage": usage, "ttft_s": round(ttft if ttft is not None else total, 3),
            "total_s": round(total, 3), "json_mode": use_json, "client": "google-genai"}


def _stream_once(model, system, messages, *, env, on_text, timeout) -> dict:
    key = env.get("GEMINI_API_KEY", "")
    if not key:
        raise ApiError(0, "No GEMINI_API_KEY. Put it in extension/.env (copy extension/.env.example).")
    custom_base = env.get("GEMINI_BASE_URL", "")
    base = (custom_base or "https://generativelanguage.googleapis.com").rstrip("/")
    url = f"{base}/v1beta/models/{model}:streamGenerateContent?alt=sse"

    def attempt(use_json: bool, use_system: bool) -> dict:
        gen = {"temperature": 0.2}
        if use_json:
            gen["responseMimeType"] = "application/json"
        contents = [{"role": m["role"], "parts": [{"text": m["text"]}]} for m in messages]
        body = {"contents": contents, "generationConfig": gen}
        if use_system:
            body["systemInstruction"] = {"parts": [{"text": system}]}
        else:
            contents[0]["parts"][0]["text"] = system + "\n\n" + contents[0]["parts"][0]["text"]
        req = urllib.request.Request(url, data=json.dumps(body).encode(), method="POST",
                                     headers={"Content-Type": "application/json", "x-goog-api-key": key})
        t0, ttft, text, usage = time.perf_counter(), None, "", {"input": 0, "output": 0}
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                for d in _sse_lines(resp):
                    if "error" in d:
                        raise ApiError(d["error"].get("code", 0), d["error"].get("message", "stream error"))
                    parts = (d.get("candidates") or [{}])[0].get("content", {}).get("parts", [])
                    chunk = "".join(p.get("text", "") for p in parts if not p.get("thought"))
                    if chunk:
                        ttft = ttft if ttft is not None else time.perf_counter() - t0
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
            usage["output"] = len(text) // 4
        return {"text": text, "usage": usage, "ttft_s": round(ttft if ttft is not None else total, 3),
                "total_s": round(total, 3), "json_mode": use_json}

    def run(use_json: bool, use_system: bool) -> dict:
        if genai is not None:
            return _sdk_stream(model, system, messages, key=key, base=custom_base.rstrip("/"), use_json=use_json,
                               use_system=use_system, on_text=on_text)
        return attempt(use_json, use_system)

    plans = [(True, True), (False, True), (False, False)]
    last = None
    for idx in range(_PLAN.get(model, 0), len(plans)):
        try:
            r = run(*plans[idx])
            _PLAN[model] = idx
            return r
        except ApiError as e:
            if e.status != 400:
                raise
            last = e
    raise last
