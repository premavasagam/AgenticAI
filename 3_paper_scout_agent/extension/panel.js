// Paper Scout panel: runs the agent loop and shows every step (LLM reply, reasoning, tool call, tool result).
import { loadEnv } from './lib/env.js';
import { streamGenerate } from './lib/gemini.js';
import { makeTools, ToolError } from './lib/tools.js';
import { runAgent, buildSystemPrompt, runToMarkdown, MAX_STEPS } from './lib/agent.js';

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
// Links in the final answer: full URLs, and bare arXiv ids that are not already part of a URL.
const linkify = (s) => esc(s)
  .replace(/https?:\/\/[^\s<)]+[^\s<).,;:]/g, (u) => `<a href="${u}" target="_blank">${u}</a>`)
  .replace(/(^|[^\/\w.">])(\d{4}\.\d{4,5})(v\d+)?\b/g, '$1<a href="https://arxiv.org/abs/$2" target="_blank">$2$3</a>');
// Papers in a tool result, as a clickable list (title links to arXiv).
const paperList = (r) => {
  const papers = Array.isArray(r.papers) ? r.papers.filter((p) => p.arxiv_id && p.title) : [];
  if (!papers.length) return '';
  return `<ol class="papers">${papers.map((p) => `<li><a href="https://arxiv.org/abs/${esc(p.arxiv_id)}" target="_blank">${esc(p.title)}</a>
    <span class="muted small">${esc(p.arxiv_id)}${p.published ? ' · ' + esc(p.published) : ''}${p.citation_count != null ? ' · ' + Number(p.citation_count).toLocaleString() + ' citations' : ''}</span></li>`).join('')}</ol>`;
};
const pretty = (v) => JSON.stringify(v, null, 2);
const getText = async (path) => (await fetch(chrome.runtime.getURL(path))).text();

let env = {}, specs = [], system = '', lastRun = null, stopRequested = false, running = false, fns = null;
const params = new URLSearchParams(location.search);
const sourceTab = params.get('tab') ? Number(params.get('tab')) : null;

// read_page("current_page"): read the tab the user clicked the icon on (allowed by the activeTab permission).
async function readTab() {
  if (sourceTab == null) throw new ToolError('There is no current page to read.', 'Tell the user to open the page in Chrome, click the Paper Scout icon on that tab, and ask again.');
  try {
    const [res] = await chrome.scripting.executeScript({
      target: { tabId: sourceTab },
      func: () => ({ url: location.href, title: document.title, text: document.body ? document.body.innerText : '', links: [...document.links].map((a) => a.href) })
    });
    return res.result;
  } catch (e) {
    throw new ToolError(`Could not read the page (${e.message}).`, 'The tab may have been closed or navigated away. Tell the user to reopen the page, click the Paper Scout icon there, and ask again.');
  }
}
// skim_paper: the Paper Skim pipeline calls the LLM with the model chosen in the panel.
const callModel = async (sys, messages) => (await streamGenerate($('model').value, sys, messages, { env })).text;

// ---------------------------------------------------------------- setup
async function init() {
  specs = JSON.parse(await getText('agent/tools.json')).tools;
  system = buildSystemPrompt(await getText('agent/system_prompt.txt'), specs, MAX_STEPS);
  fns = makeTools({ readTab, callModel, skimSchema: JSON.parse(await getText('agent/paper_skim.schema.json')) });
  const examples = JSON.parse(await getText('agent/examples.json')).examples;

  const paper = params.get('paper');
  if (sourceTab != null && !paper) {
    examples.unshift({ label: 'The page you came from', query: "Read the page I came from, find the arXiv papers it mentions, get their citation counts, and save them to a reading list called 'From this page'." });
    $('fromPage').textContent = `Opened from: ${params.get('from') || 'a web page'}. The agent can read it (read_page "current_page").`;
    $('fromPage').classList.remove('hidden');
  }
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
  await renderDigest();
  if (params.get('digest')) { $('digestCard').scrollIntoView({ block: 'start' }); $('digestCard').classList.add('flash'); }
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes.readingLists) renderLists(true);
    if (changes.lastTopic || changes.lastDigest) renderDigest();
  });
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
      const list = err ? '' : paperList(e.result);
      add(c, `<div class="box result${err ? ' error' : ''}"><div class="h">${err ? '✗ error from' : '← result of'} ${esc(e.tool)}${list ? ` · ${e.result.papers.length} paper${e.result.papers.length === 1 ? "" : "s"}` : ''}</div>
        ${list}<pre class="${list ? 'hidden' : ''}">${esc(err ? e.result.error : pretty(e.result))}</pre>${list ? '<button class="toggle jsontoggle">show JSON</button>' : ''}
        ${err && e.result.hint ? `<div class="hint">Hint for the model: ${esc(e.result.hint)}</div>` : ''}</div>`);
      const boxes = c.body.querySelectorAll('.box');
      const tg = boxes[boxes.length - 1].querySelector('.jsontoggle');
      if (tg) tg.onclick = () => { const pre = tg.previousElementSibling; const h = pre.classList.toggle('hidden'); tg.textContent = h ? 'show JSON' : 'hide JSON'; };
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
  let lastArgs = {};
  const events = (e) => {
    if (e.type === 'tool_call') lastArgs = e.args;
    if (e.type === 'tool_result') {
      stat('sTools', ++toolCalls);
      if (!('error' in e.result)) rememberTopic(e.tool, lastArgs);
    }
    onEvent(e);
  };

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

// ---------------------------------------------------------------- weekly digest (alarm + notification in background.js)
const topicLabel = (t) => (t.area ? t.area.replace(/_/g, ' ') : t.topic) + (t.keywords ? ` + ${t.keywords}` : '');
async function rememberTopic(tool, args) {
  let t = null;
  if (tool === 'latest_papers') t = args.area ? { area: args.area, keywords: args.keywords || '' } : { topic: args.topic, keywords: args.keywords || '' };
  if (tool === 'search_arxiv') t = { topic: args.query };
  if (t) await chrome.storage.local.set({ lastTopic: t });
}
async function renderDigest() {
  const { lastTopic, lastDigest, digestOn = true } = await chrome.storage.local.get(['lastTopic', 'lastDigest', 'digestOn']);
  $('digestOn').checked = digestOn;
  if (document.activeElement !== $('digestTopic')) $('digestTopic').value = lastTopic ? topicLabel(lastTopic) : '';
  const alarm = await chrome.alarms.get('weekly-digest');
  const next = digestOn && alarm ? `Next check: ${new Date(alarm.scheduledTime).toLocaleString()}.` : 'Weekly check is off.';
  const last = lastDigest ? ` Last run: ${new Date(lastDigest.ran_at).toLocaleString()} (${lastDigest.count} new on ${esc(lastDigest.label)}).` : '';
  $('digestInfo').innerHTML = (lastTopic ? `Topic: <b>${esc(topicLabel(lastTopic))}</b>. ` : 'No topic yet. ') + next + last;
  $('digestList').innerHTML = (lastDigest?.papers || []).map((p) => `<li><a href="https://arxiv.org/abs/${esc(p.arxiv_id)}" target="_blank">${esc(p.title)}</a> <span class="muted">(${esc(p.published)})</span></li>`).join('')
    + (lastDigest && !lastDigest.count && lastDigest.note ? `<li class="muted">${esc(lastDigest.note)}</li>` : '');
  $('askDigest').classList.toggle('hidden', !lastDigest?.count);
}
$('digestOn').onchange = () => chrome.runtime.sendMessage({ type: 'digest-setting', on: $('digestOn').checked }).then(renderDigest);
$('saveTopic').onclick = async () => {
  const v = $('digestTopic').value.trim();
  if (!v) return;
  const presets = { 'llm agents': 'llm_agents', llms: 'llms', 'data science': 'data_science', 'retail ecommerce': 'retail_ecommerce', 'ml general': 'ml_general' };
  const key = v.toLowerCase().replace(/[_-]/g, ' ');
  await chrome.storage.local.set({ lastTopic: presets[key] ? { area: presets[key], keywords: '' } : { topic: v, keywords: '' } });
};
$('runDigest').onclick = async () => {
  $('runDigest').disabled = true; $('runDigest').textContent = 'Checking arXiv…';
  const r = await chrome.runtime.sendMessage({ type: 'run-digest' });
  $('runDigest').disabled = false; $('runDigest').textContent = 'Run now';
  if (r?.error) $('digestInfo').innerHTML = `<span class="err">${esc(r.error)}</span>`;
};
$('askDigest').onclick = async () => {
  const { lastDigest } = await chrome.storage.local.get('lastDigest');
  const t = lastDigest.topic;
  const what = t.area ? `the ${t.area} area` : `the topic "${t.topic}"`;
  $('query').value = `What's new in the last 7 days in ${what}${t.keywords ? ` (keywords: ${t.keywords})` : ''}? Get citation counts for the new papers, pick the 3 most promising, say in one line why each matters, and save them to a reading list called 'Weekly: ${topicLabel(t)}'.`;
  run();
};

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

// Any blog post or web page: paste its link, and the agent reads it (read_page), finds the arXiv papers, ranks and saves them.
$('readUrl').onclick = () => {
  const url = $('pageUrl').value.trim();
  if (!/^https:\/\//i.test(url)) { banner('bad', 'Paste a full link that starts with https://'); return; }
  $('query').value = `Read this page: ${url} - find the arXiv papers it mentions, get their citation counts, and save the 3 most cited to a reading list called 'From this page'.`;
  run();
};
$('pageUrl').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('readUrl').click(); });
$('run').onclick = run;
$('stop').onclick = () => { stopRequested = true; $('stop').textContent = 'Stopping after this step…'; };
$('query').addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) run(); });
init().catch((e) => banner('bad', `Could not start: ${esc(e.message)}`));
