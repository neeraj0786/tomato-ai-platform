// Load test against /v1/chat/completions with a fresh eval team.
// Usage: node loadtest/load.js <base url> <clients> <seconds> [real|mock]
// real: 60% repeated FAQ questions at temperature 0 (cache candidates), 40% unique questions at 0.7 (never cached),
//       10% of requests carry X-Tomato-Chaos for nova so they must fall back.
// mock: every request is a stream from the mock provider (gateway started with MOCK_PROVIDER=true, 400 ms latency),
//       to measure the gateway's own overhead without provider quotas.
// real mode clients wait THINK_MS (default 1000) between requests and honour Retry-After on 429 and 503, like a well-behaved client.
// Gateway overhead comes from the x-tomato-gateway-ms response header (total minus provider time).
const [base, conc, secs, mode] = [process.argv[2], Number(process.argv[3] || 20), Number(process.argv[4] || 60), process.argv[5] || 'real'];
const FAQ = ['How do I cancel my order?', 'Where is my refund?', 'How do I change my delivery address?', 'What are your delivery hours?', 'Can I tip my delivery partner?'];
const pct = (a, p) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.min(s.length - 1, Math.floor(s.length * p))] : null; };
(async () => {
  const team = await (await fetch(`${base}/api/eval/team`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ rpm: 10000, budget_inr: 1000 }) })).json();
  if (!team.api_key) { console.error('Could not create an eval team', team); process.exit(1); }
  const lat = { ok: [], hit: [], miss: [], gw: [], gwNoEmbed: [] }; const codes = {}; let chaosSent = 0; let fallbacks = 0; const end = Date.now() + secs * 1000;
  const one = async (i) => {
    const r = Math.random(); const faq = r < 0.6; const chaos = mode === 'real' && Math.random() < 0.1;
    const q = faq ? FAQ[Math.floor(Math.random() * FAQ.length)] : `Suggest a dinner under ${100 + Math.floor(Math.random() * 900)} rupees for ${1 + (i % 5)} people`;
    const body = mode === 'mock' ? { model: 'mock', stream: true, temperature: 0.7, messages: [{ role: 'user', content: q }] }
      : { model: 'tomato/cheapest', temperature: faq ? 0 : 0.7, max_tokens: 120, messages: [{ role: 'system', content: 'You are Tomato support. Answer in two short sentences.' }, { role: 'user', content: q }] };
    const t0 = Date.now(); if (chaos) chaosSent++;
    const res = await fetch(`${base}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${team.api_key}`, ...(chaos ? { 'x-tomato-chaos': 'fail-provider=nova' } : {}) }, body: JSON.stringify(body) }).catch(() => null);
    const text = res ? await res.text().catch(() => '') : '';
    const ms = Date.now() - t0; const code = res?.status ?? 'network'; codes[code] = (codes[code] || 0) + 1;
    if (!res?.ok) { const ra = Number(res?.headers.get('retry-after')); if (mode === 'real' && ra) await new Promise((r) => setTimeout(r, ra * 1000)); return; }
    if (mode === 'mock' && !text.includes('data: [DONE]')) { codes.incomplete_stream = (codes.incomplete_stream || 0) + 1; return; }
    lat.ok.push(ms); (res.headers.get('x-tomato-cache') === 'hit' ? lat.hit : lat.miss).push(ms);
    const g = Number(res.headers.get('x-tomato-gateway-ms')); if (res.headers.has('x-tomato-gateway-ms')) { lat.gw.push(g); lat.gwNoEmbed.push(g - Number(res.headers.get('x-tomato-embed-ms') || 0)); }
    if (chaos && res.headers.get('x-tomato-provider') !== 'nova') fallbacks++;
  };
  const think = mode === 'real' ? Number(process.env.THINK_MS || 1000) : 0;
  await Promise.all(Array.from({ length: conc }, async (_, i) => { while (Date.now() < end) { await one(i); if (think) await new Promise((r) => setTimeout(r, think)); } }));
  const total = Object.values(codes).reduce((a, b) => a + b, 0);
  console.log(JSON.stringify({ mode, clients: conc, seconds: secs, requests: total, rps: +(total / secs).toFixed(1), status: codes, ok_p50_ms: pct(lat.ok, 0.5), ok_p95_ms: pct(lat.ok, 0.95),
    cache_hit_rate: +(lat.hit.length / Math.max(1, lat.ok.length)).toFixed(3), cache_hit_p50_ms: pct(lat.hit, 0.5), cache_miss_p50_ms: pct(lat.miss, 0.5),
    chaos_requests: chaosSent, chaos_served_by_fallback: fallbacks,
    gateway_overhead_p50_ms: pct(lat.gw, 0.5), gateway_overhead_p95_ms: pct(lat.gw, 0.95), overhead_without_cache_embedding_p95_ms: pct(lat.gwNoEmbed, 0.95) }, null, 1));
})();
