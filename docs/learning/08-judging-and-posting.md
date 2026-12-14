# 08 — Judging findings and posting to GitHub

## The concept in plain words
The agent proposes findings; most review bots fail by posting too many. So every finding goes through a funnel: hard rules (is the line in the diff? is the path ignored? is the "suggestion" identical to the current code?), learned team preferences, de-duplication (including against comments already posted), a second model acting as a strict **judge**, then a confidence threshold and a cap on the number of comments. Survivors are posted as one GitHub review; if GitHub rejects it (422) we retry with simpler comments and move anything still refused into the summary.

## Why production systems do it this way
- **Precision beats recall** for adoption: one wrong comment costs more trust than one missed bug.
- **Cheap, certain checks first**; the paid judge only sees what's left.
- **One review, not N comments**: one notification, and atomic — the whole set is pinned to the reviewed commit.
- **Never lose a finding to an API error**: demote it to the summary instead.

## Alternatives and trade-offs
| Option | Good | Bad |
|--------|------|-----|
| LLM judge (used) | catches vague/speculative findings | extra cost; can be wrong too |
| Self-consistency (sample N times, keep agreed findings) | strong precision | N× cost |
| Confidence threshold only | free | models are poorly calibrated |

## Where it lives
`packages/review/src/{judge,post,render}.ts`, `packages/review/prompts/judge.v1.md`.

## Interview questions
1. **How do you reduce false positives?** — Deterministic validation, dedupe, learned suppressions, an independent judge, thresholds, caps — and measure with evals.
2. **What do you do when GitHub returns 422 for a review?** — Retry once with single-line comments; demote whatever still fails into the summary.
3. **Why dedupe against previously posted comments?** — Incremental reviews would otherwise repeat the same comment on every push.
