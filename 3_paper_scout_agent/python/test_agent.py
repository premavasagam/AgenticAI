"""Offline tests for Paper Scout: no API key and no internet needed.

The LLM is replaced by a scripted fake and arXiv by a sample Atom feed, so we can check the loop,
the history it sends, the argument validation and the error messages.
Run:  python python/test_agent.py
"""
import json
import sys
import tempfile
import unittest
from datetime import date
from pathlib import Path

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).parent))

import agent  # noqa: E402
import tools  # noqa: E402

FEED = """<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:arxiv="http://arxiv.org/schemas/atom">
  <entry>
    <id>http://arxiv.org/abs/1706.03762v7</id>
    <updated>2023-08-02T00:41:18Z</updated>
    <published>2017-06-12T17:57:34Z</published>
    <title>Attention Is All You
      Need</title>
    <summary>The dominant sequence transduction models are based on complex recurrent or convolutional neural networks.</summary>
    <author><name>Ashish Vaswani</name></author><author><name>Noam Shazeer</name></author>
    <author><name>Niki Parmar</name></author><author><name>Jakob Uszkoreit</name></author>
    <link title="pdf" href="http://arxiv.org/pdf/1706.03762v7" rel="related" type="application/pdf"/>
    <arxiv:primary_category term="cs.CL"/><category term="cs.CL"/><category term="cs.LG"/>
  </entry>
</feed>"""
EMPTY = '<feed xmlns="http://www.w3.org/2005/Atom"></feed>'
ERROR = """<feed xmlns="http://www.w3.org/2005/Atom"><entry><id>http://arxiv.org/api/errors#incorrect_id_format_for_1706.3762</id>
<title>Error</title><summary>incorrect id format for 1706.3762</summary></entry></feed>"""


class Fake:
    """A scripted LLM: returns the given replies in order and records the history it was sent."""
    def __init__(self, replies):
        self.replies, self.seen = list(replies), []

    def __call__(self, history, on_text, on_busy):
        self.seen.append([dict(m) for m in history])
        text = self.replies.pop(0)
        on_text(text)
        return {"text": text, "usage": {"input": 100, "output": 20}, "ttft_s": 0.1, "total_s": 0.2}


class Base(unittest.TestCase):
    def setUp(self):
        self.urls = []
        self._get, self._today, self._lists = tools.http_get, tools.today, tools.READING_LISTS
        self._fetch, self._call, self._resolve = tools.web_fetch, tools.CONTEXT["call_llm"], tools.resolve_host
        tools.resolve_host = lambda host, port: [(2, 1, 6, "", ("93.184.216.34", port))]  # a public address
        tools._last_s2_call = 0.0
        tools.today = lambda: date(2026, 12, 25)
        self.tmp = tempfile.TemporaryDirectory()
        tools.READING_LISTS = Path(self.tmp.name) / "outputs" / "reading_lists.json"
        self.feed(FEED)

    def feed(self, xml):
        def get(url):
            self.urls.append(url)
            return xml
        tools.http_get = get

    def tearDown(self):
        tools.http_get, tools.today, tools.READING_LISTS = self._get, self._today, self._lists
        tools.web_fetch, tools.CONTEXT["call_llm"], tools.resolve_host = self._fetch, self._call, self._resolve
        self.tmp.cleanup()


class Prompt(unittest.TestCase):
    def test_prompt_lists_every_tool_with_schema(self):
        for t in agent.TOOL_SPECS:
            self.assertIn(f". {t['name']}\n", agent.SYSTEM_PROMPT)
            self.assertIn(agent._compact(t["parameters"]), agent.SYSTEM_PROMPT)
        self.assertNotIn("{{", agent.SYSTEM_PROMPT)
        self.assertEqual(len(agent.TOOL_SPECS), 8)


