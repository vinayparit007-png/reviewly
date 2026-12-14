# Progress

All commands run from the `reviewly/` folder, in PowerShell or any terminal.

## What you need to provide

Nothing below blocks development: every phase is built and tested against fakes and fixtures. To run the bot on real pull requests you need:

| What | Where it goes | How to get it |
|------|---------------|---------------|
| **Docker Desktop running** | — | Needed for Postgres + Redis (`pnpm infra:up`) and the linter sandbox. |
| **A GitHub App** (App ID, slug, webhook secret, private key `.pem`) | `.env`: `GITHUB_APP_ID`, `GITHUB_APP_SLUG`, `GITHUB_WEBHOOK_SECRET`, `GITHUB_PRIVATE_KEY_PATH` (or `GITHUB_PRIVATE_KEY_ENCRYPTED`) | Step by step in [SETUP_GITHUB_APP.md](SETUP_GITHUB_APP.md). |
| **A smee.io channel** (to receive webhooks on your laptop) | `.env`: `SMEE_URL` | https://smee.io → "Start a new channel". |
| **An OpenAI API key** | `.env`: `OPENAI_API_KEY` | platform.openai.com → API keys. Without it the bot posts a placeholder summary (or use `LLM_MODE=mock` for the offline stand-in). |
| **Current model prices** | `.env`: `MODEL_PRICING_JSON` | The defaults in `packages/shared/src/cost.ts` are placeholders. Copy real per-million-token prices from OpenAI's pricing page so budgets and cost numbers are correct. |
| **An `ADMIN_TOKEN`** (any long random string) | `.env` | Protects `/admin/*`. |
| A test repository where the App is installed | — | Any repo of yours; open a PR to trigger a review. |

## Quick start (no credentials)

```powershell
pnpm install
pnpm test          # 105 unit + end-to-end tests, all offline
pnpm demo          # one full review, printed as it would look on GitHub
pnpm eval --mock   # the 20-case eval set with the offline stand-in
```

## Phase 0 — Setup

**Built:** pnpm monorepo (`apps/api`, `apps/worker`, `packages/*`, `evals`), strict TypeScript, ESLint + Prettier, Vitest, Docker Compose (Postgres 16 + pgvector, Redis 7), `.env.example` with every setting, zod-validated config (`packages/shared/src/env.ts`), pino logging with secret redaction, Drizzle schema + first migration.

**Run:** `pnpm install`, `copy .env.example .env`, `pnpm infra:up`, `pnpm db:migrate`.

**Test by hand:** `pnpm typecheck`, `pnpm lint`, `pnpm test` should all pass. `docker compose ps` shows the `postgres` and `redis` services as running.

## Phase 1 — GitHub App + webhooks

**Built:** Fastify server with a raw-body webhook route, HMAC-SHA256 signature check (`packages/github/src/signature.ts`), delivery de-duplication in Redis, event router (`apps/api/src/router.ts`), installation-token cache with refresh margin, Octokit client with rate-limit bucket + timeouts.

**Run:** `pnpm dev` (starts API on :3000 and the worker). With `SMEE_URL` set: `npx smee-client --url %SMEE_URL% --target http://localhost:3000/webhooks/github`.

**Test by hand:** open a PR on your test repo → API log shows `webhook accepted` with status 202. Redeliver the same delivery from the App's "Advanced" tab → `duplicate`. Change one character of the secret → 401.

## Phase 2 — Queue, state machine, check run, summary upsert

**Built:** BullMQ queues (review, index, chat, learn) with deterministic job ids, retries with backoff, dead-letter queue, superseding of older heads; review state machine in Postgres; a check run that goes in-progress → completed (neutral); a single summary comment that is created once and edited afterwards.

**Test by hand:** open a PR → a "Reviewly" check appears immediately with "reviewing…", then a summary comment. Push again → the SAME comment is updated (no second one). `curl -H "Authorization: Bearer <ADMIN_TOKEN>" localhost:3000/admin/reviews` shows the states.

## Phase 3 — Diff parsing and line mapping

**Built:** unified-diff parser (renames, binary, no-newline markers, CRLF), RIGHT/LEFT line maps + hunk ranges, file filtering/ranking (lockfiles, generated, vendored), LLM rendering with NEW/OLD line margins.

**Test by hand:** `pnpm vitest run packages/diff` (19 tests). `pnpm context <folder>` prints the rendered diff the model sees.

## Phase 4 — Summary pass

**Built:** cheap-model summary with Structured Outputs (intent, walkthrough, per-file table, optional Mermaid diagram, risk) and triage (trivial vs needs review); fallback summary if the model output is invalid twice.

