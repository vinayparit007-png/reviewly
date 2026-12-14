import { existsSync } from "node:fs";
import path from "node:path";
import { z } from "zod";

/** Walk up from `start` until we find the monorepo root (the folder with pnpm-workspace.yaml). */
export function findRepoRoot(start = process.cwd()): string {
  let dir = path.resolve(start);
  for (;;) {
    if (existsSync(path.join(dir, "pnpm-workspace.yaml"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return process.cwd();
    dir = parent;
  }
}

// Env vars are always strings, and an empty `FOO=` in .env should mean "not set",
// so every helper treats "" as undefined before applying its default.
const blank = (v: unknown) => (v === "" ? undefined : v);
const str = (d: string) => z.preprocess((v) => blank(v) ?? d, z.string());
const optStr = z.preprocess(blank, z.string().optional());
const num = (d: number) => z.preprocess((v) => (blank(v) === undefined ? d : Number(v)), z.number().finite());
const bool = (d: boolean) =>
  z.preprocess((v) => (blank(v) === undefined ? d : v === true || v === "true" || v === "1"), z.boolean());

export const envSchema = z.object({
  NODE_ENV: str("development"),
  LOG_LEVEL: str("info"),
  API_PORT: num(3000),
  WORKER_METRICS_PORT: num(9465),
  ADMIN_TOKEN: optStr,

  DATABASE_URL: str("postgres://reviewly:reviewly@localhost:5432/reviewly"),
  REDIS_URL: str("redis://localhost:6379"),

  GITHUB_APP_ID: optStr,
  GITHUB_APP_SLUG: str("reviewly"),
  GITHUB_WEBHOOK_SECRET: optStr,
  GITHUB_PRIVATE_KEY_PATH: optStr,
  GITHUB_PRIVATE_KEY_ENCRYPTED: optStr,
  SECRETS_ENCRYPTION_KEY: optStr,

  OPENAI_API_KEY: optStr,
  /** openai = real model; mock = offline heuristic reviewer (demos/evals); auto = openai if a key is set, else LLM features off. */
  LLM_MODE: z.preprocess((v) => blank(v) ?? "auto", z.enum(["auto", "openai", "mock"])),
  OPENAI_BASE_URL: optStr,
  MODEL_CHEAP: str("gpt-4.1-mini"),
  MODEL_STRONG: str("o4-mini"),
  MODEL_JUDGE: str("o4-mini"),
  MODEL_EMBEDDING: str("text-embedding-3-small"),
  EMBEDDING_DIMENSIONS: num(1536),
  REASONING_EFFORT: z.preprocess((v) => blank(v) ?? "medium", z.enum(["low", "medium", "high"])),
  MODEL_PRICING_JSON: optStr,

  HTTP_TIMEOUT_MS: num(20_000),
  LLM_TIMEOUT_MS: num(120_000),
  JOB_ATTEMPTS: num(3),
  JOB_BACKOFF_MS: num(5_000),

  REVIEW_CONCURRENCY: num(2),
  INDEX_CONCURRENCY: num(1),
  CHAT_CONCURRENCY: num(4),
  LEARN_CONCURRENCY: num(4),

  CONTEXT_TOKEN_BUDGET: num(24_000),
  AGENT_MAX_STEPS: num(12),
  AGENT_MAX_TOKENS: num(200_000),
  AGENT_TIMEOUT_MS: num(300_000),
  MAX_FILES_PER_REVIEW: num(60),
  MAX_DIFF_LINES_PER_REVIEW: num(4_000),
  REVIEW_BUDGET_USD: num(1.5),
  INSTALLATION_DAILY_BUDGET_USD: num(25),
  CONFIDENCE_THRESHOLD: num(0.6),
  DEDUPE_SIMILARITY: num(0.88),
  LEARNING_SIMILARITY: num(0.8),
  DEFAULT_MAX_COMMENTS: num(15),

  GITHUB_REQUESTS_PER_MINUTE: num(300),
  OPENAI_TOKENS_PER_MINUTE: num(400_000),

  SANDBOX_IMAGE: str("reviewly-sandbox:latest"),
  SANDBOX_ENABLED: bool(true),
  SANDBOX_TIMEOUT_MS: num(90_000),
  SANDBOX_CPUS: str("1"),
  SANDBOX_MEMORY: str("1g"),

  WORKSPACE_ROOT: optStr,

  OTEL_EXPORTER_OTLP_ENDPOINT: optStr,
  OTEL_CONSOLE: bool(false),
});

export type AppConfig = z.infer<typeof envSchema>;

let cached: AppConfig | undefined;

/**
 * Load and validate configuration once. Failing fast at boot on a bad value is far
 * better than discovering `Number("abc") === NaN` deep inside a review job.
 */
export function getConfig(): AppConfig {
  if (cached) return cached;
  const file = path.join(findRepoRoot(), ".env");
  // process.loadEnvFile never overrides variables already set in the real environment,
  // so CI / production env vars win over a stray local .env.
  if (existsSync(file) && process.env.NODE_ENV !== "test" && !process.env.VITEST) process.loadEnvFile(file);
  cached = envSchema.parse(process.env);
  return cached;
}

/** Build a config for tests/evals without touching process.env. */
export function makeConfig(overrides: Partial<Record<keyof AppConfig, unknown>> = {}): AppConfig {
  return envSchema.parse(overrides);
}
