"""The 4 custom tools of Paper Scout. Schemas and descriptions live in extension/agent/tools.json
(shared with the Chrome extension); this file has the Python implementations.

Every tool returns a JSON-able dict. When something goes wrong it raises ToolError(message, hint):
the agent loop turns that into {"error": ..., "hint": ...} and sends it back to the model, so the
model can fix its arguments instead of the program crashing.
"""
from __future__ import annotations

import json
import re
import time
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from datetime import date, datetime

from llm import ROOT

try:  # optional: "pip install truststore" makes Python check certificates the way Windows/Chrome do
    import truststore
    truststore.inject_into_ssl()
except ImportError:
    pass

ARXIV_API = "https://export.arxiv.org/api/query"
NS = {"a": "http://www.w3.org/2005/Atom", "arxiv": "http://arxiv.org/schemas/atom"}
NEW_ID = re.compile(r"^\d{4}\.\d{4,5}(v\d+)?$")
OLD_ID = re.compile(r"^[a-z][a-z\-]*(\.[A-Za-z\-]{2,})?/\d{7}(v\d+)?$")
READING_LISTS = ROOT / "outputs" / "reading_lists.json"


class ToolError(Exception):
    def __init__(self, message: str, hint: str = ""):
        super().__init__(message)
        self.hint = hint


# ---------------------------------------------------------------- arXiv access (swappable in tests)
_last_arxiv_call = 0.0


def http_get(url: str) -> str:
    """GET a URL politely: arXiv asks for at most one request every 3 seconds."""
    global _last_arxiv_call
    wait = 3.0 - (time.time() - _last_arxiv_call)
    if wait > 0:
        time.sleep(wait)
    _last_arxiv_call = time.time()
    req = urllib.request.Request(url, headers={"User-Agent": "PaperScout/1.0 (EAG V4 course project)"})
    try:
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:
                return resp.read().decode("utf-8", errors="replace")
        except urllib.error.URLError as e:
            # Some Windows Python installs cannot verify arXiv's certificate chain (CERTIFICATE_VERIFY_FAILED).
            # The arXiv API is public and read-only (no key or personal data is sent), so retry over plain http.
            if "CERTIFICATE_VERIFY_FAILED" not in str(e) or not url.startswith("https://"):
                raise
            req = urllib.request.Request("http://" + url[len("https://"):], headers=req.headers)
            with urllib.request.urlopen(req, timeout=30) as resp:
                return resp.read().decode("utf-8", errors="replace")
    except (urllib.error.URLError, OSError) as e:
        raise ToolError(f"Could not reach arXiv ({e}).",
                        "This is a network problem, not your arguments. Try the same call once more; "
                        "if it fails again, tell the user that arXiv is unreachable right now.") from e


def today() -> date:
    return date.today()


def _text(el, path) -> str:
    found = el.find(path, NS)
    return re.sub(r"\s+", " ", found.text or "").strip() if found is not None else ""


def _parse_entries(xml: str) -> list[dict]:
    try:
        root = ET.fromstring(xml)
    except ET.ParseError as e:
        raise ToolError(f"arXiv sent a reply that could not be read ({e}).", "Try the call again.") from e
    papers = []
    for e in root.findall("a:entry", NS):
        raw_id = _text(e, "a:id")
        if "/api/errors" in raw_id or _text(e, "a:title") == "Error":
            raise ToolError(f"arXiv rejected the request: {_text(e, 'a:summary')}.",
                            'Check the arXiv id. It looks like "1706.03762" (new style) or "hep-th/9901001" (old style).')
        full_id = raw_id.split("/abs/")[-1]
        m = re.match(r"^(.*?)(v\d+)?$", full_id)
        pdf = next((l.get("href") for l in e.findall("a:link", NS) if l.get("title") == "pdf"), None)
        primary = e.find("arxiv:primary_category", NS)
        papers.append({
            "arxiv_id": m.group(1),
            "version": m.group(2) or "",
            "title": _text(e, "a:title"),
            "authors": [_text(a, "a:name") for a in e.findall("a:author", NS)],
            "published": _text(e, "a:published")[:10],
            "updated": _text(e, "a:updated")[:10],
            "primary_category": primary.get("term") if primary is not None else "",
            "categories": [c.get("term") for c in e.findall("a:category", NS)],
            "abstract": _text(e, "a:summary"),
            "url": f"https://arxiv.org/abs/{m.group(1)}",
            "pdf": pdf or f"https://arxiv.org/pdf/{m.group(1)}",
        })
    return papers


def normalize_arxiv_id(raw: str) -> str:
    """'arXiv:1706.03762v7', 'https://arxiv.org/abs/1706.03762' or '1706.03762' -> '1706.03762v7' / '1706.03762'."""
    s = raw.strip()
    m = re.search(r"arxiv\.org/(?:abs|pdf)/([^\s?#]+)", s, re.I)
    if m:
        s = re.sub(r"\.pdf$", "", m.group(1), flags=re.I)
    s = re.sub(r"^arxiv:\s*", "", s, flags=re.I)
    if not (NEW_ID.match(s) or OLD_ID.match(s)):
        raise ToolError(f'"{raw}" is not a valid arXiv id.',
                        'Use the arxiv_id field from a search_arxiv result, e.g. "1706.03762" '
                        '(new style, 4 digits, a dot, 4-5 digits) or "hep-th/9901001" (old style).')
    return s


