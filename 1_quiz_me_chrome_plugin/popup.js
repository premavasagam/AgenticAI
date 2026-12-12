import { getSettings, saveSettings, getStats } from './lib/store.js';

const $ = (id) => document.getElementById(id);
const app = (hash) => chrome.tabs.create({ url: chrome.runtime.getURL('app.html') + '#' + hash });

let tab;

async function init() {
  const settings = await getSettings();
  if (![...$('count').options].some((o) => o.value === String(settings.count))) $('count').append(new Option(settings.count));
  $('count').value = String(settings.count);
  $('difficulty').value = settings.difficulty;
  $('nokey').classList.toggle('hidden', !!settings.apiKey || settings.provider === 'openai');

  [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  $('pageTitle').textContent = tab?.title || 'Untitled';
  try {
    const [res] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: () => String(getSelection() || '').trim().length });
    if (res.result > 0) $('srcLabel').textContent = `Your selection (${res.result.toLocaleString()} characters) on`;
  } catch {
    $('srcLabel').textContent = "Can't read this page";
    $('go').disabled = true;
  }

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
  $('go').disabled = job.state === 'working';
}

chrome.storage.session.onChanged.addListener((changes) => {
  if (changes.job?.newValue) renderJob(changes.job.newValue);
});
chrome.storage.local.onChanged.addListener((changes) => {
  if (changes.decks) renderStats();
});

$('go').addEventListener('click', async () => {
  const count = Number($('count').value);
  const difficulty = $('difficulty').value;
  await saveSettings({ count, difficulty });
  renderJob({ state: 'working', message: 'Starting…' });
  chrome.runtime.sendMessage({ type: 'generate', tabId: tab.id, count, difficulty, focus: $('focus').value.trim() });
});

$('reviewBtn').addEventListener('click', () => app('review'));
$('library').addEventListener('click', () => app('library'));
$('settings').addEventListener('click', () => chrome.runtime.openOptionsPage());
$('nokeyLink').addEventListener('click', (e) => { e.preventDefault(); chrome.runtime.openOptionsPage(); });

init();
