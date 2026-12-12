// Storage helpers. Everything lives in chrome.storage.local (unlimitedStorage).
import { newCardState, schedule } from './srs.js';

const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const dayKey = (t = Date.now()) => new Date(t).toLocaleDateString('en-CA'); // YYYY-MM-DD local

export const DEFAULT_SETTINGS = {
  provider: 'gemini',
  apiKey: '',
  model: '',
  baseUrl: '',
  count: 10,
  difficulty: 'intermediate',
  dailyReminder: true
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

export async function createDeck({ studySet, source }) {
  const decks = await getDecks();
  const now = Date.now();
  const id = uid();
  decks[id] = {
    id,
    title: studySet.title,
    summary: studySet.summary,
    quiz: studySet.quiz,
    source, // { url, title, kind: 'page' | 'selection' }
    created: now,
    cards: studySet.cards.map((c) => ({ id: uid(), ...c, ...newCardState(now) }))
  };
  await putDecks(decks);
  return decks[id];
}

export async function deleteDeck(id) {
  const decks = await getDecks();
  delete decks[id];
  await putDecks(decks);
}

export async function renameDeck(id, title) {
  const decks = await getDecks();
  if (decks[id]) decks[id].title = title;
  await putDecks(decks);
}

export async function addCards(deckId, cards) {
  const decks = await getDecks();
  const deck = decks[deckId];
  if (!deck) return 0;
  const existing = new Set(deck.cards.map((c) => c.front.toLowerCase()));
  const fresh = cards.filter((c) => !existing.has(c.front.toLowerCase()));
  const now = Date.now();
  deck.cards.push(...fresh.map((c) => ({ id: uid(), ...c, ...newCardState(now) })));
  await putDecks(decks);
  return fresh.length;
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

async function logReview(grade) {
  const { stats = { days: {} } } = await chrome.storage.local.get('stats');
  const k = dayKey();
  const day = stats.days[k] || { reviews: 0, correct: 0 };
  day.reviews++;
  if (grade > 1) day.correct++;
  stats.days[k] = day;
  await chrome.storage.local.set({ stats });
}

export async function getStats() {
  const { stats = { days: {} } } = await chrome.storage.local.get('stats');
  const decks = Object.values(await getDecks());
  const now = Date.now();
  const cards = decks.flatMap((d) => d.cards);
  const today = stats.days[dayKey()] || { reviews: 0, correct: 0 };
  // streak: consecutive days with at least one review, ending today or yesterday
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
  for (const c of deck.cards) lines.push([esc(c.front), esc(c.back), (c.tag || '').replace(/\s+/g, '_')].join('\t'));
  return lines.join('\n');
}
