// Offline tests for the extension's agent code (no browser, no API key, no internet).
// Run:  node tests/extension.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { makeTools, normalizeArxivId } from '../extension/lib/tools.js';
import { runAgent, buildSystemPrompt, parseAgentReply, runTool, runToMarkdown } from '../extension/lib/agent.js';

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const specs = JSON.parse(read('extension/agent/tools.json')).tools;
const system = buildSystemPrompt(read('extension/agent/system_prompt.txt'), specs);
const FEED = `<feed xmlns="http://www.w3.org/2005/Atom" xmlns:arxiv="http://arxiv.org/schemas/atom"><entry>
<id>http://arxiv.org/abs/1706.03762v7</id><updated>2023-08-02T00:41:18Z</updated><published>2017-06-12T17:57:34Z</published>
<title>Attention Is All You
  Need</title><summary>The dominant models &amp; more.</summary>
<author><name>Ashish Vaswani</name></author><author><name>Noam Shazeer</name></author><author><name>Niki Parmar</name></author><author><name>Jakob Uszkoreit</name></author>
<link href="http://arxiv.org/abs/1706.03762v7" rel="alternate" type="text/html"/><link title="pdf" href="http://arxiv.org/pdf/1706.03762v7" rel="related"/>
<arxiv:primary_category term="cs.CL"/><category term="cs.CL"/><category term="cs.LG"/></entry></feed>`;
const ERROR = '<feed xmlns="http://www.w3.org/2005/Atom"><entry><id>http://arxiv.org/api/errors#incorrect_id_format_for_1706.3762</id><title>Error</title><summary>incorrect id format for 1706.3762</summary></entry></feed>';

let store = {}, urls = [], feed = FEED;
const fns = makeTools({ httpGet: async (u) => { urls.push(u); return feed; }, today: () => '2026-12-25', store: { get: async () => store, set: async (s) => { store = s; } } });
const pyPrompt = () => {
  for (const py of ['python', 'python3']) {
    try { return execFileSync(py, ['python/agent.py', '--show-prompt'], { encoding: 'utf8' }); } catch { /* try the next name */ }
  }
  throw new Error('Python not found');
};
const tests = [];
const test = (name, fn) => tests.push([name, fn]);

test('system prompt is identical to the Python one', () => {
  const py = pyPrompt().replace(/\r?\n$/, '');
  assert.equal(system, py);
});

test('reply checks', () => {
  assert.deepEqual(parseAgentReply('{"reasoning":"x","answer":"y"}').errors, []);
  assert.match(parseAgentReply('{"reasoning":"x"}').errors.join(), /neither/);
  assert.match(parseAgentReply('{"answer":"y"}').errors[0], /"reasoning" is required/);
  assert.match(parseAgentReply('not json').errors[0], /did not contain a JSON object/);
});

test('tools: search, details, dates, reading list', async () => {
  const s = await fns.search_arxiv({ query: 'speculative decoding', max_results: 2, sort_by: 'newest' });
  assert.equal(s.papers[0].title, 'Attention Is All You Need');
  assert.deepEqual(s.papers[0].authors, ['Ashish Vaswani', 'Noam Shazeer', 'Niki Parmar', '+1 more']);
  assert.equal(s.papers[0].summary, 'The dominant models & more.');
  assert.match(urls[0], /all:speculative\+AND\+all:decoding.*sortBy=submittedDate/);
  const p = await fns.get_arxiv_paper({ arxiv_id: 'arXiv:1706.03762v7' });
  assert.equal(p.pdf, 'http://arxiv.org/pdf/1706.03762v7');
  assert.equal((await fns.days_between({ start_date: '2017-06-12' })).days, 3483);
  assert.equal((await fns.days_between({ start_date: '2018-10-11', end_date: '2017-06-12' })).days, -486);
  const r1 = await fns.save_reading_list({ list_name: 'T', papers: [{ arxiv_id: '1706.03762v7', title: 'Attention' }] });
  const r2 = await fns.save_reading_list({ list_name: 'T', papers: [{ arxiv_id: '1706.03762', title: 'Attention' }, { arxiv_id: '1810.04805', title: 'BERT' }] });
  assert.deepEqual([r1.added, r2.added, r2.skipped_duplicates, r2.total_in_list], [1, 1, 1, 2]);
  assert.throws(() => normalizeArxivId('attention paper'), /not a valid arXiv id/);
});

test('runTool turns problems into error + hint', async () => {
  assert.match((await runTool(specs, fns, 'get_weather', {})).hint, /search_arxiv/);
  const bad = await runTool(specs, fns, 'search_arxiv', { query: 'x', max_results: 99 });
  assert.match(bad.error, /tool_arguments.query: too short.*tool_arguments.max_results: must be <= 10/);
  feed = ERROR;
  const e = await runTool(specs, fns, 'get_arxiv_paper', { arxiv_id: '1706.3762' });
  assert.match(e.error, /incorrect id format/);
  feed = FEED;
  assert.match((await runTool(specs, fns, 'days_between', { start_date: '12/06/2017' })).hint, /YYYY-MM-DD/);
});

test('loop sends the full history every time and recovers from errors', async () => {
  const replies = [
    '{"reasoning":"Need the date.","tool_name":"get_arxiv_paper","tool_arguments":{"arxiv_id":"1706.03762"}}',
    'Sure, it is from 2017!',
    '{"reasoning":"Compute age.","tool_name":"days_between","tool_arguments":{"start_date":"2017-06-12"}}',
    '{"reasoning":"Done.","answer":"Attention Is All You Need (1706.03762) is 3483 days old."}'
  ];
  const seen = [];
  const callLLM = async (history, onText) => { seen.push(history.length); const text = replies.shift(); onText(text); return { text, usage: { input: 10, output: 5 }, ttftS: 0, totalS: 0 }; };
  const events = [];
  const run = await runAgent({ query: 'How old?', model: 'gemini-3.5-flash-lite', system, specs, fns, callLLM, onEvent: (e) => events.push(e.type) });
  assert.equal(run.status, 'answered');
  assert.deepEqual(seen, [1, 3, 5, 7]);
  assert.match(run.history[4].text, /^FORMAT ERROR/);
  assert.deepEqual(run.totals.tools_used, ['get_arxiv_paper', 'days_between']);
  for (const k of ['reasoning', 'tool_call', 'tool_result', 'format_error', 'answer']) assert.ok(events.includes(k), k);
  const md = runToMarkdown(run, system);
  assert.match(md, /Tools used \(in order\):\*\* `get_arxiv_paper`, `days_between`/);
});

let failed = 0;
for (const [name, fn] of tests) {
  try { await fn(); console.log(`ok   ${name}`); }
  catch (e) { failed++; console.log(`FAIL ${name}\n     ${e.message}`); }
}
console.log(failed ? `\n${failed} failed` : `\nall ${tests.length} passed`);
process.exit(failed ? 1 : 0);
