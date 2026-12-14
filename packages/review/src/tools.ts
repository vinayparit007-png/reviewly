import { execFile } from "node:child_process";
import { lstat, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { rgPath as bundledRg } from "@vscode/ripgrep";
import type { LintIssue } from "@reviewly/context";
import type { CodeIndexStore } from "@reviewly/db";
import { hybridSearch } from "@reviewly/indexer";
import { fenceUntrusted, numberLines, ToolError, type Embedder } from "@reviewly/shared";
import type { ToolDef } from "./llm";

/**
 * The agent's tools. All of them are READ-ONLY and confined to the workspace:
 * the model can look at code, never change it, run it, or reach the network.
 * That is the most important prompt-injection defence — if malicious repo text
 * hijacks the model, the worst it can do is read files we already gave it.
 */
export interface ToolContext {
  workspaceDir: string;
  repo: string;
  index: CodeIndexStore;
  embedder: Embedder | null;
  lint: LintIssue[];
}

export interface ToolImpl {
  def: ToolDef;
  run(args: Record<string, unknown>): Promise<string>;
}

const MAX_READ_LINES = 300;
const MAX_OUTPUT_CHARS = 12_000;

/**
 * Resolve a model-supplied path safely. Rejects absolute paths, "..", NUL bytes, and
 * symlinks (even though we clone with core.symlinks=false, defence in depth), and
 * checks the REAL path is still inside the workspace.
 */
export async function safeResolve(root: string, rel: string): Promise<string> {
  if (typeof rel !== "string" || !rel || rel.includes("\0")) throw new ToolError("invalid path");
  const norm = rel.replace(/\\/g, "/").replace(/^\.\/+/, "");
  if (path.isAbsolute(norm) || /^[a-zA-Z]:/.test(norm) || norm.split("/").includes(".."))
    throw new ToolError("path must be relative to the repository root, without '..'");
  const rootReal = await realpath(root);
  const abs = path.resolve(rootReal, norm);
  if (abs !== rootReal && !abs.startsWith(rootReal + path.sep))
    throw new ToolError("path escapes the repository");
  let st;
  try {
    st = await lstat(abs);
  } catch {
    throw new ToolError(`file not found: ${norm}`);
  }
  if (st.isSymbolicLink()) throw new ToolError("symlinks are not followed");
  const real = await realpath(abs);
  if (real !== rootReal && !real.startsWith(rootReal + path.sep))
    throw new ToolError("path escapes the repository");
  return real;
}

const clip = (s: string) =>
  s.length > MAX_OUTPUT_CHARS ? `${s.slice(0, MAX_OUTPUT_CHARS)}\n… [output truncated]` : s;
const str = (v: unknown, name: string) => {
  if (typeof v !== "string" || !v.trim())
    throw new ToolError(`argument "${name}" must be a non-empty string`);
  return v;
};
const int = (v: unknown, d: number) => (typeof v === "number" && Number.isFinite(v) ? Math.floor(v) : d);

let rgBinary: string | null = null;
function ripgrep(): string {
  // Bundled binary (@vscode/ripgrep) first, system `rg` as a fallback.
  return (rgBinary ??= bundledRg || "rg");
}

export function runRipgrep(cwd: string, args: string[], timeoutMs = 10_000): Promise<string> {
  return new Promise((resolve, reject) => {
    // execFile with an argument ARRAY: no shell, so a pattern like `; rm -rf /` is just a weird regex.
    execFile(
      ripgrep(),
      args,
      { cwd, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, windowsHide: true },
      (err, stdout) => {
        // rg exits 1 when nothing matched — that's not an error for us.
        if (err && (err as { code?: number }).code !== 1)
          return reject(new ToolError(`search failed: ${err.message.split("\n")[0]}`));
        resolve(stdout);
      },
    );
  });
}

// --path-separator /: on Windows rg would print src\\x.ts, which matches nothing else in the system.
const RG_BASE = [
  "--path-separator",
  "/",
  "--line-number",
  "--no-heading",
  "--color",
  "never",
  "--max-columns",
  "300",
  "--max-filesize",
  "1M",
  "-g",
  "!.git",
];

export function createReviewTools(ctx: ToolContext): ToolImpl[] {
  return [
    {
      def: {
        name: "read_file",
        description: `Read lines of a file in the PR's head commit (max ${MAX_READ_LINES} lines per call). Lines are numbered.`,
        parameters: {
          type: "object",
          properties: {
            path: { type: "string", description: "Path relative to repo root" },
            start_line: { type: "integer", description: "First line (1-based)" },
            end_line: { type: "integer", description: "Last line (inclusive)" },
          },
          required: ["path", "start_line", "end_line"],
          additionalProperties: false,
        },
      },
      async run(a) {
        const rel = str(a.path, "path");
        const abs = await safeResolve(ctx.workspaceDir, rel);
        const lines = (await readFile(abs, "utf8")).split("\n");
        const start = Math.max(1, int(a.start_line, 1));
        const end = Math.min(
          lines.length,
          Math.max(start, int(a.end_line, start + 100)),
          start + MAX_READ_LINES - 1,
        );
        return fenceUntrusted(
          `${rel} (lines ${start}-${end} of ${lines.length})\n${numberLines(lines.slice(start - 1, end), start)}`,
          `file: ${rel}`,
        );
      },
    },
    {
      def: {
        name: "search_code",
        description: "Search the repository with ripgrep. Returns matching lines as path:line:text (max 60).",
        parameters: {
          type: "object",
          properties: {
            pattern: { type: "string", description: "Text or regex to find" },
            regex: {
              type: "boolean",
              description: "Treat pattern as a regex (default false = literal text)",
            },
            path_glob: {
              type: ["string", "null"],
              description: "Optional glob to restrict files, e.g. 'src/**/*.ts'",
            },
          },
          required: ["pattern", "regex", "path_glob"],
          additionalProperties: false,
        },
      },
      async run(a) {
        const pattern = str(a.pattern, "pattern");
        const args = [...RG_BASE, "--max-count", "5", ...(a.regex ? [] : ["--fixed-strings"])];
        if (typeof a.path_glob === "string" && a.path_glob.trim()) args.push("-g", a.path_glob);
        // "--" ends option parsing: a pattern starting with "-" can't become an rg flag.
        args.push("-e", pattern, "--", ".");
        const out = (await runRipgrep(ctx.workspaceDir, args)).split("\n").filter(Boolean).slice(0, 60);
        return out.length
          ? fenceUntrusted(out.map((l) => l.replace(/^\.[\\/]/, "")).join("\n"), `search: ${pattern}`)
          : "No matches.";
      },
    },
    {
      def: {
        name: "find_references",
        description:
          "Find the definition(s) of a symbol and every place that calls or mentions it (code graph + word search).",
        parameters: {
          type: "object",
          properties: { symbol: { type: "string", description: "Function, method, class or variable name" } },
          required: ["symbol"],
          additionalProperties: false,
        },
      },
      async run(a) {
        const symbol = str(a.symbol, "symbol");
        const defs = await ctx.index.findSymbolsByName(ctx.repo, symbol);
        const callers = await ctx.index.callers(ctx.repo, symbol, 30);
        const words = (
          await runRipgrep(ctx.workspaceDir, [
            ...RG_BASE,
            "--word-regexp",
            "--fixed-strings",
            "--max-count",
            "10",
            "-e",
            symbol,
            "--",
            ".",
          ])
        )
          .split("\n")
          .filter(Boolean)
          .slice(0, 50)
          .map((l) => l.replace(/^\.[\\/]/, ""));
        const parts = [
          `Definitions (${defs.length}):`,
          ...defs.map((d) => `  ${d.file}:${d.startLine}-${d.endLine} ${d.kind} ${d.signature}`),
          `Call sites from the code graph (${callers.length}):`,
          ...callers.map(
            (c) => `  ${c.edge.srcFile}:${c.edge.line ?? "?"}${c.caller ? ` in ${c.caller.name}` : ""}`,
          ),
          `Text matches (${words.length}):`,
          ...words.map((w) => `  ${w}`),
        ];
        return fenceUntrusted(clip(parts.join("\n")), `references: ${symbol}`);
      },
    },
    {
      def: {
        name: "semantic_search",
        description:
          "Find code related in meaning to a natural-language query (hybrid vector + keyword search). Returns top snippets.",
        parameters: {
          type: "object",
          properties: { query: { type: "string" } },
          required: ["query"],
          additionalProperties: false,
        },
      },
      async run(a) {
        const query = str(a.query, "query");
        const hits = await hybridSearch(ctx.index, ctx.embedder, ctx.repo, query, 5);
        if (!hits.length) return "No results (the repository may not be indexed yet).";
        return clip(
          hits
            .map((h) =>
              fenceUntrusted(
                h.content.split("\n").slice(0, 60).join("\n"),
                `${h.file}:${h.startLine}-${h.endLine}`,
              ),
            )
            .join("\n\n"),
        );
      },
    },
    {
      def: {
        name: "get_lint_results",
        description: "Linter, type-checker and semgrep findings for a file (from the sandboxed run).",
        parameters: {
          type: "object",
          properties: { path: { type: "string" } },
          required: ["path"],
          additionalProperties: false,
        },
      },
      async run(a) {
        const p = str(a.path, "path");
        const issues = ctx.lint.filter((i) => i.path === p);
        return issues.length
          ? issues
              .map((i) => `${i.path}:${i.line} [${i.tool}/${i.rule}] ${i.severity}: ${i.message}`)
              .join("\n")
          : `No lint issues reported for ${p}.`;
      },
    },
  ];
}
