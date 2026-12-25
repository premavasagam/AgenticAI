// Streaming Gemini client (server-sent events). Mirrors python/llm.py.
// Carried over from Session 2 (Paper Skim): JSON mode, and automatic waits on 503 / 429 / network errors.

export class ApiError extends Error {
  constructor(status, message) { super(`API error ${status}: ${message}`); this.status = status; }
}

export const PRICES = { 'gemini-3.5-flash-lite': { in: 0.30, out: 2.50 } }; // USD per 1M tokens, paid tier
export const costUSD = (model, u) => (PRICES[model] ? (u.input * PRICES[model].in + u.output * PRICES[model].out) / 1e6 : null);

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
      if (data && data !== '[DONE]') { try { yield JSON.parse(data); } catch { /* partial line */ } }
    }
  }
}

const TRANSIENT = new Set([429, 500, 502, 503, 504]);
const WAITS = [5, 15, 30, 30];

// One LLM call with the FULL history. Network retries here are not agent steps.
export async function streamGenerate(model, system, messages, opts = {}) {
  for (let i = 0; ; i++) {
    try { return await streamOnce(model, system, messages, opts); }
    catch (e) {
      const network = e instanceof TypeError; // fetch() failed: offline or connection dropped
      if ((!network && !TRANSIENT.has(e.status)) || i >= WAITS.length) throw e;
      opts.onBusy?.(network ? `network error: ${e.message}` : e.message, WAITS[i]);
      await new Promise((r) => setTimeout(r, WAITS[i] * 1000));
    }
  }
}

const plan = {}; // model -> index of the request plan that works (e.g. Gemma rejects JSON mode)

async function streamOnce(model, system, messages, { env, onText } = {}) {
  const key = env?.GEMINI_API_KEY;
  if (!key) throw new ApiError(0, 'No GEMINI_API_KEY. Put it in extension/.env (copy .env.example) or paste it below.');
  const base = (env.GEMINI_BASE_URL || 'https://generativelanguage.googleapis.com').replace(/\/+$/, '');

  async function attempt(useJson, useSystem) {
    const generationConfig = { temperature: 0.2 };
    if (useJson) generationConfig.responseMimeType = 'application/json';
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
        onText?.(chunk);
      }
      const u = d.usageMetadata;
      if (u) { usage.input = u.promptTokenCount || usage.input; usage.output = ((u.candidatesTokenCount || 0) + (u.thoughtsTokenCount || 0)) || usage.output; }
    }
    if (!usage.output && text) usage.output = Math.ceil(text.length / 4);
    const total = performance.now() - t0;
    return { text, usage, ttftS: +((ttft ?? total) / 1000).toFixed(3), totalS: +(total / 1000).toFixed(3), jsonMode: useJson };
  }

  const plans = [[true, true], [false, true], [false, false]];
  let last = null;
  for (let i = plan[model] || 0; i < plans.length; i++) {
    try { const r = await attempt(...plans[i]); plan[model] = i; return r; }
    catch (e) { if (e.status !== 400) throw e; last = e; }
  }
  throw last;
}
