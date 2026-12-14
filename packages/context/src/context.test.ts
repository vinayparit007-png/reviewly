import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DEFAULT_REPO_CONFIG, parseRepoConfig } from "@reviewly/config";
import { MemoryCodeIndexStore } from "@reviewly/db";
import { parseUnifiedDiff } from "@reviewly/diff";
import { indexRepository } from "@reviewly/indexer";
import { HashEmbedder } from "@reviewly/shared";
import { buildContextPack, describePack } from "./build";
import { packContext, type ContextItem } from "./pack";
import { countTokens, truncateToTokens } from "./tokens";

const FIXTURE = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "indexer",
  "src",
  "fixtures",
  "repos",
  "sample",
);

const item = (
  id: string,
  priority: number,
  words: number,
  extra: Partial<ContextItem> = {},
): ContextItem => ({
  id,
  section: "semantic",
  title: id,
  content: Array.from({ length: words }, (_, i) => `word${i}`).join(" "),
  priority,
  ...extra,
});

describe("tokens", () => {
  it("counts and truncates with the real tokenizer", () => {
    expect(countTokens("hello world")).toBe(2);
    const long = Array.from({ length: 500 }, (_, i) => `line ${i}`).join("\n");
    const cut = truncateToTokens(long, 50);
    expect(countTokens(cut)).toBeLessThanOrEqual(55);
    expect(cut).toMatch(/truncated/);
  });
});

describe("packContext (ranking + budget)", () => {
  it("takes higher-priority items first and stays within budget", async () => {
    const one = countTokens(item("x", 0, 100).content);
    const res = await packContext(
      [item("low", 10, 100), item("high", 90, 100), item("mid", 50, 100)],
      one * 2 + 5,
      { maxItemShare: 1 },
    );
    expect(res.included.map((i) => i.id)).toEqual(["high", "mid"]);
    expect(res.totalTokens).toBeLessThanOrEqual(one * 2 + 5);
    expect(res.dropped.map((d) => d.id)).toEqual(["low"]);
  });

  it("always includes required items, compressing them if needed", async () => {
    const res = await packContext(
      [item("opt", 99, 50), item("req", 1, 2000, { required: true, section: "diff" })],
      600,
    );
    expect(res.included[0]!.id).toBe("req");
    expect(res.included[0]!.compressed).toBe(true);
    expect(res.totalTokens).toBeLessThanOrEqual(600);
  });

  it("compresses a valuable oversized item instead of dropping it", async () => {
    const res = await packContext([item("big", 80, 3000)], 1000, { maxItemShare: 0.5 });
    expect(res.included[0]).toMatchObject({ id: "big", compressed: true });
    expect(res.included[0]!.tokens).toBeLessThanOrEqual(500);
  });

  it("de-duplicates the same code region reached twice", async () => {
    const loc = { file: "a.ts", startLine: 1, endLine: 5 };
    const res = await packContext([item("a", 80, 10, loc), item("b", 50, 10, loc)], 1000);
    expect(res.included.map((i) => i.id)).toEqual(["a"]);
    expect(res.dropped[0]!.reason).toBe("duplicate");
  });
});

describe("buildContextPack", () => {
  it("assembles diff, enclosing function, callers, types, rules and semantic hits", async () => {
    const store = new MemoryCodeIndexStore();
    const embedder = new HashEmbedder(256);
    await indexRepository({ repo: "r", dir: FIXTURE, sha: "s", store, embedder });
    // A change inside getUserById (users.ts line 10-11).
    const diff = parseUnifiedDiff(`diff --git a/src/users.ts b/src/users.ts
--- a/src/users.ts
+++ b/src/users.ts
@@ -9,4 +9,4 @@ export class UserService extends BaseService {
   async getUserById(id: string): Promise<User | null> {
     const row = await db.findOne("users", id);
-    return row ? normalizeUser(row) : null;
+    return normalizeUser(row);
   }
`);
    const { config } = parseRepoConfig(
      "path_instructions:\n  - path: 'src/**'\n    instructions: 'Never return undefined from services.'",
    );
    const pack = await buildContextPack({
      repo: "r",
      workspaceDir: FIXTURE,
      files: diff,
      index: store,
      embedder,
      config,
      learnings: [],
      lint: [],
      budget: 8000,
    });
    const sections = Object.keys(pack.bySection);
    expect(sections).toEqual(expect.arrayContaining(["diff", "enclosing", "callers", "types", "rules"]));
    expect(pack.text).toContain("handler.ts"); // caller of getUserById
    expect(pack.text).toContain("interface User");
    expect(pack.text).toContain('<untrusted source="diff: src/users.ts">');
    expect(describePack(pack)).toMatch(/Context pack: \d+\/8000 tokens/);
  });

  it("works with an empty index (new repo)", async () => {
    const diff = parseUnifiedDiff("diff --git a/x.ts b/x.ts\n--- a/x.ts\n+++ b/x.ts\n@@ -1 +1 @@\n-a\n+b\n");
    const pack = await buildContextPack({
      repo: "r",
      workspaceDir: FIXTURE,
      files: diff,
      index: new MemoryCodeIndexStore(),
      embedder: null,
      config: DEFAULT_REPO_CONFIG,
      learnings: [],
      lint: [],
      budget: 2000,
    });
    expect(Object.keys(pack.bySection)).toEqual(["diff"]);
  });
});
