// The 8 custom tools of Paper Scout (schemas in agent/tools.json). Mirrors python/tools.py.
// A tool throws ToolError(message, hint) when something is wrong; the agent loop turns that into
// {"error", "hint"} and sends it back to the model so it can fix its arguments.

import { skimSource } from './skim.js';

export class ToolError extends Error {
  constructor(message, hint = '') { super(message); this.hint = hint; }
}

const ARXIV_API = 'https://export.arxiv.org/api/query';
const NEW_ID = /^\d{4}\.\d{4,5}(v\d+)?$/;
const OLD_ID = /^[a-z][a-z-]*(\.[A-Za-z-]{2,})?\/\d{7}(v\d+)?$/;
const S2_BATCH = 'https://api.semanticscholar.org/graph/v1/paper/batch?fields=title,year,citationCount,influentialCitationCount,venue';
const ARXIV_REF = [/arxiv\.org\/(?:abs|pdf|html)\/(\d{4}\.\d{4,5})/gi, /arxiv[:\s]\s*(\d{4}\.\d{4,5})/gi];

// ---------------------------------------------------------------- browser defaults (swappable in tests)
let lastArxivCall = 0;
// GET an arXiv URL politely: at most one request every 3 s (arXiv's rule), and if arXiv says 429 "too many
// requests" or 503 "busy", wait (honouring Retry-After) and try again before giving up.
const ARXIV_BUSY_WAITS = [5, 15];
async function browserHttpGet(url) {
  for (let attempt = 0; ; attempt++) {
    let wait = Math.max(3000 - (Date.now() - lastArxivCall), 0);
    if (attempt) wait = Math.max(wait, ARXIV_BUSY_WAITS[attempt - 1] * 1000);
    if (wait) await new Promise((r) => setTimeout(r, wait));
    lastArxivCall = Date.now();
    let res;
    try { res = await fetch(url); }
    catch (e) {
      throw new ToolError(`Could not reach arXiv (${e.message}).`, 'This is a network problem, not your arguments. Try the same call once more; if it fails again, tell the user that arXiv is unreachable right now.');
    }
    if (res.ok) return res.text();
    if (![429, 503].includes(res.status) || attempt >= ARXIV_BUSY_WAITS.length) {
      throw new ToolError(`arXiv answered with HTTP ${res.status} (it is rate-limiting or busy).`, 'Wait a moment and try once more, or try a different tool; if it fails again, tell the user that arXiv is busy right now.');
    }
    const ra = Number(res.headers.get('Retry-After'));
    if (ra > 0) await new Promise((r) => setTimeout(r, Math.min(ra, 30) * 1000));
  }
}
async function browserWebFetch(url, { method = 'GET', body, headers } = {}) {
  let res;
  try { res = await fetch(url, { method, body, headers }); }
  catch (e) { throw new ToolError(`Could not reach ${new URL(url).host} (${e.message}).`, 'This may be a network problem or a site that does not allow extensions to read it. Try once more; if it fails again, tell the user.'); }
  return { status: res.status, text: await res.text() };
}
const localToday = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const chromeStore = {
  get: async () => (await chrome.storage.local.get('readingLists')).readingLists || {},
  set: async (lists) => chrome.storage.local.set({ readingLists: lists })
};

// ---------------------------------------------------------------- arXiv Atom feed parsing
const decode = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&amp;/g, '&');
const clean = (s) => decode(s || '').replace(/\s+/g, ' ').trim();
const tag = (xml, name) => clean((xml.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`)) || [])[1]);

function parseEntries(xml) {
  return xml.split(/<entry>/).slice(1).map((chunk) => chunk.split('</entry>')[0]).map((e) => {
    const rawId = tag(e, 'id');
    if (rawId.includes('/api/errors') || tag(e, 'title') === 'Error') {
      throw new ToolError(`arXiv rejected the request: ${tag(e, 'summary')}.`, 'Check the arXiv id. It looks like "1706.03762" (new style) or "hep-th/9901001" (old style).');
    }
    const [, id, version = ''] = rawId.split('/abs/').pop().match(/^(.*?)(v\d+)?$/);
    const pdfTag = [...e.matchAll(/<link\s[^>]*>/g)].map((m) => m[0]).find((t) => /title="pdf"/.test(t));
    return {
      arxiv_id: id,
      version,
      title: tag(e, 'title'),
      authors: [...e.matchAll(/<author>\s*<name>([\s\S]*?)<\/name>/g)].map((m) => clean(m[1])),
      published: tag(e, 'published').slice(0, 10),
      updated: tag(e, 'updated').slice(0, 10),
      primary_category: (e.match(/<arxiv:primary_category[^>]*term="([^"]+)"/) || [])[1] || '',
      categories: [...e.matchAll(/<category[^>]*term="([^"]+)"/g)].map((m) => m[1]),
      abstract: tag(e, 'summary'),
      url: `https://arxiv.org/abs/${id}`,
      pdf: (pdfTag && decode((pdfTag.match(/href="([^"]+)"/) || [])[1] || '')) || `https://arxiv.org/pdf/${id}`
    };
  });
}

