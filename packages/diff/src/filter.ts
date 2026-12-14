import { isIgnoredPath, type RepoConfig } from "@reviewly/config";
import type { FileDiff } from "./parse";

/**
 * Decide which files are worth an LLM's attention. Every token spent on a lockfile is
 * a token not spent on the actual logic change, and generated files produce confident,
 * useless comments.
 */
const LOCKFILES = new Set([
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lockb",
  "bun.lock",
  "npm-shrinkwrap.json",
  "Cargo.lock",
  "poetry.lock",
  "Pipfile.lock",
  "uv.lock",
  "Gemfile.lock",
  "composer.lock",
  "go.sum",
  "packages.lock.json",
]);

const GENERATED = [
  /\.min\.(js|css)$/,
  /\.map$/,
  /(^|\/)(dist|build|out|coverage|\.next|\.nuxt|__generated__|generated)\//,
  /\.generated\.\w+$/,
  /\.pb\.go$/,
  /_pb2(_grpc)?\.py$/,
  /\.snap$/,
  /(^|\/)migrations\/meta\//,
];

const VENDORED = [/(^|\/)(vendor|node_modules|third_party|bower_components|\.yarn)\//];

const BINARY_EXT =
  /\.(png|jpe?g|gif|bmp|ico|webp|avif|svgz|pdf|zip|gz|tgz|bz2|7z|rar|jar|war|woff2?|ttf|otf|eot|mp[34]|mov|avi|wav|ogg|exe|dll|so|dylib|a|o|class|wasm|bin|psd|sqlite|db)$/i;

export const basename = (p: string) => p.slice(p.lastIndexOf("/") + 1);
export const isLockfile = (p: string) => LOCKFILES.has(basename(p));
export const isGenerated = (p: string) => GENERATED.some((r) => r.test(p));
export const isVendored = (p: string) => VENDORED.some((r) => r.test(p));
export const isBinaryPath = (p: string) => BINARY_EXT.test(p);

export type FileKind = "source" | "test" | "config" | "docs" | "other";

export function classifyFile(p: string): FileKind {
  if (/(^|\/)(__tests__|tests?|spec)\/|\.(test|spec)\.\w+$|_test\.(go|py)$|(^|\/)test_[^/]+\.py$/.test(p))
    return "test";
  if (/\.(md|mdx|rst|txt|adoc)$/i.test(p) || /(^|\/)docs?\//.test(p)) return "docs";
  if (
    /\.(json|ya?ml|toml|ini|cfg|conf|env\.example|lock)$/i.test(p) ||
    /(^|\/)(Dockerfile|Makefile|\.github\/|\.eslintrc|tsconfig|vite\.config|webpack\.config)/.test(p)
  )
    return "config";
  if (
    /\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|rb|php|cs|cpp|cc|c|h|hpp|swift|scala|sql|sh|vue|svelte)$/i.test(
      p,
    )
  )
    return "source";
  return "other";
}

/** Higher = review first. Source > tests > config > docs. */
export const KIND_WEIGHT: Record<FileKind, number> = { source: 4, test: 3, config: 2, other: 1.5, docs: 1 };

export interface SkippedFile {
  path: string;
  reason:
    | "lockfile"
    | "generated"
    | "vendored"
    | "binary"
    | "ignored_by_config"
    | "removed"
    | "too_large"
    | "over_file_limit";
}

export interface FilterResult {
  kept: FileDiff[];
  skipped: SkippedFile[];
}

export function filterAndRankFiles(
  files: FileDiff[],
  config: RepoConfig,
  opts: { maxFiles?: number } = {},
): FilterResult {
  const kept: FileDiff[] = [];
  const skipped: SkippedFile[] = [];
  for (const f of files) {
    const p = f.path;
    let reason: SkippedFile["reason"] | null = null;
    if (isIgnoredPath(p, config)) reason = "ignored_by_config";
    else if (isLockfile(p)) reason = "lockfile";
    else if (isVendored(p)) reason = "vendored";
    else if (isGenerated(p)) reason = "generated";
    else if (f.binary || isBinaryPath(p)) reason = "binary";
    // A deleted file has no new lines to comment on; its removal is described in the summary.
    else if (f.status === "removed") reason = "removed";
    if (reason) skipped.push({ path: p, reason });
    else kept.push(f);
  }
  kept.sort((a, b) => fileImportance(b) - fileImportance(a) || a.path.localeCompare(b.path));
  if (opts.maxFiles && kept.length > opts.maxFiles) {
    for (const f of kept.splice(opts.maxFiles)) skipped.push({ path: f.path, reason: "over_file_limit" });
  }
  return { kept, skipped };
}

/** Importance = kind weight, nudged by size of change (log so one giant file doesn't dominate). */
export function fileImportance(f: FileDiff): number {
  return KIND_WEIGHT[classifyFile(f.path)] + Math.log10(1 + f.additions + f.deletions) * 0.5;
}

export const changedLineCount = (files: FileDiff[]) =>
  files.reduce((s, f) => s + f.additions + f.deletions, 0);
