/**
 * pnpm eval [--mock] [--case <substring>] [--prompt review=v2 ...] [--concurrency 4]
 *
 * Runs the REAL pipeline (runReview) on every dataset case, fully offline except for
 * the model: GitHub is a FakeGitHub, storage is in-memory, the "PR" is a git diff of
 * two folders. With OPENAI_API_KEY set it uses the real models; otherwise (or with
 * --mock) it uses the rule-based stand-in, which measures the plumbing, not quality.
 *
 * Results are saved to evals/results/ tagged with the prompt versions, so a prompt
 * change can be compared with `pnpm eval:compare`.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { createMemoryStores } from "@reviewly/db";
import { FakeGitHub } from "@reviewly/github";
import { workspaceFromDirectory } from "@reviewly/indexer";
import {
  createHeuristicTransport,
  LlmService,
  OpenAITransport,
  prFilesFromSnapshots,
  promptVersionsLabel,
  resolvePromptVersions,
  runReview,
  type PromptVersions,
} from "@reviewly/review";
import { createLogger, getConfig, parsePricing } from "@reviewly/shared";
import {
  formatTotals,
  loadCases,
  materialize,
  scoreCase,
  totals,
  type CaseResult,
  type EvalCase,
  type EvalRun,
} from "./lib";

const here = path.dirname(fileURLToPath(import.meta.url));
const { values } = parseArgs({
  options: {
    mock: { type: "boolean", default: false },
    case: { type: "string" },
    prompt: { type: "string", multiple: true, default: [] },
    concurrency: { type: "string", default: "4" },
    quiet: { type: "boolean", default: false },
  },
});

const base = getConfig();
const mode: EvalRun["mode"] = base.OPENAI_API_KEY && !values.mock ? "openai" : "mock";
// Evals must not be skipped by a budget or blocked by Docker; everything else comes from .env.
const config = { ...base, SANDBOX_ENABLED: false, INSTALLATION_DAILY_BUDGET_USD: 1e9 };
const promptOverrides = Object.fromEntries(
  values.prompt!.map((p) => p.split("=")),
) as Partial<PromptVersions>;
const versions = resolvePromptVersions(promptOverrides);
const logger = createLogger("eval", process.env.LOG_LEVEL ?? "error");

async function runCase(c: EvalCase): Promise<CaseResult> {
  const dir = await mkdtemp(path.join(tmpdir(), "reviewly-eval-"));
  const started = performance.now();
  const stores = createMemoryStores();
  try {
    await materialize(c, dir);
    const gh = new FakeGitHub({
      title: c.title,
      body: c.description,
      headSha: "head000",
      baseSha: "base000",
      number: 1,
    });
    gh.files = await prFilesFromSnapshots(dir);
    if (c.files[".reviewly.yaml"])
      gh.contents.set(
        `${gh.pull.baseRef}:.reviewly.yaml`,
        (c.files[".reviewly.yaml"].same ?? c.files[".reviewly.yaml"].base)!,
      );

    const transport =
      mode === "openai"
        ? new OpenAITransport(config.OPENAI_API_KEY!, config.OPENAI_BASE_URL)
        : createHeuristicTransport(config.EMBEDDING_DIMENSIONS);
    const llm = new LlmService({
      transport,
      pricing: parsePricing(config.MODEL_PRICING_JSON),
      timeoutMs: config.LLM_TIMEOUT_MS,
      embeddingModel: mode === "openai" ? config.MODEL_EMBEDDING : "hash-embedder",
      embeddingDimensions: config.EMBEDDING_DIMENSIONS,
      reasoningEffort: config.REASONING_EFFORT,
      recorder: (r) => stores.reviews.recordLlmCall(r),
      logger,
    });
    const out = await runReview(
      {
        config,
        gh,
        stores,
        llm,
        logger,
        isStale: async () => false,
        openWorkspace: async () => workspaceFromDirectory(path.join(dir, "head"), "head000"),
        promptVersions: versions,
        jobId: `eval-${c.id}`,
        llmAvailable: true,
      },
      {
        installationId: 1,
        owner: "eval",
        repo: c.id,
        number: 1,
        headSha: "head000",
        baseSha: "base000",
        trigger: "opened",
        mode: "full",
        summaryOnly: false,
      },
    );
    return {
      id: c.id,
      tags: c.tags,
      state: out.state,
      posted: out.posted,
      costUsd: stores.reviews.llmCalls.reduce((a, r) => a + r.costUsd, 0),
      latencyMs: performance.now() - started,
      llmCalls: stores.reviews.llmCalls.length,
      dropped: out.dropped,
      score: scoreCase(c.expected, out.postedFindings),
    };
  } catch (err) {
    return {
      id: c.id,
      tags: c.tags,
      state: "error",
      posted: 0,
      costUsd: stores.reviews.llmCalls.reduce((a, r) => a + r.costUsd, 0),
      latencyMs: performance.now() - started,
      llmCalls: stores.reviews.llmCalls.length,
      dropped: {},
      score: scoreCase(c.expected, []),
      error: (err as Error).message,
    };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/** Small worker pool: real model calls are slow, but we don't want to trip rate limits either. */
async function pool<T, R>(items: T[], n: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]!);
      }
    }),
  );
  return out;
}

const cases = await loadCases(path.join(here, "dataset"), values.case);
if (!cases.length) {
  console.error("no cases matched");
  process.exit(1);
}
console.log(
  `Running ${cases.length} case(s) in ${mode.toUpperCase()} mode — prompts ${promptVersionsLabel(versions)}`,
);
if (mode === "mock")
  console.log(
    "(mock = rule-based stand-in for the model: these numbers test the pipeline, not model quality)\n",
  );

const results = await pool(cases, Number(values.concurrency), async (c) => {
  const r = await runCase(c);
  if (!values.quiet) {
    const mark = r.error ? "ERR " : r.score.fn === 0 && r.score.fp === 0 ? "ok  " : "diff";
    console.log(
      `${mark} ${c.id.padEnd(32)} tp=${r.score.tp} fp=${r.score.fp} fn=${r.score.fn}  ${(r.latencyMs / 1000).toFixed(1)}s  $${r.costUsd.toFixed(4)}${r.error ? `  ${r.error}` : ""}`,
    );
    for (const m of r.score.missed) console.log(`       missed: ${m}`);
    for (const f of r.score.falsePositives) console.log(`       extra:  ${f}`);
  }
  return r;
});

const run: EvalRun = {
  createdAt: new Date().toISOString(),
  mode,
  models: { cheap: config.MODEL_CHEAP, strong: config.MODEL_STRONG, judge: config.MODEL_JUDGE },
  promptVersions: promptVersionsLabel(versions),
  cases: results,
  totals: totals(results),
};
console.log(`\n${formatTotals(run.totals)}`);
if (mode === "mock")
  console.log("(mock cost = what these prompt sizes would cost at configured prices; mock outputs are tiny)");

const resultsDir = path.join(here, "results");
await mkdir(resultsDir, { recursive: true });
const reviewVersion = versions.review;
const file = path.join(
  resultsDir,
  `${run.createdAt.replace(/[:.]/g, "-")}_${mode}_review-${reviewVersion}${values.case ? "_partial" : ""}.json`,
);
await writeFile(file, JSON.stringify(run, null, 2));
console.log(`\nSaved ${path.relative(process.cwd(), file)}`);
