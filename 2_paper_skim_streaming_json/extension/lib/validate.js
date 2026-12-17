// JSON-schema validator + grounding checks. Mirrors python/core.py so both give the same errors.

const typeOf = (v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : Number.isInteger(v) ? 'integer' : typeof v);
const typeOk = (t, v) => (t === 'number' ? ['number', 'integer'].includes(typeOf(v)) : typeOf(v) === t);

export function validate(schema, value, path = '$', errors = []) {
  if (schema.type) {
    const types = [].concat(schema.type);
    if (!types.some((t) => typeOk(t, value))) {
      errors.push(`${path}: expected ${types.join(' or ')}, got ${typeOf(value)}`);
      return errors;
    }
  }
  if (schema.enum && !schema.enum.includes(value)) errors.push(`${path}: must be one of ${schema.enum.join(', ')} (got ${JSON.stringify(value)})`);
  if (typeof value === 'string') {
    const n = value.trim().length;
    if (schema.minLength != null && n < schema.minLength) errors.push(n === 0 ? `${path}: must not be empty` : `${path}: too short (min ${schema.minLength} chars)`);
    if (schema.maxLength != null && value.length > schema.maxLength) errors.push(`${path}: too long (max ${schema.maxLength} chars)`);
  }
  if (typeof value === 'number') {
    if (schema.minimum != null && value < schema.minimum) errors.push(`${path}: must be >= ${schema.minimum}`);
    if (schema.maximum != null && value > schema.maximum) errors.push(`${path}: must be <= ${schema.maximum}`);
  }
  if (Array.isArray(value)) {
    if (schema.minItems != null && value.length < schema.minItems) errors.push(`${path}: has ${value.length} items, needs at least ${schema.minItems}`);
    if (schema.maxItems != null && value.length > schema.maxItems) errors.push(`${path}: has ${value.length} items, allowed at most ${schema.maxItems}`);
    value.forEach((v, i) => validate(schema.items || {}, v, `${path}[${i}]`, errors));
  }
  if (typeOf(value) === 'object') {
    for (const k of schema.required || []) if (!(k in value)) errors.push(`${path}.${k}: is required`);
    const props = schema.properties || {};
    for (const [k, sub] of Object.entries(props)) if (k in value) validate(sub, value[k], `${path}.${k}`, errors);
    if (schema.additionalProperties === false) for (const k of Object.keys(value)) if (!(k in props)) errors.push(`${path}.${k}: unexpected property`);
  }
  return errors;
}

const norm = (s) => String(s || '').toLowerCase().replace(/[“”]/g, '"').replace(/[‘’]/g, "'").replace(/[–—]/g, '-')
  .replace(/\s+/g, ' ').trim().replace(/^["']+|["']+$/g, '').trim();
const words = (s) => norm(s).match(/[a-z0-9]+/g) || [];

// Quote appears in the source (ignoring case/whitespace/quote style), or ≥60% of its 4-word runs do.
export function isGrounded(quote, source) {
  const q = norm(quote).replace(/\.$/, '');
  const src = norm(source);
  if (q && src.includes(q)) return true;
  const qw = words(quote), sw = words(source);
  if (qw.length < 6) return false;
  const grams = new Set();
  for (let i = 0; i + 3 < sw.length; i++) grams.add(sw.slice(i, i + 4).join(' '));
  let hit = 0, n = 0;
  for (let i = 0; i + 3 < qw.length; i++, n++) if (grams.has(qw.slice(i, i + 4).join(' '))) hit++;
  return hit / n >= 0.6;
}

export function semanticChecks(mode, obj, source) {
  const errs = [];
  if (mode === 'paper') {
    (obj.key_results || []).forEach((r, i) => {
      if (!isGrounded(r.evidence_quote, source)) errs.push(`$.key_results[${i}].evidence_quote: not found in the source text (copy it word for word)`);
    });
  } else if (mode === 'glossary') {
    const seen = new Set();
    (obj.terms || []).forEach((t, i) => {
      const term = t.term || '';
      if (seen.has(term.toLowerCase())) errs.push(`$.terms[${i}].term: duplicate term "${term}"`);
      seen.add(term.toLowerCase());
      if (term && !norm(source).includes(norm(term))) errs.push(`$.terms[${i}].term: "${term}" does not appear in the source`);
      if (!isGrounded(t.quote, source)) errs.push(`$.terms[${i}].quote: not found in the source text (copy it word for word)`);
    });
  } else if (mode === 'quiz') {
    (obj.questions || []).forEach((q, i) => {
      const opts = q.options || [];
      if (new Set(opts.map(norm)).size !== opts.length) errs.push(`$.questions[${i}].options: options must be different from each other`);
      if (Number.isInteger(q.answer_index) && q.answer_index >= opts.length) errs.push(`$.questions[${i}].answer_index: ${q.answer_index} but only ${opts.length} options`);
      if (!isGrounded(q.quote, source)) errs.push(`$.questions[${i}].quote: not found in the source text (copy it word for word)`);
    });
  }
  return errs;
}

export function parseJsonReply(raw) {
  if (!raw || !raw.trim()) return { error: 'The reply was empty.' };
  const s = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  const a = s.indexOf('{'), b = s.lastIndexOf('}');
  if (a === -1) return { error: 'The reply did not contain a JSON object.' };
  if (b <= a) return { error: 'The JSON object is incomplete (no closing brace); the reply looks cut off.' };
  try { return { value: JSON.parse(s.slice(a, b + 1)) }; }
  catch (e) { return { error: `The reply was not valid JSON (${e.message}).` }; }
}

// → { obj, errors, stage } where stage is 'parse' | 'schema' | 'grounding' | null
export function checkReply(mode, schema, raw, source) {
  const p = parseJsonReply(raw);
  if (p.error) return { obj: null, errors: [p.error], stage: 'parse' };
  let errors = validate(schema, p.value);
  if (errors.length) return { obj: p.value, errors, stage: 'schema' };
  errors = semanticChecks(mode, p.value, source);
  return { obj: p.value, errors, stage: errors.length ? 'grounding' : null };
}
