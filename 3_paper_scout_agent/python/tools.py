"""The 8 custom tools of Paper Scout. Schemas and descriptions live in extension/agent/tools.json
(shared with the Chrome extension); this file has the Python implementations.

Every tool returns a JSON-able dict. When something goes wrong it raises ToolError(message, hint):
the agent loop turns that into {"error": ..., "hint": ...} and sends it back to the model, so the
model can fix its arguments instead of the program crashing.
"""
from __future__ import annotations

import ipaddress
import json
import re
import socket
import time
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from datetime import date, datetime, timedelta
from html.parser import HTMLParser

import llm
import skim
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
S2_BATCH = "https://api.semanticscholar.org/graph/v1/paper/batch?fields=title,year,citationCount,influentialCitationCount,venue"
ARXIV_REF = [re.compile(r"arxiv\.org/(?:abs|pdf|html)/(\d{4}\.\d{4,5})", re.I), re.compile(r"arxiv[:\s]\s*(\d{4}\.\d{4,5})", re.I)]
BROWSER_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36"

# Set by the agent loop: which model skim_paper uses, and how it calls the LLM (tests swap call_llm).
CONTEXT = {"model": llm.DEFAULT_MODEL, "call_llm": None}


class ToolError(Exception):
    def __init__(self, message: str, hint: str = ""):
        super().__init__(message)
        self.hint = hint


# ---------------------------------------------------------------- arXiv access (swappable in tests)
_last_arxiv_call = 0.0


ARXIV_BUSY_WAITS = (5, 15)  # arXiv rate limits (429) and overload (503): wait and retry inside the tool first


def http_get(url: str) -> str:
    """GET an arXiv URL politely: at most one request every 3 seconds (arXiv's rule), and if arXiv says
    429 "too many requests" or 503 "busy", wait (honouring Retry-After) and try again before giving up."""
    global _last_arxiv_call
    for attempt, backoff in enumerate((0,) + ARXIV_BUSY_WAITS):
        wait = max(3.0 - (time.time() - _last_arxiv_call), 0)
        if attempt:
            wait = max(wait, backoff)
        if wait:
            time.sleep(wait)
        _last_arxiv_call = time.time()
        try:
            return _http_get_once(url)
        except urllib.error.HTTPError as e:
            if e.code not in (429, 503) or attempt == len(ARXIV_BUSY_WAITS):
                raise ToolError(f"arXiv answered with HTTP {e.code} (it is rate-limiting or busy).",
                                "Wait a moment and try once more, or try a different tool; if it fails again, "
                                "tell the user that arXiv is busy right now.") from e
            retry_after = str((e.headers or {}).get("Retry-After", ""))
            if retry_after.isdigit():
                time.sleep(min(int(retry_after), 30))


def _http_get_once(url: str) -> str:
    req = urllib.request.Request(url, headers={"User-Agent": "PaperScout/1.0"})
    try:
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:
                return resp.read().decode("utf-8", errors="replace")
        except urllib.error.HTTPError:
            raise
        except urllib.error.URLError as e:
            # Some Windows Python installs cannot verify arXiv's certificate chain (CERTIFICATE_VERIFY_FAILED).
            # The arXiv API is public and read-only (no key or personal data is sent), so retry over plain http.
            if "CERTIFICATE_VERIFY_FAILED" not in str(e) or not url.startswith("https://"):
                raise
            req = urllib.request.Request("http://" + url[len("https://"):], headers=req.headers)
            with urllib.request.urlopen(req, timeout=30) as resp:
                return resp.read().decode("utf-8", errors="replace")
    except urllib.error.HTTPError:
        raise
    except (urllib.error.URLError, OSError) as e:
        raise ToolError(f"Could not reach arXiv ({e}).",
                        "This is a network problem, not your arguments. Try the same call once more; "
                        "if it fails again, tell the user that arXiv is unreachable right now.") from e


def today() -> date:
    return date.today()


resolve_host = socket.getaddrinfo  # swappable in tests


def check_public_url(url: str) -> str:
    """Guardrail for read_page: only public https:// pages, never localhost, file: or private/internal IPs.
    Returns the cleaned URL or raises ToolError."""
    u = url.strip()
    parts = urllib.parse.urlsplit(u)
    if parts.scheme.lower() != "https":
        raise ToolError(f'Only https:// web pages can be read (got "{u[:80]}").',
                        'Give a full public link that starts with https://, e.g. a Medium or blog post.')
    host = (parts.hostname or "").lower().rstrip(".")
    blocked = ToolError(f'"{host or u}" is a local or private address; only public websites can be read.',
                        "Give a public https:// link, e.g. a Medium or blog post.")
    if not host or host == "localhost" or host.endswith((".localhost", ".local", ".internal", ".lan")):
        raise blocked
    try:
        ips = {ipaddress.ip_address(host)}
    except ValueError:  # a name: check every address it resolves to
        try:
            ips = {ipaddress.ip_address(info[4][0].split("%")[0]) for info in resolve_host(host, parts.port or 443)}
        except (socket.gaierror, OSError):
            raise ToolError(f'Could not find the website "{host}".', "Check the link for typos.") from None
    if any(ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_reserved or ip.is_multicast or ip.is_unspecified
           for ip in ips):
        raise blocked
    return u