class Replies(unittest.TestCase):
    def test_tool_call_and_answer_shapes(self):
        r, e = agent.parse_agent_reply('{"reasoning":"need papers","tool_name":"search_arxiv","tool_arguments":{"query":"rag"}}')
        self.assertEqual((e, r["tool_name"]), ([], "search_arxiv"))
        r, e = agent.parse_agent_reply('```json\n{"reasoning":"done","answer":"Here."}\n```')
        self.assertEqual((e, r["answer"]), ([], "Here."))

    def test_bad_replies_explain_what_is_wrong(self):
        self.assertIn("not valid JSON", agent.parse_agent_reply('{"reasoning": "x", "answer": }')[1][0])
        self.assertIn("neither", " ".join(agent.parse_agent_reply('{"reasoning":"x"}')[1]))
        self.assertIn("both", " ".join(agent.parse_agent_reply('{"reasoning":"x","tool_name":"a","answer":"b"}')[1]))
        self.assertIn('"reasoning" is required', agent.parse_agent_reply('{"answer":"b"}')[1][0])
        self.assertIn("JSON object like", " ".join(agent.parse_agent_reply('{"reasoning":"x","tool_name":"a","tool_arguments":"rag"}')[1]))


class RunTool(Base):
    def test_unknown_tool_lists_the_real_ones(self):
        r = agent.run_tool("get_weather", {"city": "Mumbai"})
        self.assertIn("Unknown tool", r["error"])
        self.assertIn("search_arxiv", r["hint"])

    def test_schema_errors_come_with_schema_and_example(self):
        r = agent.run_tool("search_arxiv", {"query": "rag", "max_results": 50, "sort": "new"})
        self.assertIn("tool_arguments.max_results: must be <= 10", r["error"])
        self.assertIn("tool_arguments.sort: unexpected property", r["error"])
        self.assertIn("Example:", r["hint"])
        self.assertEqual(self.urls, [])  # nothing was sent to arXiv

    def test_defaults_are_applied(self):
        agent.run_tool("search_arxiv", {"query": "speculative decoding"})
        self.assertIn("max_results=5", self.urls[0])
        self.assertIn("sortBy=relevance", self.urls[0])
        self.assertIn("all:speculative+AND+all:decoding", self.urls[0])


class Tools(Base):
    def test_search_parses_and_trims(self):
        r = tools.search_arxiv("attention", 3, "newest")
        p = r["papers"][0]
        self.assertEqual((p["arxiv_id"], p["title"], p["published"]), ("1706.03762", "Attention Is All You Need", "2017-06-12"))
        self.assertEqual(p["authors"], ["Ashish Vaswani", "Noam Shazeer", "Niki Parmar", "+1 more"])
        self.assertIn("sortBy=submittedDate", self.urls[0])

    def test_search_no_results_gives_a_hint(self):
        self.feed(EMPTY)
        with self.assertRaises(tools.ToolError) as c:
            tools.search_arxiv("zzqx flarb")
        self.assertIn("broader keywords", c.exception.hint)

    def test_get_paper_accepts_links_and_reports_bad_ids(self):
        p = tools.get_arxiv_paper("https://arxiv.org/abs/1706.03762v7")
        self.assertEqual((p["arxiv_id"], p["primary_category"], p["version"]), ("1706.03762", "cs.CL", "v7"))
        with self.assertRaises(tools.ToolError) as c:
            tools.get_arxiv_paper("attention paper")
        self.assertIn("not a valid arXiv id", str(c.exception))
        self.feed(ERROR)
        with self.assertRaises(tools.ToolError) as c:
            tools.get_arxiv_paper("1706.3762")
        self.assertIn("incorrect id format", str(c.exception))

    def test_days_between(self):
        self.assertEqual(tools.days_between("2017-06-12")["days"], 3483)
        self.assertEqual(tools.days_between("2018-10-11", "2017-06-12")["days"], -486)
        self.assertEqual(tools.days_between("2017-06-12T17:57:34Z", "2017-06-13")["days"], 1)
        with self.assertRaises(tools.ToolError) as c:
            tools.days_between("June 12 2017")
        self.assertIn("YYYY-MM-DD", c.exception.hint)

    def test_save_reading_list_skips_duplicates(self):
        p = [{"arxiv_id": "1706.03762v7", "title": "Attention Is All You Need"}]
        self.assertEqual(tools.save_reading_list("Transformers", p)["added"], 1)
        r = tools.save_reading_list("Transformers", p + [{"arxiv_id": "1810.04805", "title": "BERT", "note": "encoder"}])
        self.assertEqual((r["added"], r["skipped_duplicates"], r["total_in_list"]), (1, 1, 2))
        md = (tools.READING_LISTS.parent / "reading_list_transformers.md").read_text(encoding="utf-8")
        self.assertIn("(1810.04805) - encoder", md)
        with self.assertRaises(tools.ToolError):
            tools.save_reading_list("X", [{"arxiv_id": "not-an-id", "title": "Nope"}])


