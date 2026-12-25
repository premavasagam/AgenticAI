// JSON helpers: parse the LLM's reply and validate tool arguments. Mirrors python/validate.py,
// so the extension and the Python CLI send the model exactly the same error messages.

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

export function parseJsonReply(raw) {
  if (!raw || !raw.trim()) return { error: 'The reply was empty.' };
  const s = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  const a = s.indexOf('{'), b = s.lastIndexOf('}');
  if (a === -1) return { error: 'The reply did not contain a JSON object.' };
  if (b <= a) return { error: 'The JSON object is incomplete (no closing brace); the reply looks cut off.' };
  try { return { value: JSON.parse(s.slice(a, b + 1)) }; }
  catch (e) { return { error: `The reply was not valid JSON (${e.message}).` }; }
}

// Fill in "default" values for optional top-level arguments the model left out.
export function applyDefaults(schema, args) {
  const out = { ...args };
  for (const [k, sub] of Object.entries(schema.properties || {})) if (!(k in out) && 'default' in sub) out[k] = sub.default;
  return out;
}
