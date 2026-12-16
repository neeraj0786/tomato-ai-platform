// Data plane: OpenAI-compatible /v1/chat/completions. Hot path: key lookup (cached) -> rate limit ->
// budget -> guardrails -> prompt render -> semantic cache -> provider with fallback and circuit
// breaker -> schema repair -> response. Traces go to a Redis stream without being awaited.
process.env.SERVICE = 'gateway';
const crypto = require('node:crypto');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { redis } = require('../lib/redis');
const P = require('../lib/providers');
const G = require('../lib/guardrails');
const log = require('../lib/log');
const CONTROL = process.env.CONTROL_URL || 'http://localhost:4201';
const TRACES = process.env.TRACES_URL || 'http://localhost:4203';
const INTERNAL = process.env.INTERNAL_TOKEN;
const ROUTES = { 'tomato/cheapest': (a, b) => P.PROVIDERS[a].inr[0] - P.PROVIDERS[b].inr[0], 'tomato/fastest': (a, b) => P.PROVIDERS[b].speed - P.PROVIDERS[a].speed, 'tomato/best': (a, b) => P.PROVIDERS[b].quality - P.PROVIDERS[a].quality };
class E extends Error { constructor(status, type, message, extra) { super(message); this.status = status; this.type = type; this.extra = extra; } }
const internal = async (base, method, p, body) => {
  const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json', 'x-internal-token': INTERNAL }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(3000) });
  return { status: r.status, body: await r.json().catch(() => ({})) };
};
// Key -> team config, cached 30 s so the control plane is off the hot path.
const lookup = async (auth) => {
  const key = (auth || '').replace(/^Bearer\s+/i, '');
  if (!key) throw new E(401, 'invalid_api_key', 'Missing API key');
  const h = crypto.createHash('sha256').update(key).digest('hex');
  const c = await redis.get(`gw:key:${h}`);
  if (c) return JSON.parse(c);
  const r = await internal(CONTROL, 'GET', `/internal/keys/${h}`);
  if (r.status !== 200) throw new E(401, 'invalid_api_key', 'Invalid API key');
  await redis.set(`gw:key:${h}`, JSON.stringify(r.body), 'EX', 30);
  return r.body;
};
const rateLimit = async (k) => {
  const w = `rl:${k.key_id}:${Math.floor(Date.now() / 60000)}`;
  const n = await redis.incr(w); if (n === 1) await redis.expire(w, 70);
  if (n > k.rpm) throw new E(429, 'rate_limit_exceeded', `Key limit is ${k.rpm} requests per minute`, { retry_after: 60 - new Date().getSeconds() });
};
const month = () => new Date().toISOString().slice(0, 7);
const checkBudget = async (k) => {
  const [inr, tok] = await redis.hmget(`spend:${k.team_id}:${month()}`, 'inr', 'tokens');
  if (k.budget_inr != null && Number(inr || 0) >= k.budget_inr) throw new E(429, 'budget_exceeded', `Team ${k.team_name} used its monthly budget of INR ${k.budget_inr}`, { retry_after: 3600 });
  if (k.budget_tokens != null && Number(tok || 0) >= k.budget_tokens) throw new E(429, 'budget_exceeded', `Team ${k.team_name} used its monthly token budget`, { retry_after: 3600 });
};
// Circuit breaker per provider: 5 failures in 60 s opens it for 30 s; then one trial request (half-open).
const breaker = {
  allow: async (p) => { const until = Number(await redis.get(`cb:${p}:open_until`)); if (!until || Date.now() > until + 0) { if (until && Date.now() > until) return !!(await redis.set(`cb:${p}:trial`, '1', 'EX', 15, 'NX')); return true; } return false; },
  fail: async (p) => { const n = await redis.incr(`cb:${p}:fails`); if (n === 1) await redis.expire(`cb:${p}:fails`, 60); if (n >= 5) { await redis.set(`cb:${p}:open_until`, Date.now() + 30000, 'EX', 120); await redis.del(`cb:${p}:fails`); log.warn('circuit opened', { provider: p }); } },
  ok: async (p) => { if (await redis.del(`cb:${p}:open_until`)) log.info('circuit closed', { provider: p }); await redis.del(`cb:${p}:fails`, `cb:${p}:trial`); },
};
const retryable = (e) => e.chaos || /Throttl|TooMany|ServiceUnavailable|InternalServer|ModelNotReady|Timeout|Abort|ECONN/i.test(`${e.name} ${e.message}`) || (e.$metadata?.httpStatusCode >= 500);
const order = (model, policy) => {
  const all = Object.keys(P.PROVIDERS);
  if (P.PROVIDERS[model]) return [model, ...all.filter((p) => p !== model)];
  return [...all].sort(ROUTES[model] || ROUTES[`tomato/${policy}`] || ROUTES['tomato/cheapest']);
};
const cosine = (a, b) => { let d = 0, x = 0, y = 0; for (let i = 0; i < a.length; i++) { d += a[i] * b[i]; x += a[i] * a[i]; y += b[i] * b[i]; } return d / Math.sqrt(x * y); };
const cacheKey = (k) => `sc:${k.team_id}`;
const cacheable = (req) => !req.stream && !req.tools?.length && !req.response_format && (req.temperature ?? 1) <= 0.3;

