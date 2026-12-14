import { describe, expect, it } from "vitest";
import type { Finding } from "@reviewly/review";
import { scoreCase, totals, type CaseResult } from "./lib";

const f = (path: string, line: number): Finding => ({
  path,
  line,
  start_line: null,
  side: "RIGHT",
  severity: "major",
  category: "bug",
  title: "t",
  body: "b",
  suggestion: null,
  evidence: [],
  confidence: 0.9,
});

describe("eval scoring", () => {
  it("matches one-to-one within ±3 lines on the same file", () => {
    const s = scoreCase(
      [
        { path: "a.ts", line: 10 },
        { path: "a.ts", line: 11 },
      ],
      [f("a.ts", 12), f("b.ts", 10), f("a.ts", 30)],
    );
    expect(s).toMatchObject({ tp: 1, fp: 2, fn: 1 });
  });

  it("computes precision/recall and counts noisy clean PRs", () => {
    const r = (id: string, tags: string[], tp: number, fp: number, fn: number): CaseResult => ({
      id,
      tags,
      state: "done",
      posted: tp + fp,
      costUsd: 0.01,
      latencyMs: 1000,
      llmCalls: 1,
      dropped: {},
      score: { tp, fp, fn, matched: [], falsePositives: [], missed: [] },
    });
    const t = totals([r("a", [], 2, 0, 1), r("b", ["clean"], 0, 1, 0)]);
    expect(t.precision).toBeCloseTo(2 / 3);
    expect(t.recall).toBeCloseTo(2 / 3);
    expect(t.cleanPrsWithComments).toBe(1);
  });
});
