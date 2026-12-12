import {
  getDecks, getDeck, deleteDeck, renameDeck, addCards, gradeCard, dueCards, nextDueTime, getStats, toAnkiTSV,
  setCardNote, getSettings, saveSettings, updateCard, deleteCard, normalizeCard, cardSource, deckSources, getSourceText
} from './lib/store.js';
import { previewIntervals, formatInterval } from './lib/srs.js';
import { askAboutCard, ASK_PRESETS, textFragmentUrl, gradeAnswer, parseCloze } from './lib/llm.js';
import { locationUrl, fmtTime } from './lib/sources.js';
import { initTheme } from './lib/theme.js';
import { confetti } from './lib/confetti.js';
import { getActivity } from './lib/store.js';

initTheme();

const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...kids) => {
  const n = Object.assign(document.createElement(tag), props);
  for (const k of kids) if (k != null) n.append(k);
  return n;
};
const toast = (msg) => {
  const t = $('toast');
  t.textContent = msg;
  t.classList.remove('hidden');
  clearTimeout(toast.t);
  toast.t = setTimeout(() => t.classList.add('hidden'), 2400);
};
const ago = (t) => {
  const d = Math.round((Date.now() - t) / 86400000);
  return d === 0 ? 'today' : d === 1 ? 'yesterday' : `${d} days ago`;
};
const host = (url) => { try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; } };
const KIND_ICON = { pdf: '📄', youtube: '▶', selection: '✂', page: '🌐' };

let view = 'library';
let keyHandler = null;

// ---------------- card rendering ----------------
// Cloze cards: front shows a blank, back shows the sentence with the answer highlighted.
function renderFace(target, card, side) {
  if (!card.cloze) { target.textContent = side === 'front' ? card.front : card.back; return; }
  const [before, after] = card.cloze.split(/\{\{[^{}]+\}\}/);
  const mid = side === 'front' ? el('span', { className: 'blank', textContent: '_____' }) : el('mark', { className: 'cz', textContent: card.back });
  target.replaceChildren(document.createTextNode(before || ''), mid, document.createTextNode(after || ''));
}

function fillBack(quoteEl, noteEl, card) {
  quoteEl.textContent = card.quote ? `“${card.quote}”` : '';
  quoteEl.classList.toggle('hidden', !card.quote);
  noteEl.textContent = card.note || '';
  noteEl.classList.toggle('hidden', !card.note);
}

function sourceLabel(src, card) {
  if (card.loc?.page) return `📍 Page ${card.loc.page}`;
  if (card.loc?.t != null) return `▶ ${fmtTime(card.loc.t)}`;
  return '📍 Show in page';
}

function openInSource(deckObj, card) {
  const url = locationUrl(cardSource(deckObj, card), card, textFragmentUrl);
  if (url) chrome.tabs.create({ url });
}

// ---------------- card editor ----------------
let edState = null; // { deckId, card|null, onDone }

function edSetType(type) {
  document.querySelectorAll('#edType button').forEach((b) => b.classList.toggle('on', b.dataset.type === type));
  $('edBasic').classList.toggle('hidden', type !== 'basic');
  $('edCloze').classList.toggle('hidden', type !== 'cloze');
  edState.type = type;
  $('edErr').textContent = '';
}
document.querySelectorAll('#edType button').forEach((b) => b.addEventListener('click', () => {
  // carry text across when switching
  if (b.dataset.type === 'cloze' && !$('edClozeText').value && $('edFront').value) $('edClozeText').value = $('edFront').value;
  edSetType(b.dataset.type);
}));
$('edClozeText').addEventListener('input', () => {
  const cz = parseCloze($('edClozeText').value);
  $('edClozePreview').textContent = cz ? `Front: ${cz.front}   ·   Answer: ${cz.back}` : 'Wrap exactly one part in {{ }}';
});

function openEditor(deckId, card, onDone) {
  edState = { deckId, card, onDone, type: card?.cloze ? 'cloze' : 'basic' };
  $('edTitle').textContent = card ? 'Edit card' : 'Add a card';
  $('edFront').value = card && !card.cloze ? card.front : '';
  $('edBack').value = card && !card.cloze ? card.back : '';
  $('edClozeText').value = card?.cloze || '';
  $('edTag').value = card?.tag || '';
  $('edDelete').classList.toggle('hidden', !card);
  $('edClozeText').dispatchEvent(new Event('input'));
  edSetType(edState.type);
  $('editor').showModal();
  (edState.type === 'cloze' ? $('edClozeText') : $('edFront')).focus();
}

