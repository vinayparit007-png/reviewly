import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { MemoryCodeIndexStore } from "@reviewly/db";
import { HashEmbedder } from "@reviewly/shared";
import { chunkFile } from "./chunk";
import { extractSymbols } from "./extract";
import { indexRepository } from "./index-repo";
import { LayeredIndex } from "./layered";
import { hybridSearch, reciprocalRankFusion } from "./search";

const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "repos", "sample");
const read = (p: string) => readFile(path.join(FIXTURE, p), "utf8");

describe("extractSymbols (TypeScript)", () => {
  it("finds classes, methods, arrow functions, interfaces and functions with line ranges", async () => {
    const { symbols } = await extractSymbols("src/users.ts", await read("src/users.ts"));
    const byName = Object.fromEntries(symbols.map((s) => [s.name, s]));
    expect(byName.User).toMatchObject({ kind: "interface" });
    expect(byName.UserService).toMatchObject({ kind: "class", startLine: 8, endLine: 18 });
    expect(byName.getUserById).toMatchObject({
      kind: "method",
      parent: "UserService",
      startLine: 9,
      endLine: 12,
    });
    expect(byName.normalizeUser).toMatchObject({ kind: "function", startLine: 20 });
    expect(byName.audit).toMatchObject({ kind: "function" });
    expect(byName.getUserById!.signature).toContain("async getUserById(id: string)");
  });

  it("extracts CALLS, IMPORTS, EXTENDS and DEFINED_IN edges", async () => {
    const { symbols, edges } = await extractSymbols("src/users.ts", await read("src/users.ts"));
    const idx = (n: string) => symbols.findIndex((s) => s.name === n);
    expect(edges).toContainEqual(expect.objectContaining({ kind: "IMPORTS", dstName: "./db" }));
    expect(edges).toContainEqual(
      expect.objectContaining({
        kind: "EXTENDS",
        srcSymbolIndex: idx("UserService"),
        dstName: "BaseService",
      }),
    );
    expect(edges).toContainEqual(
      expect.objectContaining({
        kind: "DEFINED_IN",
        srcSymbolIndex: idx("getUserById"),
        dstName: "UserService",
      }),
    );
    expect(edges).toContainEqual(
      expect.objectContaining({ kind: "CALLS", srcSymbolIndex: idx("getUserById"), dstName: "findOne" }),
    );
    expect(edges).toContainEqual(
      expect.objectContaining({
        kind: "CALLS",
        srcSymbolIndex: idx("getUserById"),
        dstName: "normalizeUser",
      }),
    );
    expect(edges).toContainEqual(
      expect.objectContaining({ kind: "CALLS", srcSymbolIndex: idx("deleteUser"), dstName: "audit" }),
    );
  });
});

describe("extractSymbols (Python)", () => {
  it("finds classes, methods, decorated functions, calls and imports", async () => {
    const { symbols, edges } = await extractSymbols("py/billing.py", await read("py/billing.py"));
    const byName = Object.fromEntries(symbols.map((s) => [s.name, s]));
    expect(byName.Invoice).toMatchObject({ kind: "class" });
    expect(byName.total).toMatchObject({ kind: "method", parent: "Invoice" });
    expect(byName.price_of).toMatchObject({ kind: "function", startLine: 10 }); // includes @cached
    expect(edges).toContainEqual(expect.objectContaining({ kind: "CALLS", dstName: "price_of" }));
    expect(edges).toContainEqual(expect.objectContaining({ kind: "IMPORTS", dstName: "decimal" }));
    expect(edges).toContainEqual(expect.objectContaining({ kind: "EXTENDS", dstName: "BaseModel" }));
  });
});

describe("chunkFile", () => {
  it("chunks by symbol and covers leftover top-level code", async () => {
    const src = await read("src/users.ts");
    const { symbols } = await extractSymbols("src/users.ts", src);
    const chunks = chunkFile("src/users.ts", src, symbols);
    const names = chunks.map((c) => c.symbolName);
    expect(names).toContain("UserService.getUserById");
    expect(names).toContain("normalizeUser");
    expect(names).not.toContain("UserService"); // covered by its methods
    expect(names).toContain(null); // the import line
    expect(chunks.find((c) => c.symbolName === "UserService.getUserById")!.content).toMatch(
      /^\/\/ src\/users\.ts — UserService\.getUserById/,
    );
  });
});

describe("reciprocalRankFusion", () => {
  it("rewards items that rank well in both lists", () => {
    const fused = reciprocalRankFusion(
      [
        ["a", "b", "c"],
        ["d", "b", "e"],
      ],
      (x) => x,
    );
    expect(fused[0]!.item).toBe("b"); // 2nd in both lists beats 1st in only one
    expect(fused.at(-1)!.item).toBe("e");
  });
});

describe("indexRepository + search", () => {
  it("indexes a repo, is incremental, answers graph and hybrid queries", async () => {
    const store = new MemoryCodeIndexStore();
    const embedder = new HashEmbedder(256);
    const first = await indexRepository({
      repo: "acme/sample",
      dir: FIXTURE,
      sha: "s1",
      store,
      embedder,
      only: undefined,
    });
    expect(first.indexed).toBe(4);
    const second = await indexRepository({ repo: "acme/sample", dir: FIXTURE, sha: "s1", store, embedder });
    expect(second.indexed).toBe(0);
    expect(second.unchanged).toBe(4);

    const callers = await store.callers("acme/sample", "getUserById", 10);
    expect(callers.map((c) => c.caller?.name)).toContain("handleGetUser");
    expect((await store.enclosingSymbol("acme/sample", "src/users.ts", 10))?.name).toBe("getUserById");

    const hits = await hybridSearch(store, embedder, "acme/sample", "normalize user email lowercase", 3);
    expect(hits[0]!.symbolName).toBe("normalizeUser");
    expect(hits[0]!.via).toContain("text");
  });

  it("LayeredIndex prefers the PR overlay for changed files", async () => {
    const base = new MemoryCodeIndexStore();
    const overlay = new MemoryCodeIndexStore();
    await indexRepository({ repo: "r", dir: FIXTURE, sha: "s", store: base, embedder: null });
    await overlay.replaceFile("r", {
      file: "src/users.ts",
      hash: "x",
      symbols: [
        {
          name: "getUserById",
          kind: "method",
          parent: "UserService",
          startLine: 30,
          endLine: 40,
          signature: "getUserById(id, opts)",
        },
      ],
      edges: [],
      chunks: [],
    });
    const layered = new LayeredIndex(base, overlay, new Set(["src/users.ts"]));
    const defs = await layered.findSymbolsByName("r", "getUserById");
    expect(defs).toHaveLength(1);
    expect(defs[0]!.signature).toBe("getUserById(id, opts)");
    // callers in unchanged files still come from the base index
    expect((await layered.callers("r", "getUserById", 5))[0]?.caller?.name).toBe("handleGetUser");
  });
});
