# Architecture

## The big picture

```
 GitHub ──webhook──▶ apps/api (Fastify)
                      │ 1. verify HMAC on raw body      (401 if bad)
                      │ 2. de-dupe X-GitHub-Delivery     (Redis SET NX)
                      │ 3. route event → job             (router.ts, pure)
                      │ 4. enqueue, reply 202 in ~ms
                      ▼
                    Redis / BullMQ  ── review │ index │ chat │ learn │ dead-letter
                      ▼
                    apps/worker  ── one Worker per queue, own concurrency
                      │
   review job ────────┤ runReview (packages/review/src/pipeline.ts)
                      │   queued → fetching → indexing → reviewing → judging → posting → done
                      │                                       (or failed / stale / skipped)
                      ├─ GitHub API (Octokit, per-installation token cache, rate-limit bucket)
                      ├─ git clone (depth 1, no symlinks, token via env) → temp workspace
                      ├─ Docker sandbox: eslint / ruff / semgrep (no network, read-only)
                      ├─ OpenAI (cheap model, strong model, embeddings) via LlmService
                      └─ Postgres + pgvector: reviews, posted comments, code index, learnings, llm_calls
```

## One review, step by step

1. **Webhook** (`apps/api/src/server.ts`). Signature checked over the exact raw bytes; a parsed-then-reserialised body would not match. Duplicate deliveries return 200 and do nothing.
2. **Enqueue** (`packages/queue/src/queues.ts`). Job id `owner/repo#n@sha`. Before adding, we record this sha as the PR's *latest head* and remove any older job for the same PR that hasn't started.
3. **Idempotency + skip checks** (`pipeline.ts`). Already reviewed this head? → no-op. Daily budget spent, draft PR, `@reviewly ignore`, base branch not configured → skip with a reason.
4. **Check run + placeholder summary.** People see "reviewing…" within seconds.
5. **Fetching.** PR files from GitHub → diff parser → line map (the set of lines GitHub will accept comments on). Incremental mode: compare last reviewed head with the new head; if that fails (force-push) do a full review.
6. **Filtering & budgets.** Lockfiles, generated and vendored files are dropped; the rest are ranked by importance; above `MAX_FILES_PER_REVIEW` / `MAX_DIFF_LINES_PER_REVIEW` the tail is skipped and the summary says "Review partially skipped: PR too large".
7. **Indexing** (in parallel with linting). Refresh the shared base-branch index if it's behind (hash-incremental), then build an in-memory overlay of the PR's changed files. A `LayeredIndex` makes the PR's version win.
8. **Summary pass** (cheap model): intent, walkthrough, per-file table, triage. Posted early.
9. **Context pack** per batch of files (`packages/context`): diff (required), enclosing functions, callers, callees, types, semantic neighbours, lint, rules, learnings — greedily packed into `CONTEXT_TOKEN_BUDGET`, untrusted text fenced.
10. **Agent** (strong model, `packages/review/src/agent.ts`). Tool-calling loop until it calls `submit_findings` (forced on the last step). Limits: steps, tokens, wall time, budget, staleness.
11. **Judge pipeline** (`judge.ts`): deterministic filters → learned rules → dedupe (incl. against already-posted comments) → LLM judge → threshold, sort, cap.
12. **Posting** (`post.ts`). Re-check staleness and the live head on GitHub. One review with all inline comments pinned to the head sha. 422 → single-line retry → demote leftovers into the summary.
13. **Finish.** Final summary (same comment, edited), check run completed (neutral), posted comments stored with embeddings (for dedupe and learning), state `done`.

## Packages