$('editorForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const data = normalizeCard({
      type: edState.type,
      front: $('edFront').value,
      back: $('edBack').value,
      cloze: $('edClozeText').value,
      tag: $('edTag').value
    });
    let result;
    if (edState.card) {
      result = await updateCard(edState.deckId, edState.card.id, data);
      toast('Card saved');
    } else {
      await addCards(edState.deckId, [data]);
      toast('Card added');
    }
    $('editor').close();
    edState.onDone?.({ type: edState.card ? 'edit' : 'add', card: result });
  } catch (err) {
    $('edErr').textContent = err.message;
  }
});
$('edCancel').addEventListener('click', () => $('editor').close());
$('edDelete').addEventListener('click', async () => {
  if (!confirm('Delete this card?')) return;
  await deleteCard(edState.deckId, edState.card.id);
  $('editor').close();
  toast('Card deleted');
  edState.onDone?.({ type: 'delete', card: edState.card });
});

// ---------------- shared tool bar for one card ----------------
// ctx(): Promise<{ deck, card }>; onChange(event): refresh after note/edit/delete
function renderTools(hostEl, ctx, onChange) {
  const chip = (label, title, fn, cls = '') => {
    const b = el('button', { className: 'chip ' + cls, textContent: label, title, type: 'button' });
    b.addEventListener('click', (e) => { e.stopPropagation(); fn(); });
    return b;
  };
  const answerBox = el('div', { className: 'answer hidden' });
  const input = el('input', { placeholder: 'Ask anything about this card…' });
  const form = el('form', {}, input, el('button', { className: 'chip', textContent: 'Ask', type: 'submit' }));
  form.addEventListener('submit', (e) => { e.preventDefault(); if (input.value.trim()) ask(input.value.trim()); });

  const srcBtn = chip('📍 Show in page', 'Open the source at this card', async () => {
    const { deck: d, card } = await ctx();
    openInSource(d, card);
  }, 'src');
  const editBtn = chip('✎ Edit', 'Edit or delete this card', async () => {
    const { deck: d, card } = await ctx();
    openEditor(d.id, card, (ev) => onChange?.(ev));
  });

  async function ask(question) {
    answerBox.classList.remove('hidden');
    answerBox.replaceChildren(el('div', { className: 'row muted' }, el('span', { className: 'spinner' }), document.createTextNode(' Thinking…')));
    try {
      const { deck: d, card } = await ctx();
      const sourceText = await getSourceText(d, cardSource(d, card));
      const text = await askAboutCard(await getSettings(), { card, question, sourceText, deckTitle: d.title });
      const pin = el('button', { className: 'chip', textContent: '📌 Pin to card', type: 'button' });
      pin.addEventListener('click', async () => {
        const updated = await setCardNote(d.id, card.id, text);
        pin.disabled = true;
        pin.textContent = 'Pinned ✓';
        onChange?.({ type: 'note', card: updated });
        toast('Saved to the card. You will see it when you review.');
      });
      const close = el('button', { className: 'chip ghost', textContent: 'Close', type: 'button' });
      close.addEventListener('click', () => answerBox.classList.add('hidden'));
      answerBox.replaceChildren(
        el('div', { className: 'small muted label', textContent: question.length > 80 ? question.slice(0, 80) + '…' : question }),
        el('div', { className: 'body', textContent: text }),
        el('div', { className: 'row' }, pin, close)
      );
    } catch (e) {
      answerBox.replaceChildren(el('div', { className: 'err', textContent: e.message === 'NO_KEY' ? 'Add an API key in Settings first.' : e.message }));
    }
  }

  hostEl.replaceChildren(
    srcBtn,
    chip('💡 Explain more', ASK_PRESETS.explain, () => ask(ASK_PRESETS.explain)),
    chip('🧪 Example', ASK_PRESETS.example, () => ask(ASK_PRESETS.example)),
    chip('🎯 Why it matters', ASK_PRESETS.why, () => ask(ASK_PRESETS.why)),
    editBtn,
    form,
    answerBox
  );
  return {
    update(deckObj, card) {
      const src = cardSource(deckObj, card);
      const canOpen = !!src?.url && (!!card.quote || !!card.loc);
      srcBtn.classList.toggle('hidden', !canOpen);
      srcBtn.textContent = sourceLabel(src, card);
      answerBox.classList.add('hidden');
      input.value = '';
    }
  };
}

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
  if ($('editor').open) return;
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
  document.title = 'Recall';
  const s = await getStats();
  const stat = (n, label, hot) => el('div', { className: 'card stat' + (hot ? ' hot' : '') }, el('div', { className: 'n', textContent: n }), el('div', { className: 'small muted', textContent: label }));
  $('stats').replaceChildren(
    stat(s.due, 'due now', s.due > 0),
    stat(s.reviewedToday, s.accuracyToday != null ? `reviewed today · ${s.accuracyToday}% right` : 'reviewed today'),
    stat(s.streak ? `🔥 ${s.streak}` : '0', 'day streak'),
    stat(s.cards, `cards in ${s.decks} deck${s.decks === 1 ? '' : 's'}`),
    stat(s.mastered, 'mastered (21d+)')
  );
  renderActivity(await getActivity(), s);

  const q = $('search').value.trim().toLowerCase();
  const decks = Object.values(await getDecks())
    .filter((d) => !q || d.title.toLowerCase().includes(q) || d.cards.some((c) => (c.front + ' ' + c.back).toLowerCase().includes(q)))
    .sort((a, b) => (b.updated || b.created) - (a.updated || a.created));
  $('empty').classList.toggle('hidden', decks.length > 0 || !!q);
  const now = Date.now();
  $('decks').replaceChildren(
    ...decks.map((d, i) => {
      const due = d.cards.filter((c) => c.due <= now).length;
      const learned = d.cards.filter((c) => c.reps > 0).length;
      const pct = d.cards.length ? Math.round((100 * learned) / d.cards.length) : 0;
      const srcs = deckSources(d);
      const first = srcs[0] || {};
      const srcText = srcs.length > 1 ? `${srcs.length} sources` : `${KIND_ICON[first.kind] || '🌐'} ${first.kind === 'selection' ? 'Selection · ' : ''}${host(first.url)}`;
      const mastered = d.cards.filter((c) => c.interval >= 21).length;
      const node = el(
        'div',
        { className: 'card deck', style: `animation-delay:${Math.min(i, 12) * 45}ms` },
        el('div', { className: 'row' }, due ? el('span', { className: 'pill hot', textContent: `${due} due` }) : el('span', { className: 'small muted', textContent: '✓ up to date' }), el('span', { className: 'spacer' }), el('span', { className: 'small muted', textContent: ago(d.updated || d.created) })),
        el('h3', { textContent: d.title }),
        el('div', { className: 'small muted src', textContent: srcText }),
        el('div', { className: 'foot' },
          ring(pct),
          el('div', { className: 'small muted' },
            el('div', { textContent: `${d.cards.length} cards · ${d.quiz?.length || 0} quiz questions` }),
            el('div', { textContent: `${pct}% studied · ${mastered} mastered` })))
      );
      node.addEventListener('click', () => (location.hash = 'deck=' + d.id));
      return node;
    })
  );
}
$('search').addEventListener('input', showLibrary);

