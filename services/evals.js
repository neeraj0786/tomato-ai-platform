// Eval runner: background jobs that run a dataset through the gateway for each prompt version and
// model, and score accuracy (expected answer contained), latency and cost from the gateway's usage.
process.env.SERVICE = 'evals';
const { connect } = require('../lib/redis');
const { call } = require('../lib/http');
const keys = require('./keys');
const log = require('../lib/log');
const CONTROL = process.env.CONTROL_URL || 'http://localhost:4201';
const GW = process.env.GATEWAY_URL || 'http://localhost:8080';
const P = require('../lib/providers');
const r = connect();
(async () => {
  for (;;) {
    const job = await r.brpop('evals:queue', 0);
    const id = job[1];
    try {
      const run = (await call(CONTROL, 'GET', `/internal/evals/${id}`)).body;
      const results = [];
      for (const version of JSON.parse(run.versions)) for (const model of JSON.parse(run.models)) {
        let correct = 0; let inr = 0; const lat = [];
        for (const item of run.items) {
          const t0 = Date.now();
          const res = await fetch(`${GW}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${keys.get().evals}` },
            body: JSON.stringify({ model, temperature: 0.5, prompt: { name: run.prompt, version, variables: item.input }, messages: [{ role: 'user', content: String(item.input.question ?? item.input.text ?? JSON.stringify(item.input)) }] }) });
          const body = await res.json().catch(() => ({}));
          lat.push(Date.now() - t0);
          const text = String(body.choices?.[0]?.message?.content ?? '').toLowerCase();
          if (text.includes(String(item.expected).toLowerCase())) correct++;
          const prov = String(body.model || '').split('/')[0];
          if (P.PROVIDERS[prov]) inr += P.cost(prov, { inputTokens: body.usage?.prompt_tokens, outputTokens: body.usage?.completion_tokens });
        }
        lat.sort((a, b) => a - b);
        results.push({ version, model, accuracy: +(correct / run.items.length).toFixed(3), p50_ms: lat[Math.floor(lat.length / 2)], p95_ms: lat[Math.floor(lat.length * 0.95)] ?? lat.at(-1), inr: +inr.toFixed(4), items: run.items.length });
      }
      await call(CONTROL, 'POST', `/internal/evals/${id}/result`, { status: 'DONE', results });
      log.info('eval run done', { run_id: id });
    } catch (e) {
      await call(CONTROL, 'POST', `/internal/evals/${id}/result`, { status: 'FAILED', results: { error: e.message } }).catch(() => null);
      log.error('eval run failed', { run_id: id, err: e.message });
    }
  }
})();
log.info('evals up');
