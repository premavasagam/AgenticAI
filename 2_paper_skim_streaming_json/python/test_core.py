"""Offline tests: the validator, grounding checks and the retry loop (no API key or network needed).

  python python/test_core.py
"""
import copy
import sys
import unittest
from pathlib import Path

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).parent))
import core  # noqa: E402

SOURCE = ("Dropout is a regularization technique for neural networks. During training, each neuron is switched off "
          "with a fixed probability. This reduces overfitting, which is when a model memorizes the training data.")

PAPER = {
    "title": "Dropout", "tldr": "Dropout randomly switches off neurons during training to reduce overfitting.",
    "problem": "Neural networks overfit the training data.", "method": "Switch off neurons with a fixed probability.",
    "key_results": [{"claim": "Dropout reduces overfitting", "evidence_quote": "This reduces overfitting, which is when a model memorizes the training data."}],
    "limitations": [], "difficulty": "beginner", "read_time_min": 2, "tags": ["regularization"],
}


class Validator(unittest.TestCase):
    def test_valid_paper(self):
        self.assertEqual(core.validate(core.load_schema("paper"), PAPER), [])
        self.assertEqual(core.semantic_checks("paper", PAPER, SOURCE), [])

    def test_schema_errors_have_paths(self):
        bad = copy.deepcopy(PAPER)
        del bad["tldr"]
        bad["difficulty"] = "easy"
        bad["read_time_min"] = "two"
        bad["extra"] = 1
        bad["key_results"][0]["value"] = "about 90%"
        errs = core.validate(core.load_schema("paper"), bad)
        self.assertIn("$.tldr: is required", errs)
        self.assertTrue(any(e.startswith("$.difficulty: must be one of beginner, intermediate, advanced") for e in errs))
        self.assertIn("$.read_time_min: expected integer, got string", errs)
        self.assertIn("$.extra: unexpected property", errs)
        self.assertIn("$.key_results[0].value: expected number, got string", errs)

    def test_integer_float_like_javascript(self):
        ok = dict(PAPER, read_time_min=3.0)
        self.assertEqual(core.validate(core.load_schema("paper"), ok), [])

    def test_quiz_counts_and_index(self):
        q = {"question": "What does dropout reduce?", "options": ["Overfitting", "Speed", "Memory", "Loss"], "answer_index": 0,
             "explanation": "It reduces overfitting.", "quote": "This reduces overfitting, which is when a model memorizes"}
        quiz = {"topic": "Dropout", "questions": [q] * 4}
        self.assertIn("$.questions: has 4 items, needs at least 5", core.validate(core.load_schema("quiz"), quiz))
        quiz["questions"] = [q] * 5
        self.assertEqual(core.validate(core.load_schema("quiz"), quiz), [])
        dup = dict(q, options=["A", "A", "B", "C"])
        self.assertTrue(core.semantic_checks("quiz", {"questions": [dup]}, SOURCE)[0].endswith("options must be different from each other"))

    def test_glossary_term_must_be_in_source(self):
        g = {"topic": "Dropout", "terms": [{"term": "Batch norm", "definition": "Normalises activations.", "quote": "made up quote that is not there at all", "category": "method"}]}
        errs = core.semantic_checks("glossary", g, SOURCE)
        self.assertIn('$.terms[0].term: "Batch norm" does not appear in the source', errs)
        self.assertIn("$.terms[0].quote: not found in the source text (copy it word for word)", errs)


class Grounding(unittest.TestCase):
    def test_exact_case_and_quotes(self):
        self.assertTrue(core.is_grounded("“DROPOUT is a regularization technique for neural networks.”", SOURCE))

    def test_slightly_trimmed(self):
        self.assertTrue(core.is_grounded("each neuron is switched off with a fixed probability during training", SOURCE))

    def test_invented(self):
        self.assertFalse(core.is_grounded("Dropout improves accuracy by 12 percent on ImageNet", SOURCE))


class Parsing(unittest.TestCase):
    def test_fences_and_chatter(self):
        self.assertEqual(core.parse_json_reply('Sure!\n```json\n{"a": 1}\n```')[0], {"a": 1})

    def test_cut_off(self):
        self.assertIn("cut off", core.parse_json_reply('{"a": 1,')[1])

    def test_not_json(self):
        self.assertIn("did not contain", core.parse_json_reply("I cannot help with that")[1])


class RetryLoop(unittest.TestCase):
    def setUp(self):
        self.calls = []
        self._orig = core.stream_generate

    def tearDown(self):
        core.stream_generate = self._orig

    def fake(self, replies):
        def stream(model, system, messages, **kw):
            self.calls.append(messages)
            text = replies[len(self.calls) - 1]
            if kw.get("on_text"):
                for ch in text:
                    kw["on_text"](ch)
            return {"text": text, "usage": {"input": 100, "output": 50}, "ttft_s": 0.1, "total_s": 0.5,
                    "json_mode": True, "native_schema": False, "system_instruction": True}
        core.stream_generate = stream

    def test_invalid_then_fixed(self):
        import json
        bad = dict(PAPER, difficulty="easy")
        self.fake([json.dumps(bad), json.dumps(PAPER)])
        r = core.structured_call("paper", SOURCE)
        self.assertTrue(r["ok"])
        self.assertFalse(r["valid_first"])
        self.assertEqual(r["retries"], 1)
        retry_turn = self.calls[1]
        self.assertEqual([m["role"] for m in retry_turn], ["user", "model", "user"])
        self.assertIn("$.difficulty: must be one of", retry_turn[2]["text"])  # the error message is sent back

    def test_gives_up_after_one_retry(self):
        self.fake(["not json", "still not json"])
        r = core.structured_call("paper", SOURCE)
        self.assertFalse(r["ok"])
        self.assertEqual(len(self.calls), 2)
        self.assertEqual(r["attempts"][1]["failed_stage"], "parse")

    def test_streams_text(self):
        import json
        self.fake([json.dumps(PAPER)])
        chunks = []
        core.structured_call("paper", SOURCE, on_text=lambda c, n: chunks.append(c))
        self.assertEqual("".join(chunks), json.dumps(PAPER))


if __name__ == "__main__":
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    unittest.main(verbosity=2)
