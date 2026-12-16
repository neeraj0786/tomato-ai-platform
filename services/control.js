// Control plane: teams, API keys, budgets, routing policy, blocked topics, cache settings, the
// prompt registry (versions, live pointer: promote without a deploy) and eval datasets and runs.
process.env.SERVICE = 'control';
const crypto = require('node:crypto');
const { z } = require('zod');
const { open } = require('../lib/db');
const { serve, HttpError, internalOnly } = require('../lib/http');
const { redis } = require('../lib/redis');
const log = require('../lib/log');
const db = open('control', `
CREATE TABLE IF NOT EXISTS teams (id TEXT PRIMARY KEY, name TEXT UNIQUE, budget_inr REAL, budget_tokens INTEGER, policy TEXT DEFAULT 'cheapest', blocked_topics TEXT DEFAULT '[]',
  cache_threshold REAL DEFAULT 0.95, cache_ttl_s INTEGER DEFAULT 3600, created_at INTEGER);
CREATE TABLE IF NOT EXISTS api_keys (id TEXT PRIMARY KEY, team_id TEXT, hash TEXT UNIQUE, prefix TEXT, rpm INTEGER DEFAULT 60, revoked INTEGER DEFAULT 0, created_at INTEGER);
CREATE TABLE IF NOT EXISTS prompts (name TEXT, version INTEGER, template TEXT, variables TEXT, note TEXT, created_at INTEGER, PRIMARY KEY (name, version));
CREATE TABLE IF NOT EXISTS prompt_live (name TEXT PRIMARY KEY, version INTEGER, promoted_at INTEGER);
CREATE TABLE IF NOT EXISTS datasets (name TEXT PRIMARY KEY, items TEXT, created_at INTEGER);
CREATE TABLE IF NOT EXISTS eval_runs (id TEXT PRIMARY KEY, dataset TEXT, prompt TEXT, versions TEXT, models TEXT, status TEXT, results TEXT, created_at INTEGER, finished_at INTEGER);`);
const teamView = (t) => ({ ...t, blocked_topics: JSON.parse(t.blocked_topics) });
const createTeam = (b) => {
  const id = `team_${crypto.randomBytes(5).toString('hex')}`;
  db.prepare('INSERT INTO teams (id, name, budget_inr, budget_tokens, policy, blocked_topics, cache_threshold, cache_ttl_s, created_at) VALUES (?,?,?,?,?,?,?,?,?)')
    .run(id, b.name, b.budget_inr ?? null, b.budget_tokens ?? null, b.policy || 'cheapest', JSON.stringify(b.blocked_topics || []), b.cache_threshold ?? 0.95, b.cache_ttl_s ?? 3600, Date.now());
  return db.prepare('SELECT * FROM teams WHERE id = ?').get(id);
};
const createKey = (teamId, rpm = 60) => {
  const key = `tmt_${crypto.randomBytes(24).toString('base64url')}`;
  const id = `key_${crypto.randomBytes(5).toString('hex')}`;
  db.prepare('INSERT INTO api_keys VALUES (?,?,?,?,?,0,?)').run(id, teamId, crypto.createHash('sha256').update(key).digest('hex'), key.slice(0, 8), rpm, Date.now());
  return { id, key };
};
const teamSchema = z.object({ name: z.string().min(2).max(60), budget_inr: z.number().min(0).optional(), budget_tokens: z.number().int().min(0).optional(), policy: z.enum(['cheapest', 'fastest', 'best']).optional(),
  blocked_topics: z.array(z.string().max(60)).max(50).optional(), cache_threshold: z.number().min(0.5).max(1).optional(), cache_ttl_s: z.number().int().min(10).max(86400).optional() });
