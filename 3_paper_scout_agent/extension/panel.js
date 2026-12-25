// Paper Scout panel: runs the agent loop and shows every step (LLM reply, reasoning, tool call, tool result).
import { loadEnv } from './lib/env.js';
import { streamGenerate } from './lib/gemini.js';
import { makeTools } from './lib/tools.js';
import { runAgent, buildSystemPrompt, runToMarkdown, MAX_STEPS } from './lib/agent.js';

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const linkify = (s) => esc(s).replace(/\b(\d{4}\.\d{4,5})(v\d+)?\b/g, '<a href="https://arxiv.org/abs/$1" target="_blank">$1$2</a>');
const pretty = (v) => JSON.stringify(v, null, 2);
const getText = async (path) => (await fetch(chrome.runtime.getURL(path))).text();

let env = {}, specs = [], system = '', lastRun = null, stopRequested = false, running = false;
const fns = makeTools();

// ---------------------------------------------------------------- setup
async function init() {
  specs = JSON.parse(await getText('agent/tools.json')).tools;
  system = buildSystemPrompt(await getText('agent/system_prompt.txt'), specs, MAX_STEPS);
  const examples = JSON.parse(await getText('agent/examples.json')).examples;

  const paper = new URLSearchParams(location.search).get('paper');
  if (paper) examples.unshift({ label: 'About the paper you were reading', query: `Get the details of arXiv paper ${paper}, tell me exactly how many days ago it was published, then find 3 related papers and save all four to a reading list called 'Related to ${paper}'.` });
  $('examples').replaceChildren(...examples.map((e) => {
    const b = document.createElement('button');
    b.className = 'chip';
    b.innerHTML = `<b>${esc(e.label)}</b><br>${esc(e.query)}`;
    b.onclick = () => { $('query').value = e.query; if (!running) run(); };
    return b;
  }));
  $('toolList').innerHTML = specs.map((t) => `<div class="tool"><code>${esc(t.name)}</code>
    <span class="args">(${Object.entries(t.parameters.properties).map(([k, v]) => esc(k + ((t.parameters.required || []).includes(k) ? '' : '?') + ': ' + (v.enum ? v.enum.join('|') : v.type))).join(', ')})</span>
    <p>${esc(t.description.split('. ')[0].replace(/\.$/, ''))}.</p></div>`).join('');

  const { model } = await chrome.storage.local.get('model');
  if (model) $('model').value = model;
  $('model').onchange = () => chrome.storage.local.set({ model: $('model').value });
  await refreshKey();
  await renderLists();
  chrome.storage.onChanged.addListener((changes, area) => { if (area === 'local' && changes.readingLists) renderLists(true); });
}

async function refreshKey() {
  env = await loadEnv();
  const ok = !!env.GEMINI_API_KEY;
  $('keyStatus').innerHTML = ok ? `<span class="ok">✓ API key found (${esc(env.source)})</span>` : '<span class="err">✗ No API key: add extension/.env or paste one below</span>';
  $('keyBox').classList.toggle('hidden', ok);
}
$('saveKey').onclick = async () => {
  const k = $('keyInput').value.trim();
  if (k) { await chrome.storage.local.set({ apiKey: k }); $('keyInput').value = ''; await refreshKey(); }
};

// ---------------------------------------------------------------- reading lists (written by the save_reading_list tool)
async function renderLists(flash = false) {
  const lists = (await chrome.storage.local.get('readingLists')).readingLists || {};
  const names = Object.keys(lists);
  if (!names.length) { $('lists').innerHTML = '<div class="muted small">Nothing saved yet.</div>'; return; }
  $('lists').innerHTML = names.map((n, i) => `<div class="list${flash ? ' flash' : ''}"><div class="row"><b>${esc(n)}</b>
    <span class="muted small">${lists[n].length} paper${lists[n].length === 1 ? '' : 's'}</span><span class="spacer"></span>
    <button data-dl="${i}">.md</button><button data-del="${i}">Delete</button></div>
    <ul>${lists[n].map((p) => `<li><a href="https://arxiv.org/abs/${esc(p.arxiv_id)}" target="_blank">${esc(p.title)}</a> <span class="muted">(${esc(p.arxiv_id)})</span>${p.note ? `<br><span class="muted small">${esc(p.note)}</span>` : ''}</li>`).join('')}</ul></div>`).join('');
  $('lists').querySelectorAll('[data-dl]').forEach((b) => (b.onclick = () => {
    const n = names[b.dataset.dl];
    download(`reading_list_${slug(n)}.md`, `# Reading list: ${n}\n\n` + lists[n].map((p) => `- [${p.title}](https://arxiv.org/abs/${p.arxiv_id}) (${p.arxiv_id})${p.note ? ' - ' + p.note : ''}`).join('\n') + '\n');
  }));
  $('lists').querySelectorAll('[data-del]').forEach((b) => (b.onclick = async () => {
    delete lists[names[b.dataset.del]];
    await chrome.storage.local.set({ readingLists: lists });
  }));
}

