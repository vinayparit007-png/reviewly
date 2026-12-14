# Reviewly

An AI pull-request review bot, built from scratch as a learning case study: a GitHub App that posts a summary, inline comments with evidence and suggested fixes, answers `@reviewly` questions, and learns from feedback.

No agent frameworks: the webhook handling, diff parser, code index, retrieval, agent loop, judge and GitHub calls are all written here, on thin libraries (Fastify, Octokit, BullMQ, Drizzle, OpenAI SDK, tree-sitter, ripgrep).

## Try it in 2 minutes (no accounts needed)

Needs Node 20+ and pnpm (`npm i -g pnpm`).

```powershell
pnpm install
pnpm test           # unit + end-to-end tests, fully offline
pnpm demo           # one full review, printed as it would appear on GitHub
pnpm eval --mock    # 20-case eval set: precision, recall, cost, latency
```

Without an OpenAI key these use a clearly labelled **offline stand-in** for the model, so you see the whole pipeline work; add `OPENAI_API_KEY` to `.env` for real reviews.

## Run it on real pull requests

1. `copy .env.example .env`
2. Start Docker Desktop, then `pnpm infra:up` and `pnpm db:migrate`
3. Create the GitHub App: [docs/SETUP_GITHUB_APP.md](docs/SETUP_GITHUB_APP.md)
4. `pnpm dev` and, in another terminal, `npx smee-client --url <SMEE_URL> --target http://localhost:3000/webhooks/github`
5. Open a PR in a repo where the App is installed.

Optional: `pnpm sandbox:build` and `SANDBOX_ENABLED=true` to run ESLint/Ruff/Semgrep in the locked-down container.

## Commands

| Command | What it does |
|---------|--------------|
| `pnpm dev` | API (:3000) + worker (metrics on :9465) with reload |
| `pnpm test` / `typecheck` / `lint` | checks |
| `pnpm index <folder or owner/repo>` | build the code index |
| `pnpm ask <folder> "question"` | hybrid code search, shows why each hit matched |
| `pnpm context <folder>` | the exact context pack the reviewer would see, with token counts |
| `pnpm demo [case]` | full review of one eval case, printed |
| `pnpm eval [--mock] [--prompt review=v2]` / `pnpm eval:compare` | evals and prompt comparison |
| `pnpm encrypt-key <file.pem>` | store the GitHub App key encrypted |

On a PR: `@reviewly review`, `@reviewly summary`, `@reviewly ignore`, `@reviewly learnings`, `@reviewly forget <n>`, or `@reviewly <any question>`.

## Per-repo settings: `.reviewly.yaml`

```yaml
profile: chill            # or assertive (chill = no nitpicks)
max_comments: 15
ignore_paths: ["legacy/**", "**/*.generated.ts"]
path_instructions:
  - path: "src/api/**"
    instructions: "Every handler must check authorization."
auto_review:
  drafts: false
  base_branches: ["main"]
tools: { eslint: true, ruff: true, semgrep: true }
```

## Docs

- [docs/PLAN.md](docs/PLAN.md) — the plan and phases
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — how it fits together
- [docs/DECISIONS.md](docs/DECISIONS.md) — every choice and its trade-off
- [docs/PROGRESS.md](docs/PROGRESS.md) — what each phase built, how to test it, **what you still need to provide**
- [docs/learning/](docs/learning/) — one lesson per phase, with interview questions
