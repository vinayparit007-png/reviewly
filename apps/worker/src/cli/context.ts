/**
 * pnpm context <folder> [--base main] [--budget 24000] [--full]
 *
 * Shows EXACTLY what the review agent would see for a change, with token counts per
 * section and what was dropped to fit the budget. Two ways to point it at a change:
 *   - a git repo folder:   diff of the working tree against --base (default: main)
 *   - a "case" folder with base/ and head/ sub-folders (the eval dataset format)
 */
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { loadRepoConfig } from "@reviewly/config";
import { buildContextPack, describePack } from "@reviewly/context";
import { fileDiffFromGitHub, parseUnifiedDiff, type FileDiff } from "@reviewly/diff";
import { indexRepository, workspaceFromDirectory } from "@reviewly/indexer";
import { prFilesFromSnapshots } from "@reviewly/review";
import { args, cliRuntime, die, isDir, localRepoKey, resolveUserPath } from "./common";

const run = promisify(execFile);
const { values, positionals } = args({
  base: { type: "string", default: "main" },
  budget: { type: "string" },
  full: { type: "boolean", default: false },
});
const target = resolveUserPath(positionals[0] ?? die("usage: pnpm context <folder> [--base main] [--full]"));
if (!isDir(target)) die(`${target} is not a folder`);
const { rt, logger, config } = await cliRuntime();

let files: FileDiff[];
let headDir = target;
if (isDir(path.join(target, "base")) && isDir(path.join(target, "head"))) {
  files = (await prFilesFromSnapshots(target)).map(fileDiffFromGitHub);
  headDir = path.join(target, "head");
} else {
  const { stdout } = await run("git", ["diff", "--no-color", "-M", values.base!], {
    cwd: target,
    maxBuffer: 64 * 1024 * 1024,
  });
  files = parseUnifiedDiff(stdout);
}
if (!files.length) die("no changes found");

const repo = localRepoKey(target);
const ws = await workspaceFromDirectory(headDir, "local");
try {
  await indexRepository({
    repo,
    dir: ws.dir,
    sha: "local",
    store: rt.stores.index,
    embedder: rt.llm,
    logger,
  });
  const { config: repoConfig } = await loadRepoConfig((p) =>
    readFile(path.join(ws.dir, p), "utf8").catch(() => null),
  );
  const pack = await buildContextPack({
    repo,
    workspaceDir: ws.dir,
    files,
    index: rt.stores.index,
    embedder: rt.llm,
    config: repoConfig,
    learnings: await rt.stores.learnings.listLearnings(repo),
    lint: [],
    budget: Number(values.budget ?? config.CONTEXT_TOKEN_BUDGET),
  });
  if (values.full) console.log(pack.text, "\n\n" + "─".repeat(80));
  console.log(describePack(pack));
  if (!values.full) console.log("\n(add --full to print the whole pack)");
} finally {
  await ws.cleanup();
  await rt.close();
}
process.exit(0);
