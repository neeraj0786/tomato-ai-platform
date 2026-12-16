// PII redaction (before the provider and in logs), blocked topics, and JSON-schema validation.
const Ajv = require('ajv');
const ajv = new Ajv({ allErrors: true, strict: false });
const PII = [
  ['AADHAAR', /\b[2-9]\d{3}[\s-]?\d{4}[\s-]?\d{4}\b/g],
  ['PAN', /\b[A-Z]{5}\d{4}[A-Z]\b/g],
  ['EMAIL', /\b[\w.+-]+@[\w-]+\.[\w.-]+\b/g],
  ['PHONE', /(?<!\d)(?:\+?91[\s-]?)?[6-9]\d{4}[\s-]?\d{5}(?!\d)/g],
];
const redact = (text) => { let out = String(text ?? ''); const found = []; for (const [k, re] of PII) out = out.replace(re, () => { found.push(k); return `[${k}]`; }); return { text: out, found }; };
const redactMessages = (messages) => {
  const found = [];
  const out = messages.map((m) => (typeof m.content === 'string' ? (() => { const r = redact(m.content); found.push(...r.found); return { ...m, content: r.text }; })() : m));
  return { messages: out, found };
};
const blockedTopic = (messages, topics) => {
  const text = messages.filter((m) => m.role === 'user').map((m) => String(m.content)).join(' ').toLowerCase();
  return topics.find((t) => text.includes(t.toLowerCase())) || null;
};
const validate = (schema, text) => {
  let data; try { data = JSON.parse(String(text).replace(/^```(json)?|```$/gm, '').trim()); } catch (e) { return { ok: false, errors: `not JSON: ${e.message}` }; }
  const v = ajv.compile(schema); return v(data) ? { ok: true, data } : { ok: false, errors: ajv.errorsText(v.errors) };
};
module.exports = { redact, redactMessages, blockedTopic, validate };
