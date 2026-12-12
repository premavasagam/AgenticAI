import { generateStudySet, groundCards, contextLimit } from './lib/llm.js';
import { getSettings, saveSettings, createDeck, mergeIntoDeck, getDeck, updateBadge, dueCards, findDeckByUrl } from './lib/store.js';
import { pdfUrlFor, isYouTubeWatch, buildAnchored, stripReferences, locate } from './lib/sources.js';

const APP = (hash = '') => chrome.runtime.getURL('app.html') + (hash ? '#' + hash : '');

chrome.runtime.onInstalled.addListener(async ({ reason }) => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({ id: 'recall-selection', title: 'Recall: make flashcards from selection', contexts: ['selection'] });
    chrome.contextMenus.create({ id: 'recall-page', title: 'Recall: make flashcards from this page', contexts: ['page'] });
  });
  chrome.alarms.create('due-check', { periodInMinutes: 30 });
  await updateBadge();
  await syncReadingPrompt();
  if (reason === 'install') chrome.runtime.openOptionsPage();
});

chrome.runtime.onStartup.addListener(() => { updateBadge(); syncReadingPrompt(); });

// ---------- readers ----------
// Runs inside a normal web page.
function extractFromPage(preferSelection) {
  const clean = (s) => s.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  const sel = String(window.getSelection() || '').trim();
  const contentType = document.contentType;
  if (preferSelection && sel) return { text: clean(sel), kind: 'selection', contentType };
  if (sel.length > 300) return { text: clean(sel), kind: 'selection', contentType };
  const candidates = ['article', 'main', '[role="main"]', '#content', '.post-content', '.markdown-body', '.ltx_page_main'];
  let root = null;
  for (const q of candidates) {
    const el = document.querySelector(q);
    if (el && el.innerText.trim().length > 800) { root = el; break; }
  }
  root = root || document.body;
  return { text: clean(root?.innerText || ''), kind: 'page', contentType };
}

// Runs in the YouTube page's own JS world (needs access to the player).
async function extractYouTube() {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const player = document.querySelector('#movie_player');
  const pr = (player && player.getPlayerResponse && player.getPlayerResponse()) || window.ytInitialPlayerResponse || {};
  const title = pr.videoDetails?.title || document.title.replace(/ - YouTube$/, '');
  const tracks = pr.captions?.playerCaptionsTracklistRenderer?.captionTracks || [];
  const pick =
    tracks.find((t) => t.languageCode?.startsWith('en') && t.kind !== 'asr') ||
    tracks.find((t) => t.languageCode?.startsWith('en')) ||
    tracks.find((t) => t.kind !== 'asr') ||
    tracks[0];
  let segs = [];
  if (pick?.baseUrl) {
    try {
      const r = await fetch(pick.baseUrl + '&fmt=json3', { credentials: 'include' });
      const body = await r.text();
      if (body) {
        for (const e of JSON.parse(body).events || []) {
          if (!e.segs) continue;
          const s = e.segs.map((x) => x.utf8 || '').join('').replace(/\s+/g, ' ').trim();
          if (s) segs.push({ t: Math.floor((e.tStartMs || 0) / 1000), text: s });
        }
      }
    } catch (_) { /* fall back to the transcript panel */ }
  }
  if (!segs.length) {
    // Fallback: open YouTube's own "Show transcript" panel and read it.
    const SEL = 'ytd-transcript-segment-renderer, transcript-segment-view-model';
    if (!document.querySelector(SEL)) {
      document.querySelector('#description-inline-expander #expand, tp-yt-paper-button#expand')?.click();
      await sleep(400);
      const btn = document.querySelector('ytd-video-description-transcript-section-renderer button, button[aria-label*="transcript" i]');
      btn?.click();
      for (let i = 0; i < 32 && !document.querySelector(SEL); i++) await sleep(250);
    }
    for (const n of document.querySelectorAll(SEL)) {
      const ts = (n.querySelector('.segment-timestamp, [class*="timestamp"]')?.textContent || '').trim();
      const tx = (n.querySelector('.segment-text, [class*="segment-text"], yt-formatted-string')?.textContent || n.textContent.replace(ts, '')).replace(/\s+/g, ' ').trim();
      const t = ts.split(':').map(Number).reduce((a, b) => a * 60 + (b || 0), 0);
      if (tx) segs.push({ t, text: tx });
    }
  }
  return { title, segs, lang: pick?.languageCode || '', duration: Number(pr.videoDetails?.lengthSeconds) || 0 };
}