// ---------------- deck ----------------
let deck, order, idx;

async function reloadDeck() {
  deck = await getDeck(deck.id);
  order = order.filter((i) => i < deck.cards.length);
  if (order.length !== deck.cards.length) order = deck.cards.map((_, i) => i);
  idx = Math.min(idx, Math.max(0, order.length - 1));
  renderMeta();
  renderFlip();
  renderList();
}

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
  const srcs = deckSources(deck);
  const kids = [document.createTextNode(`${deck.cards.length} cards · made ${ago(deck.created)} from `)];
  srcs.forEach((s, i) => {
    if (i) kids.push(document.createTextNode(i === srcs.length - 1 ? ' and ' : ', '));
    const label = s.kind === 'selection' ? `a selection on ${host(s.pageUrl || s.url)}` : s.title || host(s.url);
    const extra = s.kind === 'pdf' && s.pages ? ` (${s.pages} pages)` : '';
    kids.push(el('a', { href: s.pageUrl || s.url, target: '_blank', textContent: `${KIND_ICON[s.kind] || ''} ${label}${extra}`.trim() }));
  });
  $('deckMeta').replaceChildren(...kids);
}

function switchTab(name) {
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === name));
  document.querySelectorAll('.tabpane').forEach((p) => p.classList.toggle('hidden', p.id !== 'tab-' + name));
  keyHandler = name === 'cards' ? flipKeys : name === 'quiz' ? quizKeys : null;
}
document.querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => switchTab(t.dataset.tab)));

