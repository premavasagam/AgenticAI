"""Ping every text model your key can use once (no retries) and show which ones answer right now."""
import json, sys, time, urllib.request
from pathlib import Path
sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).parent))
import core  # noqa: E402

env = core.load_env()
base = env.get("GEMINI_BASE_URL", "https://generativelanguage.googleapis.com").rstrip("/")
req = urllib.request.Request(f"{base}/v1beta/models?pageSize=200", headers={"x-goog-api-key": env["GEMINI_API_KEY"]})
models = [m["name"].split("/", 1)[-1] for m in json.loads(urllib.request.urlopen(req, timeout=30).read()).get("models", [])
          if "generateContent" in m.get("supportedGenerationMethods", [])]
skip = ("tts", "image", "embedding", "live", "audio", "robotics", "computer-use", "veo", "imagen")
for name in sorted(m for m in models if not any(s in m for s in skip)):
    t0 = time.perf_counter()
    try:
        r = core._stream_generate_once(name, "Reply with one word.", [{"role": "user", "text": "Say OK"}],
                                       json_mode=False, env=env, timeout=30)
        print(f"  OK     {name:40} {time.perf_counter() - t0:5.1f}s")
    except Exception as e:
        print(f"  --     {name:40} {str(e)[:60]}")