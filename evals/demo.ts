/**
 * pnpm demo [case-id] [--mock]
 *
 * Runs ONE full review on an eval case and prints what would appear on GitHub:
 * the check run, the summary comment and each inline comment. No GitHub account or
 * database needed; uses OpenAI if OPENAI_API_KEY is set, else the offline stand-in.
 */
import { mkdtemp, rm } from "node:fs/promises";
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
  runReview,
} from "@reviewly/review";
import { createLogger, getConfig, parsePricing } from "@reviewly/shared";
import { loadCases, materialize } from "./lib";

const here = path.dirname(fileURLToPath(import.meta.url));
const { values, positionals } = parseArgs({
  options: { mock: { type: "boolean", default: false } },
  allowPositionals: true,
});
const cases = await loadCases(path.join(here, "dataset"), positionals[0] ?? "11-prompt-injection");
const c = cases[0];
if (!c) {
  console.error(
    "No such case. Cases:\n" +
      (await loadCases(path.join(here, "dataset"))).map((x) => "  " + x.id).join("\n"),
  );
  process.exit(1);
}
const base = getConfig();
const config = { ...base, SANDBOX_ENABLED: false };
const useOpenAI = !!base.OPENAI_API_KEY && !values.mock;
const dir = await mkdtemp(path.join(tmpdir(), "reviewly-demo-"));
const stores = createMemoryStores();
try {
  await materialize(c, dir);
  const gh = new FakeGitHub({
    title: c.title,
    body: c.description,
    headSha: "abc1234def",
    baseSha: "000base",
    number: 42,
  });
  gh.files = await prFilesFromSnapshots(dir);
  const llm = new LlmService({
    transport: useOpenAI
      ? new OpenAITransport(base.OPENAI_API_KEY!, base.OPENAI_BASE_URL)
      : createHeuristicTransport(config.EMBEDDING_DIMENSIONS),
    pricing: parsePricing(config.MODEL_PRICING_JSON),
    timeoutMs: config.LLM_TIMEOUT_MS,
    embeddingModel: useOpenAI ? config.MODEL_EMBEDDING : "hash-embedder",
    embeddingDimensions: config.EMBEDDING_DIMENSIONS,
    recorder: (r) => stores.reviews.recordLlmCall(r),
  });
  console.log(
    `Reviewing "${c.title}" (${c.id}) with ${useOpenAI ? `OpenAI (${config.MODEL_STRONG})` : "the OFFLINE stand-in (no API key)"}…\n`,
  );
  const out = await runReview(
    {
      config,
      gh,
      stores,
      llm,
      logger: createLogger("demo", "error"),
      isStale: async () => false,
      openWorkspace: async () => workspaceFromDirectory(path.join(dir, "head"), "abc1234def"),
      jobId: "demo",
      llmAvailable: true,
    },
    {
      installationId: 1,
      owner: "you",
      repo: "demo",
      number: 42,
      headSha: "abc1234def",
      baseSha: "000base",
      trigger: "opened",
      mode: "full",
      summaryOnly: false,
    },
  );
  const line = "─".repeat(78);
  const run = gh.checkRuns[0]?.history.at(-1);
  console.log(`${line}\nCHECK RUN  ${run?.conclusion ?? run?.status}  —  ${run?.title}\n${line}`);
  for (const s of gh.issueComments)
    console.log(`\nSUMMARY COMMENT\n${line}\n${s.body.replace(/<!--[\s\S]*?-->/g, "").trim()}\n`);
  for (const r of gh.reviewComments)
    console.log(
      `${line}\nINLINE COMMENT on ${r.path}:${r.line}\n${line}\n${r.body.replace(/<!--[\s\S]*?-->/g, "").trim()}\n`,
    );
  console.log(
    `${line}\nstate=${out.state}  proposed=${out.proposed}  posted=${out.posted}  dropped=${JSON.stringify(out.dropped)}  llm calls=${stores.reviews.llmCalls.length}`,
  );
} finally {
  await rm(dir, { recursive: true, force: true }).catch(() => {});
}
