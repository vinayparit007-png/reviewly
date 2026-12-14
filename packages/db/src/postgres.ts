import { and, asc, cosineDistance, desc, eq, gte, inArray, lte, ne, sql } from "drizzle-orm";
import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { canTransition, splitIdentifiers, type ReviewState } from "@reviewly/shared";
import * as s from "./schema";
import type {
  ChunkHit,
  CodeIndexStore,
  EdgeKind,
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

export type Db = PostgresJsDatabase<typeof s>;

export function createDb(url: string) {
  // A small pool: the worker's concurrency is low and Postgres connections are expensive.
  // statement_timeout makes every query time out — "every external call has a timeout".
  const client = postgres(url, {
    max: 10,
    connect_timeout: 5,
    connection: { statement_timeout: 30_000 },
    onnotice: () => {},
  });
  const db = drizzle(client, { schema: s });
  return { db, client, close: () => client.end({ timeout: 5 }) };
}

const toReview = (r: typeof s.reviews.$inferSelect): ReviewRecord => ({
  ...r,
  state: r.state as ReviewState,
});

export class PgReviewStore implements ReviewStore {
  constructor(private readonly db: Db) {}

  async createReview(input: NewReview) {
    // ON CONFLICT DO NOTHING + re-select = idempotent create keyed by job id.
    await this.db.insert(s.reviews).values(input).onConflictDoNothing({ target: s.reviews.jobId });
    const [row] = await this.db.select().from(s.reviews).where(eq(s.reviews.jobId, input.jobId));
    return toReview(row!);
  }
  async getReview(id: number) {
    const [row] = await this.db.select().from(s.reviews).where(eq(s.reviews.id, id));
    return row ? toReview(row) : null;
  }
  async transition(id: number, to: ReviewState, patch: ReviewPatch = {}) {
    const current = await this.getReview(id);
    if (!current) throw new Error(`review ${id} not found`);
    if (current.state !== to && !canTransition(current.state, to))
      throw new Error(`illegal transition ${current.state} → ${to}`);
    // Compare-and-set on the old state so two processes can't both advance the same review.
    const rows = await this.db
      .update(s.reviews)
      .set({ ...patch, state: to, updatedAt: new Date() })
      .where(and(eq(s.reviews.id, id), eq(s.reviews.state, current.state)))
      .returning();
    if (!rows[0]) throw new Error(`review ${id} changed state concurrently`);
    return toReview(rows[0]);
  }
  async update(id: number, patch: ReviewPatch) {
    await this.db
      .update(s.reviews)
      .set({ ...patch, updatedAt: new Date() })
      .where(eq(s.reviews.id, id));
  }
  async lastCompletedReview(repo: string, prNumber: number) {
    const [row] = await this.db
      .select()
      .from(s.reviews)
      .where(
        and(
          eq(s.reviews.repo, repo),
          eq(s.reviews.prNumber, prNumber),
          eq(s.reviews.state, "done"),
          ne(s.reviews.mode, "summary"),
        ),
      )
      .orderBy(desc(s.reviews.createdAt))
      .limit(1);
    return row ? toReview(row) : null;
  }
  async listReviews(limit: number) {
    return (await this.db.select().from(s.reviews).orderBy(desc(s.reviews.createdAt)).limit(limit)).map(
      toReview,
    );
  }
  async listPostedComments(repo: string, prNumber: number) {
    return (await this.db
      .select()
      .from(s.postedComments)
      .where(
        and(eq(s.postedComments.repo, repo), eq(s.postedComments.prNumber, prNumber)),
      )) as PostedComment[];
  }
  async savePostedComments(comments: NewPostedComment[]) {
    if (comments.length) await this.db.insert(s.postedComments).values(comments).onConflictDoNothing();
  }
  async findPostedComment(githubCommentId: number) {
    const [row] = await this.db
      .select()
      .from(s.postedComments)
      .where(eq(s.postedComments.githubCommentId, githubCommentId));
    return (row as PostedComment | undefined) ?? null;
  }
  async listPostedCommentsForRepo(repo: string, limit: number) {
    return (await this.db
      .select()
      .from(s.postedComments)
      .where(eq(s.postedComments.repo, repo))
      .orderBy(desc(s.postedComments.createdAt))
      .limit(limit)) as PostedComment[];
  }
  async recordLlmCall(call: LlmCallRecord) {
    await this.db.insert(s.llmCalls).values(call);
  }
  async installationSpendSince(installationId: number, since: Date) {
    const [row] = await this.db
      .select({ total: sql<number>`coalesce(sum(${s.llmCalls.costUsd}), 0)` })
      .from(s.llmCalls)
      .where(and(eq(s.llmCalls.installationId, installationId), gte(s.llmCalls.createdAt, since)));
    return Number(row?.total ?? 0);
  }
  async recordFeedback(ev: FeedbackEvent) {
    const rows = await this.db
      .insert(s.feedbackEvents)
      .values(ev)
      .onConflictDoNothing()
      .returning({ id: s.feedbackEvents.id });
    return rows.length > 0;
  }
}

export class PgCodeIndexStore implements CodeIndexStore {
  constructor(private readonly db: Db) {}

  async getFileHashes(repo: string) {
    const rows = await this.db.select().from(s.fileHashes).where(eq(s.fileHashes.repo, repo));
    return new Map(rows.map((r) => [r.file, r.hash]));
  }

  async replaceFile(repo: string, data: FileIndexData) {
    // One transaction per file: a crash mid-file never leaves half an index for it.
    await this.db.transaction(async (tx) => {
      await deleteFileRows(tx as unknown as Db, repo, [data.file]);
      const ids: number[] = [];
      if (data.symbols.length) {
        const inserted = await tx
          .insert(s.symbols)
          .values(data.symbols.map((sym) => ({ ...sym, repo, file: data.file })))
          .returning({ id: s.symbols.id });
        ids.push(...inserted.map((r) => r.id));
      }
      if (data.edges.length) {
        await tx.insert(s.edges).values(
          data.edges.map((e) => ({
            repo,
            kind: e.kind,
            srcSymbolId: e.srcSymbolIndex == null ? null : (ids[e.srcSymbolIndex] ?? null),
            srcFile: data.file,
            line: e.line,
            dstName: e.dstName,
          })),
        );
      }
      if (data.chunks.length) {
        await tx.insert(s.chunks).values(data.chunks.map((c) => ({ ...c, repo, file: data.file })));
      }
      await tx
        .insert(s.fileHashes)
        .values({ repo, file: data.file, hash: data.hash })
        .onConflictDoUpdate({
          target: [s.fileHashes.repo, s.fileHashes.file],
          set: { hash: data.hash, indexedAt: new Date() },
        });
    });
  }

  async deleteFiles(repo: string, files: string[]) {
    if (!files.length) return;
    await this.db.transaction(async (tx) => {
      await deleteFileRows(tx as unknown as Db, repo, files);
      await tx
        .delete(s.fileHashes)
        .where(and(eq(s.fileHashes.repo, repo), inArray(s.fileHashes.file, files)));
    });
  }

  async resolveEdges(repo: string) {
    // Name-based resolution: link each CALLS/EXTENDS edge to a symbol with that name.
    // Ambiguous names pick the lowest id; good enough for ranking context, and cheap.
    await this.db.execute(sql`
      UPDATE edges e SET dst_symbol_id = sub.id
      FROM (SELECT DISTINCT ON (name) name, id FROM symbols WHERE repo = ${repo} ORDER BY name, id) sub
      WHERE e.repo = ${repo} AND e.kind <> 'IMPORTS' AND e.dst_name = sub.name
        AND (e.dst_symbol_id IS DISTINCT FROM sub.id)`);
  }

  async getIndexState(repo: string) {
    const [row] = await this.db.select().from(s.repoIndexState).where(eq(s.repoIndexState.repo, repo));
    return row ? { lastIndexedSha: row.lastIndexedSha } : null;
  }
  async setIndexState(repo: string, sha: string) {
    await this.db
      .insert(s.repoIndexState)
      .values({ repo, lastIndexedSha: sha })
      .onConflictDoUpdate({
        target: s.repoIndexState.repo,
        set: { lastIndexedSha: sha, updatedAt: new Date() },
      });
  }
  async findSymbolsByName(repo: string, name: string) {
    return this.db
      .select()
      .from(s.symbols)
      .where(and(eq(s.symbols.repo, repo), eq(s.symbols.name, name)))
      .limit(20);
  }
  async symbolsInFile(repo: string, file: string) {
    return this.db
      .select()
      .from(s.symbols)
      .where(and(eq(s.symbols.repo, repo), eq(s.symbols.file, file)));
  }
  async enclosingSymbol(repo: string, file: string, line: number) {
    const [row] = await this.db
      .select()
      .from(s.symbols)
      .where(
        and(
          eq(s.symbols.repo, repo),
          eq(s.symbols.file, file),
          lte(s.symbols.startLine, line),
          gte(s.symbols.endLine, line),
        ),
      )
      .orderBy(asc(sql`${s.symbols.endLine} - ${s.symbols.startLine}`))
      .limit(1);
    return row ?? null;
  }
  async callers(repo: string, name: string, limit: number) {
    const rows = await this.db
      .select({ edge: s.edges, caller: s.symbols })
      .from(s.edges)
      .leftJoin(s.symbols, eq(s.symbols.id, s.edges.srcSymbolId))
      .where(and(eq(s.edges.repo, repo), eq(s.edges.kind, "CALLS"), eq(s.edges.dstName, name)))
      .limit(limit);
    return rows.map((r) => ({
      edge: r.edge as EdgeRecord,
      caller: (r.caller as SymbolRecord | null) ?? null,
    }));
  }
  async callees(repo: string, symbolId: number, limit: number) {
    const rows = await this.db
      .select({ edge: s.edges, callee: s.symbols })
      .from(s.edges)
      .leftJoin(s.symbols, eq(s.symbols.id, s.edges.dstSymbolId))
      .where(and(eq(s.edges.repo, repo), eq(s.edges.kind, "CALLS"), eq(s.edges.srcSymbolId, symbolId)))
      .limit(limit);
    return rows.map((r) => ({
      edge: { ...r.edge, kind: r.edge.kind as EdgeKind },
      callee: r.callee ?? null,
    }));
  }
  async vectorSearch(repo: string, embedding: number[], k: number): Promise<ChunkHit[]> {
    const distance = cosineDistance(s.chunks.embedding, embedding);
    const rows = await this.db
      .select({
        id: s.chunks.id,
        file: s.chunks.file,
        symbolName: s.chunks.symbolName,
        startLine: s.chunks.startLine,
        endLine: s.chunks.endLine,
        content: s.chunks.content,
        distance,
      })
      .from(s.chunks)
      .where(and(eq(s.chunks.repo, repo), sql`${s.chunks.embedding} IS NOT NULL`))
      .orderBy(distance)
      .limit(k);
    return rows.map(({ distance: d, ...r }) => ({ ...r, score: 1 - Number(d) }));
  }
  async textSearch(repo: string, query: string, k: number): Promise<ChunkHit[]> {
    // websearch_to_tsquery never throws on user input (unlike to_tsquery), and we OR the
    // words so partial matches still rank — code queries rarely match every word.
    const words = splitIdentifiers(query)
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length > 1);
    if (!words.length) return [];
    const q = sql`websearch_to_tsquery('simple', ${words.join(" OR ")})`;
    const rank = sql<number>`ts_rank(${s.chunks.tsv}, ${q})`;
    const rows = await this.db
      .select({
        id: s.chunks.id,
        file: s.chunks.file,
        symbolName: s.chunks.symbolName,
        startLine: s.chunks.startLine,
        endLine: s.chunks.endLine,
        content: s.chunks.content,
        score: rank,
      })
      .from(s.chunks)
      .where(and(eq(s.chunks.repo, repo), sql`${s.chunks.tsv} @@ ${q}`))
      .orderBy(desc(rank))
      .limit(k);
    return rows.map((r) => ({ ...r, score: Number(r.score) }));
  }
}

