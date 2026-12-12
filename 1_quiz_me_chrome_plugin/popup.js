import { getSettings, saveSettings, getStats, getDecks } from './lib/store.js';
import { pdfUrlFor, isYouTubeWatch, isArxivAbs } from './lib/sources.js';
import { initTheme } from './lib/theme.js';

initTheme();

const $ = (id) => document.getElementById(id);
const app = (hash) => chrome.tabs.create({ url: chrome.runtime.getURL('app.html') + '#' + hash });

let tab;
let blocked = false;
let needsOrigin = null; // PDF on a site we don't have access to yet

// People sometimes paste a link into "Focus on". Recall reads the open tab, so offer to open the link instead.
function checkFocusForLink() {
  const v = $('focus').value.trim();
  const isLink = /^(https?:\/\/|www\.)\S+$/i.test(v);
  $('linkHint').classList.toggle('hidden', !isLink);
  $('go').disabled = blocked || isLink;
}

function setSource(label, title, badge = '') {
  $('srcLabel').textContent = label;
  $('pageTitle').textContent = title;
  $('kind').textContent = badge;
  $('kind').classList.toggle('hidden', !badge);
}

async function describeTab() {
  const title = tab?.title || 'Untitled';
  if (isYouTubeWatch(tab.url)) return setSource("This video's transcript", title.replace(/ - YouTube$/, ''), '▶ Video');
  const pdf = pdfUrlFor(tab.url);
  if (pdf) {
    if (isArxivAbs(tab.url)) setSource('The full paper (PDF) behind this abstract', title.replace(/^\[[^\]]+\]\s*/, ''), '📄 arXiv');
    else setSource('This PDF', title, /arxiv\.org/.test(pdf) ? '📄 arXiv' : '📄 PDF');
    const origin = new URL(pdf).origin + '/*';
    if (!/^https:\/\/([a-z]+\.)?arxiv\.org/.test(pdf) && !(await chrome.permissions.contains({ origins: [origin] }))) needsOrigin = origin;
    if (!isArxivAbs(tab.url)) return; // can't script the PDF viewer; selection is not readable there
  } else {
    setSource('This page', title);
  }
  try {
    const [res] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: () => [String(getSelection() || '').trim().length, document.contentType] });
    const [selLen, type] = res.result;
    if (type === 'application/pdf') setSource('This PDF', title, '📄 PDF');
    else if (selLen > 0) setSource(`Your selection (${selLen.toLocaleString()} characters) on`, title.replace(/^\[[^\]]+\]\s*/, ''), '✂ Selection');
  } catch {
    if (pdf) return;
    const own = tab?.url?.startsWith(chrome.runtime.getURL(''));
    setSource(own ? "You're on a Recall page" : "Chrome doesn't let extensions read this tab", 'Go to an article, PDF or YouTube video, then open Recall');
    $('pageTitle').style.whiteSpace = 'normal';
    $('go').disabled = true;
    blocked = true;
  }
}

async function fillDecks() {
  const decks = Object.values(await getDecks()).sort((a, b) => (b.updated || b.created) - (a.updated || a.created));
  const sel = $('target');
  sel.replaceChildren(new Option('New deck', ''));
  for (const d of decks) sel.append(new Option(`${d.title} (${d.cards.length})`, d.id));
  $('targetRow').classList.toggle('hidden', !decks.length);
}

async function init() {
  const settings = await getSettings();
  if (![...$('count').options].some((o) => o.value === String(settings.count))) $('count').append(new Option(settings.count));
  $('count').value = String(settings.count);
  $('difficulty').value = settings.difficulty;
  $('nokey').classList.toggle('hidden', !!settings.apiKey || settings.provider === 'openai');

  [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  await describeTab();
  await fillDecks();
  await renderStats();
  const { job } = await chrome.storage.session.get('job');
  if (job && Date.now() - job.at < 5 * 60 * 1000) renderJob(job);
}

async function renderStats() {
  const s = await getStats();
  $('due').textContent = s.due;
  $('reviewBtn').disabled = s.due === 0;
  $('streak').textContent = s.streak ? `🔥 ${s.streak}-day streak` : s.reviewedToday ? `${s.reviewedToday} reviewed today` : '';
  const pl = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
  $('totals').textContent = `${pl(s.decks, 'deck')} · ${pl(s.cards, 'card')}`;
}

function renderJob(job) {
  const el = $('status');
  el.className = 'status ' + job.state;
  el.innerHTML = '';
  if (job.state === 'working') {
    const sp = document.createElement('span');
    sp.className = 'spinner';
    el.append(sp);
    el.classList.add('row');
  }
  el.append(document.createTextNode(job.message));
  $('go').disabled = blocked || job.state === 'working';
}

chrome.storage.session.onChanged.addListener((changes) => {
  if (changes.job?.newValue) renderJob(changes.job.newValue);
});
chrome.storage.local.onChanged.addListener((changes) => {
  if (changes.decks) renderStats();
});

$('go').addEventListener('click', async () => {
  // Must be the first await: Chrome only shows the permission prompt during the click.
  if (needsOrigin) {
    const ok = await chrome.permissions.request({ origins: [needsOrigin] });
    if (!ok) { renderJob({ state: 'error', message: 'Recall needs permission to download this PDF.' }); return; }
    needsOrigin = null;
  }
  const count = Number($('count').value);
  const difficulty = $('difficulty').value;
  await saveSettings({ count, difficulty });
  renderJob({ state: 'working', message: 'Starting…' });
  chrome.runtime.sendMessage({ type: 'generate', tabId: tab.id, count, difficulty, focus: $('focus').value.trim(), deckId: $('target').value });
});

$('focus').addEventListener('input', checkFocusForLink);
$('openLink').addEventListener('click', async () => {
  let url = $('focus').value.trim();
  if (!/^https?:\/\//i.test(url)) url = 'https://' + url;
  $('focus').value = '';
  await chrome.tabs.create({ url });
  window.close();
});

$('reviewBtn').addEventListener('click', () => app('review'));
$('library').addEventListener('click', () => app('library'));
$('settings').addEventListener('click', () => chrome.runtime.openOptionsPage());
$('nokeyLink').addEventListener('click', (e) => { e.preventDefault(); chrome.runtime.openOptionsPage(); });

init();
