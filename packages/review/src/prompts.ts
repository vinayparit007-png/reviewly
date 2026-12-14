import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Prompts are versioned files, not string literals in code: you can diff them, review
 * them like code, run evals per version, and every llm_calls row records which version
 * produced it. To try a change, copy review.v1.md → review.v2.md and run
 * `pnpm eval --prompt review=v2`.
 */
export type PromptName = "summary" | "review" | "judge" | "chat" | "learn" | "compress";
export type PromptVersions = Record<PromptName, string>;

export const DEFAULT_PROMPT_VERSIONS: PromptVersions = {
  summary: "v1",
  review: "v1",
  judge: "v1",
  chat: "v1",
  learn: "v1",
  compress: "v1",
};

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "prompts");
const cache = new Map<string, string>();

export function loadPrompt(name: PromptName, version: string, vars: Record<string, string> = {}): string {
  const key = `${name}.${version}`;
  let text = cache.get(key);
  if (text === undefined) {
    // Leading <!-- notes --> are for humans editing prompts; the model never sees them.
    text = readFileSync(path.join(DIR, `${key}.md`), "utf8").replace(/^<!--[\s\S]*?-->\s*/, "");
    cache.set(key, text);
  }
  return text.replace(/\{\{(\w+)\}\}/g, (_, v: string) => vars[v] ?? "");
}

export function resolvePromptVersions(overrides: Partial<PromptVersions> = {}): PromptVersions {
  return { ...DEFAULT_PROMPT_VERSIONS, ...overrides };
}

/** Compact label like "summary=v1,review=v2,..." used to tag eval results. */
export const promptVersionsLabel = (v: PromptVersions) =>
  Object.entries(v)
    .map(([k, ver]) => `${k}=${ver}`)
    .join(",");
