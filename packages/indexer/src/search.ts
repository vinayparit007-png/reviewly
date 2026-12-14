import type { ChunkHit, CodeIndexStore } from "@reviewly/db";
import type { Embedder } from "@reviewly/shared";

/**
 * Reciprocal Rank Fusion: score(d) = Σ over result lists of 1 / (k + rank(d)).
 *
 * Why RRF instead of adding scores: vector similarity (0..1 cosine) and full-text rank
 * (ts_rank, unbounded) are on different scales, so adding them is meaningless. RRF only
 * uses each item's POSITION, so it needs no tuning or normalisation, and an item that is
 * decent in both lists beats one that is great in one and absent in the other.
 * k=60 is the constant from the original paper (Cormack et al., 2009); it damps how
 * much the very top rank dominates.
 */
export function reciprocalRankFusion<T>(
  lists: T[][],
  key: (t: T) => string,
  k = 60,
): Array<{ item: T; score: number }> {
  const acc = new Map<string, { item: T; score: number }>();
  for (const list of lists) {
    list.forEach((item, rank) => {
      const id = key(item);
      const entry = acc.get(id) ?? { item, score: 0 };
      entry.score += 1 / (k + rank + 1);
      acc.set(id, entry);
    });
  }
  return [...acc.values()].sort((a, b) => b.score - a.score);
}

export interface HybridHit extends ChunkHit {
  fused: number;
  via: Array<"vector" | "text">;
}

/** Hybrid search = semantic (embeddings) + lexical (full-text), fused with RRF. */
export async function hybridSearch(
  index: CodeIndexStore,
  embedder: Embedder | null,
  repo: string,
  query: string,
  k = 8,
): Promise<HybridHit[]> {
  const fanout = Math.max(20, k * 3);
  const [vec, txt] = await Promise.all([
    embedder
      ? embedder.embed([query]).then(([v]) => (v ? index.vectorSearch(repo, v, fanout) : []))
      : Promise.resolve([]),
    index.textSearch(repo, query, fanout),
  ]);
  const key = (c: ChunkHit) => `${c.file}:${c.startLine}`;
  const vecKeys = new Set(vec.map(key));
  const txtKeys = new Set(txt.map(key));
  return reciprocalRankFusion([vec, txt], key)
    .slice(0, k)
    .map(({ item, score }) => ({
      ...item,
      fused: score,
      via: [
        ...(vecKeys.has(key(item)) ? ["vector" as const] : []),
        ...(txtKeys.has(key(item)) ? ["text" as const] : []),
      ],
    }));
}
