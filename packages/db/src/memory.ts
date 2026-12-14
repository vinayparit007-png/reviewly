import { canTransition, cosineSimilarity, tokenize, type ReviewState } from "@reviewly/shared";
import type {
  ChunkHit,
  CodeIndexStore,
  EdgeRecord,
  FeedbackEvent,
  FileIndexData,
  LearningRecord,
  LearningStore,
  LlmCallRecord,
  NewLearning,
  NewPostedComment,
  NewReview,
  PostedComment,
  ReviewPatch,
  ReviewRecord,
  ReviewStore,
  Stores,
  SymbolRecord,
} from "./stores";

/**
 * In-memory stores with the SAME semantics as the Postgres ones. Used by unit tests,
 * by offline evals, and by `pnpm dev` when no database is reachable. Keeping them
 * behaviour-compatible is what makes tests meaningful.
 */
export class MemoryReviewStore implements ReviewStore {
  reviews: ReviewRecord[] = [];
  posted: PostedComment[] = [];
  llmCalls: (LlmCallRecord & { createdAt: Date })[] = [];
  feedback: FeedbackEvent[] = [];
  private nextId = 1;

  async createReview(input: NewReview) {
    const existing = this.reviews.find((r) => r.jobId === input.jobId);
    if (existing) return existing;
    const r: ReviewRecord = {
      id: this.nextId++,
      baseSha: null,
      fromSha: null,
      mode: "full",
      state: "queued",
      checkRunId: null,
      summaryCommentId: null,
      findingsProposed: 0,
      findingsPosted: 0,
      dropped: {},
      stageTimings: {},
      costUsd: 0,
      error: null,
      createdAt: new Date(),
      ...input,
    };
    this.reviews.push(r);
    return r;
  }
  async getReview(id: number) {
    return this.reviews.find((r) => r.id === id) ?? null;
  }
  async transition(id: number, to: ReviewState, patch: ReviewPatch = {}) {
    const r = this.reviews.find((x) => x.id === id);
    if (!r) throw new Error(`review ${id} not found`);
    if (r.state !== to && !canTransition(r.state, to))
      throw new Error(`illegal transition ${r.state} → ${to}`);
    Object.assign(r, patch, { state: to });
    return r;
  }
  async update(id: number, patch: ReviewPatch) {
    const r = this.reviews.find((x) => x.id === id);
    if (r) Object.assign(r, patch);
  }
  async lastCompletedReview(repo: string, prNumber: number) {
    return (
      [...this.reviews]
        .reverse()
        .find(
          (r) => r.repo === repo && r.prNumber === prNumber && r.state === "done" && r.mode !== "summary",
        ) ?? null
    );
  }
  async listReviews(limit: number) {
    return [...this.reviews].reverse().slice(0, limit);
  }
  async listPostedComments(repo: string, prNumber: number) {
    return this.posted.filter((c) => c.repo === repo && c.prNumber === prNumber);
  }
  async savePostedComments(comments: NewPostedComment[]) {
    for (const c of comments) this.posted.push({ ...c, id: this.posted.length + 1 });
  }
  async findPostedComment(githubCommentId: number) {
    return this.posted.find((c) => c.githubCommentId === githubCommentId) ?? null;
  }
  async listPostedCommentsForRepo(repo: string, limit: number) {
    return this.posted.filter((c) => c.repo === repo).slice(-limit);
  }
  async recordLlmCall(call: LlmCallRecord) {
    this.llmCalls.push({ ...call, createdAt: new Date() });
  }
  async installationSpendSince(installationId: number, since: Date) {
    return this.llmCalls
      .filter((c) => c.installationId === installationId && c.createdAt >= since)
      .reduce((s, c) => s + c.costUsd, 0);
  }
  async recordFeedback(ev: FeedbackEvent) {
    const dup = this.feedback.some(
      (f) => f.githubCommentId === ev.githubCommentId && f.kind === ev.kind && f.author === ev.author,
    );
    if (dup) return false;
    this.feedback.push(ev);
    return true;
  }
}

interface MemChunk extends ChunkHit {
  repo: string;
  searchTokens: string[];
  embedding: number[] | null;
}

export class MemoryCodeIndexStore implements CodeIndexStore {
  symbols: SymbolRecord[] = [];
  edges: EdgeRecord[] = [];
  chunks: MemChunk[] = [];
  hashes = new Map<string, Map<string, string>>();
  state = new Map<string, string>();
  private ids = { symbol: 1, edge: 1, chunk: 1 };

