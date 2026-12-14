import { describe, expect, it } from "vitest";
import { MemoryLearningStore, MemoryReviewStore } from "@reviewly/db";
import { HashEmbedder } from "@reviewly/shared";
import { applicableLearnings, learnFromReply, suppressingLearning } from "./index";

describe("learnings", () => {
  it("stores a rule from a reply to a bot comment and suppresses matching findings in scope", async () => {
    const reviews = new MemoryReviewStore();
    const learnings = new MemoryLearningStore();
    const embedder = new HashEmbedder(512);
    await reviews.savePostedComments([
      {
        reviewId: 1,
        repo: "a/b",
        prNumber: 1,
        githubCommentId: 100,
        path: "legacy/util.js",
        line: 4,
        side: "RIGHT",
        severity: "minor",
        category: "maintainability",
        title: "Use const instead of var",
        body: "`var` is function scoped.",
        fingerprint: "fp",
        embedding: null,
      },
    ]);
    const deps = {
      reviews,
      learnings,
      embedder,
      extract: async () => ({
        should_store: true,
        rule: "Using var is intentional in legacy code",
        path_glob: "legacy/**",
        category: "maintainability",
      }),
    };
    const res = await learnFromReply(deps, {
      repo: "a/b",
      inReplyToId: 100,
      commentId: 101,
      body: "this is intentional in legacy/",
      author: "dev",
    });
    expect(res.reason).toBe("stored");

    // duplicate delivery of the same reply → no second rule
    const again = await learnFromReply(deps, {
      repo: "a/b",
      inReplyToId: 100,
      commentId: 101,
      body: "this is intentional in legacy/",
      author: "dev",
    });
    expect(again.reason).toBe("duplicate feedback");

    const all = await learnings.listLearnings("a/b");
    expect(all).toHaveLength(1);
    const f = {
      path: "legacy/other.js",
      title: "Prefer const over var",
      body: "var hoists",
      category: "maintainability",
    };
    expect(suppressingLearning(f, null, all, 0.8)?.id).toBe(1);
    expect(suppressingLearning({ ...f, path: "src/app.js" }, null, all, 0.8)).toBeNull();
    expect(applicableLearnings(all, "src/app.js")).toHaveLength(0);
  });

  it("ignores replies to comments that aren't ours", async () => {
    const deps = {
      reviews: new MemoryReviewStore(),
      learnings: new MemoryLearningStore(),
      embedder: new HashEmbedder(64),
      extract: async () => null,
    };
    const res = await learnFromReply(deps, {
      repo: "a/b",
      inReplyToId: 5,
      commentId: 6,
      body: "x",
      author: "dev",
    });
    expect(res.reason).toMatch(/not a bot comment/);
  });
});