class _SafeRedirect(urllib.request.HTTPRedirectHandler):
    """Re-checks every redirect, so a public page cannot bounce the request to a private address."""
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        check_public_url(newurl)
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def web_fetch(url: str, data: bytes | None = None, headers: dict | None = None, safe: bool = False) -> tuple[int, str]:
    """GET (or POST when data is given) any URL -> (status, body). Network failures raise ToolError.
    safe=True re-checks redirects with check_public_url (used by read_page)."""
    req = urllib.request.Request(url, data=data, headers={"User-Agent": "PaperScout/1.0", **(headers or {})},
                                 method="POST" if data is not None else "GET")
    opener = urllib.request.build_opener(_SafeRedirect) if safe else urllib.request.build_opener()
    try:
        with opener.open(req, timeout=30) as resp:
            return resp.status, resp.read().decode("utf-8", errors="replace")
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode("utf-8", errors="replace")
    except (urllib.error.URLError, OSError) as e:
        raise ToolError(f"Could not reach {urllib.parse.urlsplit(url).netloc} ({e}).",
                        "This is a network problem, not your arguments. Try once more; if it fails again, tell the user.") from e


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


# ---------------------------------------------------------------- tool 2: latest_papers
# Research areas -> arXiv categories, plus terms a paper must mention (empty = the whole category).
AREAS = {
    "llm_agents": (["cs.AI", "cs.CL", "cs.MA", "cs.LG"], ["agent", "agents", "agentic", '"tool use"', '"multi-agent"']),
    "llms": (["cs.CL", "cs.AI", "cs.LG"], ['"large language model"', '"large language models"', "LLM", "LLMs"]),
    "data_science": (["stat.ML", "stat.AP", "stat.ME", "cs.LG", "cs.DB"], []),
    "retail_ecommerce": (["cs.IR", "cs.LG", "cs.AI", "stat.ML", "stat.AP", "econ.GN", "econ.EM"],
                         ["retail", '"e-commerce"', "ecommerce", '"demand forecasting"', "recommender",
                          "pricing", '"supply chain"']),
    "ml_general": (["cs.LG", "stat.ML"], []),
}


def latest_query(start: date, end: date, area: str = "", topic: str = "", keywords: str = "") -> str:
    """arXiv search_query for a preset area OR a free topic, a date window and optional keywords
    (the extension builds exactly the same string)."""
    if area:
        cats, terms = AREAS[area]
        expr = "(" + " OR ".join(f"cat:{c}" for c in cats) + ")"
        if terms:
            expr += " AND (" + " OR ".join(f"all:{t}" for t in terms) + ")"
    else:
        expr = " AND ".join(f"all:{w}" for w in re.findall(r"[\w\-]+", topic)[:6])
    for w in re.findall(r"[\w\-]+", keywords)[:5]:
        expr += f" AND all:{w}"
    return expr + f" AND submittedDate:[{start:%Y%m%d}0000 TO {end:%Y%m%d}2359]"


def latest_papers(area: str = "", topic: str = "", days_back: int = 7, keywords: str = "", max_results: int = 10) -> dict:
    if bool(area) == bool(topic.strip()):
        raise ToolError("Give exactly one of area or topic." if area else "Give an area or a topic.",
                        'Use {"area": "llm_agents"} for a preset area, or {"topic": "dynamic pricing"} for anything else.')
    if topic and not re.findall(r"[\w\-]+", topic):
        raise ToolError(f'The topic "{topic}" has no searchable words.', 'Use plain words, e.g. "graph neural networks".')
    end = today()
    start = end - timedelta(days=days_back)
    query = urllib.parse.quote(latest_query(start, end, area, topic, keywords), safe="").replace("%20", "+")
    url = f"{ARXIV_API}?search_query={query}&start=0&max_results={max_results}&sortBy=submittedDate&sortOrder=descending"
    papers = _parse_entries(http_get(url))
    label = area or f'"{topic}"'
    if not papers:
        raise ToolError(f"No new papers for {label} in the last {days_back} days" + (f' with "{keywords}"' if keywords else "") + ".",
                        "Try a larger days_back (arXiv does not publish on weekends), fewer keywords, or broader topic words.")
    return {
        ("area" if area else "topic"): area or topic, "from_date": start.isoformat(), "to_date": end.isoformat(),
        "keywords": keywords, "count": len(papers),
        "papers": [{
            "arxiv_id": p["arxiv_id"], "title": p["title"],
            "authors": p["authors"][:3] + ([f"+{len(p['authors']) - 3} more"] if len(p["authors"]) > 3 else []),
            "published": p["published"], "primary_category": p["primary_category"],
            "summary": p["abstract"][:250] + ("..." if len(p["abstract"]) > 250 else ""), "url": p["url"],
        } for p in papers],
    }


# ---------------------------------------------------------------- tool 3: get_arxiv_paper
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


# ---------------------------------------------------------------- tool 4: get_citation_counts
_last_s2_call = 0.0


