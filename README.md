# Tomato AI Platform

An internal LLM gateway for Tomato, a food delivery company. Every team calls one OpenAI-compatible endpoint; the platform handles routing, fallback, caching, guardrails, budgets, prompt versions, evals and tracing. A refund-resolution agent is included as a reference client: it calls the gateway with its own team key, like any team.

Live: see the submission link. Pages: `/docs` (API and the refund agent), `/dashboard` (live numbers), `/admin` (teams, keys, prompts, evals, traces; admin key).

## Run
```
docker run -d --name redis redis:7
docker build -t tomato-ai . && docker run -p 8080:8080 --link redis \
  -e REDIS_URL=redis://redis:6379 -e INTERNAL_TOKEN=$(openssl rand -hex 24) -e ADMIN_KEY=$(openssl rand -hex 16) \
  -e EVAL_MODE=true -e AWS_REGION=ap-south-1 tomato-ai
```
Needs Bedrock access to Nova Lite, Qwen3 32B, GPT-OSS 120B and Titan Embeddings v2. `npm test` runs the unit tests.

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
RESULTS_PLACEHOLDER