// ---------------------------------------------------------------- one run of the agent
const cards = {};
let t0 = 0, timer = null, calls = 0, toolCalls = 0, tokIn = 0, tokOut = 0, currentStep = 0;

function stat(id, v) { $(id).textContent = v; }
function banner(cls, html) { const b = $('status'); b.className = `banner ${cls}`; b.innerHTML = html; }

function stepCard(n, historyLength) {
  const el = document.createElement('div');
  el.className = 'step';
  el.innerHTML = `<div class="stephead"><span class="n">Step ${n}</span><span class="what">LLM call</span>
    <span class="muted small">sent the system prompt + ${historyLength} message${historyLength === 1 ? '' : 's'} of history</span>
    <span class="spacer"></span><span class="muted small timing"></span></div>
    <pre class="raw live"></pre><div class="body"></div>`;
  $('timeline').append(el);
  el.scrollIntoView({ behavior: 'smooth', block: 'end' });
  return (cards[n] = { el, raw: el.querySelector('.raw'), body: el.querySelector('.body'), what: el.querySelector('.what'), timing: el.querySelector('.timing') });
}

function add(card, html) { card.body.insertAdjacentHTML('beforeend', html); card.el.scrollIntoView({ behavior: 'smooth', block: 'end' }); }

function collapseRaw(card) {
  card.raw.classList.remove('live');
  card.raw.classList.add('hidden');
  const b = document.createElement('button');
  b.className = 'toggle';
  b.textContent = 'show raw LLM reply';
  b.onclick = () => { const h = card.raw.classList.toggle('hidden'); b.textContent = h ? 'show raw LLM reply' : 'hide raw LLM reply'; };
  card.raw.after(b);
}

function onEvent(e) {
  const c = cards[e.step];
  switch (e.type) {
    case 'step_start':
      currentStep = e.step;
      stepCard(e.step, e.historyLength);
      stat('sStep', `${e.step} / ${MAX_STEPS}`);
      stat('sHist', e.historyLength);
      banner('run', `Step ${e.step}: asking the LLM what to do next…`);
      break;
    case 'text': c.raw.textContent += e.chunk; c.raw.scrollTop = c.raw.scrollHeight; break;
    case 'busy': add(c, `<div class="note">Server busy (${esc(e.why.slice(0, 80))}). Waiting ${e.wait}s and trying again; this is a network retry, not a new step.</div>`); break;
    case 'format_error':
      collapseRaw(c);
      c.el.classList.add('rejected');
      c.what.textContent = 'Reply rejected';
      add(c, `<ul class="errors">${e.errors.map((x) => `<li>${esc(x)}</li>`).join('')}</ul><div class="muted small">These errors were sent back to the model, which tries again in the next step.</div>`);
      break;
    case 'reasoning':
      collapseRaw(c);
      add(c, `<div class="reason"><div class="k">Reasoning</div>${esc(e.reasoning)}</div>`);
      break;
    case 'tool_call':
      c.what.textContent = `Tool call: ${e.tool}`;
      add(c, `<div class="box call"><div class="h">→ ${esc(e.tool)}(…)</div><pre>${esc(pretty(e.args))}</pre></div>`);
      banner('run', `Step ${e.step}: running <code>${esc(e.tool)}</code>…`);
      break;
    case 'tool_result': {
      const err = 'error' in e.result;
      add(c, `<div class="box result${err ? ' error' : ''}"><div class="h">${err ? '✗ error from' : '← result of'} ${esc(e.tool)}</div>
        <pre>${esc(err ? e.result.error : pretty(e.result))}</pre>${err && e.result.hint ? `<div class="hint">Hint for the model: ${esc(e.result.hint)}</div>` : ''}</div>`);
      break;
    }
    case 'answer':
      c.el.classList.add('answerstep');
      c.what.textContent = 'Final answer';
      break;
  }
}

