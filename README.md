# Tomato AI Platform

An internal LLM gateway for Tomato, a food delivery company. Every team calls one OpenAI-compatible endpoint; the platform handles routing, fallback, caching, guardrails, budgets, prompt versions, evals and tracing. A refund-resolution agent is included as a reference client: it calls the gateway with its own team key, like any team.

Live: see the submission link. Pages: `/docs` (API and the refund agent), `/dashboard` (live numbers, prompt versions and eval results, read-only), `/admin` (teams, keys, prompts, evals, traces; admin key).

## Run
```
docker run -d --name redis redis:7
docker build -t tomato-ai . && docker run -p 8080:8080 --link redis \
  -e REDIS_URL=redis://redis:6379 -e INTERNAL_TOKEN=$(openssl rand -hex 24) -e ADMIN_KEY=$(openssl rand -hex 16) \
  -e EVAL_MODE=true -e AWS_REGION=ap-south-1 tomato-ai
```
Needs Bedrock access to Nova Lite, Qwen3 32B, GPT-OSS 120B and Titan Embeddings v2. `npm test` runs the unit tests. `EVAL_MODE=true` enables the test hooks `POST /api/eval/team` and `GET /api/eval/providers`.

## Services
| Service | Port | Owns |
|---|---|---|
| gateway | 8080 | `/v1/chat/completions`, `/v1/models`, `/v1/providers`, pages, admin proxy |
| control | 4201 | teams, keys, budgets, policies, prompts, datasets, eval runs |
| traces | 4203 | trace store and stats |
| evals | none | eval worker |
| refund agent | 4202 | reference agent with order tools |

See ARCHITECTURE.md for the request path, decisions and failure modes.

## Results
Measured on the live deployment (one t3.small, Redis on the same host, Bedrock ap-south-1 with a development account quota). Script: `loadtest/load.js`.

**Gateway overhead (mock provider, 400 ms fixed latency, `MOCK_PROVIDER=true` on a separate benchmark container):**
50 concurrent streams for 60 s: 7,332 streams, all ended with `data: [DONE]`, 0 errors. Gateway overhead p50 1 ms, **p95 7 ms** (total minus provider time, from the `x-tomato-gateway-ms` header).

**Real providers (20 clients, 1 s think time, 90 s):**

| Metric | Value |
|---|---|
| Requests | 731 (8.1 per second) |
| Success | 601 (82%); 130 returned 503 with Retry-After while Bedrock throttled all three models (account quota) |
| Latency | p50 335 ms, p95 2.1 s |
| Semantic cache | 22.5% hit rate; hit p50 59 ms vs miss p50 426 ms |
| Chaos (`fail-provider=nova` on 10% of requests) | 70 sent, 49 served by fallback, the rest hit open circuits on the others |
| Overhead with real providers | p50 46 ms; p95 833 ms, which is retry backoff after throttling, not request handling |

**Eval run** (`menu-classifier` v1 vs v2, 12 labelled dishes):

| Version | Model | Accuracy | p50 | Cost |
|---|---|---|---|---|
| v1 | nova | 83% | 559 ms | INR 0.0031 |
| v1 | qwen | 83% | 238 ms | INR 0.0107 |
| v2 | nova | 83% | 450 ms | INR 0.0040 |
| v2 | qwen | 100% | 207 ms | INR 0.0133 |

v2 was then promoted from the admin API with no deploy (the dashboard shows it as live).

**Functional checks** (all pass on the live deployment): OpenAI response shape with usage; SSE stream ending in `[DONE]`; tool calls; JSON-schema output; one provider failing falls back, every provider failing returns 503; phone, email and PAN replaced by `[PHONE]`, `[EMAIL]`, `[PAN]` before the provider; blocked topic returns 400; a key over its rpm gets 429 with Retry-After; a team over budget gets 429 `budget_exceeded`; the refund agent refunds INR 80 for a missing raita and refuses an order delivered 10 days ago, both visible in traces.

**What breaks first at 10x:** provider quotas (above), then the single Redis, then SQLite trace writes. Next steps: per-provider token-bucket so throttling queues instead of opening circuits, Redis with a replica, traces to ClickHouse.