const flipTools = renderTools(
  $('flipTools'),
  async () => ({ deck, card: deck.cards[order[idx]] }),
  async (ev) => {
    await reloadDeck();
    if (ev.type === 'note' || ev.type === 'edit') $('flip').classList.add('flipped');
  }
);

function renderFlip() {
  const empty = !deck.cards.length;
  ['flipWrap', 'flipTools', 'flipNav'].forEach((i) => $(i).classList.toggle('hidden', empty));
  $('noCards').classList.toggle('hidden', !empty);
  if (empty) return;
  const c = deck.cards[order[idx]];
  $('flip').classList.remove('flipped');
  flipTools.update(deck, c);
  // update text after the flip-back animation starts so the answer isn't visible mid-turn
  setTimeout(() => {
    renderFace($('fFront'), c, 'front');
    renderFace($('fBack'), c, 'back');
    $('fTag').textContent = c.cloze ? 'fill in the blank' : c.tag || 'card';
    fillBack($('fQuote'), $('fNote'), c);
  }, 120);
  $('fCount').textContent = `${idx + 1} / ${order.length}`;
}
const flip = () => $('flip').classList.toggle('flipped');
const step = (d) => {
  if (!order.length) return;
  idx = (idx + d + order.length) % order.length;
  renderFlip();
  animate($('flipWrap'), d > 0 ? 'anim-slideL' : 'anim-slideR');
};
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
  if (e.key === 'e' && deck.cards.length) openEditor(deck.id, deck.cards[order[idx]], () => reloadDeck());
}

function renderList() {
  const now = Date.now();
  const clozeN = deck.cards.filter((c) => c.cloze).length;
  $('listInfo').textContent = `${deck.cards.length} cards · ${clozeN} fill-in-the-blank · press E on a flashcard to edit it`;
  $('cardList').replaceChildren(
    ...deck.cards.map((c) => {
      const side = el('div', { className: 'small muted due', textContent: c.due <= now ? (c.reps ? 'due now' : 'new') : 'in ' + formatInterval(c.due - now) });
      const src = cardSource(deck, c);
      if (src?.url && (c.quote || c.loc)) {
        const a = el('a', { className: 'srclink', href: '#', textContent: sourceLabel(src, c), title: c.quote || '' });
        a.addEventListener('click', (e) => { e.preventDefault(); openInSource(deck, c); });
        side.append(el('br'), a);
      }
      const edit = el('button', { className: 'ghost', textContent: '✎', title: 'Edit' });
      edit.addEventListener('click', () => openEditor(deck.id, c, () => reloadDeck()));
      const del = el('button', { className: 'ghost danger', textContent: '🗑', title: 'Delete' });
      del.addEventListener('click', async () => {
        if (!confirm('Delete this card?')) return;
        await deleteCard(deck.id, c.id);
        toast('Card deleted');
        reloadDeck();
      });
      side.append(el('div', { className: 'rowbtns' }, edit, del));
      const front = el('div', { className: 'f' });
      renderFace(front, c, 'front');
      const back = el('div', { className: 'muted' });
      renderFace(back, c, 'back');
      return el('div', { className: 'card li' }, front, back, side);
    })
  );
}
$('addCard').addEventListener('click', () => openEditor(deck.id, null, async () => { await reloadDeck(); idx = order.length - 1; renderFlip(); }));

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
    if (pct >= 80 && !s.celebrated) { s.celebrated = true; setTimeout(() => confetti({ count: 120 }), 150); }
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
    box.replaceChildren(el('div', { className: 'score' }, el('div', { className: 'big', textContent: `${s.score}/${qs.length}` }), el('p', { className: 'muted', textContent: verdict }), row));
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
let queue = [], current = null, total = 0, done = 0, revealed = false, reviewDeckId = null, suggested = null, typeMode = false, grading = false;

async function startReview(deckId) {
  reviewDeckId = deckId;
  queue = await dueCards(deckId);
  total = queue.length;
  done = 0;
  typeMode = (await getSettings()).typeAnswers;
  $('typeMode').checked = typeMode;
  $('reviewTitle').textContent = deckId ? `Review · ${(await getDeck(deckId))?.title || ''}` : 'Review · all decks';
  document.title = 'Review · Recall';
  keyHandler = reviewKeys;
  nextCard();
}

$('typeMode').addEventListener('change', async (e) => {
  typeMode = e.target.checked;
  await saveSettings({ typeAnswers: typeMode });
  if (current && !revealed) showPrompt();
});

