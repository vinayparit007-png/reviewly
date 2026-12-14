import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import type { Finding } from "@reviewly/review";

/**
 * A case is ONE yaml file: the files before/after the PR plus the findings a good
 * reviewer must produce. Keeping the whole case in one readable file makes it easy
 * to add cases from real incidents ("we shipped this bug — add it to the evals").
 */
export const caseSchema = z.object({
  title: z.string(),
  description: z.string().default(""),
  tags: z.array(z.string()).default([]),
  files: z.record(
    z.string(),
    z.object({ base: z.string().optional(), head: z.string().optional(), same: z.string().optional() }),
  ),
  expected: z
    .array(
      z.object({
        path: z.string(),
        line: z.number().int(),
        category: z.string().optional(),
        note: z.string().optional(),
      }),
    )
    .default([]),
});
export type EvalCase = z.infer<typeof caseSchema> & { id: string };

export async function loadCases(dir: string, filter?: string): Promise<EvalCase[]> {
  const names = (await readdir(dir)).filter((n) => n.endsWith(".yaml")).sort();
  const cases: EvalCase[] = [];
  for (const n of names) {
    const id = n.replace(/\.yaml$/, "");
    if (filter && !id.includes(filter)) continue;
    cases.push({ ...caseSchema.parse(parseYaml(await readFile(path.join(dir, n), "utf8"))), id });
  }
  return cases;
}

/** Write the case out as base/ and head/ folders so a real `git diff` can produce the PR. */
export async function materialize(c: EvalCase, dir: string): Promise<void> {
  for (const [file, v] of Object.entries(c.files)) {
    const base = v.same ?? v.base;
    const head = v.same ?? v.head;
    for (const [side, content] of [
      ["base", base],
      ["head", head],
    ] as const) {
      if (content === undefined) continue;
      const p = path.join(dir, side, file);
      await mkdir(path.dirname(p), { recursive: true });
      await writeFile(p, content);
    }
  }
  // git diff --no-index needs both folders to exist even if one side is empty.
  await mkdir(path.join(dir, "base"), { recursive: true });
  await mkdir(path.join(dir, "head"), { recursive: true });
}

export const LINE_TOLERANCE = 3;

export interface CaseScore {
  tp: number;
  fp: number;
  fn: number;
  matched: Array<{ expected: string; got: string }>;
  falsePositives: string[];
  missed: string[];
}

/**
 * One-to-one matching: a posted finding counts as correct if it is on the expected
 * file within ±3 lines. Category is reported but not required — a correct comment
 * labelled "bug" instead of "security" is still a correct comment.
 */
export function scoreCase(expected: EvalCase["expected"], got: Finding[]): CaseScore {
  const used = new Set<number>();
  const matched: CaseScore["matched"] = [];
  const missed: string[] = [];
  for (const e of expected) {
    const i = got.findIndex(
      (g, j) => !used.has(j) && g.path === e.path && Math.abs(g.line - e.line) <= LINE_TOLERANCE,
    );
    if (i >= 0) {
      used.add(i);
      matched.push({
        expected: `${e.path}:${e.line}`,
        got: `${got[i]!.path}:${got[i]!.line} ${got[i]!.title}`,
      });
    } else missed.push(`${e.path}:${e.line} ${e.note ?? ""}`.trim());
  }
  const falsePositives = got
    .filter((_, j) => !used.has(j))
    .map((g) => `${g.path}:${g.line} [${g.severity}] ${g.title}`);
  return {
    tp: matched.length,
    fp: falsePositives.length,
    fn: missed.length,
    matched,
    falsePositives,
    missed,
  };
}

export interface CaseResult {
  id: string;
  tags: string[];
  state: string;
  posted: number;
  costUsd: number;
  latencyMs: number;
  llmCalls: number;
  dropped: Record<string, number>;
  score: CaseScore;
  error?: string;
}

export interface EvalRun {
  createdAt: string;
  mode: "openai" | "mock";
  models: { cheap: string; strong: string; judge: string };
  promptVersions: string;
  cases: CaseResult[];
  totals: Totals;
}

export interface Totals {
  cases: number;
  precision: number;
  recall: number;
  f1: number;
  commentsPerPr: number;
  cleanPrsWithComments: number;
  costUsd: number;
  costPerPrUsd: number;
  latencyP50Ms: number;
  latencyP95Ms: number;
  errors: number;
}

const pct = (xs: number[], q: number) => {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(q * s.length))]!;
};

export function totals(results: CaseResult[]): Totals {
  const tp = results.reduce((a, r) => a + r.score.tp, 0);
  const fp = results.reduce((a, r) => a + r.score.fp, 0);
  const fn = results.reduce((a, r) => a + r.score.fn, 0);
  const precision = tp + fp ? tp / (tp + fp) : 1;
  const recall = tp + fn ? tp / (tp + fn) : 1;
  const cost = results.reduce((a, r) => a + r.costUsd, 0);
  return {
    cases: results.length,
    precision,
    recall,
    f1: precision + recall ? (2 * precision * recall) / (precision + recall) : 0,
    commentsPerPr: results.reduce((a, r) => a + r.posted, 0) / Math.max(1, results.length),
    cleanPrsWithComments: results.filter((r) => r.tags.includes("clean") && r.posted > 0).length,
    costUsd: cost,
    costPerPrUsd: cost / Math.max(1, results.length),
    latencyP50Ms: pct(
      results.map((r) => r.latencyMs),
      0.5,
    ),
    latencyP95Ms: pct(
      results.map((r) => r.latencyMs),
      0.95,
    ),
    errors: results.filter((r) => r.error).length,
  };
}

export function formatTotals(t: Totals): string {
  return [
    `cases            ${t.cases}${t.errors ? `  (${t.errors} errored)` : ""}`,
    `precision        ${(t.precision * 100).toFixed(1)}%   (posted comments that were real issues)`,
    `recall           ${(t.recall * 100).toFixed(1)}%   (planted issues that were found)`,
    `F1               ${(t.f1 * 100).toFixed(1)}%`,
    `comments / PR    ${t.commentsPerPr.toFixed(2)}`,
    `noisy clean PRs  ${t.cleanPrsWithComments}`,
    `cost             $${t.costUsd.toFixed(4)} total, $${t.costPerPrUsd.toFixed(4)} per PR`,
    `latency          p50 ${(t.latencyP50Ms / 1000).toFixed(1)}s, p95 ${(t.latencyP95Ms / 1000).toFixed(1)}s`,
  ].join("\n");
}
