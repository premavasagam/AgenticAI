"""Gemini client for Paper Scout: reads the key from extension/.env and streams replies.

Carried over from Session 2 (Paper Skim): server-sent-event streaming, JSON mode, and automatic
waits on temporary server errors (503 "high demand", 429 rate limit, timeouts).
Standard library only, so there is nothing to pip install.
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

ROOT = Path(__file__).resolve().parent.parent
EXT = ROOT / "extension"
DEFAULT_MODEL = "gemini-3.5-flash-lite"

# Paid-tier list prices in USD per 1M tokens (everything here runs on the free tier, so the real cost is $0).
PRICES = {"gemini-3.5-flash-lite": {"in": 0.30, "out": 2.50}}


def load_env() -> dict:
    """KEY=VALUE lines from extension/.env (the one key file, never committed), then ./.env, then the environment."""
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
            if e.status not in TRANSIENT or i == len(BACKOFF_S):
                raise
            last = e
        except OSError as e:  # timeout or dropped connection
            if i == len(BACKOFF_S):
                raise ApiError(0, f"network error: {e}") from e
            last = ApiError("timeout", str(e))


_PLAN: dict = {}  # model -> index of the request plan that works (e.g. Gemma rejects JSON mode)


def _stream_once(model, system, messages, *, env, on_text, timeout) -> dict:
    key = env.get("GEMINI_API_KEY", "")
    if not key:
        raise ApiError(0, "No GEMINI_API_KEY. Put it in extension/.env (copy extension/.env.example).")
    base = env.get("GEMINI_BASE_URL", "https://generativelanguage.googleapis.com").rstrip("/")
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

    plans = [(True, True), (False, True), (False, False)]
    last = None
    for idx in range(_PLAN.get(model, 0), len(plans)):
        try:
            r = attempt(*plans[idx])
            _PLAN[model] = idx
            return r
        except ApiError as e:
            if e.status != 400:
                raise
            last = e
    raise last