function showPrompt() {
  $('typeBox').classList.toggle('hidden', !typeMode);
  $('showRow').classList.toggle('hidden', typeMode);
  if (typeMode) { $('typed').value = ''; setTimeout(() => $('typed').focus(), 30); }
}

async function nextCard() {
  current = queue.shift();
  revealed = false;
  suggested = null;
  const pct = total ? Math.round((100 * done) / total) : 100;
  $('reviewBar').style.width = pct + '%';
  $('pring').querySelector('.bar').style.strokeDashoffset = String(100.5 * (1 - pct / 100));
  $('pringTxt').textContent = pct + '%';
  const finished = !current;
  ['reviewTools', 'verdict', 'grades', 'typeBox'].forEach((id) => $(id).classList.add('hidden'));
  document.querySelectorAll('.g').forEach((b) => b.classList.remove('suggested'));
  $('rcard').classList.toggle('hidden', finished);
  $('showRow').classList.toggle('hidden', finished);
  $('reviewDone').classList.toggle('hidden', !finished);
  if (finished) {
    $('reviewLeft').textContent = '';
    const next = await nextDueTime();
    $('reviewDoneMsg').textContent = (done ? `You reviewed ${done} card${done > 1 ? 's' : ''}. ` : 'Nothing is due right now. ') + (next ? `Next card is due in ${formatInterval(Math.max(60000, next - Date.now()))}.` : '');
    if (done) confetti();
    return;
  }
  animate($('rcard'), 'enter');
  $('reviewLeft').textContent = `${queue.length + 1} left`;
  $('rDeck').textContent = reviewDeckId ? (current.card.cloze ? 'fill in the blank' : current.card.tag || '') : current.deckTitle;
  renderFace($('rFront'), current.card, 'front');
  renderFace($('rBack'), current.card, 'back');
  fillBack($('rQuote'), $('rNote'), current.card);
  $('rBackBox').classList.add('hidden');
  const labels = previewIntervals(current.card);
  document.querySelectorAll('.g').forEach((b, i) => (b.querySelector('span').textContent = labels[i]));
  reviewTools.update(await getDeck(current.deckId), current.card);
  showPrompt();
}

function reveal() {
  if (!current || revealed) return;
  revealed = true;
  $('rBackBox').classList.remove('hidden');
  $('showRow').classList.add('hidden');
  $('typeBox').classList.add('hidden');
  $('grades').classList.remove('hidden');
  $('reviewTools').classList.remove('hidden');
}

function suggest(g) {
  suggested = g;
  document.querySelectorAll('.g').forEach((b) => b.classList.toggle('suggested', Number(b.dataset.g) === g));
}

async function checkTyped(answerText) {
  if (grading || !current || revealed) return;
  grading = true;
  $('checkBtn').disabled = true;
  $('checkBtn').textContent = 'Checking…';
  const v = $('verdict');
  try {
    const r = await gradeAnswer(await getSettings(), { card: current.card, answer: answerText });
    const head = { correct: '✓ Correct', partial: '≈ Partly right', incorrect: '✗ Not quite' }[r.verdict];
    v.className = 'verdict ' + r.verdict;
    v.replaceChildren(
      el('div', { className: 'head' }, el('span', { textContent: head }), el('span', { className: 'small muted', textContent: r.local ? '' : `${r.score}/100` })),
      r.feedback ? el('div', { textContent: r.feedback, style: 'margin-top:4px' }) : null,
      r.missing?.length ? el('ul', {}, ...r.missing.map((m) => el('li', { textContent: 'Missed: ' + m }))) : null,
      answerText.trim() ? el('div', { className: 'yours', textContent: 'You wrote: ' + answerText.trim() }) : null
    );
    reveal();
    suggest(r.grade);
  } catch (e) {
    v.className = 'verdict';
    v.replaceChildren(el('div', { className: 'err', textContent: (e.message === 'NO_KEY' ? 'Add an API key in Settings first.' : e.message) + ' Grade yourself below.' }));
    reveal();
  } finally {
    v.classList.remove('hidden');
    grading = false;
    $('checkBtn').disabled = false;
    $('checkBtn').textContent = 'Check answer';
  }
}

async function grade(g) {
  if (!current || !revealed) return;
  const updated = await gradeCard(current.deckId, current.card.id, g);
  if (!updated) { nextCard(); return; } // card was deleted
  if (g === 1) queue.push({ ...current, card: updated });
  else done++;
  if (g === 1) total = Math.max(total, done + queue.length);
  nextCard();
}

