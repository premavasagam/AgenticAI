import { structuredCall, MODES, MODELS, costUSD } from './lib/skim.js';
import { loadEnv } from './lib/env.js';
const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...kids) => { const n = Object.assign(document.createElement(tag), props); for (const k of kids) if (k != null) n.append(k); return n; };

let job, t0, timer, liveText = '', renderQueued = false, final = null;

// ---------- reading partial JSON while it streams ----------
function partialString(text, key) {
  const m = text.match(new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`));
  if (!m) return undefined;
  try { return JSON.parse('"' + m[1] + '"'); } catch { return undefined; }
}
function partialNumber(text, key) {
  const m = text.match(new RegExp(`"${key}"\\s*:\\s*(-?[0-9.]+)\\s*[,}\\n]`));
  return m ? Number(m[1]) : undefined;
}
// Every complete {...} inside the array that follows "key": [
function partialObjects(text, key) {
  const k = text.indexOf(`"${key}"`);
  if (k < 0) return [];
  let i = text.indexOf('[', k);
  if (i < 0) return [];
  const out = [];
  let depth = 0, start = -1, inStr = false, esc = false;
  for (i++; i < text.length; i++) {
    const c = text[i];
    if (inStr) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false; continue; }
    if (c === '"') inStr = true;
    else if (c === '{') { if (depth++ === 0) start = i; }
    else if (c === '}') { if (--depth === 0 && start >= 0) { try { out.push(JSON.parse(text.slice(start, i + 1))); } catch {} start = -1; } }
    else if (c === ']' && depth === 0) break;
  }
  return out;
}
function partialStrings(text, key) {
  const m = text.match(new RegExp(`"${key}"\\s*:\\s*(\\[[^\\]]*\\])`));
  if (!m) return undefined;
  try { return JSON.parse(m[1]); } catch { return undefined; }
}
function partialObject(text, mode) {
  if (mode === 'paper') return { title: partialString(text, 'title'), tldr: partialString(text, 'tldr'), problem: partialString(text, 'problem'), method: partialString(text, 'method'), key_results: partialObjects(text, 'key_results'), limitations: partialStrings(text, 'limitations'), difficulty: partialString(text, 'difficulty'), read_time_min: partialNumber(text, 'read_time_min'), tags: partialStrings(text, 'tags') };
  if (mode === 'glossary') return { topic: partialString(text, 'topic'), terms: partialObjects(text, 'terms') };
  return { topic: partialString(text, 'topic'), questions: partialObjects(text, 'questions') };
}

// ---------- rendering (works for partial and final objects) ----------
// Only items that are new since the last render get the fade-in, so text doesn't flicker while streaming.
const seen = new Set();
const F = (key) => { if (seen.has(key)) return ''; seen.add(key); return ' fade'; };
function render(o, done) {
  const box = $('tab-result');
  const kids = [];
  if (job.mode === 'paper') {
    kids.push(el('h2', { textContent: o.title || '…' }));
    const meta = [o.difficulty && `difficulty: ${o.difficulty}`, o.read_time_min && `${o.read_time_min} min read`].filter(Boolean).join(' · ');
    if (meta) kids.push(el('div', { className: 'small muted', textContent: meta }));
    if (o.tldr) kids.push(el('h3', { textContent: 'TL;DR' }), el('div', { className: F('tldr'), textContent: o.tldr }));
    if (o.problem) kids.push(el('h3', { textContent: 'Problem' }), el('div', { className: F('problem'), textContent: o.problem }));
    if (o.method) kids.push(el('h3', { textContent: 'Method' }), el('div', { className: F('method'), textContent: o.method }));
    if (o.key_results?.length) kids.push(el('h3', { textContent: 'Key results' }), ...o.key_results.map((r, i) => el('div', { className: 'res' + F('kr' + i) },
      el('span', { textContent: r.claim }), r.value != null ? el('span', { className: 'v', textContent: `${r.value}${r.metric ? ' ' + r.metric : ''}` }) : null,
      r.evidence_quote ? el('blockquote', { textContent: '“' + r.evidence_quote + '”' }) : null)));
    if (o.limitations?.length) kids.push(el('h3', { textContent: 'Limitations' }), el('ul', {}, ...o.limitations.map((l) => el('li', { textContent: l }))));
    if (o.tags?.length) kids.push(el('h3', { textContent: 'Tags' }), el('div', {}, ...o.tags.map((t) => el('span', { className: 'pill tag', textContent: t }))));
  } else if (job.mode === 'glossary') {
    kids.push(el('h2', { textContent: o.topic || 'Glossary' }), el('div', { className: 'small muted', textContent: `${o.terms?.length || 0} terms` }));
    (o.terms || []).forEach((t, i) => kids.push(el('div', { className: 'term' + F('t' + i) }, el('b', { textContent: t.term }), el('span', { className: 'pill', style: 'margin-left:8px', textContent: t.category || '' }), el('div', { textContent: t.definition }), t.quote ? el('blockquote', { textContent: '“' + t.quote + '”' }) : null)));
  } else {
    kids.push(el('h2', { textContent: o.topic || 'Quiz' }), el('div', { className: 'small muted', textContent: done ? 'Click an answer to check it.' : `${o.questions?.length || 0} of 5 questions` }));
    (o.questions || []).forEach((q, qi) => {
      const expl = el('div', { className: 'expl hidden' }, el('div', { textContent: q.explanation }), el('blockquote', { textContent: '“' + q.quote + '”' }));
      const opts = (q.options || []).map((op, i) => {
        const b = el('button', { className: 'opt', textContent: `${'ABCD'[i]}. ${op}`, disabled: !done });
        b.addEventListener('click', () => { opts.forEach((x, j) => { x.disabled = true; if (j === q.answer_index) x.classList.add('right'); else if (x === b) x.classList.add('wrong'); }); expl.classList.remove('hidden'); });
        return b;
      });
      kids.push(el('div', { className: 'q' + F('q' + qi) }, el('div', { className: 'qt', textContent: `${qi + 1}. ${q.question}` }), ...opts, expl));
    });
  }
  box.replaceChildren(...kids);
  if (o.title || o.topic) $('title').textContent = o.title || o.topic;
}

// ---------- live updates ----------
function onText(chunk, full, attempt) {
  const pre = $('raw');
  const cur = pre.querySelector('.cursor');
  const atBottom = pre.scrollHeight - pre.scrollTop - pre.clientHeight < 60;
  pre.insertBefore(document.createTextNode(chunk), cur);
  if (atBottom) pre.scrollTop = pre.scrollHeight;
  liveText = full;
  $('sTok').textContent = '≈' + Math.round(full.length / 4).toLocaleString();
  if ($('sTtft').textContent === '–') $('sTtft').textContent = ((performance.now() - t0) / 1000).toFixed(2) + 's';
  if (!renderQueued) { renderQueued = true; setTimeout(() => { renderQueued = false; if (!final) render(partialObject(liveText, job.mode), false); }, 120); }
}

const logEntries = [];
function onEvent(ev) {
  if (ev.type === 'attempt_start') {
    $('sAttempt').textContent = `${ev.attempt} of max 2`;
    if (ev.attempt > 1) {
      seen.clear();
      const pre = $('raw');
      pre.insertBefore(el('span', { className: 'sep', textContent: '\n\n──── attempt 2: corrected reply after sending the validation errors ────\n\n' }), pre.querySelector('.cursor'));
    }
    return;
  }
  const how = ev.nativeSchema ? 'native schema' : ev.jsonMode ? 'JSON mode' : 'prompt only';
  $('reqMode').textContent = how + (ev.fallbackReason ? ' (fallback)' : '');
  logEntries.push(el('div', { className: 'a' },
    el('div', {}, el('b', { className: ev.ok ? 'ok' : 'err', textContent: ev.ok ? `✓ Attempt ${ev.attempt}: valid` : `✗ Attempt ${ev.attempt}: failed at the ${ev.failedStage} check (${ev.errors.length} errors)` })),
    el('div', { className: 'small muted', textContent: `first token ${ev.ttftS.toFixed(2)}s · total ${ev.totalS.toFixed(2)}s · ${ev.usage.input.toLocaleString()} in / ${ev.usage.output.toLocaleString()} out tokens · ${how}` }),
    ev.fallbackReason ? el('div', { className: 'small warn', textContent: 'Model refused a request option, fell back: ' + ev.fallbackReason }) : null,
    ev.errors.length ? el('ul', {}, ...ev.errors.slice(0, 12).map((e) => el('li', { textContent: e }))) : null));
  $('tab-log').replaceChildren(...logEntries);
  if (!ev.ok && ev.attempt === 1) banner('warn', `✗ Reply 1 failed validation at the ${ev.failedStage} check. Retrying once and sending these ${ev.errors.length} errors back to the model…`, ev.errors);
}

function banner(cls, msg, errors = []) {
  const b = $('banner');
  b.className = 'banner ' + cls;
  b.replaceChildren(el('b', { textContent: msg }), errors.length ? el('ul', {}, ...errors.slice(0, 8).map((e) => el('li', { textContent: e }))) : '');
}

function stopLive() {
  clearInterval(timer);
  $('raw').querySelector('.cursor')?.remove();
  $('streamBox').classList.add('idle');
}

async function run() {
  const env = await loadEnv();
  const modelLabel = MODELS.find((m) => m.id === job.model)?.label || job.model;
  $('sub').textContent = `${MODES[job.mode].label} · ${job.kind === 'selection' ? 'your selection on ' : ''}${new URL(job.url).hostname} · ${job.text.length.toLocaleString()} chars`;
  $('title').textContent = job.title;
  $('sModel').textContent = job.model;
  $('sModel').title = modelLabel;
  t0 = performance.now();
  timer = setInterval(() => ($('sTime').textContent = ((performance.now() - t0) / 1000).toFixed(1) + 's'), 100);
  try {
    const r = await structuredCall({ mode: job.mode, source: job.text, title: job.title, model: job.model, nativeSchema: job.native, env, onText, onEvent });
    stopLive();
    $('sTime').textContent = r.totalS.toFixed(1) + 's';
    $('sTok').textContent = r.usage.output.toLocaleString();
    const cost = costUSD(job.model, r.usage);
    $('sCost').textContent = cost == null ? 'free model' : `$${cost.toFixed(5)}`;
    if (r.ok) {
      final = r.data;
      render(r.data, true);
      $('json').textContent = JSON.stringify(r.data, null, 2);
      banner(r.validFirst ? 'ok' : 'warn', r.validFirst
        ? `✓ Valid against ${MODES[job.mode].file} and grounded in the source, on the first try (${r.totalS.toFixed(1)}s).`
        : `✓ Valid after one retry. The model fixed the errors listed in the Validation log (${r.totalS.toFixed(1)}s total).`);
      $('actions').classList.remove('hidden');
    } else {
      banner('bad', '✗ Gave up: the reply still failed validation after one retry, so nothing is shown as the result.', r.attempts[1].errors);
      $('tab-result').replaceChildren(el('div', { className: 'muted', textContent: 'No valid result. See the Validation log for both attempts.' }));
      $('actions').classList.remove('hidden');
      $('copy').disabled = $('download').disabled = true;
    }
    document.title = (r.ok ? '✓ ' : '✗ ') + (final?.title || final?.topic || job.title) + ' · Paper Skim';
  } catch (e) {
    stopLive();
    banner('bad', '✗ ' + e.message);
  }
}

document.querySelectorAll('.tabs button').forEach((b) => b.addEventListener('click', () => {
  document.querySelectorAll('.tabs button').forEach((x) => x.classList.toggle('on', x === b));
  ['result', 'json', 'log'].forEach((t) => $('tab-' + t).classList.toggle('hidden', t !== b.dataset.tab));
}));
$('copy').addEventListener('click', () => navigator.clipboard.writeText(JSON.stringify(final, null, 2)));
$('download').addEventListener('click', () => {
  const a = el('a', { href: URL.createObjectURL(new Blob([JSON.stringify(final, null, 2)], { type: 'application/json' })), download: `${job.mode}.${job.model}.json` });
  a.click();
});
$('other').addEventListener('click', async () => {
  const other = MODELS.find((m) => m.id !== job.model).id;
  const id = Date.now().toString(36);
  await chrome.storage.session.set({ ['job:' + id]: { ...job, model: other } });
  location.hash = id;
  location.reload();
});

(async () => {
  const id = location.hash.slice(1);
  job = (await chrome.storage.session.get('job:' + id))['job:' + id];
  if (!job) { $('title').textContent = 'This skim has expired. Run it again from the popup.'; stopLive(); return; }
  run();
})();