async function run() {
  const query = $('query').value.trim();
  if (!query || running) return;
  await refreshKey();
  if (!env.GEMINI_API_KEY) { banner('bad', 'Add your Gemini API key first (extension/.env or the box on the left).'); return; }
  const model = $('model').value;
  running = true; stopRequested = false;
  for (const k of Object.keys(cards)) delete cards[k];
  $('stop').textContent = 'Stop after this step';
  $('run').disabled = true; $('stop').classList.remove('hidden');
  $('timeline').replaceChildren(); $('empty').classList.add('hidden');
  $('answerCard').classList.add('hidden'); $('logBar').classList.add('hidden');
  calls = toolCalls = tokIn = tokOut = 0;
  ['sCalls', 'sTools'].forEach((id) => stat(id, 0)); stat('sTokens', '0 / 0');
  t0 = performance.now();
  timer = setInterval(() => stat('sTime', `${((performance.now() - t0) / 1000).toFixed(1)}s`), 100);

  const callLLM = async (history, onText, onBusy) => {
    const r = await streamGenerate(model, system, history, { env, onText, onBusy });
    calls++; tokIn += r.usage.input; tokOut += r.usage.output;
    stat('sCalls', calls); stat('sTokens', `${tokIn.toLocaleString()} / ${tokOut.toLocaleString()}`);
    if (cards[currentStep]) cards[currentStep].timing.textContent = `LLM ${r.totalS}s`;
    return r;
  };
  const events = (e) => { if (e.type === 'tool_result') stat('sTools', ++toolCalls); onEvent(e); };

  try {
    lastRun = await runAgent({ query, model, system, specs, fns, callLLM, onEvent: events, shouldStop: () => stopRequested });
    const t = lastRun.totals;
    const summary = `${t.llm_calls} LLM calls · ${t.tool_calls} tool calls (${[...new Set(t.tools_used)].join(', ') || 'none'}) · ${t.seconds}s`;
    if (lastRun.status === 'answered') {
      $('answer').innerHTML = linkify(lastRun.answer);
      $('answerMeta').textContent = summary;
      $('answerCard').classList.remove('hidden');
      banner('good', `✓ Answered in ${t.llm_calls} steps. ${esc(summary)}`);
      $('answerCard').scrollIntoView({ behavior: 'smooth', block: 'start' });
    } else {
      banner('bad', lastRun.status === 'stopped' ? 'Stopped by you.' : `Stopped after ${MAX_STEPS} steps without a final answer.`);
    }
    $('logBar').classList.remove('hidden');
    $('logNote').textContent = 'Put downloaded logs in the repo\'s logs/ folder, then run: python python/agent.py --index';
  } catch (err) {
    banner('bad', `✗ ${esc(err.message)}`);
  } finally {
    clearInterval(timer);
    running = false;
    $('run').disabled = false; $('stop').classList.add('hidden');
  }
}

// ---------------------------------------------------------------- logs
const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 50) || 'run';
const stem = () => `${lastRun.started.replace(/:/g, '').replace('T', '_')}_${slug(lastRun.query)}`;
function download(name, text, type = 'text/markdown') {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
$('dlMd').onclick = () => download(`${stem()}.md`, runToMarkdown(lastRun, system));
$('dlJson').onclick = () => download(`${stem()}.json`, JSON.stringify(lastRun, null, 1), 'application/json');
$('copyLog').onclick = async () => { await navigator.clipboard.writeText(runToMarkdown(lastRun, system)); $('logNote').textContent = 'Log copied to the clipboard.'; };

$('run').onclick = run;
$('stop').onclick = () => { stopRequested = true; $('stop').textContent = 'Stopping after this step…'; };
$('query').addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) run(); });
init().catch((e) => banner('bad', `Could not start: ${esc(e.message)}`));
