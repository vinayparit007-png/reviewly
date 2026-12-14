# 03 — Diffs and line mapping

## The concept in plain words
A diff lists "hunks": a few unchanged lines, removed lines (`-`), added lines (`+`). GitHub only accepts a review comment on a line that appears in one of those hunks — and it identifies it by file + line number + side (RIGHT = new file, LEFT = old file). We parse the diff into a **line map**: for every file, the set of lines GitHub will accept. Every finding is checked against it before posting.

## Why production systems do it this way
- A comment on a line outside the diff gets **HTTP 422** and can fail the whole review submission.
- Models are bad at counting lines. So we show the diff with explicit NEW/OLD line numbers in the margin, and still validate afterwards.
- Lockfiles and generated files are noise; ranking files by importance spends the budget where bugs live.

## Alternatives and trade-offs
| Option | Good | Bad |
|--------|------|-----|
| Own parser (used) | full control, tiny | edge cases (renames, binary, `\ No newline`) are on us — covered by tests |
| `parse-diff` / `diff` npm packages | ready-made | still need our own line map |
| Old `position` API (offset into the diff) | — | deprecated and confusing; use `line` + `side` |

## Where it lives
`packages/diff/src/{parse,linemap,render,filter}.ts`, tests in `packages/diff/src/diff.test.ts`.

## Interview questions
1. **What does `@@ -10,4 +10,6 @@` mean?** — The hunk starts at old line 10 (4 lines) and new line 10 (6 lines).
2. **Why validate model-proposed line numbers?** — Models miscount; an invalid line causes a 422 and lost comments.
3. **Which side do you comment on for a deleted line?** — LEFT, using the old line number.
