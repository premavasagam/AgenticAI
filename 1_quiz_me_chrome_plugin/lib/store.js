// Storage helpers. Everything lives in chrome.storage.local (unlimitedStorage).
// Decks hold cards + source metadata; long source texts live under separate "text:<id>" keys
// so loading the library stays fast.
import { newCardState, schedule } from './srs.js';
import { parseCloze } from './llm.js';

export const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const dayKey = (t = Date.now()) => new Date(t).toLocaleDateString('en-CA'); // YYYY-MM-DD local

export const DEFAULT_SETTINGS = {
  provider: 'gemini',
  apiKey: '',
  model: '',
  baseUrl: '',
  count: 10,
  difficulty: 'intermediate',
  dailyReminder: true,
  typeAnswers: false,
  readingPrompt: false,
  mutedHosts: []
};

export async function getSettings() {
  const { settings } = await chrome.storage.local.get('settings');
  return { ...DEFAULT_SETTINGS, ...(settings || {}) };
}

export async function saveSettings(patch) {
  const s = { ...(await getSettings()), ...patch };
  await chrome.storage.local.set({ settings: s });
  return s;
}

export async function getDecks() {
  const { decks } = await chrome.storage.local.get('decks');
  return decks || {};
}

export async function getDeck(id) {
  return (await getDecks())[id] || null;
}

async function putDecks(decks) {
  await chrome.storage.local.set({ decks });
  await updateBadge(decks);
}

// ---------- sources ----------
async function saveSourceText(srcId, text, anchors) {
  await chrome.storage.local.set({ ['text:' + srcId]: { text, anchors: anchors || null } });
}

export async function getSourceText(deck, src) {
  if (!src) return '';
  if (src.legacy) return deck.sourceText || '';
  const r = (await chrome.storage.local.get('text:' + src.id))['text:' + src.id];
  return r?.text || '';
}

export function deckSources(deck) {
  if (deck.sources?.length) return deck.sources;
  // decks made by v1.0/v1.1 kept a single source inline
  return deck.source ? [{ id: 'legacy', legacy: true, ...deck.source }] : [];
}

export function cardSource(deck, card) {
  const list = deckSources(deck);
  return list.find((s) => s.id === card.srcId) || list[0] || null;
}

// "Recurrence and {{convolutions}}" typed by the user → cloze fields, otherwise basic.
export function normalizeCard(input) {
  const cz = input.type === 'cloze' ? parseCloze(input.cloze ?? input.front) : null;
  if (input.type === 'cloze' && !cz) throw new Error('A fill-in-the-blank card needs exactly one {{hidden part}}.');
  const base = { front: (input.front || '').trim(), back: (input.back || '').trim(), tag: (input.tag || '').trim().toLowerCase() };
  if (cz) return { ...base, ...cz };
  if (!base.front || !base.back) throw new Error('Both the question and the answer are needed.');
  return { ...base, cloze: undefined };
}

function freshCards(cards, srcId, now) {
  return cards.map((c) => ({ id: uid(), ...c, srcId: c.srcId ?? srcId, ...newCardState(now) }));
}

// source: { url, pageUrl, title, kind, text, anchors, grounded, chars, ... }
export async function createDeck({ studySet, source }) {
  const decks = await getDecks();
  const now = Date.now();
  const id = uid();
  const { text, anchors, ...meta } = source;
  const src = { id: uid(), ...meta, added: now };
  await saveSourceText(src.id, text || '', anchors);
  decks[id] = {
    id,
    title: studySet.title,
    summary: studySet.summary,
    quiz: studySet.quiz,
    source: meta, // first source, for quick display
    sources: [src],
    created: now,
    cards: freshCards(studySet.cards, src.id, now)
  };
  await putDecks(decks);
  return decks[id];
}

// Add a new page/paper/video to an existing deck.
export async function mergeIntoDeck(deckId, { studySet, source }) {
  const decks = await getDecks();
  const deck = decks[deckId];
  if (!deck) throw new Error('That deck no longer exists.');
  const now = Date.now();
  const { text, anchors, ...meta } = source;
  const src = { id: uid(), ...meta, added: now };
  await saveSourceText(src.id, text || '', anchors);
  if (!deck.sources) deck.sources = deckSources(deck);
  deck.sources.push(src);
  const seen = new Set(deck.cards.map((c) => c.front.toLowerCase()));
  const added = freshCards(studySet.cards.filter((c) => !seen.has(c.front.toLowerCase())), src.id, now);
  deck.cards.push(...added);
  deck.quiz = [...(deck.quiz || []), ...studySet.quiz];
  const summary = [...(deck.summary || [])];
  for (const s of studySet.summary) if (!summary.includes(s)) summary.push(s);
  deck.summary = summary.slice(0, 8);
  deck.updated = now;
  await putDecks(decks);
  return { deck, added: added.length };
}

export async function deleteDeck(id) {
  const decks = await getDecks();
  const deck = decks[id];
  if (deck) await chrome.storage.local.remove(deckSources(deck).filter((s) => !s.legacy).map((s) => 'text:' + s.id));
  delete decks[id];
  await putDecks(decks);
}

export async function renameDeck(id, title) {
  const decks = await getDecks();
  if (decks[id]) decks[id].title = title;
  await putDecks(decks);
}

