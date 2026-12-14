import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  customType,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  real,
  serial,
  text,
  timestamp,
  uniqueIndex,
  vector,
} from "drizzle-orm/pg-core";

/**
 * Embedding width is part of the schema: pgvector columns have a fixed dimension.
 * text-embedding-3-small → 1536. Switching embedding models means a migration and a
 * re-index, which is exactly what you want (vectors from different models are not comparable).
 */
export const EMBEDDING_DIM = 1536;

const tsvector = customType<{ data: string }>({
  dataType() {
    return "tsvector";
  },
});

const createdAt = () => timestamp("created_at", { withTimezone: true }).notNull().defaultNow();

export const installations = pgTable("installations", {
  id: bigint("id", { mode: "number" }).primaryKey(), // GitHub installation id
  accountLogin: text("account_login").notNull(),
  suspended: boolean("suspended").notNull().default(false),
  createdAt: createdAt(),
});

/** One row per review attempt of one head commit. `state` follows REVIEW_TRANSITIONS. */
export const reviews = pgTable(
  "reviews",
  {
    id: serial("id").primaryKey(),
    jobId: text("job_id").notNull(),
    installationId: bigint("installation_id", { mode: "number" }).notNull(),
    repo: text("repo").notNull(), // "owner/name", lower-cased
    prNumber: integer("pr_number").notNull(),
    headSha: text("head_sha").notNull(),
    baseSha: text("base_sha"),
    /** For incremental reviews: the previously reviewed head we diffed against. */
    fromSha: text("from_sha"),
    mode: text("mode").notNull().default("full"), // full | incremental | summary
    state: text("state").notNull().default("queued"),
    checkRunId: bigint("check_run_id", { mode: "number" }),
    summaryCommentId: bigint("summary_comment_id", { mode: "number" }),
    findingsProposed: integer("findings_proposed").notNull().default(0),
    findingsPosted: integer("findings_posted").notNull().default(0),
    /** How many findings each filter dropped, e.g. {"invalid_line":2,"judge":3}. */
    dropped: jsonb("dropped").$type<Record<string, number>>().notNull().default({}),
    stageTimings: jsonb("stage_timings").$type<Record<string, number>>().notNull().default({}),
    costUsd: real("cost_usd").notNull().default(0),
    error: text("error"),
    createdAt: createdAt(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("reviews_job_id_uq").on(t.jobId),
    index("reviews_pr_idx").on(t.repo, t.prNumber, t.createdAt),
  ],
);

/** Every inline comment the bot posted. Used for dedupe across pushes and for learning from feedback. */
export const postedComments = pgTable(
  "posted_comments",
  {
    id: serial("id").primaryKey(),
    reviewId: integer("review_id").notNull(),
    repo: text("repo").notNull(),
    prNumber: integer("pr_number").notNull(),
    githubCommentId: bigint("github_comment_id", { mode: "number" }),
    path: text("path").notNull(),
    line: integer("line").notNull(),
    side: text("side").notNull(),
    severity: text("severity").notNull(),
    category: text("category").notNull(),
    title: text("title").notNull(),
    body: text("body").notNull(),
    fingerprint: text("fingerprint").notNull(),
    embedding: vector("embedding", { dimensions: EMBEDDING_DIM }),
    createdAt: createdAt(),
  },
  (t) => [
    index("posted_pr_idx").on(t.repo, t.prNumber),
    uniqueIndex("posted_gh_id_uq").on(t.githubCommentId),
  ],
);

/** One row per LLM call — the backbone of cost tracking and prompt-version comparisons. */
export const llmCalls = pgTable(
  "llm_calls",
  {
    id: serial("id").primaryKey(),
    reviewId: integer("review_id"),
    installationId: bigint("installation_id", { mode: "number" }),
    repo: text("repo"),
    purpose: text("purpose").notNull(), // summary | agent | judge | chat | learn | compress | embed
    model: text("model").notNull(),
    promptVersion: text("prompt_version"),
    inputTokens: integer("input_tokens").notNull().default(0),
    cachedInputTokens: integer("cached_input_tokens").notNull().default(0),
    outputTokens: integer("output_tokens").notNull().default(0),
    costUsd: real("cost_usd").notNull().default(0),
    latencyMs: integer("latency_ms").notNull().default(0),
    ok: boolean("ok").notNull().default(true),
    error: text("error"),
    createdAt: createdAt(),
  },
  (t) => [
    index("llm_calls_inst_idx").on(t.installationId, t.createdAt),
    index("llm_calls_review_idx").on(t.reviewId),
  ],
);

// ---------- Code index (Greptile-style) ----------

export const symbols = pgTable(
  "symbols",
  {
    id: serial("id").primaryKey(),
    repo: text("repo").notNull(),
    file: text("file").notNull(),
    name: text("name").notNull(),
    kind: text("kind").notNull(), // function | class | method | interface | type
    parent: text("parent"), // enclosing class for methods
    startLine: integer("start_line").notNull(),
    endLine: integer("end_line").notNull(),
    signature: text("signature").notNull(),
  },
  (t) => [index("symbols_file_idx").on(t.repo, t.file), index("symbols_name_idx").on(t.repo, t.name)],
);

/** Code graph edges. dst is stored by NAME and resolved to an id when possible (cross-file links). */
export const edges = pgTable(
  "edges",
  {
    id: serial("id").primaryKey(),
    repo: text("repo").notNull(),
    kind: text("kind").notNull(), // CALLS | IMPORTS | DEFINED_IN | EXTENDS
    srcSymbolId: integer("src_symbol_id"),
    srcFile: text("src_file").notNull(),
    line: integer("line"),
    dstName: text("dst_name").notNull(),
    dstSymbolId: integer("dst_symbol_id"),
  },
  (t) => [
    index("edges_dst_idx").on(t.repo, t.kind, t.dstName),
    index("edges_src_idx").on(t.repo, t.srcSymbolId),
    index("edges_file_idx").on(t.repo, t.srcFile),
  ],
);

export const chunks = pgTable(
  "chunks",
  {
    id: serial("id").primaryKey(),
    repo: text("repo").notNull(),
    file: text("file").notNull(),
    symbolName: text("symbol_name"),
    startLine: integer("start_line").notNull(),
    endLine: integer("end_line").notNull(),
    content: text("content").notNull(),
    /** content + identifiers split on camelCase/snake_case, so "getUser" matches "get user". */
    searchText: text("search_text").notNull(),
    tsv: tsvector("tsv").generatedAlwaysAs(sql`to_tsvector('simple', search_text)`),
    embedding: vector("embedding", { dimensions: EMBEDDING_DIM }),
  },
  (t) => [
    index("chunks_file_idx").on(t.repo, t.file),
    index("chunks_tsv_idx").using("gin", t.tsv),
    // HNSW = approximate nearest neighbour graph index; cosine ops match how we score.
    index("chunks_embedding_idx").using("hnsw", t.embedding.op("vector_cosine_ops")),
  ],
);

export const fileHashes = pgTable(
  "file_hashes",
  {
    repo: text("repo").notNull(),
    file: text("file").notNull(),
    hash: text("hash").notNull(),
    indexedAt: timestamp("indexed_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.repo, t.file] })],
);

export const repoIndexState = pgTable("repo_index_state", {
  repo: text("repo").primaryKey(),
  lastIndexedSha: text("last_indexed_sha"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

// ---------- Learnings ----------

export const learnings = pgTable(
  "learnings",
  {
    id: serial("id").primaryKey(),
    repo: text("repo").notNull(),
    rule: text("rule").notNull(),
    pathGlob: text("path_glob"),
    category: text("category"),
    sourceCommentId: bigint("source_comment_id", { mode: "number" }),
    author: text("author"),
    embedding: vector("embedding", { dimensions: EMBEDDING_DIM }),
    active: boolean("active").notNull().default(true),
    createdAt: createdAt(),
  },
  (t) => [index("learnings_repo_idx").on(t.repo)],
);

export const feedbackEvents = pgTable(
  "feedback_events",
  {
    id: serial("id").primaryKey(),
    repo: text("repo").notNull(),
    githubCommentId: bigint("github_comment_id", { mode: "number" }).notNull(),
    kind: text("kind").notNull(), // reaction_down | reaction_up | reply
    author: text("author").notNull(),
    body: text("body"),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("feedback_uq").on(t.githubCommentId, t.kind, t.author)],
);
