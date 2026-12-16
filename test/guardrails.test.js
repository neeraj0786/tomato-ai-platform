const test = require('node:test');
const assert = require('node:assert');
const G = require('../lib/guardrails');
const P = require('../lib/providers');
test('redacts phone, email, Aadhaar and PAN', () => {
  const r = G.redact('Call 98765 43210 or +91-9876543210, mail a.b@x.in, Aadhaar 2345 6789 0123, PAN ABCDE1234F');
  assert.doesNotMatch(r.text, /98765|a\.b@x\.in|2345 6789|ABCDE1234F/);
  assert.deepStrictEqual([...new Set(r.found)].sort(), ['AADHAAR', 'EMAIL', 'PAN', 'PHONE']);
});
test('leaves order ids and prices alone', () => { assert.strictEqual(G.redact('Order TOM-1001 cost 640').text, 'Order TOM-1001 cost 640'); });
test('blocked topics match user turns only', () => {
  assert.strictEqual(G.blockedTopic([{ role: 'user', content: 'Tell me about Crypto tips' }], ['crypto']), 'crypto');
  assert.strictEqual(G.blockedTopic([{ role: 'system', content: 'crypto' }, { role: 'user', content: 'hi' }], ['crypto']), null);
});
test('schema validation strips code fences and reports errors', () => {
  const s = { type: 'object', properties: { refund: { type: 'integer' } }, required: ['refund'] };
  assert.ok(G.validate(s, '```json\n{"refund": 120}\n```').ok);
  assert.ok(!G.validate(s, '{"refund": "lots"}').ok);
  assert.ok(!G.validate(s, 'sure!').ok);
});
test('cost uses INR per million tokens', () => { assert.ok(Math.abs(P.cost('nova', { inputTokens: 1e6, outputTokens: 0 }) - P.PROVIDERS.nova.inr[0]) < 1e-9); });
