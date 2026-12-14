# 06 — Context engineering and token budgets

## The concept in plain words
The model only knows what we put in its prompt, and the prompt has a size limit (and every token costs money). The context builder collects candidates — the diff, the full functions around changes, callers, callees, type definitions, similar code, lint output, repo rules, learned preferences — gives each a priority, counts tokens with the real tokenizer, and packs the most useful pieces into a fixed budget. Big pieces are shortened; anything from the PR is wrapped as untrusted.

## Why production systems do it this way
- More context is not better: irrelevant code distracts the model and costs money. A budget forces choices.
- The **diff is required**; everything else competes by priority. No single item may take more than ~35% of the budget.
- Counting tokens with `js-tiktoken` is exact; "characters ÷ 4" is not.
- Fencing (`<untrusted source=…>`) marks what is data, which is the first line of prompt-injection defence.

## Alternatives and trade-offs
| Option | Good | Bad |
|--------|------|-----|
| Greedy priority packing (used) | simple, predictable | not globally optimal |
| Stuff the whole repo into a 1M-token model | easy | slow, expensive, quality drops with noise |
| Let the agent fetch everything via tools | minimal prompt | more steps, more latency |
| LLM-based compression | keeps meaning | extra cost; we use truncation by default |

## Where it lives
`packages/context/src/{tokens,pack,build}.ts`, CLI `pnpm context`.

## Interview questions
1. **How do you decide what goes into a prompt?** — Candidate items with priorities, a token budget, required items first, caps per item, compress or drop the rest.
2. **Why count tokens precisely?** — Budgets and cost limits are in tokens; estimates overflow context windows or waste budget.
3. **Why give the agent tools if you already built context?** — The pack covers the likely needs; tools cover the surprises without bloating every prompt.
