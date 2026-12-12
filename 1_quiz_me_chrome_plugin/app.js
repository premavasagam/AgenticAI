import { getDecks, getDeck, deleteDeck, renameDeck, addCards, gradeCard, dueCards, nextDueTime, getStats, toAnkiTSV } from './lib/store.js';
import { previewIntervals, formatInterval } from './lib/srs.js';

const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...kids) => {
  const n = Object.assign(document.createElement(tag), props);
  for (const k of kids) n.append(k);
  return n;
};
const toast = (msg) => {
  const t = $('toast');
  t.textContent = msg;
  t.classList.remove('hidden');
  clearTimeout(toast.t);
  toast.t = setTimeout(() => t.classList.add('hidden'), 2200);
};
const ago = (t) => {
  const d = Math.round((Date.now() - t) / 86400000);
  return d === 0 ? 'today' : d === 1 ? 'yesterday' : `${d} days ago`;
};
const host = (url) => { try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; } };

let view = 'library';
let keyHandler = null;

// ---------------- router ----------------
async function route() {
  const h = location.hash.slice(1) || 'library';
  const [name, arg] = h.split('=');
  view = name;
  document.querySelectorAll('.view').forEach((v) => v.classList.toggle('active', v.id === 'view-' + name));
  document.querySelectorAll('.navlink').forEach((a) => a.classList.toggle('active', a.dataset.view === name));
  keyHandler = null;
  if (name === 'deck') await showDeck(arg);
  else if (name === 'review') await startReview(arg || null);
  else await showLibrary();
  refreshNav();
}
window.addEventListener('hashchange', route);
document.addEventListener('keydown', (e) => {
  if (e.target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(e.target.tagName)) return;
  keyHandler?.(e);
});
chrome.storage.local.onChanged.addListener((c) => { if (c.decks) { refreshNav(); if (view === 'library') showLibrary(); } });

async function refreshNav() {
  const s = await getStats();
  $('navDue').textContent = s.due || '';
  $('navDue').classList.toggle('hidden', !s.due);
}

// ---------------- library ----------------
async function showLibrary() {
  const s = await getStats();
  const stat = (n, label, hot) => el('div', { className: 'card stat' + (hot ? ' hot' : '') }, el('div', { className: 'n', textContent: n }), el('div', { className: 'small muted', textContent: label }));
  $('stats').replaceChildren(
    stat(s.due, 'due now', s.due > 0),
    stat(s.reviewedToday, s.accuracyToday != null ? `reviewed today · ${s.accuracyToday}% right` : 'reviewed today'),
    stat(s.streak ? `🔥 ${s.streak}` : '0', 'day streak'),
    stat(s.cards, `cards in ${s.decks} deck${s.decks === 1 ? '' : 's'}`),
    stat(s.mastered, 'mastered (21d+)')
  );

  const q = $('search').value.trim().toLowerCase();
  const decks = Object.values(await getDecks())
    .filter((d) => !q || d.title.toLowerCase().includes(q) || d.cards.some((c) => (c.front + ' ' + c.back).toLowerCase().includes(q)))
    .sort((a, b) => b.created - a.created);
  $('empty').classList.toggle('hidden', decks.length > 0 || !!q);
  const now = Date.now();
  $('decks').replaceChildren(
    ...decks.map((d) => {
      const due = d.cards.filter((c) => c.due <= now).length;
      const learned = d.cards.filter((c) => c.reps > 0).length;
      const pct = Math.round((100 * learned) / d.cards.length);
      const node = el(
        'div',
        { className: 'card deck' },
        el('div', { className: 'row' }, due ? el('span', { className: 'pill', textContent: `${due} due` }) : el('span', { className: 'small muted', textContent: '✓ up to date' }), el('span', { className: 'spacer' }), el('span', { className: 'small muted', textContent: ago(d.created) })),
        el('h3', { textContent: d.title }),
        el('div', { className: 'small muted src', textContent: `${d.source?.kind === 'selection' ? 'Selection · ' : ''}${host(d.source?.url)}` }),
        el('div', { className: 'meter' }, el('div', { style: `width:${pct}%` })),
        el('div', { className: 'small muted', textContent: `${d.cards.length} cards · ${d.quiz?.length || 0} quiz questions · ${pct}% studied` })
      );
      node.addEventListener('click', () => (location.hash = 'deck=' + d.id));
      return node;
    })
  );
}
$('search').addEventListener('input', showLibrary);

// ---------------- deck ----------------
let deck, order, idx;

async function showDeck(id) {
  deck = await getDeck(id);
  if (!deck) { location.hash = 'library'; return; }
  document.title = deck.title + ' · Recall';
  $('deckTitle').textContent = deck.title;
  renderMeta();
  $('takeawaysBox').classList.toggle('hidden', !deck.summary?.length);
  $('takeaways').replaceChildren(...(deck.summary || []).map((s) => el('li', { textContent: s })));
  order = deck.cards.map((_, i) => i);
  idx = 0;
  switchTab('cards');
  renderFlip();
  renderList();
  quizState = null;
  renderQuiz();
}

