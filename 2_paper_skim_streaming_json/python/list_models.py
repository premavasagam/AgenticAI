"""List the models your Gemini key can use (like the session demo), so you can pick two for the benchmark."""
import json
import sys
import urllib.request
from pathlib import Path

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).parent))
import core  # noqa: E402

env = core.load_env()
if not env.get("GEMINI_API_KEY"):
    sys.exit("No GEMINI_API_KEY found. Put it in extension/.env")
base = env.get("GEMINI_BASE_URL", "https://generativelanguage.googleapis.com").rstrip("/")
req = urllib.request.Request(f"{base}/v1beta/models?pageSize=200", headers={"x-goog-api-key": env["GEMINI_API_KEY"]})
data = json.loads(urllib.request.urlopen(req, timeout=30).read())
rows = [m for m in data.get("models", []) if "generateContent" in m.get("supportedGenerationMethods", [])]
for m in sorted(rows, key=lambda m: m["name"]):
    name = m["name"].split("/", 1)[-1]
    tag = "  <- default" if name == core.DEFAULT_MODEL else "  <- weaker model" if name == core.WEAK_MODEL else ""
    stream = "stream" if "streamGenerateContent" in m.get("supportedGenerationMethods", []) else "      "
    print(f"{name:40} {stream}  in {m.get('inputTokenLimit', '?'):>8} / out {m.get('outputTokenLimit', '?'):>6}{tag}")
