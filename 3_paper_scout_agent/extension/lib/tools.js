// The 4 custom tools of Paper Scout (schemas in agent/tools.json). Mirrors python/tools.py.
// A tool throws ToolError(message, hint) when something is wrong; the agent loop turns that into
// {"error", "hint"} and sends it back to the model so it can fix its arguments.

export class ToolError extends Error {
  constructor(message, hint = '') { super(message); this.hint = hint; }
}

const ARXIV_API = 'https://export.arxiv.org/api/query';
const NEW_ID = /^\d{4}\.\d{4,5}(v\d+)?$/;
const OLD_ID = /^[a-z][a-z-]*(\.[A-Za-z-]{2,})?\/\d{7}(v\d+)?$/;

// ---------------------------------------------------------------- browser defaults (swappable in tests)
let lastArxivCall = 0;
async function browserHttpGet(url) {
  const wait = 3000 - (Date.now() - lastArxivCall); // arXiv asks for at most one request every 3 s
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastArxivCall = Date.now();
  let res;
  try { res = await fetch(url); }
  catch (e) {
    throw new ToolError(`Could not reach arXiv (${e.message}).`, 'This is a network problem, not your arguments. Try the same call once more; if it fails again, tell the user that arXiv is unreachable right now.');
  }
  if (!res.ok) throw new ToolError(`arXiv answered with HTTP ${res.status}.`, 'arXiv may be busy. Try the same call once more; if it fails again, tell the user.');
  return res.text();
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

// ---------------------------------------------------------------- the tools
export function makeTools({ httpGet = browserHttpGet, today = localToday, store = chromeStore } = {}) {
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
    async get_arxiv_paper({ arxiv_id }) {
      const id = normalizeArxivId(arxiv_id);
      const papers = parseEntries(await httpGet(`${ARXIV_API}?id_list=${encodeURIComponent(id)}&max_results=1`));
      if (!papers.length || !papers[0].title) throw new ToolError(`No arXiv paper exists with id "${id}".`, 'Check the id, or use search_arxiv to find the paper by its title.');
      const p = papers[0];
      return { ...p, authors: more(p.authors, 10), abstract: p.abstract.slice(0, 1500) };
    },

    // tool 3
    async days_between({ start_date, end_date = 'today' }) {
      const now = today();
      const a = parseDate(start_date, 'start_date', now), b = parseDate(end_date, 'end_date', now);
      const days = Math.round((b.t - a.t) / 86400000);
      return { start_date: a.iso, end_date: b.iso, days, weeks: round(days / 7, 1), years: round(days / 365.25, 2) };
    },

    // tool 4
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
