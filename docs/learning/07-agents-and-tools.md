# 07 — The review agent: a tool-calling loop

## The concept in plain words
An "agent" is just a loop: send the conversation to the model → the model either asks to call a tool (`read_file`, `find_references`, …) or gives its final answer → we run the tool and append the result → repeat. We stop when it calls `submit_findings`, or when we hit a step, token, time or money limit — on the last step we *force* it to submit.

## Why production systems do it this way
- Tools let the model **check** before claiming ("does any caller still pass one argument?") — evidence-based findings are the difference between useful and noisy.
- **The final answer is a tool** with a schema, so the loop always ends in structured data.
- **Tool errors go back to the model** as text, so it can recover instead of crashing the job.
- **Hard limits** (steps, tokens, time, USD) make worst-case cost predictable.
- Tools are **read-only** and confined to the workspace; nothing the model does can execute PR code.

## Alternatives and trade-offs
| Option | Good | Bad |
|--------|------|-----|
| Hand-written loop (used) | ~150 lines, every behaviour visible | we maintain it |
| LangChain / agent frameworks | batteries included | abstraction hides prompts and control flow |
| Single-shot prompt, no tools | cheap, fast | can't verify cross-file claims |
| Multi-agent (one per concern) | specialised | more cost, coordination complexity |

## Where it lives
`packages/review/src/{agent,tools,sandbox}.ts`, `packages/review/prompts/review.v1.md`, `docker/sandbox/`.

## Interview questions
1. **How do you stop an agent from looping forever?** — Step/token/time/budget limits, and force the final tool on the last step.
2. **What happens when a tool fails?** — Return the error to the model as the tool result so it can adapt; log and count it.
3. **How do you run linters on untrusted code safely?** — In a container: no network, read-only mounts, dropped capabilities, non-root, resource limits, our own configs, no dependency installs.
