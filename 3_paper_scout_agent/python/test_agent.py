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
        self.tmp.cleanup()


class Prompt(unittest.TestCase):
    def test_prompt_lists_every_tool_with_schema(self):
        for t in agent.TOOL_SPECS:
            self.assertIn(f". {t['name']}\n", agent.SYSTEM_PROMPT)
            self.assertIn(agent._compact(t["parameters"]), agent.SYSTEM_PROMPT)
        self.assertNotIn("{{", agent.SYSTEM_PROMPT)
        self.assertEqual(len(agent.TOOL_SPECS), 4)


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