const handle = async (req, res, body, trace) => {
  const k = await lookup(req.headers.authorization); trace.team = k.team_name; trace.team_id = k.team_id; trace.key_id = k.key_id;
  await rateLimit(k); await checkBudget(k);
  if (!Array.isArray(body.messages) || !body.messages.length) throw new E(400, 'invalid_request_error', 'messages is required');
  // Prompt registry: {"prompt": {"name", "version"?, "variables"}} renders the live (or pinned) version as the system message.
  if (body.prompt?.name) {
    const p = await internal(CONTROL, 'GET', `/internal/prompts/${encodeURIComponent(body.prompt.name)}${body.prompt.version ? `?version=${body.prompt.version}` : ''}`);
    if (p.status !== 200) throw new E(404, 'prompt_not_found', 'No such prompt or version');
    const text = p.body.template.replace(/\{\{(\w+)\}\}/g, (_, v) => String(body.prompt.variables?.[v] ?? ''));
    body.messages = [{ role: 'system', content: text }, ...body.messages.filter((m) => m.role !== 'system')];
    trace.prompt = `${p.body.name}@v${p.body.version}`;
  }
  const red = G.redactMessages(body.messages); body.messages = red.messages; trace.pii_redacted = red.found;
  const topic = G.blockedTopic(body.messages, k.blocked_topics || []);
  if (topic) throw new E(400, 'content_policy_violation', `Blocked topic for this team: ${topic}`);
  const providers = order(body.model || 'auto', k.policy);
  trace.route = body.model || `tomato/${k.policy}`;
  const chaos = new Set(String(req.headers['x-tomato-chaos'] || '').match(/fail-provider=([\w,]+)/)?.[1]?.split(',') || []);
  // Semantic cache, per team, only for deterministic plain chat.
  let vec = null;
  if (cacheable(body)) {
    const sys = crypto.createHash('md5').update(JSON.stringify(body.messages.slice(0, -1))).digest('hex');
    const te = Date.now(); vec = await P.embed(String(body.messages.at(-1).content)).catch(() => null); trace.embed_ms = Date.now() - te;
    if (vec) {
      const entries = (await redis.lrange(cacheKey(k), 0, 499)).map((x) => JSON.parse(x));
      const now = Date.now();
      const hit = entries.filter((e) => e.sys === sys && e.route === trace.route && now - e.ts < (k.cache_ttl_s || 3600) * 1000).map((e) => ({ e, s: cosine(vec, e.vec) })).sort((a, b) => b.s - a.s)[0];
      if (hit && hit.s >= (k.cache_threshold ?? 0.95)) {
        trace.cache_hit = true; trace.provider = hit.e.provider; trace.similarity = Number(hit.s.toFixed(4));
        redis.hincrby(`cache:${k.team_id}`, 'hit', 1);
        return json(res, 200, completion(hit.e.text, [], hit.e.provider, { inputTokens: 0, outputTokens: 0 }, 'stop', trace), trace, { 'x-tomato-cache': 'hit' });
      }
      redis.hincrby(`cache:${k.team_id}`, 'miss', 1);
    }
    trace._cache = { sys, vec };
  }
  const attempts = [];
  for (const p of providers) {
    if (!(await breaker.allow(p))) { attempts.push({ provider: p, skipped: 'circuit_open' }); continue; }
    for (let i = 0; i < 2; i++) {
      const t0 = Date.now();
      try {
        if (chaos.has(p)) throw Object.assign(new Error(`chaos: ${p} failing`), { chaos: true });
        if (body.stream) return await streamOut(res, p, body, trace, attempts);
        let out = await P.complete(p, body, AbortSignal.timeout(25000)); trace.provider_ms = (trace.provider_ms || 0) + Date.now() - t0;
        let usage = out.usage;
        if (body.response_format?.type === 'json_schema' && !out.toolCalls.length) {
          const schema = body.response_format.json_schema?.schema || {};
          let v = G.validate(schema, out.text);
          if (!v.ok) { // one automatic repair retry
            trace.schema_repair = true;
            const tf = Date.now();
            const fix = await P.complete(p, { ...body, messages: [...body.messages, { role: 'assistant', content: out.text }, { role: 'user', content: `Your reply did not match the JSON schema (${v.errors}). Reply with only valid JSON matching: ${JSON.stringify(schema)}` }] });
            trace.provider_ms += Date.now() - tf;
            usage = { inputTokens: usage.inputTokens + fix.usage.inputTokens, outputTokens: usage.outputTokens + fix.usage.outputTokens };
            v = G.validate(schema, fix.text); out = fix;
            if (!v.ok) throw new E(422, 'schema_validation_failed', `Output did not match the schema after one repair: ${v.errors}`);
          }
          out.text = JSON.stringify(v.data);
        }
        await breaker.ok(p);
        attempts.push({ provider: p, ok: true, ms: Date.now() - t0 });
        Object.assign(trace, { provider: p, attempts, fallback: attempts.some((a) => !a.ok) });
        if (vec && trace._cache) redis.multi().lpush(cacheKey(k), JSON.stringify({ vec, sys: trace._cache.sys, route: trace.route, text: out.text, provider: p, ts: Date.now() })).ltrim(cacheKey(k), 0, 499).exec();
        return json(res, 200, completion(out.text, out.toolCalls, p, usage, out.finish, trace), trace);
      } catch (e) {
        if (e instanceof E) throw e;
        attempts.push({ provider: p, ok: false, error: String(e.message).slice(0, 120), ms: Date.now() - t0 }); if (!e.chaos) trace.provider_ms = (trace.provider_ms || 0) + Date.now() - t0;
        if (!e.chaos) await breaker.fail(p);
        if (!retryable(e) || e.chaos) break;
        await new Promise((r) => setTimeout(r, 200 * 2 ** i));
      }
    }
  }
  trace.attempts = attempts;
  throw new E(503, 'all_providers_failed', 'Every provider failed or is circuit-open', { attempts, retry_after: 5 });
};
const completion = (text, toolCalls, provider, usage, finish, trace) => {
  const u = { prompt_tokens: usage.inputTokens || 0, completion_tokens: usage.outputTokens || 0, total_tokens: (usage.inputTokens || 0) + (usage.outputTokens || 0) };
  trace.usage = u; trace.inr = trace.cache_hit ? 0 : P.cost(provider, usage);
  return { id: `chatcmpl-${trace.id}`, object: 'chat.completion', created: Math.floor(Date.now() / 1000), model: `${provider}/${P.PROVIDERS[provider].model}`,
    choices: [{ index: 0, message: { role: 'assistant', content: toolCalls.length && !text ? null : text, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) }, finish_reason: finish }], usage: u };
};
const streamOut = async (res, p, body, trace, attempts) => {
  const ts = Date.now();
  const gen = P.stream(p, body, AbortSignal.timeout(60000));
  const first = await gen.next(); // fallback is still possible until the first byte is sent
  const tf = Date.now();
  trace.provider = p; trace.attempts = [...attempts, { provider: p, ok: true }]; trace.fallback = attempts.length > 0;
  // Gateway time for a stream: everything before the provider call (minus earlier failed attempts) plus the time to send the headers.
  const gw = ts - trace._t - (trace.provider_ms || 0) + (Date.now() - tf);
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'x-tomato-provider': p, 'x-tomato-trace-id': trace.id, 'x-tomato-gateway-ms': String(gw) });
  const id = `chatcmpl-${trace.id}`; const model = `${p}/${P.PROVIDERS[p].model}`;
  const send = (delta, finish = null, usage) => res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model, choices: [{ index: 0, delta, finish_reason: finish }], ...(usage ? { usage } : {}) })}\n\n`);
  send({ role: 'assistant' });
  let tc = 0;
  for (let item = first; !item.done; item = await gen.next()) {
    const v = item.value;
    if (v.text) send({ content: G.redact(v.text).text });
    if (v.toolCall) send({ tool_calls: [{ index: tc++, ...v.toolCall }] });
    if (v.usage) { const u = { prompt_tokens: v.usage.inputTokens || 0, completion_tokens: v.usage.outputTokens || 0, total_tokens: v.usage.totalTokens || 0 }; trace.usage = u; trace.inr = P.cost(p, v.usage); send({}, v.finish, body.stream_options?.include_usage ? u : undefined); }
  }
  await breaker.ok(p);
  res.end('data: [DONE]\n\n');
  return 'streamed';
};
// x-tomato-gateway-ms: time spent in the gateway itself (total minus provider calls; includes the cache embedding).
const json = (res, status, obj, trace, headers = {}) => { res.writeHead(status, { 'content-type': 'application/json', 'x-tomato-trace-id': trace.id, ...(trace._t ? { 'x-tomato-gateway-ms': String(Date.now() - trace._t - (trace.provider_ms || 0)) } : {}), ...(trace.embed_ms != null ? { 'x-tomato-embed-ms': String(trace.embed_ms) } : {}), ...(trace.provider ? { 'x-tomato-provider': trace.provider } : {}), ...headers }); res.end(JSON.stringify(obj)); return 'sent'; };
const finishTrace = (trace, status, started) => {
  trace.status = status; trace.latency_ms = Date.now() - started; trace.ts = Date.now(); delete trace._cache;
  if (trace.team_id && trace.inr) redis.multi().hincrbyfloat(`spend:${trace.team_id}:${month()}`, 'inr', trace.inr).hincrby(`spend:${trace.team_id}:${month()}`, 'tokens', trace.usage?.total_tokens || 0).exec();
  redis.xadd('traces', 'MAXLEN', '~', 200000, '*', 't', JSON.stringify(trace)).catch(() => null); // async: never awaited on the hot path
};
const file = (res, f, type) => { res.writeHead(200, { 'content-type': type }); res.end(fs.readFileSync(path.join(__dirname, '..', 'public', f))); };
http.createServer(async (req, res) => {
  const started = Date.now();
  const url = new URL(req.url, 'http://x');
  let raw = ''; for await (const c of req) { raw += c; if (raw.length > 2e6) break; }
  const trace = { id: crypto.randomBytes(8).toString('hex') }; Object.defineProperty(trace, '_t', { value: started, enumerable: false });
  try {
    if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
      let body; try { body = JSON.parse(raw || '{}'); } catch { throw new E(400, 'invalid_request_error', 'Body is not JSON'); }
      await handle(req, res, body, trace); finishTrace(trace, 200, started); return;
    }
    if (req.method === 'GET' && url.pathname === '/v1/models') return json(res, 200, { object: 'list', data: [...Object.keys(ROUTES), ...Object.keys(P.PROVIDERS)].map((id) => ({ id, object: 'model', owned_by: 'tomato' })) }, trace);
    if (req.method === 'GET' && url.pathname === '/v1/providers') return json(res, 200, { providers: await Promise.all(Object.entries(P.PROVIDERS).map(async ([name, p]) => ({ name, model: p.model, inr_per_million: p.inr, circuit: (await redis.get(`cb:${name}:open_until`)) ? 'open' : 'closed' }))) }, trace);
    if (url.pathname === '/health') return json(res, 200, { ok: true }, trace);
    if (req.method === 'GET' && url.pathname === '/api/eval/providers' && process.env.EVAL_MODE === 'true') return json(res, 200, { providers: Object.keys(P.PROVIDERS) }, trace);
    // Admin and dashboard: proxied to the control plane and trace store (admin key required).
    if (url.pathname.startsWith('/admin/api/') || url.pathname === '/api/eval/team') {
      const admin = req.headers['x-admin-key'] && req.headers['x-admin-key'] === process.env.ADMIN_KEY;
      const evalOk = url.pathname === '/api/eval/team' && process.env.EVAL_MODE === 'true';
      if (!admin && !evalOk) throw new E(401, 'unauthorized', 'Admin key required');
      const target = url.pathname.startsWith('/admin/api/traces') || url.pathname.startsWith('/admin/api/stats') ? TRACES : CONTROL;
      const r = await fetch(target + url.pathname.replace('/admin/api', '/internal/admin').replace('/api/eval/team', '/internal/eval/team') + url.search, { method: req.method, headers: { 'content-type': 'application/json', 'x-internal-token': INTERNAL }, body: ['GET', 'HEAD'].includes(req.method) ? undefined : raw || '{}' });
      res.writeHead(r.status, { 'content-type': 'application/json' }); return res.end(await r.text());
    }
    // Public read-only numbers for the dashboard (aggregates only, no prompts or keys).
    if (req.method === 'GET' && (url.pathname === '/api/evals' || url.pathname === '/api/prompts')) { const r = await internal(CONTROL, 'GET', `/internal/admin/${url.pathname.slice(5)}`); return json(res, r.status, r.body, trace); }
    if (req.method === 'GET' && url.pathname === '/api/stats') { const r = await internal(TRACES, 'GET', `/internal/admin/stats${url.search}`); return json(res, r.status, r.body, trace); }
    // The reference app: Tomato's refund agent, which itself calls this gateway.
    if (req.method === 'POST' && url.pathname === '/agent/chat') {
      const r = await fetch(`${process.env.AGENT_URL || 'http://localhost:4202'}/agent/chat`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: raw || '{}', signal: AbortSignal.timeout(90000) });
      res.writeHead(r.status, { 'content-type': 'application/json' }); return res.end(await r.text());
    }
    if (url.pathname === '/style.css') return file(res, 'style.css', 'text/css');
    if (url.pathname === '/dashboard') return file(res, 'dashboard.html', 'text/html');
    if (url.pathname === '/admin') return file(res, 'admin.html', 'text/html');
    if (url.pathname === '/' || url.pathname === '/docs') return file(res, 'docs.html', 'text/html');
    throw new E(404, 'not_found', 'No such route');
  } catch (e) {
    const status = e instanceof E ? e.status : 500;
    if (!(e instanceof E)) log.error('gateway error', { err: e.message, trace_id: trace.id });
    trace.error = e instanceof E ? e.type : 'internal_error';
    if (!res.headersSent) { res.writeHead(status, { 'content-type': 'application/json', 'x-tomato-trace-id': trace.id, ...(e.extra?.retry_after ? { 'retry-after': String(e.extra.retry_after) } : {}) }); res.end(JSON.stringify({ error: { message: e.message, type: e instanceof E ? e.type : 'internal_error', code: e instanceof E ? e.type : 'internal_error', ...(e.extra?.attempts ? { attempts: e.extra.attempts } : {}) } })); } else res.end();
    if (url.pathname === '/v1/chat/completions') finishTrace(trace, status, started);
  }
}).listen(Number(process.env.PORT || 8080), () => log.info('gateway up'));