| Package | Responsibility | Depends on |
|---------|----------------|------------|
| `shared` | config, logger, errors, timeouts, rate limits, cost, metrics, tracing, crypto, text utils, embedder interface | — |
| `config` | `.reviewly.yaml` schema + loader, glob matching | shared |
| `queue` | job schemas, ids, queues, latest-head registry, delivery de-dupe, DLQ | shared |
| `db` | Drizzle schema, store interfaces, Postgres + in-memory implementations, migrations | shared |
| `github` | signature check, App auth + token cache, `GitHubClient` (Octokit + fake) | shared |
| `diff` | unified-diff parser, line maps, file filtering/ranking, LLM rendering | config, shared |
| `indexer` | clone/workspace, tree-sitter extraction, chunking, incremental indexing, layered index, hybrid search | db, diff, shared |
| `context` | token counting, budgeted packing, context-pack builder | indexer, db, diff, config |
| `learnings` | turning feedback into rules, applying rules | db, config, shared |
| `review` | LLM service, prompts, schemas, summary, agent + tools, sandbox, judge, posting, pipeline, chat, learn jobs, offline stand-in | everything above |
| `apps/api` | webhook server, admin + metrics endpoints | queue, github, db |
| `apps/worker` | queue workers, composition root (`runtime.ts`), CLIs | everything |
| `evals` | dataset, runner, comparison, demo | review |

## Data model (Postgres)

- `installations` — GitHub App installations.
- `reviews` — one row per review attempt: state, mode, from/head sha, check run id, counts, dropped-by-reason, stage timings, cost, error.
- `posted_comments` — every inline comment we posted, with fingerprint and embedding (dedupe + learning).
- `llm_calls` — every model call: purpose, model, prompt version, tokens (incl. cached), cost, latency, error.
- `symbols`, `edges`, `chunks` (with generated `tsvector` + HNSW vector index), `file_hashes`, `repo_index_state` — the code index.
- `learnings` — rules learned from feedback (active flag, glob, category, embedding).
- `feedback_events` — 👍/👎/replies, unique per (comment, kind, author) so a sweep can run many times.

## Reliability rules and where they are enforced

| Rule | Where |
|------|-------|
| Never comment outside the diff | `deterministicFilter` (line map) and again in `postReview` before sending |
| Never run PR code on the host | linters only via `runLinters` → `docker run --network none --read-only …`; tools read files, never execute them |
| Schema-validated LLM output, retry once, then drop | `LlmService.structured`, `runAgent` final-tool validation |
| Every external call has a timeout | `withTimeout` in Octokit hook, `LlmService`, git/ripgrep/docker `execFile` timeouts, Postgres `statement_timeout` |
| Every job idempotent | deterministic job ids, delivery de-dupe, `lastCompletedReview` check, upsert of the summary comment, unique feedback events |
| Config, not code | `.env` (`packages/shared/src/env.ts`) and `.reviewly.yaml` per repo |

## Security model

- **Untrusted input**: PR title/body, code, comments, file contents returned by tools. Always wrapped in `<untrusted source="…">` fences; the system prompts say these are data. Findings that look like obeyed instructions are dropped (`looksInstructionLike` + judge's `instruction_like`). Model output is sanitised before posting (no `@mentions`, no hidden HTML comments that could spoof our state markers).
- **Secrets**: never logged (pino redaction), private key can be stored encrypted (AES-256-GCM), installation tokens live in memory only and are never put in URLs or command lines.
- **Workspace**: tools resolve paths inside the workspace only (`safeResolve` rejects `..`, absolute and drive paths); clones disable symlinks; temporary folders are removed after each job.
- **Admin endpoints**: bearer token, read-only.

## Observability

- Logs: pino JSON, one child logger per job with review id/repo/PR.
- Metrics: `/metrics` (API :3000, worker :9465) — webhooks, jobs, durations, queue depth, LLM calls/tokens/cost, findings proposed/posted/dropped by reason, GitHub calls.
- Traces: OpenTelemetry spans from webhook → enqueue → job → each stage → each LLM/GitHub call (trace context travels inside the job payload). Export with `OTEL_EXPORTER_OTLP_ENDPOINT` or print with `OTEL_CONSOLE=true`.
- Cost: `llm_calls` table — `SELECT purpose, model, sum(cost_usd) FROM llm_calls GROUP BY 1,2`.