let creatingOffscreen = null;
async function ensureOffscreen() {
  if (await chrome.offscreen.hasDocument?.()) return;
  if (!creatingOffscreen) {
    creatingOffscreen = chrome.offscreen
      .createDocument({ url: 'offscreen.html', reasons: ['WORKERS'], justification: 'Read PDF text with pdf.js' })
      .catch((e) => { if (!/single offscreen/i.test(e.message)) throw e; })
      .finally(() => (creatingOffscreen = null));
  }
  await creatingOffscreen;
}

async function readPdf(pdfUrl, fallbackTitle) {
  await setJob({ state: 'working', message: 'Downloading and reading the PDF…' });
  await ensureOffscreen();
  const r = await chrome.runtime.sendMessage({ target: 'offscreen', type: 'pdf-extract', url: pdfUrl });
  if (!r?.ok) throw new Error(r?.error || 'Could not read the PDF.');
  const built = buildAnchored(r.pages, r.pages.map((_, i) => ({ page: i + 1 })));
  const { text, anchors, stripped } = stripReferences(built.text, built.anchors);
  if (text.length < 300) throw new Error('This PDF has almost no selectable text (it may be a scanned image).');
  const words = (r.pages[0] || '').split(' ');
  const firstLine = words.slice(0, 12).join(' ') + (words.length > 12 ? '…' : '');
  const weak = (t) => !t || t.length < 6 || /\.pdf$|^untitled|\.dvi$|^microsoft word|^arxiv:/i.test(t.trim());
  const title = !weak(r.title) ? r.title : !weak(fallbackTitle) ? fallbackTitle : firstLine;
  return { kind: 'pdf', text, anchors, title, url: pdfUrl, extra: { pages: r.numPages, refsStripped: stripped, truncatedPages: r.truncatedPages } };
}

async function readYouTube(tab) {
  await setJob({ state: 'working', message: 'Fetching the video transcript…' });
  const [res] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, world: 'MAIN', func: extractYouTube });
  const v = res?.result;
  if (!v?.segs?.length) throw new Error("This video has no transcript Recall can read (captions may be turned off). Try a video with CC available.");
  const { text, anchors } = buildAnchored(v.segs.map((s) => s.text), v.segs.map((s) => ({ t: s.t })), { breakEvery: 8 });
  return { kind: 'youtube', text, anchors, title: v.title, url: tab.url, extra: { lang: v.lang, duration: v.duration } };
}

// Decide how to read this tab: YouTube transcript, PDF, selection, or page text.
async function readSource(tab, { preferSelection, selectionText }) {
  if (preferSelection && selectionText && (pdfUrlFor(tab.url) || isYouTubeWatch(tab.url))) {
    return { kind: 'selection', text: selectionText, title: tab.title, url: tab.url };
  }
  if (isYouTubeWatch(tab.url)) return readYouTube(tab);

  const pdfUrl = pdfUrlFor(tab.url);
  let page = null;
  if (!pdfUrl || /arxiv\.org\/abs\//.test(tab.url)) {
    try {
      const [res] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: extractFromPage, args: [preferSelection] });
      page = res.result;
    } catch (_) { /* PDF viewer or restricted page */ }
  }
  // arXiv abstract page: use the full paper unless the user selected text
  if (pdfUrl && page?.kind !== 'selection') return readPdf(pdfUrl, tab.title.replace(/^\[[^\]]+\]\s*/, ''));
  if (page?.contentType === 'application/pdf' || (!page && /^https?:|^file:/.test(tab.url))) {
    try { return await readPdf(tab.url.split('#')[0], tab.title); } catch (e) { if (page) throw e; }
  }
  if (page) return { ...page, title: tab.title, url: tab.url };
  if (selectionText) return { kind: 'selection', text: selectionText, title: tab.title, url: tab.url };
  throw new Error("Chrome doesn't let extensions read this page (chrome:// pages and the Web Store are off-limits).");
}

// ---------- generation job ----------
async function setJob(job) {
  const prev = (await chrome.storage.session.get('job')).job || {};
  await chrome.storage.session.set({ job: { ...prev, ...job, at: Date.now() } });
  if (job.state === 'working') {
    chrome.action.setBadgeBackgroundColor({ color: '#5B5BD6' });
    chrome.action.setBadgeText({ text: '…' });
  } else if (job.state) {
    await updateBadge();
  }
}

