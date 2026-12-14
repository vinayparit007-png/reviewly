import { createHash } from "node:crypto";
import { tokenize } from "./text";

/** Turns text into vectors. Implemented by OpenAI (packages/review/llm) and by HashEmbedder. */
export interface Embedder {
  readonly model: string;
  readonly dimensions: number;
  embed(texts: string[]): Promise<number[][]>;
}

/**
 * Offline stand-in for a real embedding model: "feature hashing". Each token (and each
 * pair of adjacent tokens) is hashed into one of `dimensions` buckets; the vector is
 * L2-normalised so cosine similarity works.
 *
 * It only captures LEXICAL overlap (no synonyms, no meaning), so retrieval quality is
 * far below text-embedding-3-small. It exists so tests, evals and local dev work with
 * no API key, and it is deterministic, which real embeddings are not guaranteed to be.
 */
export class HashEmbedder implements Embedder {
  readonly model = "hash-embedder";
  constructor(readonly dimensions = 1536) {}

  async embed(texts: string[]): Promise<number[][]> {
    return texts.map((t) => this.embedOne(t));
  }

  embedOne(text: string): number[] {
    const v = new Array<number>(this.dimensions).fill(0);
    const tokens = tokenize(text);
    const feats = [...tokens, ...tokens.slice(1).map((t, i) => `${tokens[i]}_${t}`)];
    for (const f of feats) {
      const h = createHash("md5").update(f).digest();
      const idx = h.readUInt32LE(0) % this.dimensions;
      // A second hash bit picks the sign, so unrelated collisions tend to cancel out.
      v[idx]! += h[4]! & 1 ? 1 : -1;
    }
    const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0)) || 1;
    return v.map((x) => x / norm);
  }
}
