import { MODELS } from './lib/skim.js';
import { loadEnv } from './lib/env.js';
const $ = (id) => document.getElementById(id);
let tab, mode = 'paper', grabbed = null;

// Runs inside the page: the selection if there is one, otherwise the main article text.
function grabText() {
  const sel = String(getSelection() || '').trim();
  if (sel.length > 200) return { text: sel, kind: 'selection' };
  const root = ['article', 'main', '[role="main"]', '#content', '.ltx_page_main', '#abs'].map((q) => document.querySelector(q)).find((el) => el && el.innerText.trim().length > 500) || document.body;
  return { text: root.innerText.replace(/\n{3,}/g, '\n\n').trim(), kind: 'page' };
}

async function init() {
  const prefs = (await chrome.storage.local.get('prefs')).prefs || {};
  $('model').replaceChildren(...MODELS.map((m) => new Option(m.label, m.id)));
  $('model').value = prefs.model || MODELS[0].id;
  $('native').checked = !!prefs.native;
  mode = prefs.mode || 'paper';
  document.querySelectorAll('#modes button').forEach((b) => b.classList.toggle('on', b.dataset.mode === mode));

  const env = await loadEnv();
  $('keyStatus').innerHTML = env.GEMINI_API_KEY ? `<span class="ok">✓ API key loaded from ${env.source}</span>` : '<span class="err">✗ No API key: add extension/.env or paste one below</span>';
  $('keyBox').classList.toggle('hidden', !!env.GEMINI_API_KEY);

  [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  $('pageTitle').textContent = tab?.title || 'Untitled';
  try {
    const [res] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: grabText });
    grabbed = res.result;
    $('srcLabel').textContent = grabbed.kind === 'selection' ? `Your selection (${grabbed.text.length.toLocaleString()} chars) on` : `This page (${grabbed.text.length.toLocaleString()} chars)`;
    if (grabbed.text.length < 200) { $('srcLabel').textContent = 'Not enough text on this page'; $('go').disabled = true; }
  } catch {
    $('srcLabel').textContent = "Chrome doesn't allow reading this tab. Open an article or arXiv abstract page.";
    $('go').disabled = true;
  }
}

document.querySelectorAll('#modes button').forEach((b) => b.addEventListener('click', () => {
  mode = b.dataset.mode;
  document.querySelectorAll('#modes button').forEach((x) => x.classList.toggle('on', x === b));
}));

$('saveKey').addEventListener('click', async () => {
  const k = $('keyInput').value.trim();
  if (!k) return;
  await chrome.storage.local.set({ apiKey: k });
  init();
});

$('go').addEventListener('click', async () => {
  const prefs = { mode, model: $('model').value, native: $('native').checked };
  await chrome.storage.local.set({ prefs });
  const id = Date.now().toString(36);
  await chrome.storage.session.set({ ['job:' + id]: { ...prefs, title: tab.title, url: tab.url, text: grabbed.text, kind: grabbed.kind } });
  await chrome.tabs.create({ url: chrome.runtime.getURL('panel.html#' + id), index: tab.index + 1 });
  window.close();
});

init();