# ---------------------------------------------------------------- tool 1: search_arxiv
def search_arxiv(query: str, max_results: int = 5, sort_by: str = "relevance") -> dict:
    terms = re.findall(r"[\w\-]+", query)[:8]
    if not terms:
        raise ToolError(f'The query "{query}" has no searchable words.',
                        'Use plain topic keywords, e.g. "speculative decoding".')
    search = "+AND+".join("all:" + urllib.parse.quote(t) for t in terms)
    order = "submittedDate" if sort_by == "newest" else "relevance"
    url = f"{ARXIV_API}?search_query={search}&start=0&max_results={max_results}&sortBy={order}&sortOrder=descending"
    papers = _parse_entries(http_get(url))
    if not papers:
        raise ToolError(f'No arXiv papers found for "{query}".',
                        "Try fewer or broader keywords (2-3 words), or check the spelling.")
    return {
        "query": query, "sort_by": sort_by, "count": len(papers),
        "papers": [{
            "arxiv_id": p["arxiv_id"],
            "title": p["title"],
            "authors": p["authors"][:3] + ([f"+{len(p['authors']) - 3} more"] if len(p["authors"]) > 3 else []),
            "published": p["published"],
            "summary": p["abstract"][:300] + ("..." if len(p["abstract"]) > 300 else ""),
            "url": p["url"],
        } for p in papers],
    }


# ---------------------------------------------------------------- tool 2: get_arxiv_paper
def get_arxiv_paper(arxiv_id: str) -> dict:
    pid = normalize_arxiv_id(arxiv_id)
    papers = _parse_entries(http_get(f"{ARXIV_API}?id_list={urllib.parse.quote(pid)}&max_results=1"))
    if not papers or not papers[0]["title"]:
        raise ToolError(f'No arXiv paper exists with id "{pid}".',
                        "Check the id, or use search_arxiv to find the paper by its title.")
    p = papers[0]
    p["authors"] = p["authors"][:10] + ([f"+{len(p['authors']) - 10} more"] if len(p["authors"]) > 10 else [])
    p["abstract"] = p["abstract"][:1500]
    return p


# ---------------------------------------------------------------- tool 3: days_between
def _parse_date(value: str, field: str) -> date:
    s = value.strip().lower()
    if s == "today":
        return today()
    m = re.match(r"^(\d{4}-\d{2}-\d{2})(t.*)?$", s)
    if m:
        try:
            return date.fromisoformat(m.group(1))
        except ValueError:
            pass
    raise ToolError(f'{field} "{value}" is not a valid date.',
                    'Use YYYY-MM-DD, e.g. "2017-06-12", or "today". Copy dates from the "published" field of a paper.')


def days_between(start_date: str, end_date: str = "today") -> dict:
    a, b = _parse_date(start_date, "start_date"), _parse_date(end_date, "end_date")
    days = (b - a).days
    return {"start_date": a.isoformat(), "end_date": b.isoformat(), "days": days,
            "weeks": round(days / 7, 1), "years": round(days / 365.25, 2)}


# ---------------------------------------------------------------- tool 4: save_reading_list
def save_reading_list(list_name: str, papers: list[dict]) -> dict:
    name = list_name.strip()
    clean = []
    for i, p in enumerate(papers):
        try:
            pid = normalize_arxiv_id(p["arxiv_id"])
        except ToolError as e:
            raise ToolError(f"papers[{i}]: {e}", e.hint) from None
        clean.append({"arxiv_id": re.sub(r"v\d+$", "", pid), "title": p["title"].strip(), "note": p.get("note", "").strip()})

    READING_LISTS.parent.mkdir(exist_ok=True)
    lists = json.loads(READING_LISTS.read_text(encoding="utf-8")) if READING_LISTS.exists() else {}
    current = lists.setdefault(name, [])
    have = {p["arxiv_id"] for p in current}
    added = skipped = 0
    stamp = datetime.now().isoformat(timespec="seconds")
    for p in clean:
        if p["arxiv_id"] in have:
            skipped += 1
            continue
        current.append({**p, "saved_at": stamp})
        have.add(p["arxiv_id"])
        added += 1
    READING_LISTS.write_text(json.dumps(lists, indent=2, ensure_ascii=False), encoding="utf-8")

    slug = re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-") or "list"
    md = READING_LISTS.parent / f"reading_list_{slug}.md"
    md.write_text(f"# Reading list: {name}\n\n" + "\n".join(
        f"- [{p['title']}](https://arxiv.org/abs/{p['arxiv_id']}) ({p['arxiv_id']})" + (f" - {p['note']}" if p["note"] else "")
        for p in current) + "\n", encoding="utf-8")
    return {"list_name": name, "added": added, "skipped_duplicates": skipped, "total_in_list": len(current),
            "saved_to": f"outputs/{md.name}"}


FUNCTIONS = {
    "search_arxiv": search_arxiv,
    "get_arxiv_paper": get_arxiv_paper,
    "days_between": days_between,
    "save_reading_list": save_reading_list,
}