**Test by hand:** `pnpm demo 17-clean-docs` — the summary appears and the docs-only file is triaged as trivial.

## Phase 5 — Indexing

**Built:** tree-sitter parsing (TS/TSX/JS/Python) → symbols + edges (calls, imports, defined-in, extends), symbol-based chunks, embeddings (OpenAI or offline hash embedder), hash-incremental re-indexing, Postgres full-text + pgvector HNSW, hybrid search with RRF. Index refresh on install and on pushes to the default branch.

**Run / test by hand:**
```powershell
pnpm index ..\some-local-project
pnpm ask ..\some-local-project "where do we validate passwords"
```
Each hit shows whether it came from vector search, text search or both.

## Phase 6 — Context builder

**Built:** token-budgeted context pack (rules, learnings, lint, diff, enclosing functions, callers, callees, types, semantic neighbours), greedy packing with per-item caps and compression, untrusted-content fencing.

**Test by hand:** `pnpm context packages\review\src\fixtures\repos\shop` — prints tokens per section; add `--full` to see the whole pack.

## Phase 7 — Review agent

**Built:** hand-written tool-calling loop (`packages/review/src/agent.ts`) with `read_file`, `search_code` (ripgrep), `find_references` (code graph), `semantic_search`, `get_lint_results`; step/token/time limits; forced final `submit_findings`; one retry on invalid output; linters in a locked-down Docker sandbox (`docker/sandbox`).

**Test by hand:** `pnpm demo 02-signature-stale-caller` — the finding's evidence lists the caller in `src/jobs/renew.ts`, found through `find_references`. Sandbox: `pnpm sandbox:build`, then set `SANDBOX_ENABLED=true`.

## Phase 8 — Judge, filters, posting

**Built:** deterministic filters (line must be in diff, ignored paths, unchanged code, no-op suggestions, instruction-like text), learned-rule suppression, semantic dedupe (also against comments already posted), LLM judge, confidence threshold, severity sort, comment cap; posting as one review with suggestion blocks; 422 → single-line retry → demote to summary.

**Test by hand:** `pnpm vitest run packages/review` covers every filter and the 422 path. On GitHub, comments only ever appear on changed lines.

## Phase 9 — Incremental reviews, chat, learnings

**Built:** incremental mode (only commits since the last reviewed head; full review on force-push), `@reviewly review | summary | ignore | learnings | forget N | <question>`, learning from thread replies and 👍/👎 reactions (sweep job), learned rules shown and removable.

**Test by hand:** push a second commit → summary says "changes since `<sha>`", no repeated comments. Reply "this is intentional in legacy/" to a comment → bot replies "📝 Thanks — I'll remember…"; `@reviewly learnings` lists it.

## Phase 10 — Production hardening

**Built:** prompt-injection defences (fencing, instruction-like filter, sanitising @mentions/markers in output, end-to-end fixture test), GitHub + OpenAI rate limiting, per-review and per-installation daily budgets ("Review partially skipped: PR too large"), timeouts on every external call, Prometheus metrics (`/metrics` on API :3000 and worker :9465), OpenTelemetry tracing from webhook to job, `llm_calls` table, encrypted private key option (`pnpm encrypt-key`), [ARCHITECTURE.md](ARCHITECTURE.md).

**Test by hand:** `curl localhost:9465/metrics` after a review shows `llm_calls_total`, `llm_cost_usd_total`, `job_duration_ms`. Set `OTEL_CONSOLE=true` to print spans.

## Phase 11 — Evals

**Built:** 20 cases in `evals/dataset/*.yaml` (14 with planted issues incl. 2 cross-file and 2 that need real reasoning, 5 clean PRs, 1 prompt-injection), `pnpm eval` (precision, recall, F1, comments/PR, noisy clean PRs, cost, latency; saved to `evals/results/` per prompt version), `pnpm eval:compare`, a second review prompt (`review.v2.md`) to compare.

**Results (offline stand-in, 2026-12-14):** precision 100%, recall 86.7% (13/15), F1 92.9%, 0.65 comments/PR, 0 noisy clean PRs, p50 0.2 s. The two misses are the logic bugs (inverted condition, missing `await`) — exactly what the rule-based stand-in can't see. These numbers measure the pipeline, not a model; run `pnpm eval` with `OPENAI_API_KEY` for real numbers.

**Test by hand:**
```powershell
pnpm eval --mock
pnpm eval --mock --prompt review=v2
pnpm eval:compare
```
