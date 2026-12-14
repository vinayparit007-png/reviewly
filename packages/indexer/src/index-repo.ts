import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import type { CodeIndexStore, FileIndexData } from "@reviewly/db";
import { isGenerated, isLockfile, isVendored } from "@reviewly/diff";
import type { Embedder, Logger } from "@reviewly/shared";
import { chunkFile } from "./chunk";
import { extractSymbols } from "./extract";
import { languageForPath, PLAIN_TEXT_SOURCE } from "./languages";
import { listWorkspaceFiles } from "./workspace";

const MAX_FILE_BYTES = 300_000;
const EMBED_BATCH = 64;

export interface IndexOptions {
  repo: string;
  dir: string;
  sha: string;
  store: CodeIndexStore;
  embedder: Embedder | null;
  logger?: Logger;
  /** Index only these paths (PR overlay). Omit for a whole-repo pass. */
  only?: string[];
  /** Never touch these paths (e.g. files the PR changes, when refreshing the BASE index). */
  skip?: Set<string>;
  signal?: AbortSignal;
}

export interface IndexStats {
  scanned: number;
  indexed: number;
  unchanged: number;
  deleted: number;
  symbols: number;
  chunks: number;
  ms: number;
}

export const isIndexable = (p: string) =>
  !isLockfile(p) &&
  !isVendored(p) &&
  !isGenerated(p) &&
  (languageForPath(p) !== null || PLAIN_TEXT_SOURCE.test(p));

/**
 * Incremental indexing by CONTENT HASH. We hash each file and skip the ones whose hash
 * matches what's stored, so re-indexing after a push costs work proportional to what
 * changed, not to the size of the repo. (Content hash rather than mtime: a fresh clone
 * gives every file a new mtime.)
 */
export async function indexRepository(opts: IndexOptions): Promise<IndexStats> {
  const started = performance.now();
  const stats: IndexStats = {
    scanned: 0,
    indexed: 0,
    unchanged: 0,
    deleted: 0,
    symbols: 0,
    chunks: 0,
    ms: 0,
  };
  const all = opts.only ?? (await listWorkspaceFiles(opts.dir));
  const files = all.filter((f) => isIndexable(f) && !opts.skip?.has(f));
  const known = await opts.store.getFileHashes(opts.repo);
  const present = new Set<string>();
  const pending: FileIndexData[] = [];

  const flush = async () => {
    const batch = pending.splice(0);
    if (!batch.length) return;
    if (opts.embedder) {
      const all = batch.flatMap((f) => f.chunks);
      for (let i = 0; i < all.length; i += EMBED_BATCH) {
        const slice = all.slice(i, i + EMBED_BATCH);
        const vectors = await opts.embedder.embed(slice.map((c) => c.content));
        slice.forEach((c, j) => (c.embedding = vectors[j] ?? null));
      }
    }
    for (const f of batch) {
      await opts.store.replaceFile(opts.repo, f);
      stats.symbols += f.symbols.length;
      stats.chunks += f.chunks.length;
    }
  };

  for (const file of files) {
    if (opts.signal?.aborted) throw opts.signal.reason ?? new Error("aborted");
    const abs = path.join(opts.dir, file);
    stats.scanned++;
    let content: string;
    try {
      const st = await stat(abs);
      if (!st.isFile() || st.size > MAX_FILE_BYTES) continue;
      content = await readFile(abs, "utf8");
    } catch {
      continue;
    }
    if (content.includes("\0")) continue; // binary that slipped through
    present.add(file);
    const hash = createHash("sha1").update(content).digest("hex");
    if (known.get(file) === hash) {
      stats.unchanged++;
      continue;
    }
    let extraction: Awaited<ReturnType<typeof extractSymbols>> = { symbols: [], edges: [] };
    try {
      extraction = await extractSymbols(file, content);
    } catch (err) {
      // A parse failure must not sink the whole index; the file is still chunked as text.
      opts.logger?.warn({ file, err: (err as Error).message }, "symbol extraction failed");
    }
    const chunks = chunkFile(file, content, extraction.symbols).map((c) => ({
      ...c,
      embedding: null as number[] | null,
    }));
    pending.push({ file, hash, symbols: extraction.symbols, edges: extraction.edges, chunks });
    stats.indexed++;
    if (pending.length >= 25) await flush();
  }
  await flush();

  if (!opts.only) {
    const gone = [...known.keys()].filter((f) => !present.has(f) && !opts.skip?.has(f));
    await opts.store.deleteFiles(opts.repo, gone);
    stats.deleted = gone.length;
  }
  await opts.store.resolveEdges(opts.repo);
  if (!opts.only) await opts.store.setIndexState(opts.repo, opts.sha);
  stats.ms = Math.round(performance.now() - started);
  opts.logger?.info({ repo: opts.repo, ...stats }, "index updated");
  return stats;
}
