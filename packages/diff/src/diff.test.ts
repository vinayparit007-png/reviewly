import { describe, expect, it } from "vitest";
import { DEFAULT_REPO_CONFIG, parseRepoConfig } from "@reviewly/config";
import { classifyFile, filterAndRankFiles } from "./filter";
import { buildLineMap, nearestCommentableLine, validateCommentTarget } from "./linemap";
import { fileDiffFromGitHub, parseHunks, parseUnifiedDiff } from "./parse";
import { renderFileForLlm } from "./render";

const MULTI = `diff --git a/src/math.ts b/src/math.ts
index 111..222 100644
--- a/src/math.ts
+++ b/src/math.ts
@@ -1,4 +1,5 @@ export function add
 export function add(a: number, b: number) {
-  return a + b;
+  // guard against NaN
+  return (a || 0) + (b || 0);
 }

@@ -20,3 +21,3 @@ export function div
 export function div(a: number, b: number) {
-  return a / b;
+  return b === 0 ? 0 : a / b;
 }
diff --git a/src/new.ts b/src/new.ts
new file mode 100644
index 0000000..333
--- /dev/null
+++ b/src/new.ts
@@ -0,0 +1,2 @@
+export const x = 1;
+export const y = 2;
\\ No newline at end of file
diff --git a/src/old.ts b/src/old.ts
deleted file mode 100644
index 444..0000000
--- a/src/old.ts
+++ /dev/null
@@ -1,2 +0,0 @@
-export const gone = true;
-export const alsoGone = 1;
diff --git a/lib/a.ts b/lib/b.ts
similarity index 90%
rename from lib/a.ts
rename to lib/b.ts
index 555..666 100644
--- a/lib/a.ts
+++ b/lib/b.ts
@@ -3,3 +3,3 @@
 const k = 1;
-const v = 2;
+const v = 3;
 export { k, v };
diff --git a/img/logo.png b/img/logo.png
index 777..888 100644
Binary files a/img/logo.png and b/img/logo.png differ
`;

describe("parseUnifiedDiff", () => {
  const files = parseUnifiedDiff(MULTI);

  it("finds every file with the right status", () => {
    expect(files.map((f) => [f.path, f.status])).toEqual([
      ["src/math.ts", "modified"],
      ["src/new.ts", "added"],
      ["src/old.ts", "removed"],
      ["lib/b.ts", "renamed"],
      ["img/logo.png", "modified"],
    ]);
    expect(files[3]!.oldPath).toBe("lib/a.ts");
    expect(files[4]!.binary).toBe(true);
  });

  it("parses multiple hunks with correct line numbers", () => {
    const math = files[0]!;
    expect(math.hunks).toHaveLength(2);
    const [h1, h2] = math.hunks;
    expect(h1!.section).toBe("export function add");
    const added = h1!.lines.filter((l) => l.type === "add").map((l) => l.newLine);
    expect(added).toEqual([2, 3]);
    const deleted = h1!.lines.filter((l) => l.type === "del").map((l) => l.oldLine);
    expect(deleted).toEqual([2]);
    // second hunk starts at new line 21
    expect(h2!.lines.find((l) => l.type === "add")!.newLine).toBe(22);
    expect(math.additions).toBe(3);
    expect(math.deletions).toBe(2);
  });

  it("handles an empty context line inside a hunk", () => {
    const h1 = files[0]!.hunks[0]!;
    const last = h1.lines[h1.lines.length - 1]!;
    expect(last).toMatchObject({ type: "context", content: "", newLine: 5, oldLine: 4 });
  });

  it('marks "\\ No newline at end of file" on the previous line without counting it', () => {
    const nf = files[1]!;
    expect(nf.hunks[0]!.lines).toHaveLength(2);
    expect(nf.hunks[0]!.lines[1]).toMatchObject({ newLine: 2, noNewlineAtEof: true });
  });

  it("handles removed files (only old lines)", () => {
    const removed = files[2]!;
    expect(removed.hunks[0]!.lines.every((l) => l.type === "del" && l.newLine === null)).toBe(true);
  });
});

describe("parseHunks", () => {
  it("defaults a missing count to 1", () => {
    const h = parseHunks("@@ -5 +5 @@\n-a\n+b")[0]!;
    expect(h).toMatchObject({ oldStart: 5, oldLines: 1, newStart: 5, newLines: 1 });
    expect(h.lines).toHaveLength(2);
  });

  it("strips CRLF line endings", () => {
    const h = parseHunks("@@ -1,1 +1,1 @@\r\n-a\r\n+b\r\n")[0]!;
    expect(h.lines[1]!.content).toBe("b");
  });

  it("ignores trailing text after a hunk is complete", () => {
    const h = parseHunks("@@ -1,1 +1,1 @@\n-a\n+b\n\n")[0]!;
    expect(h.lines).toHaveLength(2);
  });
});

