// Source helpers: detect PDFs / arXiv / YouTube, build text with location anchors, and locate quotes.
import { fold } from './llm.js';

export function isYouTubeWatch(url) {
  try {
    const u = new URL(url);
    return /(^|\.)youtube\.com$/.test(u.hostname) && u.pathname === '/watch' && u.searchParams.get('v');
  } catch { return false; }
}

export function youTubeId(url) {
  try { return new URL(url).searchParams.get('v'); } catch { return null; }
}

// Returns the URL of the PDF to read, or null if this doesn't look like a PDF/arXiv paper.
export function pdfUrlFor(url) {
  try {
    const u = new URL(url);
    if (/(^|\.)arxiv\.org$/.test(u.hostname)) {
      const m = u.pathname.match(/^\/(abs|pdf)\/(.+?)(\.pdf)?$/);
      if (m) return `https://arxiv.org/pdf/${m[2]}`; // abs page → full paper
    }
    if (/\.pdf$/i.test(u.pathname)) return url.split('#')[0];
    if (/(^|\.)openreview\.net$/.test(u.hostname) && u.pathname === '/pdf') return url.split('#')[0];
    return null;
  } catch { return null; }
}

export function isArxivAbs(url) {
  try { const u = new URL(url); return /(^|\.)arxiv\.org$/.test(u.hostname) && u.pathname.startsWith('/abs/'); } catch { return false; }
}

// Join pieces (pages, caption segments) into one whitespace-normalised text and remember where each starts.
// Because the text has no runs of whitespace, replacing \n with ' ' later keeps every offset valid.
export function buildAnchored(pieces, vals, { breakEvery = 1, sep = '\n', join = ' ' } = {}) {
  let text = '';
  const starts = [];
  const out = [];
  pieces.forEach((p, i) => {
    const s = String(p || '').replace(/\s+/g, ' ').trim();
    if (!s) return;
    if (text) text += i % breakEvery === 0 ? sep : join;
    starts.push(text.length);
    out.push(vals[i]);
    text += s;
  });
  return { text, anchors: { starts, vals: out } };
}

// Papers: drop the reference list (it is long and useless for flashcards) if it sits in the back half.
export function stripReferences(text, anchors) {
  const re = /\b(References|REFERENCES|Bibliography|BIBLIOGRAPHY)\b/g;
  let last = -1, m;
  while ((m = re.exec(text))) last = m.index;
  if (last < text.length * 0.5) return { text, anchors, stripped: false };
  const keep = anchors ? anchors.starts.findIndex((s) => s >= last) : -1;
  return {
    text: text.slice(0, last).trim(),
    anchors: anchors && keep !== -1 ? { starts: anchors.starts.slice(0, keep), vals: anchors.vals.slice(0, keep) } : anchors,
    stripped: true
  };
}

// Where in the source (page number / video second) does this quote live?
export function locate(text, anchors, quote) {
  if (!text || !anchors?.starts?.length || !quote) return null;
  const hay = fold(text.replace(/\s/g, ' '));
  const needle = fold(quote.replace(/\s+/g, ' ').trim()).slice(0, 80);
  const pos = hay.indexOf(needle);
  if (pos < 0) return null;
  let i = 0;
  while (i + 1 < anchors.starts.length && anchors.starts[i + 1] <= pos) i++;
  return anchors.vals[i];
}

export function fmtTime(sec) {
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return (h ? `${h}:${String(m).padStart(2, '0')}` : `${m}`) + `:${String(s).padStart(2, '0')}`;
}

// Link that opens the source at the card's location.
export function locationUrl(src, card, textFragmentUrl) {
  if (!src?.url) return null;
  if (card.loc?.page) return src.url.split('#')[0] + '#page=' + card.loc.page;
  if (card.loc?.t != null && src.kind === 'youtube') {
    const id = youTubeId(src.url);
    return id ? `https://www.youtube.com/watch?v=${id}&t=${card.loc.t}s` : src.url;
  }
  if (src.kind === 'pdf') return src.url;
  return card.quote ? textFragmentUrl(src.url, card.quote) : src.url;
}