def get_citation_counts(arxiv_ids: list[str]) -> dict:
    global _last_s2_call
    ids = []
    for i, raw in enumerate(arxiv_ids):
        try:
            ids.append(re.sub(r"v\d+$", "", normalize_arxiv_id(raw)))
        except ToolError as e:
            raise ToolError(f"arxiv_ids[{i}]: {e}", e.hint) from None
    wait = 1.1 - (time.time() - _last_s2_call)
    if wait > 0:
        time.sleep(wait)
    _last_s2_call = time.time()
    status, body = web_fetch(S2_BATCH, json.dumps({"ids": [f"ARXIV:{i}" for i in ids]}).encode(), {"Content-Type": "application/json"})
    if status == 429:
        raise ToolError("Semantic Scholar is rate-limiting requests right now (free tier).",
                        "Wait a moment and try once more; if it fails again, answer without citation counts and say so.")
    if status != 200:
        raise ToolError(f"Semantic Scholar answered with HTTP {status}.", "Try once more, or answer without citation counts and say so.")
    rows = json.loads(body)
    papers = []
    for pid, r in zip(ids, rows):
        if r is None:
            papers.append({"arxiv_id": pid, "found": False, "note": "Not in Semantic Scholar yet (very new papers take a few days)."})
        else:
            papers.append({"arxiv_id": pid, "found": True, "title": r.get("title"), "year": r.get("year"),
                           "citation_count": r.get("citationCount"), "influential_citation_count": r.get("influentialCitationCount"),
                           "venue": r.get("venue") or ""})
    return {"source": "Semantic Scholar", "papers": papers}


# ---------------------------------------------------------------- tool 5: read_page
class _PageText(HTMLParser):
    SKIP = {"script", "style", "noscript", "svg", "head", "template"}

    def __init__(self):
        super().__init__()
        self.depth, self.parts, self.links, self.title, self._in_title = 0, [], [], "", False

    def handle_starttag(self, tag, attrs):
        if tag in self.SKIP:
            self.depth += 1
        if tag == "title":
            self._in_title = True
        if tag == "a":
            href = dict(attrs).get("href")
            if href:
                self.links.append(href)

    def handle_endtag(self, tag):
        if tag in self.SKIP and self.depth:
            self.depth -= 1
        if tag == "title":
            self._in_title = False

    def handle_data(self, data):
        if self._in_title:
            self.title += data
        elif not self.depth:
            self.parts.append(data)


def arxiv_ids_in(*texts: str) -> list[str]:
    found = []
    for t in texts:
        for rx in ARXIV_REF:
            for m in rx.finditer(t):
                if m.group(1) not in found:
                    found.append(m.group(1))
    return found[:30]


def read_page(url: str) -> dict:
    if url.strip().lower() == "current_page":
        raise ToolError('"current_page" only works in the Chrome extension.',
                        "In the command-line version, give the full https:// link of the page instead.")
    url = check_public_url(url)  # guardrail: public https pages only
    status, html = web_fetch(url, headers={"User-Agent": BROWSER_UA, "Accept": "text/html,application/xhtml+xml"}, safe=True)
    if status in (401, 403, 429, 503):
        raise ToolError(f"The site refused the request (HTTP {status}); some sites, like Medium, block scripts.",
                        "Tell the user to open the page in Chrome, click the Paper Scout icon on that tab and ask about \"current_page\".")
    if status != 200:
        raise ToolError(f"The page answered with HTTP {status}.", "Check the link, or ask the user for another one.")
    parser = _PageText()
    parser.feed(html)
    text = re.sub(r"\s+", " ", " ".join(parser.parts)).strip()
    return {"url": url.strip(), "title": re.sub(r"\s+", " ", parser.title).strip(),
            "arxiv_ids": arxiv_ids_in(" ".join(parser.links), text), "word_count": len(text.split()), "text": text[:4000]}


# ---------------------------------------------------------------- tool 6: skim_paper (the Paper Skim pipeline)
def skim_paper(arxiv_id: str) -> dict:
    paper = get_arxiv_paper(arxiv_id)
    call = CONTEXT["call_llm"] or (lambda system, messages: llm.stream_generate(CONTEXT["model"], system, messages)["text"])
    r = skim.skim_source(paper["title"], paper["abstract"], call)
    if not r["valid"]:
        raise ToolError("The summary card failed validation twice: " + "; ".join(r["errors"][:5]),
                        "Use get_arxiv_paper to give the user the plain abstract instead.")
    return {"arxiv_id": paper["arxiv_id"], "card": r["card"],
            "validation": {"valid": True, "attempts": r["attempts"], "first_try_errors": r["first_try_errors"]}}


# ---------------------------------------------------------------- tool 7: days_between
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


# ---------------------------------------------------------------- tool 8: save_reading_list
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
    "latest_papers": latest_papers,
    "get_arxiv_paper": get_arxiv_paper,
    "get_citation_counts": get_citation_counts,
    "read_page": read_page,
    "skim_paper": skim_paper,
    "days_between": days_between,
    "save_reading_list": save_reading_list,
}
