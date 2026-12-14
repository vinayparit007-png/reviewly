# 11 — Evals: measuring a non-deterministic system

## The concept in plain words
You can't unit-test "is this review good?" with one assert. Instead you build a **dataset** of PRs where you know the right answer (planted bugs, and clean PRs that should get no comments), run the real pipeline on all of them, and compute numbers: **precision** (of the comments posted, how many were real issues), **recall** (of the real issues, how many were found), comments per PR, cost and latency. Every prompt or model change is judged by comparing those numbers.

## Why production systems do it this way
- Prompt tweaks that "look better" on one example often make other cases worse. Numbers across 20+ cases catch that.
- **Clean PRs** in the set measure noise — the main reason people uninstall review bots.
- Saving results **per prompt version** turns prompt engineering into an experiment with a before/after.
- Running offline (fake GitHub, in-memory DB) makes evals fast, repeatable and cheap.

## Alternatives and trade-offs
| Option | Good | Bad |
|--------|------|-----|
| Planted-bug dataset (used) | clear ground truth | synthetic; real bugs are messier |
| Replay real merged PRs with known later fixes | realistic | labelling is hard |
| LLM-as-judge scoring of comments | scales to free text | the judge has its own biases |
| Online metrics (👍/👎 rate, "comment resolved") | real users | slow, noisy |

## Where it lives
`evals/dataset/*.yaml`, `evals/{lib,run,compare,demo}.ts`, `evals/results/`.

## Interview questions
1. **Precision vs recall for a code-review bot — which matters more?** — Usually precision: noise kills trust. Track both and watch noisy clean PRs.
2. **How do you know a prompt change helped?** — Run the eval set before and after, compare metrics and per-case diffs, check cost/latency too.
3. **Why include clean PRs?** — To measure false positives directly; a bot that comments on everything has great recall and no users.
