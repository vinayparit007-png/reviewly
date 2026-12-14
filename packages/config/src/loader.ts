import picomatch from "picomatch";
import { parse as parseYaml } from "yaml";
import { DEFAULT_REPO_CONFIG, repoConfigSchema, type RepoConfig } from "./schema";

export const CONFIG_FILENAMES = [".reviewly.yaml", ".reviewly.yml"];

export interface LoadedConfig {
  config: RepoConfig;
  /** Human-readable problems; shown in the summary comment so the repo owner can fix them. */
  warnings: string[];
}

/**
 * Parse config text. A broken config must never break the review: we fall back to
 * defaults field-by-field and report what we ignored.
 */
export function parseRepoConfig(text: string | null | undefined): LoadedConfig {
  if (!text || !text.trim()) return { config: DEFAULT_REPO_CONFIG, warnings: [] };
  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch (err) {
    return {
      config: DEFAULT_REPO_CONFIG,
      warnings: [`.reviewly.yaml is not valid YAML: ${(err as Error).message}`],
    };
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return { config: DEFAULT_REPO_CONFIG, warnings: [".reviewly.yaml must be a mapping; using defaults"] };
  }
  const result = repoConfigSchema.safeParse(raw);
  if (result.success) return { config: result.data, warnings: [] };

  // Drop each invalid top-level key and try again, so one typo doesn't discard everything.
  const warnings: string[] = [];
  const cleaned: Record<string, unknown> = { ...(raw as Record<string, unknown>) };
  for (const issue of result.error.issues) {
    const top = issue.path[0];
    if (typeof top === "string" && top in cleaned) {
      warnings.push(`.reviewly.yaml: ignored "${issue.path.join(".")}" (${issue.message})`);
      delete cleaned[top];
    }
  }
  const retry = repoConfigSchema.safeParse(cleaned);
  return retry.success
    ? { config: retry.data, warnings }
    : { config: DEFAULT_REPO_CONFIG, warnings: [...warnings, ".reviewly.yaml invalid; using defaults"] };
}

/** Fetch-agnostic loader: give it a function that reads a file from the base branch. */
export async function loadRepoConfig(
  readFile: (path: string) => Promise<string | null>,
): Promise<LoadedConfig> {
  for (const name of CONFIG_FILENAMES) {
    const text = await readFile(name);
    if (text != null) return parseRepoConfig(text);
  }
  return { config: DEFAULT_REPO_CONFIG, warnings: [] };
}

// dot: true so patterns like "**" also match dotfiles such as .github/workflows/x.yml.
const matcherCache = new Map<string, (p: string) => boolean>();
export function matchesGlob(filePath: string, pattern: string): boolean {
  let m = matcherCache.get(pattern);
  if (!m) {
    m = picomatch(pattern, { dot: true });
    matcherCache.set(pattern, m);
  }
  return m(filePath);
}

export const isIgnoredPath = (filePath: string, config: RepoConfig) =>
  config.ignore_paths.some((p) => matchesGlob(filePath, p));

export const instructionsForPath = (filePath: string, config: RepoConfig) =>
  config.path_instructions.filter((pi) => matchesGlob(filePath, pi.path)).map((pi) => pi.instructions);
