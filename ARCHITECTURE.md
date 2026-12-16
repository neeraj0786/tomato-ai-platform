# Architecture

```
 clients (team apps, refund agent, eval runner)
        |  OpenAI-compatible HTTPS, Bearer key
        v
 +---------------- gateway :8080 (data plane, stateless) ----------------+
 | key lookup (Redis cache 30 s, control plane on miss)                  |
 | rate limit per key (Redis INCR per minute)                            |
 | budget per team (Redis hash spend:<team>:<month>)                     |
 | prompt registry render  ->  PII redaction  ->  blocked topics         |
 | semantic cache (Titan embeddings, cosine, per team + system prompt)   |
 | router: cheapest / fastest / best or a pinned provider                |
 | retries with backoff -> fallback to next provider                     |
 | circuit breaker per provider (Redis, shared by all gateway replicas)  |
 | JSON-schema validation with one repair                                |
 | trace -> Redis stream "traces" (XADD, never awaited)                  |
 +----------+------------------------+------------------------+---------+
            |                        |                        |
   Bedrock: Nova Lite,       control :4201              traces :4203
   Qwen3 32B, GPT-OSS 120B   teams, keys (sha256),      consumer group "store"
                             budgets, policies,         SQLite traces, stats
                             prompts + live pointer,    p50/p95, spend, cache rate
                             datasets, eval runs
                                     |
                             evals worker               refund agent :4202
                             BRPOP evals:queue          tools get_order, issue_refund
                             runs dataset x versions    rules in code, LLM via gateway
                             x models via the gateway
```

Each service is its own process with its own SQLite file; they share only Redis. The gateway holds no state, so it scales horizontally; rate limits, budgets, breaker state and the cache live in Redis, so every replica sees the same numbers.

## Decisions
- The hot path never waits on the control plane or the trace store: key config is cached for 30 s (changes bust the cache), traces are written to a stream after the response.
- Fallback stops once the first byte of a stream is sent; before that a failing provider is replaced silently and the trace records every attempt.
- Cache only for deterministic plain chat (temperature 0.3 or less, no tools, no schema); keyed by team, route and the exact earlier messages so one team never sees another team's answers.
- Redaction runs before the provider and before the trace, so no phone, email, Aadhaar or PAN reaches a model or the logs. Streaming output is redacted per chunk.
- Budgets are checked before the call and charged after it with the provider's real token usage, priced in INR per million tokens.
- Prompt versions are immutable; "promote" moves a pointer, so a rollback is one click and needs no deploy.

## Failure modes
| Failure | Behaviour |
|---|---|
| One provider throttles or is down | 2 tries with backoff, then next provider; 5 failures in 60 s open its circuit for 30 s, then one trial request |
| All providers down | 503 `all_providers_failed` with every attempt listed |
| Redis down | Gateway returns 500 (fails closed: no unmetered spend) |
| Trace store down | Calls still succeed; traces wait in the stream and are stored when it is back (consumer group) |
| Control plane down | Cached keys keep working for 30 s; new keys fail with 401 |