function renderMeta() {
  $('deckMeta').replaceChildren(
    document.createTextNode(`${deck.cards.length} cards · made ${ago(deck.created)} from `),
    el('a', { href: deck.source?.url, target: '_blank', textContent: deck.source?.kind === 'selection' ? `a selection on ${host(deck.source.url)}` : deck.source?.title || host(deck.source?.url) })
  );
}

function switchTab(name) {
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === name));
  document.querySelectorAll('.tabpane').forEach((p) => p.classList.toggle('hidden', p.id !== 'tab-' + name));
  keyHandler = name === 'cards' ? flipKeys : name === 'quiz' ? quizKeys : null;
}
document.querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => switchTab(t.dataset.tab)));

function renderFlip() {
  const c = deck.cards[order[idx]];
  $('flip').classList.remove('flipped');
  // update text after the flip-back animation starts so the answer isn't visible mid-turn
  setTimeout(() => {
    $('fFront').textContent = c.front;
    $('fBack').textContent = c.back;
    $('fTag').textContent = c.tag || 'card';
  }, 120);
  $('fCount').textContent = `${idx + 1} / ${order.length}`;
}
const flip = () => $('flip').classList.toggle('flipped');
const step = (d) => { idx = (idx + d + order.length) % order.length; renderFlip(); };
$('flip').addEventListener('click', flip);
$('prev').addEventListener('click', () => step(-1));
$('next').addEventListener('click', () => step(1));
$('shuffle').addEventListener('click', () => {
  for (let i = order.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [order[i], order[j]] = [order[j], order[i]]; }
  idx = 0; renderFlip(); toast('Shuffled');
});
function flipKeys(e) {
  if (e.code === 'Space') { e.preventDefault(); flip(); }
  if (e.key === 'ArrowRight') step(1);
  if (e.key === 'ArrowLeft') step(-1);
}

function renderList() {
  const now = Date.now();
  $('cardList').replaceChildren(
    ...deck.cards.map((c) =>
      el('div', { className: 'card li' },
        el('div', { className: 'f', textContent: c.front }),
        el('div', { className: 'muted', textContent: c.back }),
        el('div', { className: 'small muted due', textContent: c.due <= now ? (c.reps ? 'due now' : 'new') : 'in ' + formatInterval(c.due - now) })
      )
    )
  );
}

$('deckTitle').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); e.target.blur(); } });
$('deckTitle').addEventListener('blur', async (e) => {
  const t = e.target.textContent.trim();
  if (t && t !== deck.title) { await renameDeck(deck.id, t); deck.title = t; toast('Renamed'); }
});
$('deckReview').addEventListener('click', () => (location.hash = 'review=' + deck.id));
$('deckDelete').addEventListener('click', async () => {
  if (!confirm(`Delete “${deck.title}” and its ${deck.cards.length} cards?`)) return;
  await deleteDeck(deck.id);
  location.hash = 'library';
});
$('deckExport').addEventListener('click', () => {
  const blob = new Blob([toAnkiTSV(deck)], { type: 'text/tab-separated-values' });
  const a = el('a', { href: URL.createObjectURL(blob), download: deck.title.replace(/[^\w\- ]+/g, '').trim() + ' (Recall).txt' });
  a.click();
  toast('Exported. In Anki: File → Import');
});

// ---------------- quiz ----------------
let quizState = null;