BLOG = """<html><head><title>LLM Powered Agents | Blog</title><script>var x = "arxiv.org/abs/9999.99999";</script></head>
<body><h1>Agents</h1><p>ReAct (<a href="https://arxiv.org/abs/2210.03629">Yao et al.</a>) and Reflexion, see arXiv:2303.11366.</p>
<p>Also <a href="https://arxiv.org/pdf/2210.03629v3">the PDF</a>.</p></body></html>"""
GOOD_CARD = {"title": "Attention Is All You Need", "tldr": "Introduces the Transformer, built only on attention, no recurrence.",
             "problem": "Sequence models rely on recurrence.", "method": "Attention-only encoder-decoder.",
             "key_results": [{"claim": "Recurrent models dominate", "evidence_quote": "The dominant sequence transduction models are based on complex recurrent"}],
             "limitations": [], "difficulty": "advanced", "read_time_min": 30, "tags": ["transformers"]}


class ArxivBusy(unittest.TestCase):
    def test_http_get_waits_and_retries_on_429(self):
        import urllib.error
        calls, sleeps = [], []
        def fake_once(url):
            calls.append(url)
            if len(calls) < 3:
                raise urllib.error.HTTPError(url, 429, "Too Many Requests", {}, None)
            return "<feed/>"
        old = tools._http_get_once, tools.time.sleep
        tools._http_get_once, tools.time.sleep = fake_once, sleeps.append
        try:
            self.assertEqual(tools.http_get("https://export.arxiv.org/api/query?x"), "<feed/>")
            self.assertEqual(len(calls), 3)
            self.assertGreaterEqual(sleeps[-1], 15)
            calls.clear()
            tools._http_get_once = lambda url: (_ for _ in ()).throw(urllib.error.HTTPError(url, 429, "busy", {}, None))
            with self.assertRaises(tools.ToolError) as c:
                tools.http_get("https://export.arxiv.org/api/query?x")
            self.assertIn("HTTP 429", str(c.exception))
        finally:
            tools._http_get_once, tools.time.sleep = old


