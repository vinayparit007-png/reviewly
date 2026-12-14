/**
 * pnpm eval:compare [older.json newer.json]
 *
 * Compares two eval runs (default: the two most recent full runs) metric by metric and
 * case by case, so a prompt change can be judged on numbers instead of vibes.
 */
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { EvalRun, Totals } from "./lib";

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "results");
let [a, b] = process.argv.slice(2);
if (!a || !b) {
  const files = (await readdir(dir)).filter((f) => f.endsWith(".json") && !f.includes("_partial")).sort();
  if (files.length < 2) {
    console.error(
      "Need at least two full runs in evals/results (run `pnpm eval` twice, e.g. with --prompt review=v2).",
    );
    process.exit(1);
  }
  [a, b] = files.slice(-2).map((f) => path.join(dir, f));
}
const load = async (f: string) => JSON.parse(await readFile(path.resolve(f!), "utf8")) as EvalRun;
const [old, cur] = await Promise.all([load(a!), load(b!)]);

console.log(`A: ${path.basename(a!)}  [${old.mode}] ${old.promptVersions}`);
console.log(`B: ${path.basename(b!)}  [${cur.mode}] ${cur.promptVersions}\n`);

const rows: Array<[keyof Totals, string, (n: number) => string, "up" | "down"]> = [
  ["precision", "precision", (n) => `${(n * 100).toFixed(1)}%`, "up"],
  ["recall", "recall", (n) => `${(n * 100).toFixed(1)}%`, "up"],
  ["f1", "F1", (n) => `${(n * 100).toFixed(1)}%`, "up"],
  ["commentsPerPr", "comments/PR", (n) => n.toFixed(2), "down"],
  ["cleanPrsWithComments", "noisy clean PRs", (n) => String(n), "down"],
  ["costPerPrUsd", "cost/PR", (n) => `$${n.toFixed(4)}`, "down"],
  ["latencyP50Ms", "latency p50", (n) => `${(n / 1000).toFixed(1)}s`, "down"],
];
for (const [key, label, fmt, better] of rows) {
  const x = old.totals[key];
  const y = cur.totals[key];
  const verdict = fmt(x) === fmt(y) ? "" : y > x === (better === "up") ? "  better" : "  worse";
  console.log(`${label.padEnd(16)} ${fmt(x).padStart(9)} → ${fmt(y).padStart(9)}${verdict}`);
}

console.log("\nPer-case changes:");
let changes = 0;
for (const c of cur.cases) {
  const p = old.cases.find((o) => o.id === c.id);
  if (!p) continue;
  if (p.score.tp !== c.score.tp || p.score.fp !== c.score.fp) {
    changes++;
    console.log(`  ${c.id.padEnd(32)} tp ${p.score.tp}→${c.score.tp}  fp ${p.score.fp}→${c.score.fp}`);
  }
}
if (!changes) console.log("  (none)");