async function deleteFileRows(db: Db, repo: string, files: string[]) {
  const symIds = db
    .select({ id: s.symbols.id })
    .from(s.symbols)
    .where(and(eq(s.symbols.repo, repo), inArray(s.symbols.file, files)));
  // Edges from OTHER files pointing at these symbols become unresolved, not deleted:
  // the call site still exists, we just no longer know the target until re-resolution.
  await db
    .update(s.edges)
    .set({ dstSymbolId: null })
    .where(and(eq(s.edges.repo, repo), inArray(s.edges.dstSymbolId, symIds)));
  await db.delete(s.edges).where(and(eq(s.edges.repo, repo), inArray(s.edges.srcFile, files)));
  await db.delete(s.chunks).where(and(eq(s.chunks.repo, repo), inArray(s.chunks.file, files)));
  await db.delete(s.symbols).where(and(eq(s.symbols.repo, repo), inArray(s.symbols.file, files)));
}

export class PgLearningStore implements LearningStore {
  constructor(private readonly db: Db) {}
  async addLearning(l: NewLearning) {
    const [row] = await this.db.insert(s.learnings).values(l).returning();
    return row as LearningRecord;
  }
  async listLearnings(repo: string) {
    return (await this.db
      .select()
      .from(s.learnings)
      .where(and(eq(s.learnings.repo, repo), eq(s.learnings.active, true)))
      .orderBy(asc(s.learnings.id))) as LearningRecord[];
  }
  async deactivateLearning(repo: string, id: number) {
    const rows = await this.db
      .update(s.learnings)
      .set({ active: false })
      .where(and(eq(s.learnings.repo, repo), eq(s.learnings.id, id)))
      .returning({ id: s.learnings.id });
    return rows.length > 0;
  }
}

export function createPgStores(db: Db): Stores {
  return {
    reviews: new PgReviewStore(db),
    index: new PgCodeIndexStore(db),
    learnings: new PgLearningStore(db),
  };
}

/** Cheap connectivity check used at startup to decide between Postgres and in-memory stores. */
export async function pingDb(db: Db): Promise<void> {
  await db.execute(sql`select 1`);
}
