// The Paper Scout agent loop. Mirrors python/agent.py (same prompt, same checks, same messages).
//
//   history = [user query]
//   repeat (max 12 steps):
//     reply = LLM(system prompt + the FULL history)        <- every call carries all past steps
//     not valid JSON in the required shape -> tell the model what is wrong, loop
//     "answer"    -> done
//     "tool_name" -> validate arguments, run the tool, append (reply + tool result) to history, loop

import { validate, parseJsonReply, applyDefaults } from './validate.js';
import { ToolError } from './tools.js';
import { costUSD } from './gemini.js';

export const MAX_STEPS = 12;
export const compact = (v) => JSON.stringify(v);

// Same text as tools_block() in python/agent.py.
export function toolsBlock(specs) {
  return specs.map((t, i) => `${i + 1}. ${t.name}\n` +
    `   What it does: ${t.description}\n` +
    `   Arguments (JSON schema): ${compact(t.parameters)}\n` +
    `   Returns: ${t.returns}\n` +
    `   Example call: ${compact({ tool_name: t.name, tool_arguments: t.example })}`).join('\n\n');
}

export function buildSystemPrompt(template, specs, maxSteps = MAX_STEPS) {
  return template.replace('{{TOOLS}}', toolsBlock(specs)).replace('{{MAX_STEPS}}', String(maxSteps));
}

// -> { reply, errors }. The reply must be {reasoning, tool_name, tool_arguments} or {reasoning, answer}.
export function parseAgentReply(raw) {
  const { value: obj, error } = parseJsonReply(raw);
  if (error) return { reply: null, errors: [error] };
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return { reply: null, errors: ['The reply must be a JSON object, not a list or a value.'] };
  const errors = [];
  if (typeof obj.reasoning !== 'string' || !obj.reasoning.trim()) errors.push('"reasoning" is required: one short sentence explaining this step.');
  const hasTool = 'tool_name' in obj, hasAnswer = 'answer' in obj;
  if (hasTool === hasAnswer) errors.push(`Use exactly one of "tool_name" (to call a tool) or "answer" (to finish), not ${hasTool ? 'both.' : 'neither.'}`);
  if (hasTool) {
    if (typeof obj.tool_name !== 'string' || !obj.tool_name.trim()) errors.push('"tool_name" must be the name of a tool, as a string.');
    if (!('tool_arguments' in obj)) obj.tool_arguments = {};
    if (!obj.tool_arguments || typeof obj.tool_arguments !== 'object' || Array.isArray(obj.tool_arguments)) errors.push('"tool_arguments" must be a JSON object like {"query": "..."}.');
  }
  if (hasAnswer && (typeof obj.answer !== 'string' || !obj.answer.trim())) errors.push('"answer" must be a non-empty string.');
  return { reply: errors.length ? null : obj, errors };
}

export const formatErrorMessage = (errors) => 'FORMAT ERROR: your last reply could not be used:\n' + errors.map((e) => `- ${e}`).join('\n') +
  '\nReply again with ONE JSON object, either {"reasoning": "...", "tool_name": "...", "tool_arguments": {...}} or {"reasoning": "...", "answer": "..."}.';

// Validate the arguments against the tool's schema, then run it. Errors come back as {error, hint}.
export async function runTool(specs, fns, name, args) {
  const spec = specs.find((t) => t.name === name);
  if (!spec) return { error: `Unknown tool "${name}".`, hint: `Available tools: ${specs.map((t) => t.name).join(', ')}. Use one of these names exactly.` };
  const errors = validate(spec.parameters, args, 'tool_arguments');
  if (errors.length) {
    return { error: `Invalid arguments for ${name}: ${errors.join('; ')}`, hint: `Expected arguments (JSON schema): ${compact(spec.parameters)}. Example: ${compact(spec.example)}` };
  }
  try { return await fns[name](applyDefaults(spec.parameters, args)); }
  catch (e) {
    if (e instanceof ToolError) return { error: e.message, hint: e.hint };
    return { error: `${name} failed unexpectedly: ${e.name}: ${e.message}`, hint: 'Try again with different arguments, or explain the problem to the user.' };
  }
}

export const MAX_SAME_CALL = 2; // guardrail: the same tool with the same arguments runs at most twice per run
const sortedJson = (v) => JSON.stringify(v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map((key) => [key, x[key]])) : x));
export const repeatGuard = (name) => ({ error: `You already called ${name} with exactly these arguments ${MAX_SAME_CALL} times; it was not run again.`, hint: 'Do not repeat this call. Use the results you already have (or try different arguments) and give your answer.' });

export const toolResultMessage = (name, args, result) => `TOOL RESULT for ${name}(${compact(args)}):\n${JSON.stringify(result)}`;

