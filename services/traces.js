// Async trace pipeline: gateway -> Redis stream "traces" -> this worker -> trace store (SQLite).
// Serves stats for the dashboard: p50/p95, error rate, spend by team, cache hit rate, fallbacks.
process.env.SERVICE = 'traces';
const { open } = require('../lib/db');
const { serve, internalOnly } = require('../lib/http');
const { connect } = require('../lib/redis');
const log = require('../lib/log');
const db = open('traces', `CREATE TABLE IF NOT EXISTS traces (id TEXT PRIMARY KEY, ts INTEGER, team TEXT, team_id TEXT, route TEXT, provider TEXT, prompt TEXT, status INTEGER,
  latency_ms INTEGER, prompt_tokens INTEGER, completion_tokens INTEGER, inr REAL, cache_hit INTEGER, fallback INTEGER, pii TEXT, error TEXT, attempts TEXT);
CREATE INDEX IF NOT EXISTS traces_ts ON traces (ts); CREATE INDEX IF NOT EXISTS traces_team ON traces (team, ts);`);
const r = connect();
(async () => {
  await r.xgroup('CREATE', 'traces', 'store', '0', 'MKSTREAM').catch(() => null);
  const ins = db.prepare('INSERT OR IGNORE INTO traces VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
  for (;;) {
    const res = await r.xreadgroup('GROUP', 'store', 'w1', 'COUNT', 500, 'BLOCK', 2000, 'STREAMS', 'traces', '>');
    for (const [, entries] of res || []) {
      db.exec('BEGIN');
      for (const [, f] of entries) {
        const t = JSON.parse(f[1]);
        ins.run(t.id, t.ts, t.team || null, t.team_id || null, t.route || null, t.provider || null, t.prompt || null, t.status, t.latency_ms, t.usage?.prompt_tokens || 0, t.usage?.completion_tokens || 0, t.inr || 0, t.cache_hit ? 1 : 0, t.fallback ? 1 : 0, JSON.stringify(t.pii_redacted || []), t.error || null, JSON.stringify(t.attempts || []));
      }
      db.exec('COMMIT');
      await r.xack('traces', 'store', ...entries.map((e) => e[0]));
    }
  }
})().catch((e) => log.error('trace worker stopped', { err: e.message }));
const pct = (xs, p) => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(p * s.length))]; };
serve(Number(process.env.PORT || 4203), {
  'GET /internal/admin/traces': ({ query, headers }) => { internalOnly(headers); return { traces: db.prepare(`SELECT * FROM traces ${query.team ? 'WHERE team = ?' : ''} ORDER BY ts DESC LIMIT ?`).all(...(query.team ? [query.team] : []), Math.min(Number(query.limit || 100), 500)) }; },
  'GET /internal/admin/stats': ({ query, headers }) => {
    internalOnly(headers);
    const since = Date.now() - Number(query.minutes || 60) * 60000;
    const rows = db.prepare('SELECT * FROM traces WHERE ts > ?').all(since);
    const lat = rows.filter((x) => x.status === 200 && !x.cache_hit).map((x) => x.latency_ms);
    const byTeam = {};
    for (const x of rows) { const t = byTeam[x.team || 'unknown'] ??= { requests: 0, errors: 0, inr: 0, tokens: 0, cache_hits: 0 }; t.requests++; if (x.status >= 500) t.errors++; t.inr += x.inr; t.tokens += x.prompt_tokens + x.completion_tokens; t.cache_hits += x.cache_hit; }
    const byProvider = {}; for (const x of rows) if (x.provider) byProvider[x.provider] = (byProvider[x.provider] || 0) + 1;
    return { minutes: Number(query.minutes || 60), requests: rows.length, p50_ms: pct(lat, 0.5), p95_ms: pct(lat, 0.95), error_rate: rows.length ? rows.filter((x) => x.status >= 500).length / rows.length : 0,
      cache_hit_rate: rows.length ? rows.filter((x) => x.cache_hit).length / rows.length : 0, fallbacks: rows.filter((x) => x.fallback).length, spend_by_team: byTeam, requests_by_provider: byProvider };
  },
  'GET /health': () => ({ ok: true }),
});
log.info('traces up');