export function normalizeArxivId(raw) {
  let s = String(raw).trim();
  const m = s.match(/arxiv\.org\/(?:abs|pdf)\/([^\s?#]+)/i);
  if (m) s = m[1].replace(/\.pdf$/i, '');
  s = s.replace(/^arxiv:\s*/i, '');
  if (!NEW_ID.test(s) && !OLD_ID.test(s)) {
    throw new ToolError(`"${raw}" is not a valid arXiv id.`, 'Use the arxiv_id field from a search_arxiv result, e.g. "1706.03762" (new style, 4 digits, a dot, 4-5 digits) or "hep-th/9901001" (old style).');
  }
  return s;
}

function parseDate(value, field, today) {
  const s = String(value).trim().toLowerCase();
  const iso = s === 'today' ? today : (s.match(/^(\d{4}-\d{2}-\d{2})(t.*)?$/) || [])[1];
  if (iso) {
    const [y, mo, d] = iso.split('-').map(Number);
    const t = Date.UTC(y, mo - 1, d);
    const back = new Date(t);
    if (back.getUTCFullYear() === y && back.getUTCMonth() === mo - 1 && back.getUTCDate() === d) return { iso, t };
  }
  throw new ToolError(`${field} "${value}" is not a valid date.`, 'Use YYYY-MM-DD, e.g. "2017-06-12", or "today". Copy dates from the "published" field of a paper.');
}

const round = (x, n) => Math.round(x * 10 ** n) / 10 ** n;
const more = (list, n) => list.slice(0, n).concat(list.length > n ? [`+${list.length - n} more`] : []);

// Research areas -> arXiv categories, plus terms a paper must mention (empty = the whole category). Same as python/tools.py.
export const AREAS = {
  llm_agents: [['cs.AI', 'cs.CL', 'cs.MA', 'cs.LG'], ['agent', 'agents', 'agentic', '"tool use"', '"multi-agent"']],
  llms: [['cs.CL', 'cs.AI', 'cs.LG'], ['"large language model"', '"large language models"', 'LLM', 'LLMs']],
  data_science: [['stat.ML', 'stat.AP', 'stat.ME', 'cs.LG', 'cs.DB'], []],
  retail_ecommerce: [['cs.IR', 'cs.LG', 'cs.AI', 'stat.ML', 'stat.AP', 'econ.GN', 'econ.EM'],
    ['retail', '"e-commerce"', 'ecommerce', '"demand forecasting"', 'recommender', 'pricing', '"supply chain"']],
  ml_general: [['cs.LG', 'stat.ML'], []]
};
const ymd = (iso) => iso.replace(/-/g, '');
const shiftDays = (iso, n) => { const [y, m, d] = iso.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d) + n * 86400000).toISOString().slice(0, 10); };

export function latestQuery(startIso, endIso, area = '', topic = '', keywords = '') {
  let expr;
  if (area) {
    const [cats, terms] = AREAS[area];
    expr = '(' + cats.map((c) => `cat:${c}`).join(' OR ') + ')';
    if (terms.length) expr += ' AND (' + terms.map((t) => `all:${t}`).join(' OR ') + ')';
  } else {
    expr = (topic.match(/[\p{L}\p{N}_-]+/gu) || []).slice(0, 6).map((w) => `all:${w}`).join(' AND ');
  }
  for (const w of (keywords.match(/[\p{L}\p{N}_-]+/gu) || []).slice(0, 5)) expr += ` AND all:${w}`;
  return expr + ` AND submittedDate:[${ymd(startIso)}0000 TO ${ymd(endIso)}2359]`;
}

// Guardrail for read_page: only public https:// pages, never localhost, file: or private/internal IPs.
export function checkPublicUrl(url) {
  const u = url.trim();
  let parsed;
  try { parsed = new URL(u); } catch { parsed = null; }
  if (!parsed || parsed.protocol !== 'https:') throw new ToolError(`Only https:// web pages can be read (got "${u.slice(0, 80)}").`, 'Give a full public link that starts with https://, or use "current_page" for the page the user had open.');
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  const blocked = new ToolError(`"${host}" is a local or private address; only public websites can be read.`, 'Give a public https:// link, e.g. a Medium or blog post.');
  if (!host || host === 'localhost' || /\.(localhost|local|internal|lan)$/.test(host)) throw blocked;
  const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    if (a === 0 || a === 10 || a === 127 || a >= 224 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127)) throw blocked;
  }
  if (host.includes(':') && (host === '::' || host === '::1' || /^f[cd]/.test(host) || /^fe[89ab]/.test(host))) throw blocked;
  return u;
}

