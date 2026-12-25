// The Paper Skim pipeline (from my earlier extension), reused by the skim_paper tool. Mirrors python/skim.py.
// Ask for JSON that follows agent/paper_skim.schema.json, check EVERY reply (JSON -> schema -> quotes grounded
// in the source), and if a check fails send the reply plus the exact errors back and retry once.
import { validate, parseJsonReply } from './validate.js';

const TASK = 'Summarise the source as a paper-skim card: what problem it tackles, the method, up to 5 key results ' +
  '(each with a numeric value when the source gives one, and an evidence_quote copied word for word from the source), ' +
  'limitations, difficulty, estimated reading time of the full paper in minutes, and 1-6 short tags.';
export const SKIM_SYSTEM = 'You are a precise research assistant that returns structured data.\n' +
  'Rules: use only facts from the SOURCE; copy quotes word for word; reply with ONE JSON object that matches the ' +
  'JSON Schema exactly (no extra keys, all required keys present, enums spelled exactly); no markdown fences and ' +
  'no text before or after the JSON.';

const buildPrompt = (schema, title, source) => `TASK: ${TASK}\n\nJSON SCHEMA (your reply must validate against it):\n${JSON.stringify(schema, null, 1)}\n\n` +
  `SOURCE TITLE: ${title || 'untitled'}\nSOURCE:\n"""\n${source.slice(0, 30000)}\n"""`;

const norm = (s) => String(s || '').toLowerCase().replace(/[“”]/g, '"').replace(/[‘’]/g, "'").replace(/[–—]/g, '-')
  .replace(/\s+/g, ' ').trim().replace(/^["']+|["']+$/g, '').trim();
const words = (s) => norm(s).match(/[a-z0-9]+/g) || [];

export function isGrounded(quote, source) {
  const q = norm(quote).replace(/\.$/, ''), src = norm(source);
  if (q && src.includes(q)) return true;
  const qw = words(quote), sw = words(source);
  if (qw.length < 6) return false;
  const grams = new Set();
  for (let i = 0; i + 3 < sw.length; i++) grams.add(sw.slice(i, i + 4).join(' '));
  let hit = 0, n = 0;
  for (let i = 0; i + 3 < qw.length; i++, n++) if (grams.has(qw.slice(i, i + 4).join(' '))) hit++;
  return hit / n >= 0.6;
}

export function checkReply(schema, raw, source) {
  const { value: obj, error } = parseJsonReply(raw);
  if (error) return { obj: null, errors: [error], stage: 'parse' };
  let errors = validate(schema, obj);
  if (errors.length) return { obj, errors, stage: 'schema' };
  errors = (obj.key_results || []).map((r, i) => (isGrounded(r.evidence_quote, source) ? null
    : `$.key_results[${i}].evidence_quote: not found in the source text (copy it word for word)`)).filter(Boolean);
  return { obj, errors, stage: errors.length ? 'grounding' : null };
}

const retryMessage = (errors) => 'Your previous reply failed validation against the required JSON schema.\nValidation errors:\n' +
  errors.slice(0, 12).map((e) => `- ${e}`).join('\n') +
  '\n\nReply again with the complete, corrected JSON object only. Keep everything that was already correct, fix every error listed, and do not add any text outside the JSON.';

// callModel(system, messages) -> reply text
export async function skimSource(schema, title, source, callModel) {
  const messages = [{ role: 'user', text: buildPrompt(schema, title, source) }];
  let firstErrors = [], last = null;
  for (const n of [1, 2]) {
    const raw = await callModel(SKIM_SYSTEM, messages);
    last = checkReply(schema, raw, source);
    if (!last.errors.length) return { valid: true, card: last.obj, attempts: n, first_try_errors: firstErrors, errors: [] };
    if (n === 1) {
      firstErrors = last.errors.map((e) => `[${last.stage}] ${e}`);
      messages.push({ role: 'model', text: raw || '(empty reply)' }, { role: 'user', text: retryMessage(last.errors) });
    }
  }
  return { valid: false, card: null, attempts: 2, first_try_errors: firstErrors, errors: last.errors.map((e) => `[${last.stage}] ${e}`) };
}
