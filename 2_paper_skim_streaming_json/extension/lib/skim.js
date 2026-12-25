// Prompts + "validate every reply, retry once with the errors". Mirrors structured_call() in python/core.py.
import { streamGenerate } from './gemini.js';
import { checkReply } from './validate.js';

export const MODES = {
  paper: { file: 'paper_skim.schema.json', label: 'Paper skim' },
  glossary: { file: 'glossary.schema.json', label: 'Glossary' },
  quiz: { file: 'quiz.schema.json', label: 'Quiz' }
};
export const MODELS = [
  { id: 'gemini-3.5-flash-lite', label: 'Gemini 3.5 Flash-Lite (default)' },
  { id: 'gemini-3.1-flash-lite-preview', label: 'Gemini 3.1 Flash-Lite preview (weaker, older)' }
];
const MAX_SOURCE_CHARS = 30000;

const TASKS = {
  paper: 'Summarise the source as a paper-skim card: what problem it tackles, the method, up to 5 key results (each with a numeric value when the source gives one, and an evidence_quote copied word for word from the source), limitations, difficulty, estimated reading time of the full source in minutes, and 1-6 short tags.',
  glossary: 'Extract 4 to 10 key terms a learner must know. Define each in plain words and copy a supporting quote word for word from the source. Each term must appear in the source.',
  quiz: 'Write exactly 5 multiple-choice questions that test understanding (not trivia). Each has exactly 4 options, answer_index (0-3) of the correct option, a short explanation, and a quote copied word for word from the source.'
};
const SYSTEM = 'You are a precise research assistant that returns structured data.\nRules: use only facts from the SOURCE; copy quotes word for word; reply with ONE JSON object that matches the JSON Schema exactly (no extra keys, all required keys present, enums spelled exactly); no markdown fences and no text before or after the JSON.';

export async function loadSchema(mode) {
  return (await fetch(chrome.runtime.getURL('schemas/' + MODES[mode].file))).json();
}

export function buildPrompt(mode, schema, source, title) {
  const clipped = source.length > MAX_SOURCE_CHARS ? source.slice(0, MAX_SOURCE_CHARS) + '\n[...truncated]' : source;
  return `TASK: ${TASKS[mode]}\n\nJSON SCHEMA (your reply must validate against it):\n${JSON.stringify(schema, null, 1)}\n\nSOURCE TITLE: ${title || 'untitled'}\nSOURCE:\n"""\n${clipped}\n"""`;
}

export function retryMessage(errors) {
  const shown = errors.slice(0, 12).map((e) => '- ' + e).join('\n');
  const more = errors.length > 12 ? `\n- ...and ${errors.length - 12} more` : '';
  return `Your previous reply failed validation against the required JSON schema.\nValidation errors:\n${shown}${more}\n\nReply again with the complete, corrected JSON object only. Keep everything that was already correct, fix every error listed, and do not add any text outside the JSON.`;
}

export async function structuredCall({ mode, source, title, model, nativeSchema, env, onText, onEvent }) {
  const schema = await loadSchema(mode);
  const messages = [{ role: 'user', text: buildPrompt(mode, schema, source, title) }];
  const attempts = [];
  for (let n = 1; n <= 2; n++) {
    onEvent?.({ type: 'attempt_start', attempt: n });
    const r = await streamGenerate(model, SYSTEM, messages, { schema, nativeSchema, env, onText: (c, full) => onText?.(c, full, n) });
    const { obj, errors, stage } = checkReply(mode, schema, r.text, source);
    const a = { attempt: n, ok: errors.length === 0, errors, failedStage: stage, ttftS: r.ttftS, totalS: r.totalS, usage: r.usage, jsonMode: r.jsonMode, nativeSchema: r.nativeSchema, fallbackReason: r.fallbackReason, raw: r.text };
    attempts.push(a);
    onEvent?.({ type: 'attempt_end', ...a });
    if (a.ok) return report(attempts, obj, mode, model);
    if (n === 1) messages.push({ role: 'model', text: r.text.slice(0, 30000) || '(empty reply)' }, { role: 'user', text: retryMessage(errors) });
  }
  return report(attempts, null, mode, model);
}

function report(attempts, data, mode, model) {
  const sum = (k) => attempts.reduce((s, a) => s + (a.usage[k] || 0), 0);
  return { mode, model, ok: !!data, data, attempts, validFirst: attempts[0].ok, retries: attempts.length - 1, ttftS: attempts[0].ttftS, totalS: +attempts.reduce((s, a) => s + a.totalS, 0).toFixed(3), usage: { input: sum('input'), output: sum('output') } };
}

// Paid-tier list prices per 1M tokens; Gemma is free on the Gemini API.
const PRICES = { 'gemini-3.5-flash-lite': { in: 0.3, out: 2.5 } };
export function costUSD(model, usage) {
  const p = PRICES[model];
  return p ? (usage.input * p.in + usage.output * p.out) / 1e6 : null;
}
