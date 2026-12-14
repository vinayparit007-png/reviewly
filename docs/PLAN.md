# Reviewly — Build Plan

Reviewly is a GitHub App that reviews pull requests with an LLM, in the style of
CodeRabbit / Greptile. This plan is the map for the whole build; `DECISIONS.md`
records every judgement call made along the way, and `PROGRESS.md` logs what each
phase delivered.

## 1. Architecture in one picture

```
GitHub ──webhook──▶ apps/api (Fastify)
                      │ 1. read RAW body, verify X-Hub-Signature-256 (constant time)
                      │ 2. dedupe on X-GitHub-Delivery (Redis SET NX)
                      │ 3. route event → job, enqueue, return 202 fast
                      ▼
                   Redis / BullMQ   queues: review · index · chat · learn · dead-letter
                      ▼
                   apps/worker  (one process, one Worker per queue, bounded concurrency)
                      review job = packages/review/pipeline.ts:
                        1 fetch PR + files (paginated) → parse hunks → line map   [packages/diff]
                        2 shallow-clone head into a temp workspace                [packages/indexer/clone]
                        3 refresh repo index (tree-sitter → symbols/edges/chunks) [packages/indexer]
                        4 build context pack under a token budget                 [packages/context]
                        5 pass 1 cheap model: summary + triage                     [packages/review/summary]
                        6 pass 2 strong model: tool-using agent → findings          [packages/review/agent]
                        7 pass 3: deterministic filters → dedupe → judge → cap      [packages/review/judge]
                        8 upsert summary comment, post ONE batched review, finish Check Run
                        9 persist state/costs/traces; delete the workspace
                      ▼
                   Postgres 16 + pgvector: reviews, posted_comments, llm_calls,
                   symbols, edges, chunks(embedding, tsvector), file_hashes, learnings
```

Every external dependency sits behind a small interface (`GitHubClient`, `LlmClient`,
`Embedder`, `CodeIndexStore`, `ReviewStore`, `LearningStore`). Production wires the
real implementations (Octokit, OpenAI, Postgres); tests and evals wire in-memory fakes.
That is what lets the whole pipeline run offline with no credentials.

## 2. Folder layout

```
reviewly/
  apps/api              webhook receiver + admin/debug endpoints + /metrics
  apps/worker           BullMQ consumers + CLIs (index, ask, context)
  packages/shared       env config, logger, errors, cost table, tracing, metrics,
                        token buckets, timeouts, encryption
  packages/queue        queue names, job payload schemas, job ids, supersede logic
  packages/config       .reviewly.yaml schema + loader + path matching
  packages/db           Drizzle schema + migrations, store interfaces,
                        Postgres AND in-memory implementations
  packages/github       app auth + token cache, signature verify, GitHubClient (Octokit + fake)
  packages/diff         unified diff parser, line map, LLM rendering, file filters/ranking
  packages/indexer      clone, tree-sitter symbols, code graph, chunking, embeddings, hybrid search
  packages/context      token counting, context pack builder, packing/compression
  packages/review       LLM client, prompts (versioned .md), schemas, summary, agent loop,
                        tools, sandboxed linters, judge, rendering, pipeline, chat
  packages/learnings    feedback capture, rule extraction, rule retrieval/application
  evals/                dataset (repo snapshot + diff + expected findings) and runner
  docker/sandbox        Dockerfile for the no-network linter sandbox
  docs/                 PLAN, DECISIONS, PROGRESS, ARCHITECTURE, SETUP_GITHUB_APP, learning/*
```

One change from the brief's layout: a small `packages/queue` package, because both the
api (producer) and the worker (consumer) must agree on queue names, payload schemas
and job ids. Putting that in `shared` would drag BullMQ into every package.

## 3. Phases

| # | Phase | Done when |
|---|-------|-----------|
| 0 | Monorepo, TS strict, lint, Vitest, Docker Compose, env, Drizzle | `pnpm dev` starts api+worker, `pnpm test` passes |
| 1 | GitHub App guide, webhook route, signature check, dedupe, token cache | signed event is verified + enqueued; good/bad signature tests |
| 2 | Queues, idempotent job ids, retries, DLQ, supersede, review state machine, Check Run, summary upsert | pushes update one comment; duplicate deliveries no-op |
| 3 | Diff parser, line map, LLM rendering, filters, ranking | unit tests for adds/removes/renames/multi-hunk/no-newline/validation |
| 4 | Summary pass, versioned prompts, `llm_calls` cost logging | walkthrough comment generated; cost logged |
| 5 | Clone, tree-sitter symbols, code graph, embeddings, hybrid search + RRF, incremental | `pnpm index` + `pnpm ask` work |
| 6 | Context builder with budgeted packing + compression | `pnpm context` prints pack with per-section tokens |
| 7 | Hand-written agent loop, read-only tools, finding schema, sandboxed linters | agent loop finds planted bug with evidence (scripted test + eval case) |
| 8 | Deterministic filters, semantic dedupe, judge, threshold/cap, batched review + 422 retry | logs show per-filter drop counts; clean review |
| 9 | Incremental (delta) reviews, `@reviewly` chat + commands, learnings | a "this is intentional in legacy/" reply suppresses future findings |
| 10 | Injection defences, rate limits, budgets, metrics, tracing, secrets, ARCHITECTURE.md | injection fixture test passes |
| 11 | Eval dataset + `pnpm eval` with precision/recall/cost/latency per prompt version | prompt change → comparable eval result |

## 4. Ground rules carried through every phase

- Never comment on a line that is not in the diff: every finding is validated against the line map.
- Never run PR code on the host: linters run only in the Docker sandbox (no network, read-only, non-root, limits).
- Every LLM output that code reads is JSON-schema constrained AND Zod-validated; one retry, then drop.
- Every external call has a timeout; every job is idempotent.
- Model names, budgets, thresholds and limits come from `.env` / `.reviewly.yaml`, never literals in code.
