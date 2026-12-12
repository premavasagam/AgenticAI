import { generateStudySet } from './lib/llm.js';
import { getSettings, createDeck, updateBadge, dueCards } from './lib/store.js';

const APP = (hash = '') => chrome.runtime.getURL('app.html') + (hash ? '#' + hash : '');

chrome.runtime.onInstalled.addListener(async ({ reason }) => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({ id: 'recall-selection', title: 'Recall: make flashcards from selection', contexts: ['selection'] });
    chrome.contextMenus.create({ id: 'recall-page', title: 'Recall: make flashcards from this page', contexts: ['page'] });
  });
  chrome.alarms.create('due-check', { periodInMinutes: 30 });
  await updateBadge();
  if (reason === 'install') chrome.runtime.openOptionsPage();
});

chrome.runtime.onStartup.addListener(() => updateBadge());

// ---------- page text extraction (runs inside the page) ----------
function extractFromPage(preferSelection) {
  const clean = (s) => s.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  const sel = String(window.getSelection() || '').trim();
  if (preferSelection && sel) return { text: clean(sel), kind: 'selection' };
  if (sel.length > 300) return { text: clean(sel), kind: 'selection' };
  const candidates = ['article', 'main', '[role="main"]', '#content', '.post-content', '.markdown-body', '.ltx_page_main'];
  let root = null;
  for (const q of candidates) {
    const el = document.querySelector(q);
    if (el && el.innerText.trim().length > 800) { root = el; break; }
  }
  root = root || document.body;
  return { text: clean(root.innerText || ''), kind: 'page' };
}

async function setJob(job) {
  await chrome.storage.session.set({ job: { ...job, at: Date.now() } });
  if (job.state === 'working') {
    chrome.action.setBadgeBackgroundColor({ color: '#5B5BD6' });
    chrome.action.setBadgeText({ text: '…' });
  } else {
    await updateBadge();
  }
}

async function generate({ tabId, preferSelection = false, selectionText = '', count, difficulty, focus = '' }) {
  const settings = await getSettings();
  const tab = await chrome.tabs.get(tabId);
  await setJob({ state: 'working', message: 'Reading the page…', tabTitle: tab.title });

  try {
    let extracted;
    try {
      const [res] = await chrome.scripting.executeScript({ target: { tabId }, func: extractFromPage, args: [preferSelection] });
      extracted = res.result;
    } catch (e) {
      if (selectionText) extracted = { text: selectionText, kind: 'selection' };
      else throw new Error("Chrome doesn't let extensions read this page (chrome:// pages, the Web Store and the built-in PDF viewer are off-limits). For arXiv, open the HTML version of the paper.");
    }
    if (!extracted?.text || extracted.text.length < 150) {
      throw new Error('There is not enough text here. Select a longer passage or open an article.');
    }

    await setJob({ state: 'working', message: `Thinking up ${count || settings.count} cards…`, tabTitle: tab.title });
    const studySet = await generateStudySet(settings, {
      text: extracted.text,
      title: tab.title,
      url: tab.url,
      count: Number(count || settings.count),
      difficulty: difficulty || settings.difficulty,
      focus
    });
    const deck = await createDeck({ studySet, source: { url: tab.url, title: tab.title, kind: extracted.kind, chars: extracted.text.length } });
    await setJob({ state: 'done', message: `Made ${deck.cards.length} cards and ${deck.quiz.length} quiz questions`, deckId: deck.id });
    await chrome.tabs.create({ url: APP('deck=' + deck.id), index: tab.index + 1 });
    return { ok: true, deckId: deck.id };
  } catch (e) {
    if (e.message === 'NO_KEY') {
      await setJob({ state: 'error', message: 'Add an API key in Settings first.' });
      chrome.runtime.openOptionsPage();
      return { ok: false, error: 'NO_KEY' };
    }
    await setJob({ state: 'error', message: e.message });
    return { ok: false, error: e.message };
  }
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg.type === 'generate') {
    generate(msg).then(sendResponse);
    return true;
  }
  if (msg.type === 'refresh-badge') {
    updateBadge().then((due) => sendResponse({ due }));
    return true;
  }
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (!tab?.id) return;
  generate({ tabId: tab.id, preferSelection: info.menuItemId === 'recall-selection', selectionText: info.selectionText || '' });
});

chrome.commands.onCommand.addListener(async (command, tab) => {
  if (command !== 'generate-from-page') return;
  tab = tab || (await chrome.tabs.query({ active: true, currentWindow: true }))[0];
  if (tab?.id) generate({ tabId: tab.id });
});

// ---------- review reminders ----------
chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name !== 'due-check') return;
  const due = await updateBadge();
  const settings = await getSettings();
  if (!settings.dailyReminder || due === 0) return;
  const { lastNotified = 0 } = await chrome.storage.local.get('lastNotified');
  if (Date.now() - lastNotified < 6 * 60 * 60 * 1000) return; // at most every 6 hours
  const items = await dueCards();
  const decksCount = new Set(items.map((i) => i.deckId)).size;
  chrome.notifications.create('recall-due', {
    type: 'basic',
    iconUrl: 'icons/icon128.png',
    title: `${due} card${due === 1 ? '' : 's'} ready to review`,
    message: `From ${decksCount} deck${decksCount === 1 ? '' : 's'}. A few minutes now keeps them from fading.`,
    priority: 1
  });
  await chrome.storage.local.set({ lastNotified: Date.now() });
});

chrome.notifications.onClicked.addListener((id) => {
  if (id === 'recall-due') chrome.tabs.create({ url: APP('review') });
});
