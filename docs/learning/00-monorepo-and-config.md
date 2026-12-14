# 00 — Monorepo, config and the "composition root"

## The concept in plain words
The project is split into small packages (diff parsing, GitHub, database, review…) that live in one repository and are linked by pnpm. Every setting — model names, budgets, timeouts — comes from environment variables, validated once at startup. One file (`apps/worker/src/runtime.ts`) decides which real or fake implementation each part gets.

## Why production systems do it this way
- **Small packages with one job** can be tested alone and can't quietly reach into each other.
- **Config validated at startup** fails fast: a typo in `REVIEW_BUDGET_USD` stops the process with a clear message instead of a weird bug at 3 a.m.
- **Interfaces + a composition root** (dependency injection without a framework) mean tests can pass a `FakeGitHub` and in-memory stores, so the whole pipeline runs offline.

## Alternatives and trade-offs
| Option | Good | Bad |
|--------|------|-----|
| One big `src/` folder | simplest | everything can import everything; hard to test parts |
| Separate repos per service | independent deploys | painful to change shared types |
| DI framework (Inversify, NestJS) | auto-wiring | magic; harder to read |

## Where it lives
`pnpm-workspace.yaml`, `tsconfig.base.json`, `packages/shared/src/env.ts`, `.env.example`, `apps/worker/src/runtime.ts`.

## Interview questions
1. **Why validate env vars with a schema?** — To fail at startup with a clear error instead of at runtime with a confusing one, and to get typed config.
2. **What is a composition root?** — The single place where concrete implementations are chosen and wired; everything else depends only on interfaces.
3. **How do you make code that calls GitHub/OpenAI testable?** — Put the calls behind an interface and inject a fake in tests.