function renderQuiz() {
  const box = $('quizBox');
  const qs = deck.quiz || [];
  if (!qs.length) { box.replaceChildren(el('p', { className: 'muted', textContent: 'No quiz questions for this deck.' })); return; }
  if (!quizState) quizState = { i: 0, score: 0, answered: null, missed: [] };
  const s = quizState;

  if (s.i >= qs.length) {
    const pct = Math.round((100 * s.score) / qs.length);
    const verdict = pct === 100 ? 'Flawless.' : pct >= 70 ? 'Solid. Review the misses below.' : 'Worth another pass. The cards will help.';
    const kids = [
      el('div', { className: 'big', textContent: `${s.score}/${qs.length}` }),
      el('p', { className: 'muted', textContent: verdict })
    ];
    const row = el('div', { className: 'row center' });
    if (s.missed.length) {
      const add = el('button', { className: 'primary', textContent: `Add ${s.missed.length} missed question${s.missed.length > 1 ? 's' : ''} to review` });
      add.addEventListener('click', async () => {
        const n = await addCards(deck.id, s.missed.map((q) => ({ front: q.question, back: `${q.options[q.answer]}. ${q.explanation}`.trim(), tag: 'quiz' })));
        add.disabled = true;
        add.textContent = n ? `Added ${n} card${n > 1 ? 's' : ''} ✓` : 'Already in deck';
        deck = await getDeck(deck.id);
        order = deck.cards.map((_, i) => i);
        renderList();
        renderMeta();
      });
      row.append(add);
    }
    const again = el('button', { textContent: 'Retake quiz' });
    again.addEventListener('click', () => { quizState = null; renderQuiz(); });
    row.append(again);
    box.replaceChildren(el('div', { className: 'score' }, ...kids, row));
    return;
  }

  const q = qs[s.i];
  const opts = q.options.map((o, j) => {
    const b = el('button', { className: 'opt' }, el('span', { className: 'letter', textContent: 'ABCDEF'[j] }), el('span', { textContent: o }));
    if (s.answered != null) {
      b.disabled = true;
      if (j === q.answer) b.classList.add('correct');
      else if (j === s.answered) b.classList.add('wrong');
    } else b.addEventListener('click', () => answer(j));
    return b;
  });
  const kids = [
    el('div', { className: 'small muted qnum', textContent: `Question ${s.i + 1} of ${qs.length} · score ${s.score}` }),
    el('div', { className: 'qtext', textContent: q.question }),
    ...opts
  ];
  if (s.answered != null) {
    const right = s.answered === q.answer;
    kids.push(el('div', { className: 'explain' }, el('b', { textContent: right ? '✓ Correct. ' : '✗ Not quite. ' }), document.createTextNode(q.explanation || '')));
    const next = el('button', { className: 'primary', style: 'margin-top:14px', textContent: s.i + 1 < qs.length ? 'Next question →' : 'See score' });
    next.addEventListener('click', nextQ);
    kids.push(next);
  }
  box.replaceChildren(...kids);
}
function answer(j) {
  const q = deck.quiz[quizState.i];
  quizState.answered = j;
  if (j === q.answer) quizState.score++;
  else quizState.missed.push(q);
  renderQuiz();
}
function nextQ() { quizState.i++; quizState.answered = null; renderQuiz(); }
function quizKeys(e) {
  if (!quizState || quizState.i >= (deck.quiz || []).length) return;
  const n = '1234'.indexOf(e.key) >= 0 ? Number(e.key) - 1 : 'abcd'.indexOf(e.key.toLowerCase());
  if (quizState.answered == null && n >= 0 && n < deck.quiz[quizState.i].options.length) answer(n);
  else if (quizState.answered != null && (e.key === 'Enter' || e.code === 'Space')) { e.preventDefault(); nextQ(); }
}

// ---------------- review ----------------
let queue = [], current = null, total = 0, done = 0, revealed = false, reviewDeckId = null;

async function startReview(deckId) {
  reviewDeckId = deckId;
  queue = await dueCards(deckId);
  total = queue.length;
  done = 0;
  $('reviewTitle').textContent = deckId ? `Review · ${(await getDeck(deckId))?.title || ''}` : 'Review · all decks';
  document.title = 'Review · Recall';
  keyHandler = reviewKeys;
  nextCard();
}

async function nextCard() {
  current = queue.shift();
  revealed = false;
  $('reviewBar').style.width = total ? `${(100 * done) / total}%` : '100%';
  const finished = !current;
  ['rcard', 'showRow', 'grades'].forEach((id) => $(id).classList.toggle('hidden', finished || (id === 'grades')));
  $('reviewDone').classList.toggle('hidden', !finished);
  if (finished) {
    $('reviewLeft').textContent = '';
    const next = await nextDueTime();
    $('reviewDoneMsg').textContent = (done ? `You reviewed ${done} card${done > 1 ? 's' : ''}. ` : 'Nothing is due right now. ') + (next ? `Next card is due in ${formatInterval(Math.max(60000, next - Date.now()))}.` : '');
    return;
  }
  $('reviewLeft').textContent = `${queue.length + 1} left`;
  $('rDeck').textContent = reviewDeckId ? (current.card.tag || '') : current.deckTitle;
  $('rFront').textContent = current.card.front;
  $('rBack').textContent = current.card.back;
  $('rBackBox').classList.add('hidden');
  const labels = previewIntervals(current.card);
  document.querySelectorAll('.g').forEach((b, i) => (b.querySelector('span').textContent = labels[i]));
}

function reveal() {
  if (!current || revealed) return;
  revealed = true;
  $('rBackBox').classList.remove('hidden');
  $('showRow').classList.add('hidden');
  $('grades').classList.remove('hidden');
}

async function grade(g) {
  if (!current || !revealed) return;
  const updated = await gradeCard(current.deckId, current.card.id, g);
  if (g === 1) queue.push({ ...current, card: updated }); // see it again before the session ends
  else done++;
  if (g === 1) total = Math.max(total, done + queue.length);
  nextCard();
}

$('show').addEventListener('click', reveal);
$('rcard').addEventListener('click', reveal);
document.querySelectorAll('.g').forEach((b) => b.addEventListener('click', () => grade(Number(b.dataset.g))));
function reviewKeys(e) {
  if (e.code === 'Space' || e.key === 'Enter') { e.preventDefault(); revealed ? grade(3) : reveal(); }
  if (revealed && '1234'.includes(e.key)) grade(Number(e.key));
}

route();