async function generate({ tabId, preferSelection = false, selectionText = '', count, difficulty, focus = '', deckId = '' }) {
  const settings = await getSettings();
  const tab = await chrome.tabs.get(tabId);
  await chrome.storage.session.set({ job: { state: 'working', message: 'Reading…', tabTitle: tab.title, at: Date.now() } });
  await setJob({ state: 'working', message: 'Reading…' });

  try {
    const src = await readSource(tab, { preferSelection, selectionText });
    if (!src.text || src.text.length < 150) throw new Error('There is not enough text here. Select a longer passage or open an article.');

    const target = deckId ? await getDeck(deckId) : null;
    const n = Number(count || settings.count);
    const what = { pdf: 'the paper', youtube: 'the video', selection: 'your selection', page: 'the page' }[src.kind] || 'the page';
    await setJob({ state: 'working', message: `Writing ${n} cards from ${what}…` });
    const studySet = await generateStudySet(settings, {
      text: src.text,
      title: src.title,
      url: src.url,
      kind: src.kind,
      count: n,
      difficulty: difficulty || settings.difficulty,
      focus,
      existingFronts: target ? target.cards.map((c) => c.front) : []
    });

    await setJob({ state: 'working', message: 'Checking every card against the source…' });
    const limit = contextLimit(settings);
    const text = src.text.slice(0, limit);
    const locator = src.anchors ? (q) => locate(text, src.anchors, q) : null;
    const { cards, grounded } = groundCards(studySet.cards, text, locator);
    studySet.cards = cards;

    const source = {
      url: src.url,
      pageUrl: tab.url,
      title: src.title,
      kind: src.kind,
      chars: src.text.length,
      grounded,
      ...(src.extra || {}),
      text,
      anchors: src.anchors || null
    };

    let deck, added;
    if (target) {
      ({ deck, added } = await mergeIntoDeck(target.id, { studySet, source }));
    } else {
      deck = await createDeck({ studySet, source });
      added = deck.cards.length;
    }
    const msg = target
      ? `Added ${added} new cards to “${deck.title}”`
      : `Made ${added} cards (${grounded} linked to the source) and ${studySet.quiz.length} quiz questions`;
    await setJob({ state: 'done', message: msg, deckId: deck.id });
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

// ---------- reading prompt (opt-in content script) ----------
async function syncReadingPrompt() {
  const settings = await getSettings();
  const allowed = await chrome.permissions.contains({ origins: ['<all_urls>'] });
  const want = settings.readingPrompt && allowed;
  const existing = await chrome.scripting.getRegisteredContentScripts({ ids: ['recall-prompt'] });
  if (want && !existing.length) {
    await chrome.scripting.registerContentScripts([{
      id: 'recall-prompt',
      js: ['content/prompt.js'],
      matches: ['https://*/*', 'http://*/*'],
      excludeMatches: ['*://*.youtube.com/*', '*://mail.google.com/*', '*://docs.google.com/*'],
      runAt: 'document_idle'
    }]);
  } else if (!want && existing.length) {
    await chrome.scripting.unregisterContentScripts({ ids: ['recall-prompt'] });
  }
}

chrome.permissions.onRemoved.addListener(syncReadingPrompt);

// ---------- messages ----------
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.target === 'offscreen') return; // handled by offscreen.js
  if (msg.type === 'generate') {
    generate(msg).then(sendResponse);
    return true;
  }
  if (msg.type === 'refresh-badge') {
    updateBadge().then((due) => sendResponse({ due }));
    return true;
  }
  if (msg.type === 'sync-reading-prompt') {
    syncReadingPrompt().then(() => sendResponse({ ok: true }), (e) => sendResponse({ ok: false, error: e.message }));
    return true;
  }
  // from content/prompt.js
  if (msg.type === 'prompt-check') {
    (async () => {
      const s = await getSettings();
      const host = new URL(msg.url).hostname;
      const show = s.readingPrompt && !s.mutedHosts.includes(host) && !(await findDeckByUrl(msg.url));
      sendResponse({ show });
    })();
    return true;
  }
  if (msg.type === 'generate-here' && sender.tab?.id) {
    generate({ tabId: sender.tab.id }).then(sendResponse);
    return true;
  }
  if (msg.type === 'mute-host') {
    (async () => {
      const s = await getSettings();
      if (!s.mutedHosts.includes(msg.host)) await saveSettings({ mutedHosts: [...s.mutedHosts, msg.host] });
      sendResponse({ ok: true });
    })();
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
  if (Date.now() - lastNotified < 6 * 60 * 60 * 1000) return;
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
