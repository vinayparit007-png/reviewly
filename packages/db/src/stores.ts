import type { ReviewState } from "@reviewly/shared";

/**
 * Storage interfaces. The pipeline depends on these, never on Drizzle directly, so
 * tests and offline evals run against the in-memory versions in ./memory.ts.
 */

export interface ReviewRecord {
  id: number;
  jobId: string;
  installationId: number;
  repo: string;
  prNumber: number;
  headSha: string;
  baseSha: string | null;
  fromSha: string | null;
  mode: string;
  state: ReviewState;
  checkRunId: number | null;
  summaryCommentId: number | null;
  findingsProposed: number;
  findingsPosted: number;
  dropped: Record<string, number>;
  stageTimings: Record<string, number>;
  costUsd: number;
  error: string | null;
  createdAt: Date;
}

export type NewReview = Pick<ReviewRecord, "jobId" | "installationId" | "repo" | "prNumber" | "headSha"> &
  Partial<Pick<ReviewRecord, "baseSha" | "mode">>;

export type ReviewPatch = Partial<
  Pick<
    ReviewRecord,
    | "fromSha"
    | "mode"
    | "checkRunId"
    | "summaryCommentId"
    | "findingsProposed"
    | "findingsPosted"
    | "dropped"
    | "stageTimings"
    | "costUsd"
    | "error"
    | "baseSha"
  >
>;

export interface PostedComment {
  id: number;
  reviewId: number;
  repo: string;
  prNumber: number;
  githubCommentId: number | null;
  path: string;
  line: number;
  side: string;
  severity: string;
  category: string;
  title: string;
  body: string;
  fingerprint: string;
  embedding: number[] | null;
}
export type NewPostedComment = Omit<PostedComment, "id">;

export interface LlmCallRecord {
  reviewId?: number | null;
  installationId?: number | null;
  repo?: string | null;
  purpose: string;
  model: string;
  promptVersion?: string | null;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  costUsd: number;
  latencyMs: number;
  ok: boolean;
  error?: string | null;
}

export interface FeedbackEvent {
  repo: string;
  githubCommentId: number;
  kind: "reaction_down" | "reaction_up" | "reply";
  author: string;
  body?: string | null;
}

export interface ReviewStore {
  /** Idempotent on jobId: a retried job gets its existing row back. */
  createReview(input: NewReview): Promise<ReviewRecord>;
  getReview(id: number): Promise<ReviewRecord | null>;
  /** Enforces the state machine; throws on an illegal transition. */
  transition(id: number, to: ReviewState, patch?: ReviewPatch): Promise<ReviewRecord>;
  update(id: number, patch: ReviewPatch): Promise<void>;
  /** Most recent review of this PR that reached `done` (used for incremental reviews). */
  lastCompletedReview(repo: string, prNumber: number): Promise<ReviewRecord | null>;
  listReviews(limit: number): Promise<ReviewRecord[]>;
  listPostedComments(repo: string, prNumber: number): Promise<PostedComment[]>;
  savePostedComments(comments: NewPostedComment[]): Promise<void>;
  findPostedComment(githubCommentId: number): Promise<PostedComment | null>;
  listPostedCommentsForRepo(repo: string, limit: number): Promise<PostedComment[]>;
  recordLlmCall(call: LlmCallRecord): Promise<void>;
  /** Sum of LLM spend for an installation since a time — for per-installation budgets. */
  installationSpendSince(installationId: number, since: Date): Promise<number>;
  /** Returns false if this exact feedback was already recorded (idempotent). */
  recordFeedback(ev: FeedbackEvent): Promise<boolean>;
}

// ---------- Code index ----------

export interface SymbolRecord {
  id: number;
  repo: string;
  file: string;
  name: string;
  kind: string;
  parent: string | null;
  startLine: number;
  endLine: number;
  signature: string;
}
export type NewSymbol = Omit<SymbolRecord, "id" | "repo" | "file">;

export type EdgeKind = "CALLS" | "IMPORTS" | "DEFINED_IN" | "EXTENDS";
export interface NewEdge {
  kind: EdgeKind;
  /** Index into the symbols array passed alongside (null = file-level code). */
  srcSymbolIndex: number | null;
  line: number | null;
  dstName: string;
}
export interface EdgeRecord {
  id: number;
  repo: string;
  kind: EdgeKind;
  srcSymbolId: number | null;
  srcFile: string;
  line: number | null;
  dstName: string;
  dstSymbolId: number | null;
}

export interface NewChunk {
  symbolName: string | null;
  startLine: number;
  endLine: number;
  content: string;
  searchText: string;
  embedding: number[] | null;
}
export interface ChunkHit {
  id: number;
  file: string;
  symbolName: string | null;
  startLine: number;
  endLine: number;
  content: string;
  score: number;
}

export interface FileIndexData {
  file: string;
  hash: string;
  symbols: NewSymbol[];
  edges: NewEdge[];
  chunks: NewChunk[];
}

export interface CodeIndexStore {
  getFileHashes(repo: string): Promise<Map<string, string>>;
  /** Atomically replace everything indexed for one file. */
  replaceFile(repo: string, data: FileIndexData): Promise<void>;
  deleteFiles(repo: string, files: string[]): Promise<void>;
  /** Link edges' dst_name to symbol ids now that all files are indexed. */
  resolveEdges(repo: string): Promise<void>;
  getIndexState(repo: string): Promise<{ lastIndexedSha: string | null } | null>;
  setIndexState(repo: string, sha: string): Promise<void>;
  findSymbolsByName(repo: string, name: string): Promise<SymbolRecord[]>;
  symbolsInFile(repo: string, file: string): Promise<SymbolRecord[]>;
  /** Innermost symbol whose line range contains `line`. */
  enclosingSymbol(repo: string, file: string, line: number): Promise<SymbolRecord | null>;
  /** Call sites of a symbol name, with the calling symbol when known. */
  callers(
    repo: string,
    name: string,
    limit: number,
  ): Promise<Array<{ edge: EdgeRecord; caller: SymbolRecord | null }>>;
  /** Names (and resolved symbols) a symbol calls. */
  callees(
    repo: string,
    symbolId: number,
    limit: number,
  ): Promise<Array<{ edge: EdgeRecord; callee: SymbolRecord | null }>>;
  vectorSearch(repo: string, embedding: number[], k: number): Promise<ChunkHit[]>;
  textSearch(repo: string, query: string, k: number): Promise<ChunkHit[]>;
}

// ---------- Learnings ----------

export interface LearningRecord {
  id: number;
  repo: string;
  rule: string;
  pathGlob: string | null;
  category: string | null;
  sourceCommentId: number | null;
  author: string | null;
  embedding: number[] | null;
  active: boolean;
  createdAt: Date;
}
export type NewLearning = Omit<LearningRecord, "id" | "active" | "createdAt">;

export interface LearningStore {
  addLearning(l: NewLearning): Promise<LearningRecord>;
  listLearnings(repo: string): Promise<LearningRecord[]>;
  deactivateLearning(repo: string, id: number): Promise<boolean>;
}

export interface Stores {
  reviews: ReviewStore;
  index: CodeIndexStore;
  learnings: LearningStore;
}