class NewTools(Base):
    def test_latest_papers_area_and_topic(self):
        r = tools.latest_papers(area="retail_ecommerce", keywords="forecasting")
        self.assertEqual((r["area"], r["from_date"], r["to_date"]), ("retail_ecommerce", "2026-12-18", "2026-12-25"))
        self.assertIn("sortBy=submittedDate", self.urls[0])
        self.assertIn("cat%3Acs.IR", self.urls[0])
        self.assertIn("submittedDate%3A%5B202612180000+TO+202612252359%5D", self.urls[0])
        r = tools.latest_papers(topic="graph neural networks", days_back=10)
        self.assertEqual(r["topic"], "graph neural networks")
        self.assertIn("all%3Agraph+AND+all%3Aneural+AND+all%3Anetworks", self.urls[1])
        with self.assertRaises(tools.ToolError) as c:
            tools.latest_papers()
        self.assertIn('{"area": "llm_agents"}', c.exception.hint)
        with self.assertRaises(tools.ToolError):
            tools.latest_papers(area="llms", topic="rag")
        self.feed(EMPTY)
        with self.assertRaises(tools.ToolError) as c:
            tools.latest_papers(area="llms", days_back=1)
        self.assertIn("weekends", c.exception.hint)

    def test_latest_query_matches_the_extension(self):
        q = tools.latest_query(date(2026, 12, 18), date(2026, 12, 25), "retail_ecommerce", "", "demand forecasting")
        self.assertTrue(q.startswith("(cat:cs.IR OR cat:cs.LG"))
        self.assertTrue(q.endswith("AND all:demand AND all:forecasting AND submittedDate:[202612180000 TO 202612252359]"))

    def test_citation_counts(self):
        sent = []
        def fetch(url, data=None, headers=None):
            sent.append(json.loads(data))
            return 200, json.dumps([{"title": "Attention Is All You Need", "year": 2017, "citationCount": 150000, "influentialCitationCount": 15000, "venue": "NeurIPS"}, None])
        tools.web_fetch = fetch
        r = tools.get_citation_counts(["1706.03762v7", "2612.40677"])
        self.assertEqual(sent[0], {"ids": ["ARXIV:1706.03762", "ARXIV:2612.40677"]})
        self.assertEqual((r["papers"][0]["citation_count"], r["papers"][1]["found"]), (150000, False))
        tools.web_fetch = lambda *a, **k: (429, "")
        with self.assertRaises(tools.ToolError) as c:
            tools.get_citation_counts(["1706.03762"])
        self.assertIn("without citation counts", c.exception.hint)
        with self.assertRaises(tools.ToolError):
            tools.get_citation_counts(["attention"])

    def test_read_page_finds_arxiv_links_and_mentions(self):
        tools.web_fetch = lambda url, data=None, headers=None, safe=False: (200, BLOG)
        r = tools.read_page("https://example.com/agents")
        self.assertEqual(r["title"], "LLM Powered Agents | Blog")
        self.assertEqual(r["arxiv_ids"], ["2210.03629", "2303.11366"])  # links first, then text; script ignored
        self.assertNotIn("var x", r["text"])
        tools.web_fetch = lambda *a, **k: (403, "")
        with self.assertRaises(tools.ToolError) as c:
            tools.read_page("https://medium.com/x")
        self.assertIn("current_page", c.exception.hint)
        with self.assertRaises(tools.ToolError) as c:
            tools.read_page("current_page")
        self.assertIn("https://", c.exception.hint)

    def test_read_page_only_reads_public_https_pages(self):
        tools.web_fetch = lambda *a, **k: self.fail("blocked URLs must not be fetched")
        for bad in ("http://example.com/post", "file:///C:/Users/HP/secrets.txt", "https://localhost:8080/admin",
                    "https://127.0.0.1/", "https://192.168.1.10/router", "https://10.0.0.5/", "https://169.254.169.254/latest",
                    "https://[::1]/", "https://printer.local/"):
            with self.assertRaises(tools.ToolError, msg=bad) as c:
                tools.read_page(bad)
            self.assertIn("https://", c.exception.hint)
        tools.resolve_host = lambda host, port: [(2, 1, 6, "", ("10.1.2.3", port))]  # a name that points inside
        with self.assertRaises(tools.ToolError) as c:
            tools.read_page("https://intranet.example.com/")
        self.assertIn("private", str(c.exception))

    def test_skim_paper_validates_and_retries_once(self):
        bad = dict(GOOD_CARD, key_results=[{"claim": "x is great", "evidence_quote": "this sentence is not in the abstract at all"}])
        replies = [json.dumps(bad), json.dumps(GOOD_CARD)]
        seen = []
        def call(system, messages):
            seen.append(len(messages))
            return replies.pop(0)
        tools.CONTEXT["call_llm"] = call
        r = tools.skim_paper("1706.03762")
        self.assertEqual((r["validation"]["attempts"], r["card"]["difficulty"]), (2, "advanced"))
        self.assertIn("[grounding]", r["validation"]["first_try_errors"][0])
        self.assertEqual(seen, [1, 3])  # the retry carried the bad reply + the errors
        tools.CONTEXT["call_llm"] = lambda s, m: "not json"
        with self.assertRaises(tools.ToolError) as c:
            tools.skim_paper("1706.03762")
        self.assertIn("failed validation twice", str(c.exception))


