/**
 * pnpm index <folder | owner/repo> [--installation <id>] [--ref main] [--repo-key name]
 *
 *   pnpm index ../my-project               index a local folder (no GitHub needed)
 *   pnpm index acme/shop --installation 42 clone through the GitHub App and index
 */
import { cloneAtRef, indexRepository, workspaceFromDirectory } from "@reviewly/indexer";
import { args, cliRuntime, die, isDir, localRepoKey, resolveUserPath } from "./common";

const { values, positionals } = args({
  installation: { type: "string" },
  ref: { type: "string", default: "HEAD" },
  "repo-key": { type: "string" },
});
const target =
  positionals[0] ?? die("usage: pnpm index <folder | owner/repo> [--installation <id>] [--ref <ref>]");
const { rt, logger } = await cliRuntime();

const local = resolveUserPath(target);
let repo: string;
let ws;
if (isDir(local)) {
  repo = values["repo-key"] ?? localRepoKey(local);
  // Copy first so indexing never touches the user's working tree.
  ws = await workspaceFromDirectory(local, "local");
} else if (/^[\w.-]+\/[\w.-]+$/.test(target)) {
  if (!rt.tokens)
    die(
      "GitHub App credentials are not configured (see docs/SETUP_GITHUB_APP.md). To try indexing offline, pass a local folder instead.",
    );
  const installationId = Number(
    values.installation ??
      die("--installation <id> is required for owner/repo (find it in the app's installation URL)"),
  );
  const [owner, name] = target.split("/") as [string, string];
  repo = target.toLowerCase();
  ws = await cloneAtRef({
    owner,
    repo: name,
    ref: values.ref!,
    token: await rt.tokens.get(installationId),
    root: rt.config.WORKSPACE_ROOT,
  });
} else die(`"${target}" is neither a folder nor owner/repo`);

try {
  console.log(
    `Indexing ${repo} (${rt.llmMode === "openai" ? rt.config.MODEL_EMBEDDING : "offline hash embeddings"})…`,
  );
  const stats = await indexRepository({
    repo,
    dir: ws.dir,
    sha: ws.sha,
    store: rt.stores.index,
    embedder: rt.llm,
    logger,
  });
  console.table(stats);
  const ix = await rt.stores.index.getIndexState(repo);
  console.log(`Index state: ${JSON.stringify(ix)}`);
  console.log(`\nTry: pnpm ask ${target} "where is <something> handled?"`);
} finally {
  await ws.cleanup();
  await rt.close();
}
process.exit(0);
