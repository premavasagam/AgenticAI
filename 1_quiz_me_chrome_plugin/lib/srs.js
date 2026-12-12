// Spaced repetition: a compact SM-2 variant (the algorithm behind Anki/SuperMemo).
// Grades: 1 = Again, 2 = Hard, 3 = Good, 4 = Easy.

const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;

export function newCardState(now = Date.now()) {
  return { ease: 2.5, interval: 0, reps: 0, lapses: 0, due: now, lastReviewed: null };
}

export function schedule(card, grade, now = Date.now()) {
  const c = { ...card };
  const q = { 1: 1, 2: 3, 3: 4, 4: 5 }[grade]; // map to SM-2 quality 0..5
  if (q === undefined) throw new Error('grade must be 1-4');

  if (grade === 1) {
    c.reps = 0;
    c.lapses = (c.lapses || 0) + 1;
    c.interval = 0;
    c.due = now + 10 * MIN; // see it again in this session
  } else {
    c.reps = (c.reps || 0) + 1;
    let days;
    if (c.reps === 1) days = { 2: 1, 3: 2, 4: 4 }[grade];
    else if (c.reps === 2) days = grade === 2 ? 3 : 6;
    else days = c.interval * (grade === 2 ? 1.2 : c.ease);
    if (grade === 4 && c.reps > 1) days *= 1.3;
    c.interval = Math.max(1, Math.round(days));
    c.due = now + c.interval * DAY;
  }
  c.ease = Math.max(1.3, (c.ease || 2.5) + (0.1 - (5 - q) * (0.08 + (5 - q) * 0.02)));
  c.lastReviewed = now;
  return c;
}

export function formatInterval(ms) {
  if (ms < 60 * MIN) return `${Math.max(1, Math.round(ms / MIN))}m`;
  if (ms < DAY) return `${Math.round(ms / (60 * MIN))}h`;
  const d = Math.round(ms / DAY);
  if (d < 30) return `${d}d`;
  if (d < 365) return `${Math.round(d / 30)}mo`;
  return `${(d / 365).toFixed(1)}y`;
}

// Labels for the four grade buttons ("10m", "1d", ...).
export function previewIntervals(card, now = Date.now()) {
  return [1, 2, 3, 4].map((g) => formatInterval(schedule(card, g, now).due - now));
}

export function isDue(card, now = Date.now()) {
  return card.due <= now;
}