export async function runAgent({ query, model, system, specs, fns, callLLM, maxSteps = MAX_STEPS, onEvent = () => {}, shouldStop = () => false }) {
  const history = [{ role: 'user', text: `USER QUERY: ${query}` }];
  const callsSeen = {};
  const run = { query, model, started: new Date().toISOString().slice(0, 19), status: 'running', answer: null, steps: [], history };
  const t0 = performance.now();
  let n = 0;
  for (n = 1; n <= maxSteps; n++) {
    if (shouldStop()) { run.status = 'stopped'; onEvent({ type: 'stopped', step: n }); break; }
    onEvent({ type: 'step_start', step: n, historyLength: history.length });
    const r = await callLLM(history, (chunk) => onEvent({ type: 'text', step: n, chunk }), (why, wait) => onEvent({ type: 'busy', step: n, why, wait }));
    const step = { step: n, raw: r.text, usage: r.usage, ttft_s: r.ttftS, total_s: r.totalS };
    run.steps.push(step);
    history.push({ role: 'model', text: r.text });

    const { reply, errors } = parseAgentReply(r.text);
    if (errors.length) {
      Object.assign(step, { kind: 'format_error', errors });
      history.push({ role: 'user', text: formatErrorMessage(errors) });
      onEvent({ type: 'format_error', step: n, errors });
      continue;
    }
    step.reasoning = reply.reasoning.trim();
    onEvent({ type: 'reasoning', step: n, reasoning: step.reasoning });

    if ('answer' in reply) {
      Object.assign(step, { kind: 'answer', answer: reply.answer.trim() });
      run.status = 'answered';
      run.answer = step.answer;
      onEvent({ type: 'answer', step: n, answer: step.answer });
      break;
    }
    const name = reply.tool_name.trim(), args = reply.tool_arguments;
    onEvent({ type: 'tool_call', step: n, tool: name, args });
    const key = `${name}:${sortedJson(args)}`;
    callsSeen[key] = (callsSeen[key] || 0) + 1;
    const result = callsSeen[key] <= MAX_SAME_CALL ? await runTool(specs, fns, name, args) : repeatGuard(name);
    Object.assign(step, { kind: 'tool', tool: name, args, result, tool_error: 'error' in result });
    history.push({ role: 'user', text: toolResultMessage(name, args, result) });
    onEvent({ type: 'tool_result', step: n, tool: name, result });
  }
  if (run.status === 'running') { run.status = 'gave_up'; onEvent({ type: 'gave_up', steps: maxSteps }); }

  const usage = run.steps.reduce((u, s) => ({ input: u.input + s.usage.input, output: u.output + s.usage.output }), { input: 0, output: 0 });
  run.totals = {
    llm_calls: run.steps.length,
    tool_calls: run.steps.filter((s) => s.kind === 'tool').length,
    tools_used: run.steps.filter((s) => s.kind === 'tool').map((s) => s.tool),
    tokens: usage, cost_usd: costUSD(model, usage), seconds: +((performance.now() - t0) / 1000).toFixed(1)
  };
  return run;
}

// Same layout as run_to_markdown() in python/agent.py, so extension logs can go into logs/ too.
export function runToMarkdown(run, system) {
  const t = run.totals;
  const cost = t.cost_usd == null ? 'n/a' : `$${t.cost_usd.toFixed(5)} at paid-tier prices ($0 on the free tier)`;
  const lines = [`# Paper Scout log: ${run.query}`, '',
    `- **When:** ${run.started}`, `- **Model:** \`${run.model}\``, `- **Status:** ${run.status}`,
    `- **LLM calls:** ${t.llm_calls} · **tool calls:** ${t.tool_calls}`,
    `- **Tools used (in order):** ${t.tools_used.map((x) => `\`${x}\``).join(', ') || 'none'}`,
    `- **Tokens:** ${t.tokens.input.toLocaleString('en-US')} in / ${t.tokens.output.toLocaleString('en-US')} out · **cost:** ${cost}`,
    `- **Time:** ${t.seconds} s`, '', '## Reasoning chain', ''];
  for (const s of run.steps) {
    if (s.kind === 'tool') lines.push(`${s.step}. *${s.reasoning}* → \`${s.tool}(${compact(s.args)})\`${s.tool_error ? ' (returned an error)' : ''}`);
    else if (s.kind === 'answer') lines.push(`${s.step}. *${s.reasoning}* → **final answer**`);
    else lines.push(`${s.step}. reply rejected: ${(s.errors || []).join('; ')}`);
  }
  lines.push('', '## Final answer', '', run.answer || '_The agent stopped without an answer._', '',
    '## Full conversation (exactly what the model saw, in order)', '',
    'Every LLM call received the system prompt plus all messages above it.', '');
  run.history.forEach((m, i) => {
    const label = m.role === 'model' ? 'LLM reply' : m.text.startsWith('TOOL RESULT') ? 'Tool result'
      : m.text.startsWith('FORMAT ERROR') ? 'Format error sent back to the model' : 'User';
    lines.push(`### ${i + 1}. ${label}`, '', '```', m.text, '```', '');
  });
  lines.push('<details><summary>System prompt</summary>', '', '```', system, '```', '', '</details>', '');
  return lines.join('\n');
}