$('typeBox').addEventListener('submit', (e) => { e.preventDefault(); checkTyped($('typed').value); });
$('typed').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); checkTyped($('typed').value); }
});
$('dunno').addEventListener('click', () => checkTyped(''));
$('show').addEventListener('click', reveal);
$('rcard').addEventListener('click', () => { if (!typeMode) reveal(); });
document.querySelectorAll('.g').forEach((b) => b.addEventListener('click', () => grade(Number(b.dataset.g))));
function reviewKeys(e) {
  if (e.code === 'Space' || e.key === 'Enter') {
    e.preventDefault();
    if (revealed) grade(suggested || 3);
    else if (!typeMode) reveal();
  }
  if (revealed && '1234'.includes(e.key)) grade(Number(e.key));
}

const reviewTools = renderTools(
  $('reviewTools'),
  async () => ({ deck: await getDeck(current.deckId), card: current.card }),
  async (ev) => {
    if (ev.type === 'delete') { nextCard(); return; }
    if (ev.card) current.card = ev.card;
    renderFace($('rFront'), current.card, 'front');
    renderFace($('rBack'), current.card, 'back');
    fillBack($('rQuote'), $('rNote'), current.card);
  }
);

// ---------------- visual helpers ----------------
function animate(node, cls) {
  node.classList.remove(cls);
  void node.offsetWidth; // restart the animation
  node.classList.add(cls);
}

function ring(pct) {
  const C = 2 * Math.PI * 18;
  const svgNS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(svgNS, 'svg');
  svg.setAttribute('viewBox', '0 0 46 46');
  const mk = (cls, off) => {
    const c = document.createElementNS(svgNS, 'circle');
    c.setAttribute('class', cls); c.setAttribute('cx', 23); c.setAttribute('cy', 23); c.setAttribute('r', 18);
    if (off != null) { c.setAttribute('stroke-dasharray', C); c.setAttribute('stroke-dashoffset', C); requestAnimationFrame(() => requestAnimationFrame(() => c.setAttribute('stroke-dashoffset', off))); }
    return c;
  };
  svg.append(mk('track'), mk('bar', C * (1 - pct / 100)));
  return el('div', { className: 'ring', title: `${pct}% studied` }, svg, el('b', { textContent: pct + '%' }));
}

// GitHub-style calendar of reviews over the last ~26 weeks.
function renderActivity(days, s) {
  const WEEKS = 26;
  const key = (d) => d.toLocaleDateString('en-CA');
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const start = new Date(today); start.setDate(start.getDate() - start.getDay() - (WEEKS - 1) * 7); // a Sunday
  const cells = [];
  let total = 0, activeDays = 0, best = 0, run = 0;
  for (let d = new Date(start); d <= today || d.getDay() !== 0; d.setDate(d.getDate() + 1)) {
    const k = key(d);
    const n = days[k]?.reviews || 0;
    const future = d > today;
    if (!future) { total += n; if (n) { activeDays++; run++; best = Math.max(best, run); } else run = 0; }
    const lvl = n === 0 ? 0 : n < 5 ? 1 : n < 15 ? 2 : n < 30 ? 3 : 4;
    const label = d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
    cells.push(el('i', { className: `l${lvl}${k === key(today) ? ' today' : ''}${future ? ' future' : ''}`, title: `${label}: ${n} review${n === 1 ? '' : 's'}` }));
    if (cells.length > 400) break;
  }
  const legend = el('div', { className: 'heat-legend small muted' }, document.createTextNode('Less '),
    ...[0, 1, 2, 3, 4].map((l) => el('i', { className: `l${l}`, style: `background:var(--heat-${l})` })), document.createTextNode(' More'));
  $('activity').replaceChildren(
    el('div', { className: 'head' },
      el('h3', { textContent: 'Study activity' }),
      el('span', { className: 'small muted' }, el('span', { className: 'k grad-text', textContent: total.toLocaleString() }), document.createTextNode(' reviews in 6 months')),
      el('span', { className: 'small muted' }, el('span', { className: 'k', textContent: String(activeDays) }), document.createTextNode(' active days')),
      el('span', { className: 'small muted' }, el('span', { className: 'k', textContent: String(best) }), document.createTextNode(' best streak')),
      el('span', { className: 'spacer' }),
      el('span', { className: 'small muted', textContent: s.streak ? `🔥 ${s.streak}-day streak, keep it going` : 'Review today to start a streak' })),
    el('div', { className: 'heat' }, ...cells),
    legend
  );
}

route();