const bust = () => redis.keys('gw:key:*').then((ks) => ks.length && redis.del(...ks)).catch(() => null);
if (require.main === module) serve(Number(process.env.PORT || 4201), {
  'GET /internal/keys/:hash': ({ params, headers }) => {
    internalOnly(headers);
    const k = db.prepare('SELECT k.id key_id, k.rpm, t.* FROM api_keys k JOIN teams t ON t.id = k.team_id WHERE k.hash = ? AND k.revoked = 0').get(params.hash);
    if (!k) throw new HttpError(404, 'NO_KEY', 'Unknown key');
    return { key_id: k.key_id, rpm: k.rpm, team_id: k.id, team_name: k.name, budget_inr: k.budget_inr, budget_tokens: k.budget_tokens, policy: k.policy, blocked_topics: JSON.parse(k.blocked_topics), cache_threshold: k.cache_threshold, cache_ttl_s: k.cache_ttl_s };
  },
  'GET /internal/prompts/:name': ({ params, query, headers }) => {
    internalOnly(headers);
    const v = query.version ? Number(query.version) : db.prepare('SELECT version FROM prompt_live WHERE name = ?').get(params.name)?.version;
    const p = v && db.prepare('SELECT * FROM prompts WHERE name = ? AND version = ?').get(params.name, v);
    if (!p) throw new HttpError(404, 'NO_PROMPT', 'No such prompt');
    return p;
  },
  // Test hook (EVAL_MODE): a team with one key.
  'POST /internal/eval/team': ({ body, headers }) => {
    internalOnly(headers);
    const b = teamSchema.extend({ name: z.string().optional(), rpm: z.number().int().min(1).max(10000).optional() }).parse(body || {});
    const t = createTeam({ ...b, name: b.name || `eval-${crypto.randomBytes(4).toString('hex')}` });
    const k = createKey(t.id, b.rpm || 60);
    return { __status: 201, __body: { team_id: t.id, team: t.name, api_key: k.key } };
  },
  // Admin API (through the gateway with the admin key).
  'GET /internal/admin/teams': ({ headers }) => { internalOnly(headers); return { teams: db.prepare('SELECT * FROM teams ORDER BY created_at DESC').all().map(teamView) }; },
  'POST /internal/admin/teams': ({ body, headers }) => { internalOnly(headers); return { __status: 201, __body: teamView(createTeam(teamSchema.parse(body))) }; },
  'PATCH /internal/admin/teams/:id': async ({ params, body, headers }) => {
    internalOnly(headers);
    const b = teamSchema.partial().parse(body);
    for (const [k, v] of Object.entries(b)) db.prepare(`UPDATE teams SET ${k} = ? WHERE id = ?`).run(k === 'blocked_topics' ? JSON.stringify(v) : v, params.id);
    await bust(); return teamView(db.prepare('SELECT * FROM teams WHERE id = ?').get(params.id));
  },
  'POST /internal/admin/teams/:id/keys': ({ params, body, headers }) => { internalOnly(headers); return { __status: 201, __body: createKey(params.id, Number(body.rpm || 60)) }; },
  'POST /internal/admin/keys/:id/revoke': async ({ params, headers }) => { internalOnly(headers); db.prepare('UPDATE api_keys SET revoked = 1 WHERE id = ?').run(params.id); await bust(); return { revoked: true }; },
  'GET /internal/admin/prompts': ({ headers }) => { internalOnly(headers); return { prompts: db.prepare('SELECT p.*, l.version live FROM prompts p LEFT JOIN prompt_live l ON l.name = p.name ORDER BY p.name, p.version').all() }; },
  'POST /internal/admin/prompts': ({ body, headers }) => {
    internalOnly(headers);
    const b = z.object({ name: z.string().regex(/^[\w-]{2,60}$/), template: z.string().min(1).max(20000), note: z.string().max(300).optional() }).parse(body);
    const v = (db.prepare('SELECT max(version) v FROM prompts WHERE name = ?').get(b.name).v || 0) + 1;
    const vars = [...new Set([...b.template.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]))];
    db.prepare('INSERT INTO prompts VALUES (?,?,?,?,?,?)').run(b.name, v, b.template, JSON.stringify(vars), b.note || null, Date.now());
    if (v === 1) db.prepare('INSERT INTO prompt_live VALUES (?,?,?)').run(b.name, 1, Date.now());
    return { __status: 201, __body: { name: b.name, version: v, variables: vars } };
  },
  'POST /internal/admin/prompts/:name/promote': ({ params, body, headers }) => {
    internalOnly(headers);
    if (!db.prepare('SELECT 1 FROM prompts WHERE name = ? AND version = ?').get(params.name, body.version)) throw new HttpError(404, 'NO_VERSION', 'No such version');
    db.prepare('INSERT INTO prompt_live VALUES (?,?,?) ON CONFLICT (name) DO UPDATE SET version = excluded.version, promoted_at = excluded.promoted_at').run(params.name, body.version, Date.now());
    log.info('prompt promoted', { prompt: params.name, version: body.version });
    return { name: params.name, live: body.version };
  },
  'POST /internal/admin/datasets': ({ body, headers }) => {
    internalOnly(headers);
    const b = z.object({ name: z.string(), items: z.array(z.object({ input: z.record(z.string(), z.any()), expected: z.string() })).min(1).max(500) }).parse(body);
    db.prepare('INSERT OR REPLACE INTO datasets VALUES (?,?,?)').run(b.name, JSON.stringify(b.items), Date.now());
    return { __status: 201, __body: { name: b.name, items: b.items.length } };
  },
  'POST /internal/admin/evals': async ({ body, headers }) => {
    internalOnly(headers);
    const b = z.object({ dataset: z.string(), prompt: z.string(), versions: z.array(z.number().int()).min(1).max(4), models: z.array(z.string()).min(1).max(4) }).parse(body);
    const id = `run_${crypto.randomBytes(5).toString('hex')}`;
    db.prepare("INSERT INTO eval_runs VALUES (?,?,?,?,?,'QUEUED',NULL,?,NULL)").run(id, b.dataset, b.prompt, JSON.stringify(b.versions), JSON.stringify(b.models), Date.now());
    await redis.lpush('evals:queue', id);
    return { __status: 202, __body: { id, status: 'QUEUED' } };
  },
  'GET /internal/admin/evals': ({ headers }) => { internalOnly(headers); return { runs: db.prepare('SELECT * FROM eval_runs ORDER BY created_at DESC LIMIT 50').all().map((r) => ({ ...r, results: JSON.parse(r.results || 'null') })) }; },
  'GET /internal/evals/:id': ({ params, headers }) => { internalOnly(headers); const r = db.prepare('SELECT * FROM eval_runs WHERE id = ?').get(params.id); const d = r && db.prepare('SELECT items FROM datasets WHERE name = ?').get(r.dataset); return { ...r, items: JSON.parse(d?.items || '[]') }; },
  'POST /internal/evals/:id/result': ({ params, body, headers }) => { internalOnly(headers); db.prepare('UPDATE eval_runs SET status = ?, results = ?, finished_at = ? WHERE id = ?').run(body.status, JSON.stringify(body.results), Date.now(), params.id); return { ok: true }; },
  'GET /health': () => ({ ok: true }),
});
module.exports = { createTeam, createKey, db };
log.info('control up');
