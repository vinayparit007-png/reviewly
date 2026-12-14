# 01 — Webhooks and signature verification

## The concept in plain words
GitHub tells our server "something happened" by POSTing JSON to a URL (a webhook). Anyone on the internet could POST to that URL, so GitHub signs each body with a shared secret (HMAC-SHA256). We recompute the signature over the **exact bytes** we received and compare. If it doesn't match, we reject with 401. Then we answer fast (202) and do the real work later.

## Why production systems do it this way
- **Raw bytes**: parsing JSON and re-stringifying changes whitespace/key order → different signature. So the webhook route keeps the raw `Buffer`.
- **Constant-time compare** (`timingSafeEqual`): a normal `===` stops at the first different character, which leaks timing information an attacker can measure.
- **Answer in milliseconds**: GitHub times out deliveries after ~10 s and retries. Long work belongs in a queue.
- **De-dupe by `X-GitHub-Delivery`**: GitHub retries and people click "redeliver"; we must not review twice.

## Alternatives and trade-offs
| Option | Good | Bad |
|--------|------|-----|
| Probot / @octokit/webhooks middleware | less code | hides exactly what we are here to learn |
| Polling the GitHub API | no public URL needed | slow, wastes rate limit |
| GitHub Actions instead of an App | no server | runs per repo, no shared index/learnings, secrets per repo |

## Where it lives
`packages/github/src/signature.ts`, `apps/api/src/server.ts`, `apps/api/src/router.ts`, `packages/queue/src/state.ts` (delivery de-dupe).

## Interview questions
1. **Why must the signature be computed on the raw body?** — Any re-serialisation can change bytes, so the HMAC wouldn't match even for genuine requests.
2. **Why `timingSafeEqual`?** — Comparison time must not depend on how many leading bytes match, or attackers can guess the signature byte by byte.
3. **Why reply 202 and queue the work?** — GitHub expects a quick response and retries slow ones; queues also give retries, concurrency limits and back-pressure.