// ---------- cards ----------
export async function addCards(deckId, cards) {
  const decks = await getDecks();
  const deck = decks[deckId];
  if (!deck) return 0;
  const existing = new Set(deck.cards.map((c) => c.front.toLowerCase()));
  const fresh = cards.filter((c) => !existing.has(c.front.toLowerCase()));
  deck.cards.push(...freshCards(fresh, null, Date.now()));
  await putDecks(decks);
  return fresh.length;
}

export async function updateCard(deckId, cardId, patch) {
  const decks = await getDecks();
  const card = decks[deckId]?.cards.find((c) => c.id === cardId);
  if (!card) return null;
  Object.assign(card, patch);
  for (const k of Object.keys(card)) if (card[k] === undefined) delete card[k];
  await putDecks(decks);
  return card;
}

export async function deleteCard(deckId, cardId) {
  const decks = await getDecks();
  const deck = decks[deckId];
  if (!deck) return;
  deck.cards = deck.cards.filter((c) => c.id !== cardId);
  await putDecks(decks);
}

export async function setCardNote(deckId, cardId, note) {
  return updateCard(deckId, cardId, { note });
}

export async function gradeCard(deckId, cardId, grade) {
  const decks = await getDecks();
  const deck = decks[deckId];
  const i = deck?.cards.findIndex((c) => c.id === cardId);
  if (i == null || i < 0) return null;
  deck.cards[i] = schedule(deck.cards[i], grade);
  await putDecks(decks);
  await logReview(grade);
  return deck.cards[i];
}

export async function dueCards(deckId = null, now = Date.now()) {
  const decks = await getDecks();
  const out = [];
  for (const d of Object.values(decks)) {
    if (deckId && d.id !== deckId) continue;
    for (const c of d.cards) if (c.due <= now) out.push({ deckId: d.id, deckTitle: d.title, card: c });
  }
  return out.sort((a, b) => a.card.due - b.card.due);
}

export async function nextDueTime() {
  const decks = await getDecks();
  let min = Infinity;
  for (const d of Object.values(decks)) for (const c of d.cards) min = Math.min(min, c.due);
  return Number.isFinite(min) ? min : null;
}

export async function findDeckByUrl(url) {
  const clean = (u) => (u || '').split('#')[0];
  const target = clean(url);
  for (const d of Object.values(await getDecks()))
    if (deckSources(d).some((s) => clean(s.url) === target || clean(s.pageUrl) === target)) return d;
  return null;
}

// ---------- stats ----------
async function logReview(grade) {
  const { stats = { days: {} } } = await chrome.storage.local.get('stats');
  const k = dayKey();
  const day = stats.days[k] || { reviews: 0, correct: 0 };
  day.reviews++;
  if (grade > 1) day.correct++;
  stats.days[k] = day;
  await chrome.storage.local.set({ stats });
}

export async function getActivity() {
  const { stats = { days: {} } } = await chrome.storage.local.get('stats');
  return stats.days || {};
}

export async function getStats() {
  const { stats = { days: {} } } = await chrome.storage.local.get('stats');
  const decks = Object.values(await getDecks());
  const now = Date.now();
  const cards = decks.flatMap((d) => d.cards);
  const today = stats.days[dayKey()] || { reviews: 0, correct: 0 };
  let streak = 0;
  const t = new Date();
  if (!stats.days[dayKey(t)]) t.setDate(t.getDate() - 1);
  while (stats.days[dayKey(t)]) { streak++; t.setDate(t.getDate() - 1); }
  return {
    decks: decks.length,
    cards: cards.length,
    due: cards.filter((c) => c.due <= now).length,
    mastered: cards.filter((c) => c.interval >= 21).length,
    reviewedToday: today.reviews,
    accuracyToday: today.reviews ? Math.round((100 * today.correct) / today.reviews) : null,
    streak
  };
}

export async function updateBadge(decks) {
  decks = decks || (await getDecks());
  const now = Date.now();
  let due = 0;
  for (const d of Object.values(decks)) for (const c of d.cards) if (c.due <= now) due++;
  await chrome.action.setBadgeBackgroundColor({ color: '#E8590C' });
  await chrome.action.setBadgeText({ text: due ? String(due > 99 ? '99+' : due) : '' });
  return due;
}

export function toAnkiTSV(deck) {
  const esc = (s) => s.replace(/\t/g, ' ').replace(/\r?\n/g, '<br>');
  const lines = ['#separator:tab', '#html:true', `#deck:Recall::${deck.title.replace(/[\t\n]/g, ' ')}`, '#tags column:3'];
  for (const c of deck.cards) {
    const front = c.cloze ? c.cloze.replace(/\{\{([^{}]+)\}\}/, '_____') : c.front;
    const back = c.cloze ? c.cloze.replace(/\{\{([^{}]+)\}\}/, '<b>$1</b>') : c.back;
    lines.push([esc(front), esc(back), (c.tag || '').replace(/\s+/g, '_')].join('\t'));
  }
  return lines.join('\n');
}

// Backup: decks + stats + all source texts.
export async function exportAll() {
  const all = await chrome.storage.local.get(null);
  const texts = Object.fromEntries(Object.entries(all).filter(([k]) => k.startsWith('text:')));
  return { app: 'recall', version: 2, decks: all.decks || {}, stats: all.stats, texts };
}
