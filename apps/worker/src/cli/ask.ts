/**
 * pnpm ask <folder | owner/repo> "<question>" [--k 8]
 *
 * Runs the same hybrid retrieval the review agent uses (vector + full-text, fused
 * with Reciprocal Rank Fusion) and prints the top chunks with WHY each matched.
 * With a local folder it (re)indexes first — cheap, because indexing is hash-incremental.
 */
import { hybridSearch, indexRepository, workspaceFromDirectory } from "@reviewly/indexer";
import { args, cliRuntime, die, isDir, localRepoKey, resolveUserPath } from "./common";

const { values, positionals } = args({ k: { type: "string", default: "8" }, "repo-key": { type: "string" } });
const [target, ...q] = positionals;
const question = q.join(" ");
if (!target || !question) die('usage: pnpm ask <folder | owner/repo> "<question>"');
const { rt, logger } = await cliRuntime();

let repo = target.toLowerCase();
const local = resolveUserPath(target);
if (isDir(local)) {
  repo = values["repo-key"] ?? localRepoKey(local);
  const ws = await workspaceFromDirectory(local, "local");
  try {
    await indexRepository({
      repo,
      dir: ws.dir,
      sha: "local",
      store: rt.stores.index,
      embedder: rt.llm,
      logger,
    });
  } finally {
    await ws.cleanup();
  }
} else if (!(await rt.stores.index.getIndexState(repo)))
  die(`${repo} is not indexed yet — run: pnpm index ${target} --installation <id>`);

const hits = await hybridSearch(rt.stores.index, rt.llm, repo, question, Number(values.k));
if (!hits.length) console.log("No matches.");
for (const [i, h] of hits.entries()) {
  console.log(
    `\n#${i + 1}  ${h.file}:${h.startLine}-${h.endLine}  ${h.symbolName ?? ""}  [via ${h.via.join("+")}, rrf=${h.fused.toFixed(4)}]`,
  );
  console.log(
    h.content
      .split("\n")
      .slice(0, 12)
      .map((l) => `   │ ${l}`)
      .join("\n"),
  );
}
await rt.close();
process.exit(0);
