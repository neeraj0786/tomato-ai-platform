// Load test: N concurrent clients for D seconds against /v1/chat/completions with a fresh eval team.
// Mix: 60% repeated FAQ questions (cache candidates), 30% unique questions, 10% with a failing provider.
// Usage: node loadtest/load.js https://host 20 60
const [base, conc = 20, secs = 60] = [process.argv[2], Number(process.argv[3]), Number(process.argv[4])];
const FAQ = ['How do I cancel my order?', 'Where is my refund?', 'How do I change my delivery address?', 'What are your delivery hours?', 'Can I tip my delivery partner?'];
(async () => {
  const team = await (await fetch(`${base}/api/eval/team`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ rpm: 100000, budget_inr: 1000 }) })).json();
  if (!team.api_key) { console.error('Could not create an eval team', team); process.exit(1); }
  const lat = { all: [], hit: [], miss: [], gw: [], gwNoCache: [] }; const codes = {}; let fallbacks = 0; const end = Date.now() + secs * 1000;
  const one = async (i) => {
    const r = Math.random(); const chaos = r > 0.9;
    const q = r < 0.6 ? FAQ[Math.floor(Math.random() * FAQ.length)] : `Suggest a dinner under ${100 + Math.floor(Math.random() * 900)} rupees for ${1 + (i % 5)} people`;
    const t0 = Date.now();
    const res = await fetch(`${base}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${team.api_key}`, ...(chaos ? { 'x-tomato-chaos': 'fail-provider=nova' } : {}) },
      body: JSON.stringify({ model: 'tomato/cheapest', temperature: 0, max_tokens: 120, messages: [{ role: 'system', content: 'You are Tomato support. Answer in two short sentences.' }, { role: 'user', content: q }] }) }).catch(() => null);
    const ms = Date.now() - t0; const code = res?.status ?? 'net'; codes[code] = (codes[code] || 0) + 1;
    if (res?.ok) { lat.all.push(ms); const g = Number(res.headers.get('x-tomato-gateway-ms')); if (!Number.isNaN(g)) { lat.gw.push(g); } (res.headers.get('x-tomato-cache') === 'hit' ? lat.hit : lat.miss).push(ms); if (chaos && res.headers.get('x-tomato-provider') !== 'nova') fallbacks++; await res.text(); }
  };
  await Promise.all(Array.from({ length: conc }, async (_, i) => { while (Date.now() < end) await one(i); }));
  const pct = (a, p) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.min(s.length - 1, Math.floor(s.length * p))] : null; };
  const total = Object.values(codes).reduce((a, b) => a + b, 0);
  console.log(JSON.stringify({ clients: conc, seconds: secs, requests: total, rps: +(total / secs).toFixed(1), status: codes, ok_p50_ms: pct(lat.all, 0.5), ok_p95_ms: pct(lat.all, 0.95),
    cache_hits: lat.hit.length, cache_hit_rate: +(lat.hit.length / Math.max(1, lat.all.length)).toFixed(3), cache_hit_p50_ms: pct(lat.hit, 0.5), miss_p50_ms: pct(lat.miss, 0.5), chaos_requests_served_by_fallback: fallbacks, gateway_overhead_p50_ms: pct(lat.gw, 0.5), gateway_overhead_p95_ms: pct(lat.gw, 0.95) }, null, 1));
})();
