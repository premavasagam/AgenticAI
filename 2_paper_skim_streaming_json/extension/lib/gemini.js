// Streaming client for the Gemini API (server-sent events). Mirrors stream_generate() in python/core.py.

export class ApiError extends Error {
  constructor(status, message) { super(`API error ${status}: ${message}`); this.status = status; }
}

const NATIVE_DROP = new Set(['additionalProperties', 'minLength', 'maxLength', '$schema', 'title', 'description']);
function strip(schema) {
  if (Array.isArray(schema)) return schema.map(strip);
  if (!schema || typeof schema !== 'object') return schema;
  return Object.fromEntries(Object.entries(schema).filter(([k]) => !NATIVE_DROP.has(k))
    .map(([k, v]) => [k, k === 'properties' ? Object.fromEntries(Object.entries(v).map(([pk, pv]) => [pk, strip(pv)])) : strip(v)]));
}

async function* sse(res) {
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let m;
    while ((m = /\r?\n\r?\n/.exec(buf))) {
      const block = buf.slice(0, m.index);
      buf = buf.slice(m.index + m[0].length);
      const data = block.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join('');
      if (data && data !== '[DONE]') { try { yield JSON.parse(data); } catch { /* partial */ } }
    }
  }
}

const refused = {}; // model -> index of the first request plan that worked (remembered for this page)
const refusedWhy = {};

// Waits and tries again on temporary server errors (503 "high demand", 429 rate limit).
// These network retries are separate from the single validation retry in skim.js.
const TRANSIENT = new Set([429, 500, 502, 503, 504]);
export async function streamGenerate(model, system, messages, opts = {}) {
  const waits = [5, 15, 30];
  for (let i = 0; ; i++) {
    try { return await streamGenerateOnce(model, system, messages, opts); }
    catch (e) {
      if (!TRANSIENT.has(e.status) || i >= waits.length) throw e;
      await new Promise((r) => setTimeout(r, waits[i] * 1000));
    }
  }
}

async function streamGenerateOnce(model, system, messages, { schema, jsonMode = true, nativeSchema = false, env, onText } = {}) {
  const key = env?.GEMINI_API_KEY;
  if (!key) throw new ApiError(0, 'No GEMINI_API_KEY. Put it in extension/.env (see .env.example) or paste it in the popup.');
  const base = (env.GEMINI_BASE_URL || 'https://generativelanguage.googleapis.com').replace(/\/+$/, '');

  async function attempt(useJson, useNative, useSystem) {
    const generationConfig = { temperature: 0.3 };
    if (useJson) {
      generationConfig.responseMimeType = 'application/json';
      if (useNative && schema) generationConfig.responseJsonSchema = strip(schema);
    }
    const contents = messages.map((m) => ({ role: m.role, parts: [{ text: m.text }] }));
    const body = { contents, generationConfig };
    if (useSystem) body.systemInstruction = { parts: [{ text: system }] };
    else contents[0].parts[0].text = system + '\n\n' + contents[0].parts[0].text;
    const t0 = performance.now();
    const res = await fetch(`${base}/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key }, body: JSON.stringify(body)
    });
    if (!res.ok) {
      const d = await res.json().catch(() => ({}));
      throw new ApiError(res.status, (Array.isArray(d) ? d[0] : d)?.error?.message || res.statusText);
    }
    let text = '', ttft = null;
    const usage = { input: 0, output: 0 };
    for await (const d of sse(res)) {
      if (d.error) throw new ApiError(d.error.code || 0, d.error.message);
      const parts = d.candidates?.[0]?.content?.parts || [];
      const chunk = parts.filter((p) => !p.thought).map((p) => p.text || '').join('');
      if (chunk) {
        if (ttft === null) ttft = performance.now() - t0;
        text += chunk;
        onText?.(chunk, text);
      }
      const u = d.usageMetadata;
      if (u) { usage.input = u.promptTokenCount || usage.input; usage.output = ((u.candidatesTokenCount || 0) + (u.thoughtsTokenCount || 0)) || usage.output; }
    }
    if (!usage.output && text) usage.output = Math.ceil(text.length / 4);
    const total = performance.now() - t0;
    return { text, usage, ttftS: +((ttft ?? total) / 1000).toFixed(3), totalS: +(total / 1000).toFixed(3), jsonMode: useJson, nativeSchema: useJson && useNative && !!schema, systemInstruction: useSystem };
  }

  // Richest request first; fall back if the model rejects a feature (e.g. Gemma: "Json mode is not enabled").
  const plans = [[jsonMode, nativeSchema, true], [jsonMode, false, true], [false, false, true], [false, false, false]];
  const start = refused[model] || 0;
  const seen = new Set();
  let last = null;
  for (let i = start; i < plans.length; i++) {
    const k = plans[i].join();
    if (seen.has(k)) continue;
    seen.add(k);
    try {
      const r = await attempt(...plans[i]);
      if (last) { refused[model] = i; refusedWhy[model] = last.message; r.fallbackReason = last.message; }
      else if (start) r.fallbackReason = refusedWhy[model];
      return r;
    } catch (e) {
      if (e.status !== 400) throw e;
      last = e;
    }
  }
  throw last;
}