// Page text + links without a DOM (works in the panel, the background worker and tests).
export function arxivIdsIn(...texts) {
  const found = [];
  for (const t of texts) for (const rx of ARXIV_REF) for (const m of String(t).matchAll(rx)) if (!found.includes(m[1])) found.push(m[1]);
  return found.slice(0, 30);
}
function htmlToPage(html) {
  const title = clean((html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1]);
  const links = [...html.matchAll(/<a\s[^>]*href\s*=\s*["']([^"']+)["']/gi)].map((m) => decode(m[1]));
  const body = html.replace(/<head[\s\S]*?<\/head>/i, ' ').replace(/<(script|style|noscript|svg|template)[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]+>/g, ' ');
  return { title, links, text: clean(body) };
}

const encodeQuery = (q) => encodeURIComponent(q).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase()).replace(/%20/g, '+');

// ---------------------------------------------------------------- the tools
let lastS2Call = 0;
export function makeTools({ httpGet = browserHttpGet, webFetch = browserWebFetch, today = localToday, store = chromeStore, readTab = null, callModel = null, skimSchema = null } = {}) {
  return {
    // tool 1
    async search_arxiv({ query, max_results = 5, sort_by = 'relevance' }) {
      const terms = (query.match(/[\p{L}\p{N}_-]+/gu) || []).slice(0, 8);
      if (!terms.length) throw new ToolError(`The query "${query}" has no searchable words.`, 'Use plain topic keywords, e.g. "speculative decoding".');
      const search = terms.map((t) => 'all:' + encodeURIComponent(t)).join('+AND+');
      const order = sort_by === 'newest' ? 'submittedDate' : 'relevance';
      const papers = parseEntries(await httpGet(`${ARXIV_API}?search_query=${search}&start=0&max_results=${max_results}&sortBy=${order}&sortOrder=descending`));
      if (!papers.length) throw new ToolError(`No arXiv papers found for "${query}".`, 'Try fewer or broader keywords (2-3 words), or check the spelling.');
      return {
        query, sort_by, count: papers.length,
        papers: papers.map((p) => ({
          arxiv_id: p.arxiv_id, title: p.title, authors: more(p.authors, 3), published: p.published,
          summary: p.abstract.slice(0, 300) + (p.abstract.length > 300 ? '...' : ''), url: p.url
        }))
      };
    },

    // tool 2
    async latest_papers({ area = '', topic = '', days_back = 7, keywords = '', max_results = 10 }) {
      if (!!area === !!topic.trim()) {
        throw new ToolError(area ? 'Give exactly one of area or topic.' : 'Give an area or a topic.', 'Use {"area": "llm_agents"} for a preset area, or {"topic": "dynamic pricing"} for anything else.');
      }
      if (topic && !(topic.match(/[\p{L}\p{N}_-]+/gu) || []).length) throw new ToolError(`The topic "${topic}" has no searchable words.`, 'Use plain words, e.g. "graph neural networks".');
      const end = today(), start = shiftDays(end, -days_back);
      const url = `${ARXIV_API}?search_query=${encodeQuery(latestQuery(start, end, area, topic, keywords))}&start=0&max_results=${max_results}&sortBy=submittedDate&sortOrder=descending`;
      const papers = parseEntries(await httpGet(url));
      const label = area || `"${topic}"`;
      if (!papers.length) {
        throw new ToolError(`No new papers for ${label} in the last ${days_back} days${keywords ? ` with "${keywords}"` : ''}.`, 'Try a larger days_back (arXiv does not publish on weekends), fewer keywords, or broader topic words.');
      }
      return {
        [area ? 'area' : 'topic']: area || topic, from_date: start, to_date: end, keywords, count: papers.length,
        papers: papers.map((p) => ({
          arxiv_id: p.arxiv_id, title: p.title, authors: more(p.authors, 3), published: p.published, primary_category: p.primary_category,
          summary: p.abstract.slice(0, 250) + (p.abstract.length > 250 ? '...' : ''), url: p.url
        }))
      };
    },

    // tool 3
    async get_arxiv_paper({ arxiv_id }) {
      const id = normalizeArxivId(arxiv_id);
      const papers = parseEntries(await httpGet(`${ARXIV_API}?id_list=${encodeURIComponent(id)}&max_results=1`));
      if (!papers.length || !papers[0].title) throw new ToolError(`No arXiv paper exists with id "${id}".`, 'Check the id, or use search_arxiv to find the paper by its title.');
      const p = papers[0];
      return { ...p, authors: more(p.authors, 10), abstract: p.abstract.slice(0, 1500) };
    },

    // tool 4
    async get_citation_counts({ arxiv_ids }) {
      const ids = arxiv_ids.map((raw, i) => {
        try { return normalizeArxivId(raw).replace(/v\d+$/, ''); } catch (e) { throw new ToolError(`arxiv_ids[${i}]: ${e.message}`, e.hint); }
      });
      const wait = 1100 - (Date.now() - lastS2Call);
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      lastS2Call = Date.now();
      const { status, text } = await webFetch(S2_BATCH, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids: ids.map((i) => `ARXIV:${i}`) }) });
      if (status === 429) throw new ToolError('Semantic Scholar is rate-limiting requests right now (free tier).', 'Wait a moment and try once more; if it fails again, answer without citation counts and say so.');
      if (status !== 200) throw new ToolError(`Semantic Scholar answered with HTTP ${status}.`, 'Try once more, or answer without citation counts and say so.');
      const rows = JSON.parse(text);
      return {
        source: 'Semantic Scholar',
        papers: ids.map((id, i) => (rows[i] == null
          ? { arxiv_id: id, found: false, note: 'Not in Semantic Scholar yet (very new papers take a few days).' }
          : { arxiv_id: id, found: true, title: rows[i].title, year: rows[i].year, citation_count: rows[i].citationCount, influential_citation_count: rows[i].influentialCitationCount, venue: rows[i].venue || '' }))
      };
    },

    // tool 5
    async read_page({ url }) {
      const u = url.trim();
      let page;
      if (u.toLowerCase() === 'current_page') {
        if (!readTab) throw new ToolError('There is no current page to read here.', 'Tell the user to open the page in Chrome, click the Paper Scout icon on that tab, and ask again.');
        page = await readTab();
      } else {
        checkPublicUrl(u); // guardrail: public https pages only
        const { status, text } = await webFetch(u);
        if ([401, 403, 429, 503].includes(status)) throw new ToolError(`The site refused the request (HTTP ${status}); some sites, like Medium, block this.`, 'Tell the user to open the page in Chrome, click the Paper Scout icon on that tab and ask about "current_page".');
        if (status !== 200) throw new ToolError(`The page answered with HTTP ${status}.`, 'Check the link, or ask the user for another one.');
        page = { url: u, ...htmlToPage(text) };
      }
      const text = clean(page.text);
      return { url: page.url, title: page.title, arxiv_ids: arxivIdsIn((page.links || []).join(' '), text), word_count: text ? text.split(' ').length : 0, text: text.slice(0, 4000) };
    },

    // tool 6 (the Paper Skim pipeline)
    async skim_paper({ arxiv_id }) {
      if (!callModel || !skimSchema) throw new ToolError('skim_paper is not available here.', 'Use get_arxiv_paper for the abstract instead.');
      const paper = await this.get_arxiv_paper({ arxiv_id });
      const r = await skimSource(skimSchema, paper.title, paper.abstract, callModel);
      if (!r.valid) throw new ToolError('The summary card failed validation twice: ' + r.errors.slice(0, 5).join('; '), 'Use get_arxiv_paper to give the user the plain abstract instead.');
      return { arxiv_id: paper.arxiv_id, card: r.card, validation: { valid: true, attempts: r.attempts, first_try_errors: r.first_try_errors } };
    },

    // tool 7
    async days_between({ start_date, end_date = 'today' }) {
      const now = today();
      const a = parseDate(start_date, 'start_date', now), b = parseDate(end_date, 'end_date', now);
      const days = Math.round((b.t - a.t) / 86400000);
      return { start_date: a.iso, end_date: b.iso, days, weeks: round(days / 7, 1), years: round(days / 365.25, 2) };
    },

    // tool 8
    async save_reading_list({ list_name, papers }) {
      const name = list_name.trim();
      const cleanPapers = papers.map((p, i) => {
        let id;
        try { id = normalizeArxivId(p.arxiv_id); } catch (e) { throw new ToolError(`papers[${i}]: ${e.message}`, e.hint); }
        return { arxiv_id: id.replace(/v\d+$/, ''), title: p.title.trim(), note: (p.note || '').trim() };
      });
      const lists = await store.get();
      const current = lists[name] || (lists[name] = []);
      const have = new Set(current.map((p) => p.arxiv_id));
      let added = 0, skipped = 0;
      const stamp = new Date().toISOString().slice(0, 19);
      for (const p of cleanPapers) {
        if (have.has(p.arxiv_id)) { skipped++; continue; }
        current.push({ ...p, saved_at: stamp });
        have.add(p.arxiv_id);
        added++;
      }
      await store.set(lists);
      return { list_name: name, added, skipped_duplicates: skipped, total_in_list: current.length, saved_to: 'Reading lists (this browser)' };
    }
  };
}
