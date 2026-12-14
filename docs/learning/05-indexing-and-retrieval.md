# 05 — Indexing a codebase and hybrid retrieval

## The concept in plain words
To review a change well you need the rest of the codebase: who calls this function, what type is that. We parse every file with **tree-sitter** (a real parser, not regex) to find functions, classes, calls and imports — a small **code graph**. We cut code into chunks (one function each), store them with **embeddings** (vectors capturing meaning) and full-text search data. Search uses both and merges the rankings with **Reciprocal Rank Fusion**.

## Why production systems do it this way
- **Exact questions** ("who calls `charge`?") need the graph, not similarity search. That's how the bot catches "signature changed but caller not updated".
- **Vector search** finds "code that does something similar" even with different names; **full-text** finds exact identifiers. Each fails where the other works → hybrid.
- **RRF** (`score = Σ 1/(60 + rank)`) merges lists without having to compare incompatible scores.
- **Hash-incremental indexing** re-processes only files whose content changed.
- **Base index + PR overlay**: PR code must not pollute the shared index other PRs use.

## Alternatives and trade-offs
| Option | Good | Bad |
|--------|------|-----|
| tree-sitter (used) | fast, many languages, error-tolerant | grammar/ABI version pinning |
| Language servers (tsserver, pyright) | precise types and references | need dependencies installed = running untrusted code |
| Only embeddings | simple | misses exact references, weak on identifiers |
| Dedicated vector DB (Pinecone, Qdrant) | scale | another system; pgvector is enough here |

## Where it lives
`packages/indexer/src/{parser,extract,chunk,index-repo,layered,search,workspace}.ts`, `packages/db/src/schema.ts` (chunks/symbols/edges), CLIs `pnpm index`, `pnpm ask`.

## Interview questions
1. **Why combine vector and keyword search?** — They fail differently: vectors miss exact names, keywords miss paraphrases. Fusion gets the best of both.
2. **What is RRF and why use it?** — Rank-based fusion `1/(k+rank)`; robust and needs no score normalisation.
3. **How do you keep the index fresh cheaply?** — Content hashes per file; re-index only changed files; refresh on pushes to the default branch.
