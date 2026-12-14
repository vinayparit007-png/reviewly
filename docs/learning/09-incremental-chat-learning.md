# 09 — Incremental reviews, chat commands and learning from feedback

## The concept in plain words
After the first review, a new push should only be reviewed for **what changed since** — not re-reviewed from scratch. People can talk to the bot (`@reviewly review`, `summary`, `ignore`, `learnings`, or any question). And when someone replies "this is intentional in legacy/" or gives a 👎, the bot turns that into a rule, tells you what it learned, and stops making that kind of comment there.

## Why production systems do it this way
- **Incremental**: cheaper, faster and less noisy. Force-pushes break the "since" comparison → fall back to a full review.
- **Commands** give humans control; a bot you can't steer gets uninstalled.
- **Visible, removable learnings**: the team can see and delete what the bot "remembers".
- GitHub sends **no webhook for reactions**, so we sweep reactions on our comments when the PR gets a push or is closed.

## Alternatives and trade-offs
| Option | Good | Bad |
|--------|------|-----|
| Learn rules from feedback (used) | explicit, auditable | needs a model call per feedback |
| Fine-tune a model on feedback | can generalise | expensive, opaque, slow loop |
| Per-repo config only | fully predictable | puts all the work on humans |

## Where it lives
`packages/review/src/{pipeline,chat,learn}.ts`, `packages/learnings/src/index.ts`, `apps/api/src/router.ts`.

## Interview questions
1. **How do you review only new changes?** — Store the last reviewed head; compare commits from that sha to the new head; limit findings to lines changed since; full review if the old sha is gone.
2. **How would you learn from user feedback safely?** — Distil it into a scoped rule, show it, allow deleting it, and apply it with similarity/glob thresholds rather than silent global changes.
3. **How do you get reactions if there's no webhook?** — Poll them at sensible moments (push, close) with idempotent feedback records.
