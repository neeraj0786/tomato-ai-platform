// Reference app: Tomato's refund-resolution agent. It only talks to LLMs through the gateway (its
// own team key), with tools on a mock orders database. Refund rules are enforced in code.
process.env.SERVICE = 'refund-agent';
const { DatabaseSync } = require('node:sqlite');
const path = require('node:path');
const { serve, HttpError } = require('../lib/http');
const keys = require('./keys');
const log = require('../lib/log');
const GW = process.env.GATEWAY_URL || 'http://localhost:8080';
const db = new DatabaseSync(path.join(process.env.DATA_DIR || '.', 'orders-mock.db'));
db.exec(`CREATE TABLE IF NOT EXISTS orders (id TEXT PRIMARY KEY, customer TEXT, restaurant TEXT, items TEXT, total INTEGER, status TEXT, delivered_at TEXT, issue TEXT);
CREATE TABLE IF NOT EXISTS refunds (order_id TEXT PRIMARY KEY, amount INTEGER, reason TEXT, at TEXT);`);
if (!db.prepare('SELECT count(*) n FROM orders').get().n) {
  const days = (d) => new Date(Date.now() - d * 86400000).toISOString();
  for (const o of [['TOM-1001', 'Asha', 'Biryani House', 'Chicken biryani x2', 640, 'DELIVERED', days(1), 'missing raita'], ['TOM-1002', 'Ravi', 'Dosa Corner', 'Masala dosa', 180, 'DELIVERED', days(10), 'cold food'],
    ['TOM-1003', 'Meera', 'Pizza Point', 'Farmhouse pizza', 499, 'OUT_FOR_DELIVERY', null, 'late'], ['TOM-1004', 'Kabir', 'Thali Express', 'Veg thali x3', 750, 'DELIVERED', days(0), 'wrong item']])
    db.prepare('INSERT INTO orders VALUES (?,?,?,?,?,?,?,?)').run(...o);
}
const TOOLS = [
  { type: 'function', function: { name: 'get_order', description: 'Order details: items, total, status, delivery time, reported issue, refunds so far', parameters: { type: 'object', properties: { order_id: { type: 'string' } }, required: ['order_id'] } } },
  { type: 'function', function: { name: 'issue_refund', description: 'Refund a delivered order (within 7 days, once, up to the order total)', parameters: { type: 'object', properties: { order_id: { type: 'string' }, amount: { type: 'integer' }, reason: { type: 'string' } }, required: ['order_id', 'amount', 'reason'] } } },
];
const run = (name, args) => {
  const o = db.prepare('SELECT * FROM orders WHERE id = ?').get(String(args.order_id || '').toUpperCase());
  if (!o) return { error: 'No such order' };
  const refund = db.prepare('SELECT * FROM refunds WHERE order_id = ?').get(o.id);
  if (name === 'get_order') return { ...o, refund: refund || null };
  if (o.status !== 'DELIVERED') return { error: `Order is ${o.status}; refunds only after delivery` };
  if (refund) return { error: `Already refunded INR ${refund.amount}` };
  if (Date.now() - Date.parse(o.delivered_at) > 7 * 86400000) return { error: 'Delivered more than 7 days ago' };
  const amount = Math.round(Number(args.amount));
  if (!(amount > 0 && amount <= o.total)) return { error: `Amount must be 1 to ${o.total}` };
  db.prepare('INSERT INTO refunds VALUES (?,?,?,?)').run(o.id, amount, String(args.reason).slice(0, 200), new Date().toISOString());
  return { refunded: amount, order_id: o.id };
};
const sessions = new Map();
serve(Number(process.env.PORT || 4202), {
  'POST /agent/chat': async ({ body, cid }) => {
    const text = String(body.message || '').slice(0, 1000); if (!text) throw new HttpError(400, 'EMPTY', 'Send a message');
    const sid = String(body.session_id || 'default'); const msgs = sessions.get(sid) || [{ role: 'system', content: 'You are Tomato\'s refund assistant. Use get_order before deciding. Refund only what the issue justifies (a missing side, part; wrong or inedible food, full). Never promise a refund the tool refused. Be brief.' }];
    msgs.push({ role: 'user', content: text });
    const calls = [];
    for (let i = 0; i < 5; i++) {
      const r = await fetch(`${GW}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${keys.get().agent}`, 'x-correlation-id': cid }, body: JSON.stringify({ model: 'tomato/best', messages: msgs, tools: TOOLS, temperature: 0.2 }) });
      const out = await r.json();
      if (!r.ok) throw new HttpError(502, 'GATEWAY', out.error?.message || 'Gateway error');
      const m = out.choices[0].message; msgs.push(m);
      if (!m.tool_calls?.length) { sessions.set(sid, msgs.slice(-20)); return { reply: m.content, tool_calls: calls, trace_id: r.headers.get('x-tomato-trace-id'), provider: out.model }; }
      for (const t of m.tool_calls) { const res = run(t.function.name, JSON.parse(t.function.arguments || '{}')); calls.push({ tool: t.function.name, args: t.function.arguments, result: res }); msgs.push({ role: 'tool', tool_call_id: t.id, content: JSON.stringify(res) }); }
    }
    return { reply: 'Let me connect you to a human agent.', tool_calls: calls };
  },
  'GET /health': () => ({ ok: true }),
});
log.info('refund agent up');
