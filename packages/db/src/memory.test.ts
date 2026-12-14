import { describe, expect, it } from "vitest";
import { MemoryCodeIndexStore, MemoryReviewStore } from "./memory";

describe("review state machine", () => {
  it("allows the happy path and rejects illegal jumps", async () => {
    const store = new MemoryReviewStore();
    const r = await store.createReview({
      jobId: "a/b#1@s",
      installationId: 1,
      repo: "a/b",
      prNumber: 1,
      headSha: "s",
    });
    for (const st of ["fetching", "indexing", "reviewing", "judging", "posting", "done"] as const) {
      await store.transition(r.id, st);
    }
    await expect(store.transition(r.id, "reviewing")).rejects.toThrow(/illegal/);
  });

  it("createReview is idempotent on job id", async () => {
    const store = new MemoryReviewStore();
    const a = await store.createReview({
      jobId: "x",
      installationId: 1,
      repo: "a/b",
      prNumber: 1,
      headSha: "s",
    });
    const b = await store.createReview({
      jobId: "x",
      installationId: 1,
      repo: "a/b",
      prNumber: 1,
      headSha: "s",
    });
    expect(a.id).toBe(b.id);
    expect(store.reviews).toHaveLength(1);
  });
});

describe("memory code index", () => {
  it("answers enclosing-symbol, callers and text search", async () => {
    const idx = new MemoryCodeIndexStore();
    await idx.replaceFile("r", {
      file: "src/user.ts",
      hash: "h1",
      symbols: [
        {
          name: "UserService",
          kind: "class",
          parent: null,
          startLine: 1,
          endLine: 20,
          signature: "class UserService",
        },
        {
          name: "getUserById",
          kind: "method",
          parent: "UserService",
          startLine: 3,
          endLine: 8,
          signature: "getUserById(id)",
        },
      ],
      edges: [{ kind: "CALLS", srcSymbolIndex: 1, line: 5, dstName: "findOne" }],
      chunks: [
        {
          symbolName: "getUserById",
          startLine: 3,
          endLine: 8,
          content: "getUserById(id) { return db.findOne(id) }",
          searchText: "getUserById user by id find one",
          embedding: null,
        },
      ],
    });
    expect((await idx.enclosingSymbol("r", "src/user.ts", 5))?.name).toBe("getUserById");
    const callers = await idx.callers("r", "findOne", 10);
    expect(callers[0]?.caller?.name).toBe("getUserById");
    const hits = await idx.textSearch("r", "user", 5);
    expect(hits[0]?.symbolName).toBe("getUserById");
  });
});
