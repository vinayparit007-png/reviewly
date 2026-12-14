# 04 — Structured outputs and the summary pass

## The concept in plain words
When code needs to *use* what the model says, we don't ask for prose — we give the model a JSON schema and it must answer in that shape. We then validate the answer with Zod anyway. If it's invalid we tell the model what was wrong and ask once more; if it's still invalid we drop it and fall back to something safe. The first model call on every PR is a cheap "summary pass": what is this PR trying to do, a walkthrough, and which files are trivial.

## Why production systems do it this way
- Parsing free text with regexes breaks the day the model phrases things differently.
- Strict JSON schema (OpenAI Structured Outputs) makes invalid JSON very rare; Zod catches what the schema can't express (min/max, patterns).
- "Retry once, then drop" bounds cost and latency; an endless retry loop is a bill, not a feature.
- A cheap model is good enough for summarising; the expensive model is saved for finding bugs. Triage also skips trivial files.

## Alternatives and trade-offs
| Option | Good | Bad |
|--------|------|-----|
| Structured Outputs + Zod (used) | reliable, typed | strict mode needs all fields required → we use `nullable` |
| JSON mode only | simpler | shape not enforced |
| Function calling for everything | same machinery as tools | more ceremony for one-shot calls |
| Instructor-style libraries | convenient | another dependency hiding the mechanics |

## Where it lives
`packages/review/src/{json-schema,llm,schemas,summary}.ts`, `packages/review/prompts/summary.v1.md`.

## Interview questions
1. **Why validate even with strict structured outputs?** — The schema can't express every rule (ranges, cross-field logic), and models/providers change.
2. **What do you do on a validation failure?** — Retry once with the error message; then drop the output and use a fallback.
3. **Why not use the strongest model for everything?** — Cost and latency; route each task to the cheapest model that does it well, and verify with evals.
