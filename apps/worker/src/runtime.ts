import { createDb, createMemoryStores, createPgStores, pingDb, type Stores } from "@reviewly/db";
import {
  createTokenCache,
  hasGitHubAppCredentials,
  OctokitGitHubClient,
  type GitHubClient,
  type InstallationTokenCache,
} from "@reviewly/github";
import { cloneAtRef } from "@reviewly/indexer";
import {
  createHeuristicTransport,
  LlmService,
  OpenAITransport,
  runLinters,
  type LlmTransport,
} from "@reviewly/review";
import { KeyedRateLimiter, parsePricing, TokenBucket, type AppConfig, type Logger } from "@reviewly/shared";

/**
 * Composition root: the ONE place that turns configuration into concrete
 * implementations (Postgres vs memory, OpenAI vs mock, Octokit). Everything below
 * this layer only sees interfaces, which is what makes it testable.
 */
export interface Runtime {
  config: AppConfig;
  stores: Stores;
  llm: LlmService;
  llmAvailable: boolean;
  llmMode: "openai" | "mock" | "off";
  tokens: InstallationTokenCache | null;
  github(installationId: number): GitHubClient;
  openWorkspace(
    installationId: number,
  ): (a: { owner: string; repo: string; sha: string; prNumber?: number }) => ReturnType<typeof cloneAtRef>;
  lint: (
    dir: string,
    files: string[],
    cfg: import("@reviewly/config").RepoConfig,
  ) => ReturnType<typeof runLinters>;
  close(): Promise<void>;
}

export async function createRuntime(
  config: AppConfig,
  logger: Logger,
  opts: { allowMemoryStores?: boolean } = {},
): Promise<Runtime> {
  // ---------- storage ----------
  let stores: Stores;
  let closeDb = async () => {};
  try {
    const { db, close } = createDb(config.DATABASE_URL);
    try {
      await pingDb(db);
    } catch (err) {
      await close().catch(() => {}); // release sockets, or the process can't exit cleanly
      throw err;
    }
    stores = createPgStores(db);
    closeDb = close;
  } catch (err) {
    if (!opts.allowMemoryStores || config.NODE_ENV === "production") throw err;
    logger.warn(
      { err: (err as Error).message },
      "Postgres unreachable — using IN-MEMORY stores (data is lost on restart). Run `pnpm infra:up && pnpm db:migrate`.",
    );
    stores = createMemoryStores();
  }

  // ---------- LLM ----------
  let transport: LlmTransport;
  let llmMode: Runtime["llmMode"];
  if (config.LLM_MODE === "mock") {
    transport = createHeuristicTransport(config.EMBEDDING_DIMENSIONS);
    llmMode = "mock";
  } else if (config.OPENAI_API_KEY) {
    transport = new OpenAITransport(config.OPENAI_API_KEY, config.OPENAI_BASE_URL);
    llmMode = "openai";
  } else {
    if (config.LLM_MODE === "openai") throw new Error("LLM_MODE=openai but OPENAI_API_KEY is not set");
    // Embeddings still work offline (hash embedder) so indexing/search are usable.
    transport = createHeuristicTransport(config.EMBEDDING_DIMENSIONS);
    llmMode = "off";
    logger.warn(
      "No OPENAI_API_KEY: reviews will post a placeholder summary only (set LLM_MODE=mock for an offline demo reviewer)",
    );
  }
  const llm = new LlmService({
    transport,
    pricing: parsePricing(config.MODEL_PRICING_JSON),
    timeoutMs: config.LLM_TIMEOUT_MS,
    embeddingModel: llmMode === "openai" ? config.MODEL_EMBEDDING : "hash-embedder",
    embeddingDimensions: config.EMBEDDING_DIMENSIONS,
    reasoningEffort: config.REASONING_EFFORT,
    tpm: new TokenBucket(config.OPENAI_TOKENS_PER_MINUTE, config.OPENAI_TOKENS_PER_MINUTE / 60),
    recorder: (r) => stores.reviews.recordLlmCall(r),
    logger,
  });

  // ---------- GitHub ----------
  const tokens = hasGitHubAppCredentials(config) ? createTokenCache(config) : null;
  if (!tokens)
    logger.warn(
      "GitHub App credentials missing (GITHUB_APP_ID + private key): GitHub calls will fail. See docs/SETUP_GITHUB_APP.md",
    );
  const limiter = new KeyedRateLimiter(
    config.GITHUB_REQUESTS_PER_MINUTE,
    config.GITHUB_REQUESTS_PER_MINUTE / 60,
  );
  const clients = new Map<number, GitHubClient>();
  const requireTokens = () => {
    if (!tokens) throw new Error("GitHub App credentials are not configured");
    return tokens;
  };

  return {
    config,
    stores,
    llm,
    llmAvailable: llmMode !== "off",
    llmMode,
    tokens,
    github(installationId) {
      let c = clients.get(installationId);
      if (!c) {
        c = new OctokitGitHubClient({
          installationId,
          tokens: requireTokens(),
          bucket: limiter.bucket(String(installationId)),
          timeoutMs: config.HTTP_TIMEOUT_MS,
          botLogin: `${config.GITHUB_APP_SLUG}[bot]`,
        });
        clients.set(installationId, c);
      }
      return c;
    },
    openWorkspace(installationId) {
      return async ({ owner, repo, sha, prNumber }) =>
        cloneAtRef({
          owner,
          repo,
          ref: sha,
          token: await requireTokens().get(installationId),
          root: config.WORKSPACE_ROOT,
          prNumber,
        });
    },
    lint: (dir, files, cfg) =>
      runLinters(
        dir,
        files,
        cfg,
        {
          enabled: config.SANDBOX_ENABLED,
          image: config.SANDBOX_IMAGE,
          timeoutMs: config.SANDBOX_TIMEOUT_MS,
          cpus: config.SANDBOX_CPUS,
          memory: config.SANDBOX_MEMORY,
        },
        logger,
      ),
    close: closeDb,
  };
}
