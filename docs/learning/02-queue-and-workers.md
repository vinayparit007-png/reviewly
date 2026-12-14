# 02 — Queues, workers and the review state machine

## The concept in plain words
The API puts a "job" (a small JSON note: which PR, which commit) into Redis. Separate worker processes take jobs and run them. Each review moves through named states (queued → fetching → … → done). If a newer push arrives, the older job is cancelled or marked stale. Jobs that keep failing land in a dead-letter queue for a human to look at.

## Why production systems do it this way
- **Decoupling**: webhook bursts don't overload the expensive part; workers pull at their own pace (`REVIEW_CONCURRENCY`).
- **Retries with backoff** for temporary errors (GitHub 502, OpenAI 429); `UnrecoverableError` for permanent ones so we don't retry pointlessly.
- **Deterministic job ids** (`owner/repo#n@sha`) make enqueue idempotent: adding the same job twice is a no-op.
- **State machine** with allowed transitions prevents impossible states and gives a truthful admin view.
- **Superseding**: only the latest head matters; posting old results on a new commit confuses everyone.

## Alternatives and trade-offs
| Option | Good | Bad |
|--------|------|-----|
| BullMQ + Redis (used) | mature, retries, priorities, dashboards | Redis must be kept durable |
| Postgres-based queue (pg-boss, graphile-worker) | one less service, transactional enqueue | more DB load |
| SQS / Cloud Tasks | managed | cloud lock-in, harder locally |
| Temporal | durable workflows, great for long multi-step jobs | heavy to run and learn |

## Where it lives
`packages/queue/src/{jobs,queues,state}.ts`, `apps/worker/src/main.ts`, `packages/shared/src/types.ts` (states), `packages/db/src/postgres.ts` (compare-and-set transitions).

## Interview questions
1. **How do you make a job idempotent?** — Deterministic ids, check-before-act (already reviewed this sha?), upserts instead of inserts, unique constraints.
2. **What is a dead-letter queue for?** — Holding jobs that exhausted retries so they are visible and replayable instead of silently lost.
3. **How do you avoid posting results for an outdated commit?** — Track the latest head per PR, check it between stages and right before posting, and pin comments to the reviewed sha.