describe("line map", () => {
  const map = buildLineMap(parseUnifiedDiff(MULTI));

  it("accepts added and context lines on RIGHT", () => {
    expect(validateCommentTarget(map, { path: "src/math.ts", line: 2, side: "RIGHT" }).ok).toBe(true);
    expect(validateCommentTarget(map, { path: "src/math.ts", line: 1, side: "RIGHT" }).ok).toBe(true); // context
  });

  it("rejects lines outside any hunk", () => {
    const r = validateCommentTarget(map, { path: "src/math.ts", line: 12, side: "RIGHT" });
    expect(r.ok).toBe(false);
  });

  it("accepts deleted lines only on LEFT", () => {
    expect(validateCommentTarget(map, { path: "src/old.ts", line: 1, side: "LEFT" }).ok).toBe(true);
    expect(validateCommentTarget(map, { path: "src/old.ts", line: 1, side: "RIGHT" }).ok).toBe(false);
  });

  it("rejects files not in the diff", () => {
    expect(validateCommentTarget(map, { path: "nope.ts", line: 1, side: "RIGHT" }).ok).toBe(false);
  });

  it("validates multi-line ranges stay inside one hunk", () => {
    expect(validateCommentTarget(map, { path: "src/math.ts", line: 3, startLine: 1, side: "RIGHT" }).ok).toBe(
      true,
    );
    expect(
      validateCommentTarget(map, { path: "src/math.ts", line: 22, startLine: 3, side: "RIGHT" }).ok,
    ).toBe(false);
    expect(validateCommentTarget(map, { path: "src/math.ts", line: 2, startLine: 3, side: "RIGHT" }).ok).toBe(
      false,
    );
  });

  it("uses the new path for renamed files", () => {
    expect(validateCommentTarget(map, { path: "lib/b.ts", line: 4, side: "RIGHT" }).ok).toBe(true);
    expect(validateCommentTarget(map, { path: "lib/a.ts", line: 4, side: "RIGHT" }).ok).toBe(false);
  });

  it("finds the nearest added line for off-by-one findings", () => {
    expect(nearestCommentableLine(map, "src/math.ts", 4)).toBe(3);
    expect(nearestCommentableLine(map, "src/math.ts", 15)).toBeNull();
  });
});

describe("rendering", () => {
  it("prints explicit new/old line numbers", () => {
    const out = renderFileForLlm(parseUnifiedDiff(MULTI)[0]!);
    expect(out).toContain("File: src/math.ts (modified)");
    expect(out).toMatch(/^\s+3\s+\+ {3}return \(a \|\| 0\)/m);
    expect(out).toMatch(/^\s+2 - {3}return a \+ b;/m);
  });
});

describe("filtering and ranking", () => {
  it("drops lockfiles, generated, vendored, binary, removed and ignored files", () => {
    const mk = (path: string, extra = {}) =>
      fileDiffFromGitHub({
        filename: path,
        status: "modified",
        additions: 1,
        deletions: 0,
        patch: "@@ -1 +1 @@\n+x",
        ...extra,
      });
    const files = [
      mk("pnpm-lock.yaml"),
      mk("dist/app.min.js"),
      mk("vendor/lib.js"),
      mk("logo.png"),
      mk("src/app.ts"),
      mk("src/app.test.ts"),
      mk("README.md"),
      mk("legacy/x.ts"),
      mk("src/gone.ts", { status: "removed" }),
    ];
    const { config } = parseRepoConfig("ignore_paths: ['legacy/**']");
    const { kept, skipped } = filterAndRankFiles(files, config);
    expect(kept.map((f) => f.path)).toEqual(["src/app.ts", "src/app.test.ts", "README.md"]);
    expect(Object.fromEntries(skipped.map((s) => [s.path, s.reason]))).toMatchObject({
      "pnpm-lock.yaml": "lockfile",
      "dist/app.min.js": "generated",
      "vendor/lib.js": "vendored",
      "logo.png": "binary",
      "legacy/x.ts": "ignored_by_config",
      "src/gone.ts": "removed",
    });
  });

  it("caps the number of files", () => {
    const files = ["a.ts", "b.ts", "c.ts"].map((p) =>
      fileDiffFromGitHub({
        filename: p,
        status: "modified",
        additions: 1,
        deletions: 0,
        patch: "@@ -1 +1 @@\n+x",
      }),
    );
    const { kept, skipped } = filterAndRankFiles(files, DEFAULT_REPO_CONFIG, { maxFiles: 2 });
    expect(kept).toHaveLength(2);
    expect(skipped[0]!.reason).toBe("over_file_limit");
  });

  it("classifies files", () => {
    expect(classifyFile("src/a.ts")).toBe("source");
    expect(classifyFile("tests/test_a.py")).toBe("test");
    expect(classifyFile("docs/a.md")).toBe("docs");
    expect(classifyFile("tsconfig.json")).toBe("config");
  });
});