  async getFileHashes(repo: string) {
    return new Map(this.hashes.get(repo) ?? []);
  }
  async replaceFile(repo: string, data: FileIndexData) {
    await this.deleteFiles(repo, [data.file]);
    const ids = data.symbols.map((s) => {
      const rec: SymbolRecord = { ...s, id: this.ids.symbol++, repo, file: data.file };
      this.symbols.push(rec);
      return rec.id;
    });
    for (const e of data.edges) {
      this.edges.push({
        id: this.ids.edge++,
        repo,
        kind: e.kind,
        srcSymbolId: e.srcSymbolIndex == null ? null : (ids[e.srcSymbolIndex] ?? null),
        srcFile: data.file,
        line: e.line,
        dstName: e.dstName,
        dstSymbolId: null,
      });
    }
    for (const c of data.chunks) {
      this.chunks.push({
        id: this.ids.chunk++,
        repo,
        file: data.file,
        symbolName: c.symbolName,
        startLine: c.startLine,
        endLine: c.endLine,
        content: c.content,
        score: 0,
        searchTokens: tokenize(c.searchText),
        embedding: c.embedding,
      });
    }
    if (!this.hashes.has(repo)) this.hashes.set(repo, new Map());
    this.hashes.get(repo)!.set(data.file, data.hash);
  }
  async deleteFiles(repo: string, files: string[]) {
    const set = new Set(files);
    const gone = new Set(this.symbols.filter((s) => s.repo === repo && set.has(s.file)).map((s) => s.id));
    this.symbols = this.symbols.filter((s) => !(s.repo === repo && set.has(s.file)));
    this.edges = this.edges.filter((e) => !(e.repo === repo && set.has(e.srcFile)));
    for (const e of this.edges) if (e.dstSymbolId != null && gone.has(e.dstSymbolId)) e.dstSymbolId = null;
    this.chunks = this.chunks.filter((c) => !(c.repo === repo && set.has(c.file)));
    for (const f of files) this.hashes.get(repo)?.delete(f);
  }
  async resolveEdges(repo: string) {
    for (const e of this.edges) {
      if (e.repo !== repo || e.kind === "IMPORTS") continue;
      const target = this.symbols.find((s) => s.repo === repo && s.name === e.dstName);
      e.dstSymbolId = target?.id ?? null;
    }
  }
  async getIndexState(repo: string) {
    const sha = this.state.get(repo);
    return sha === undefined ? null : { lastIndexedSha: sha };
  }
  async setIndexState(repo: string, sha: string) {
    this.state.set(repo, sha);
  }
  async findSymbolsByName(repo: string, name: string) {
    return this.symbols.filter((s) => s.repo === repo && s.name === name);
  }
  async symbolsInFile(repo: string, file: string) {
    return this.symbols.filter((s) => s.repo === repo && s.file === file);
  }
  async enclosingSymbol(repo: string, file: string, line: number) {
    const hits = this.symbols.filter(
      (s) => s.repo === repo && s.file === file && s.startLine <= line && line <= s.endLine,
    );
    // innermost = smallest span
    hits.sort((a, b) => a.endLine - a.startLine - (b.endLine - b.startLine));
    return hits[0] ?? null;
  }
  async callers(repo: string, name: string, limit: number) {
    return this.edges
      .filter((e) => e.repo === repo && e.kind === "CALLS" && e.dstName === name)
      .slice(0, limit)
      .map((edge) => ({ edge, caller: this.symbols.find((s) => s.id === edge.srcSymbolId) ?? null }));
  }
  async callees(repo: string, symbolId: number, limit: number) {
    return this.edges
      .filter((e) => e.repo === repo && e.kind === "CALLS" && e.srcSymbolId === symbolId)
      .slice(0, limit)
      .map((edge) => ({ edge, callee: this.symbols.find((s) => s.id === edge.dstSymbolId) ?? null }));
  }
  async vectorSearch(repo: string, embedding: number[], k: number) {
    return this.chunks
      .filter((c) => c.repo === repo && c.embedding)
      .map((c) => ({ ...strip(c), score: cosineSimilarity(embedding, c.embedding!) }))
      .sort((a, b) => b.score - a.score)
      .slice(0, k);
  }
  async textSearch(repo: string, query: string, k: number) {
    // A small BM25-like score: rare terms count more, repeated terms saturate.
    const terms = [...new Set(tokenize(query))];
    const docs = this.chunks.filter((c) => c.repo === repo);
    const df = new Map(terms.map((t) => [t, docs.filter((d) => d.searchTokens.includes(t)).length]));
    return docs
      .map((d) => {
        let score = 0;
        for (const t of terms) {
          const tf = d.searchTokens.filter((x) => x === t).length;
          if (!tf) continue;
          const idf = Math.log(1 + (docs.length - df.get(t)! + 0.5) / (df.get(t)! + 0.5));
          score += idf * ((tf * 2.2) / (tf + 1.2));
        }
        return { ...strip(d), score };
      })
      .filter((d) => d.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, k);
  }
}

const strip = (c: MemChunk): ChunkHit => ({
  id: c.id,
  file: c.file,
  symbolName: c.symbolName,
  startLine: c.startLine,
  endLine: c.endLine,
  content: c.content,
  score: c.score,
});

export class MemoryLearningStore implements LearningStore {
  items: LearningRecord[] = [];
  async addLearning(l: NewLearning) {
    const rec: LearningRecord = { ...l, id: this.items.length + 1, active: true, createdAt: new Date() };
    this.items.push(rec);
    return rec;
  }
  async listLearnings(repo: string) {
    return this.items.filter((l) => l.repo === repo && l.active);
  }
  async deactivateLearning(repo: string, id: number) {
    const l = this.items.find((x) => x.id === id && x.repo === repo);
    if (!l) return false;
    l.active = false;
    return true;
  }
}

export function createMemoryStores(): Stores & {
  reviews: MemoryReviewStore;
  index: MemoryCodeIndexStore;
  learnings: MemoryLearningStore;
} {
  return {
    reviews: new MemoryReviewStore(),
    index: new MemoryCodeIndexStore(),
    learnings: new MemoryLearningStore(),
  };
}