class Loop(Base):
    def test_full_loop_carries_all_history_and_recovers(self):
        fake = Fake([
            '{"reasoning": "I need the paper date first.", "tool_name": "get_arxiv_paper", "tool_arguments": {"arxiv_id": "1706.03762"}}',
            'Sure! The paper is from 2017.',  # not JSON -> format error, sent back to the model
            '{"reasoning": "Published 2017-06-12; I must compute the age.", "tool_name": "days_between", "tool_arguments": {"start_date": "12/06/2017"}}',
            '{"reasoning": "Wrong date format; use the published field.", "tool_name": "days_between", "tool_arguments": {"start_date": "2017-06-12"}}',
            '{"reasoning": "I have the title and the exact age.", "answer": "Attention Is All You Need (1706.03762) is 3483 days old."}',
        ])
        events = []
        run = agent.run_agent("How old is 1706.03762?", call_llm=fake, on_event=events.append)
        self.assertEqual(run["status"], "answered")
        self.assertIn("3483", run["answer"])
        # every call got the whole history so far: 1, 3, 5, 7, 9 messages
        self.assertEqual([len(h) for h in fake.seen], [1, 3, 5, 7, 9])
        self.assertTrue(fake.seen[1][2]["text"].startswith("TOOL RESULT for get_arxiv_paper"))
        self.assertTrue(fake.seen[2][4]["text"].startswith("FORMAT ERROR"))
        self.assertIn("YYYY-MM-DD", fake.seen[4][6]["text"])  # the tool error + hint reached the model
        self.assertEqual(run["totals"]["tools_used"], ["get_arxiv_paper", "days_between", "days_between"])
        kinds = [e["type"] for e in events]
        for k in ("reasoning", "tool_call", "tool_result", "format_error", "answer"):
            self.assertIn(k, kinds)

    def test_repeat_call_guard(self):
        same = '{"reasoning": "check again", "tool_name": "days_between", "tool_arguments": {"start_date": "2017-06-12"}}'
        fake = Fake([same, same, same, '{"reasoning": "ok, answering", "answer": "3483 days."}'])
        run = agent.run_agent("How old?", call_llm=fake)
        results = [s["result"] for s in run["steps"] if s.get("kind") == "tool"]
        self.assertEqual([("error" in r) for r in results], [False, False, True])
        self.assertIn("Do not repeat this call", results[2]["hint"])
        self.assertEqual(run["status"], "answered")

    def test_gives_up_after_max_steps(self):
        fake = Fake(['{"reasoning": "again", "tool_name": "days_between", "tool_arguments": {"start_date": "today"}}'] * 3)
        run = agent.run_agent("loop forever", call_llm=fake, max_steps=3)
        self.assertEqual((run["status"], run["answer"], run["totals"]["llm_calls"]), ("gave_up", None, 3))

    def test_log_markdown_and_index(self):
        fake = Fake(['{"reasoning": "need age", "tool_name": "days_between", "tool_arguments": {"start_date": "2017-06-12"}}',
                     '{"reasoning": "done", "answer": "3483 days."}'])
        run = agent.run_agent("How old?", call_llm=fake)
        md = agent.run_to_markdown(run)
        self.assertIn("`days_between`", md)
        self.assertIn("### 3. Tool result", md)
        old = agent.LOG_DIR
        agent.LOG_DIR = Path(self.tmp.name) / "logs"
        try:
            agent.save_log(run)
            index = (agent.LOG_DIR / "INDEX.md").read_text(encoding="utf-8")
            self.assertIn("| How old? | `days_between` | 2 | answered |", index)
        finally:
            agent.LOG_DIR = old


if __name__ == "__main__":
    unittest.main(verbosity=1)
