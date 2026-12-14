import type { ChunkHit, CodeIndexStore, EdgeRecord, FileIndexData, SymbolRecord } from "@reviewly/db";

/**
 * A read view over two indexes:
 *  - base:    the persistent index of the default branch (shared by every PR);
 *  - overlay: an in-memory index of ONLY the files this PR changes, built at review time.
 *
 * Results for a changed file come from the overlay; everything else from the base.
 * This is how we get "the repo as it would look after this PR" without writing PR code
 * into the shared index (which would leak one PR's unmerged code into another's review).
 */
export class LayeredIndex implements CodeIndexStore {
  constructor(
    private readonly base: CodeIndexStore,
    private readonly overlay: CodeIndexStore,
    private readonly changed: Set<string>,
  ) {}

  private fromBase = <T extends { file?: string; srcFile?: string }>(x: T) =>
    !this.changed.has((x.file ?? x.srcFile)!);

  getFileHashes(repo: string) {
    return this.overlay.getFileHashes(repo);
  }
  replaceFile(repo: string, data: FileIndexData) {
    return this.overlay.replaceFile(repo, data);
  }
  deleteFiles(repo: string, files: string[]) {
    return this.overlay.deleteFiles(repo, files);
  }
  resolveEdges(repo: string) {
    return this.overlay.resolveEdges(repo);
  }
  getIndexState(repo: string) {
    return this.base.getIndexState(repo);
  }
  setIndexState(_repo: string, _sha: string) {
    return Promise.resolve();
  }
  async findSymbolsByName(repo: string, name: string): Promise<SymbolRecord[]> {
    const [o, b] = await Promise.all([
      this.overlay.findSymbolsByName(repo, name),
      this.base.findSymbolsByName(repo, name),
    ]);
    return [...o, ...b.filter(this.fromBase)];
  }
  async symbolsInFile(repo: string, file: string) {
    return this.changed.has(file)
      ? this.overlay.symbolsInFile(repo, file)
      : this.base.symbolsInFile(repo, file);
  }
  async enclosingSymbol(repo: string, file: string, line: number) {
    return this.changed.has(file)
      ? this.overlay.enclosingSymbol(repo, file, line)
      : this.base.enclosingSymbol(repo, file, line);
  }
  async callers(repo: string, name: string, limit: number) {
    const [o, b] = await Promise.all([
      this.overlay.callers(repo, name, limit),
      this.base.callers(repo, name, limit),
    ]);
    return [...o, ...b.filter((x) => this.fromBase(x.edge))].slice(0, limit);
  }
  async callees(repo: string, symbolId: number, limit: number) {
    // Symbol ids are store-specific; try overlay first then base.
    const o = await this.overlay.callees(repo, symbolId, limit);
    return o.length ? o : this.base.callees(repo, symbolId, limit);
  }
  async vectorSearch(repo: string, embedding: number[], k: number): Promise<ChunkHit[]> {
    const [o, b] = await Promise.all([
      this.overlay.vectorSearch(repo, embedding, k),
      this.base.vectorSearch(repo, embedding, k * 2),
    ]);
    return [...o, ...b.filter(this.fromBase)].sort((x, y) => y.score - x.score).slice(0, k);
  }
  async textSearch(repo: string, query: string, k: number): Promise<ChunkHit[]> {
    // Scores from two different stores aren't comparable, so interleave by rank instead of score.
    const [o, b] = await Promise.all([
      this.overlay.textSearch(repo, query, k),
      this.base.textSearch(repo, query, k * 2),
    ]);
    const bf = b.filter(this.fromBase);
    const out: ChunkHit[] = [];
    for (let i = 0; out.length < k && (i < o.length || i < bf.length); i++) {
      if (o[i]) out.push(o[i]!);
      if (bf[i] && out.length < k) out.push(bf[i]!);
    }
    return out;
  }
}

export type { EdgeRecord };
