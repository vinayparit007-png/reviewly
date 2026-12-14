import { readFile } from "node:fs/promises";
import path from "node:path";
import { instructionsForPath, type RepoConfig } from "@reviewly/config";
import type { CodeIndexStore, LearningRecord, SymbolRecord } from "@reviewly/db";
import { addedText, renderFileForLlm, type FileDiff } from "@reviewly/diff";
import { hybridSearch } from "@reviewly/indexer";
import { fenceUntrusted, numberLines, type Embedder } from "@reviewly/shared";
import { packContext, type Compressor, type ContextItem, type PackResult, type SectionName } from "./pack";

export interface LintIssue {
  tool: string;
  path: string;
  line: number;
  rule: string;
  message: string;
  severity: string;
}

export interface BuildContextInput {
  repo: string;
  workspaceDir: string;
  files: FileDiff[];
  index: CodeIndexStore;
  embedder: Embedder | null;
  config: RepoConfig;
  learnings: LearningRecord[];
  lint: LintIssue[];
  budget: number;
  compress?: Compressor;
  /** Incremental reviews: only these new-file lines are "new since last review". */
  focusLines?: Map<string, Set<number>>;
}

export interface ContextPack extends PackResult {
  /** The packed context, rendered as prompt text with untrusted-content fences. */
  text: string;
}

const SECTION_ORDER: SectionName[] = [
  "rules",
  "learnings",
  "lint",
  "diff",
  "enclosing",
  "callers",
  "callees",
  "types",
  "semantic",
];
const SECTION_TITLES: Record<SectionName, string> = {
  rules: "Repository review rules",
  learnings: "Learned preferences for this repository",
  lint: "Linter / static analysis results (already reported by tools — do not repeat)",
  diff: "The diff under review",
  enclosing: "Full functions containing the changes",
  callers: "Callers of changed functions",
  callees: "Functions called by changed code",
  types: "Related type definitions",
  semantic: "Semantically related code elsewhere in the repo",
};

const fileCache = new Map<string, string[]>();
export async function readLines(dir: string, file: string): Promise<string[] | null> {
  const abs = path.join(dir, file);
  const hit = fileCache.get(abs);
  if (hit) return hit;
  try {
    const lines = (await readFile(abs, "utf8")).split("\n");
    if (fileCache.size > 500) fileCache.clear();
    fileCache.set(abs, lines);
    return lines;
  } catch {
    return null;
  }
}
export const clearLineCache = () => fileCache.clear();

async function snippet(dir: string, file: string, start: number, end: number): Promise<string | null> {
  const lines = await readLines(dir, file);
  if (!lines) return null;
  const a = Math.max(1, start);
  const b = Math.min(lines.length, end);
  return numberLines(lines.slice(a - 1, b), a);
}

const addedLines = (f: FileDiff) =>
  f.hunks.flatMap((h) => h.lines.filter((l) => l.type === "add").map((l) => l.newLine!));

/**
 * Build the context pack for reviewing `files`, in decreasing order of usefulness:
 * diff → whole enclosing functions → callers/callees from the code graph → related
 * types → semantic neighbours, plus repo rules, learnings and lint output.
 */
export async function buildContextPack(input: BuildContextInput): Promise<ContextPack> {
  const { repo, workspaceDir: dir, index } = input;
  const items: ContextItem[] = [];
  const reviewed = new Set(input.files.map((f) => f.path));

  // Rules: repo-wide + per-path instructions from .reviewly.yaml.
  const rules: string[] = [];
  if (input.config.instructions.trim()) rules.push(input.config.instructions.trim());
  for (const f of input.files)
    for (const r of instructionsForPath(f.path, input.config)) rules.push(`[${f.path}] ${r}`);
  if (rules.length)
    items.push({
      id: "rules",
      section: "rules",
      title: "rules",
      content: [...new Set(rules)].join("\n"),
      priority: 95,
    });

  if (input.learnings.length)
    items.push({
      id: "learnings",
      section: "learnings",
      title: "learnings",
      content: input.learnings
        .map((l) => `- ${l.rule}${l.pathGlob ? ` (applies to ${l.pathGlob})` : ""}`)
        .join("\n"),
      priority: 92,
    });

  const lint = input.lint.filter((i) => reviewed.has(i.path));
  if (lint.length)
    items.push({
      id: "lint",
      section: "lint",
      title: "lint",
      content: lint
        .slice(0, 60)
        .map((i) => `${i.path}:${i.line} [${i.tool}/${i.rule}] ${i.message}`)
        .join("\n"),
      priority: 85,
    });

  const changedSymbols: SymbolRecord[] = [];
  for (const f of input.files) {
    items.push({
      id: `diff:${f.path}`,
      section: "diff",
      title: f.path,
      content: renderFileForLlm(f),
      priority: 100,
      required: true,
    });

    // Whole enclosing functions: a hunk shows ±3 lines; the bug is often 20 lines up.
    const focus = input.focusLines?.get(f.path);
    const lines = addedLines(f).filter((l) => !focus || focus.has(l));
    const seen = new Set<number>();
    for (const line of lines) {
      const sym = await index.enclosingSymbol(repo, f.path, line);
      if (!sym || seen.has(sym.id)) continue;
      seen.add(sym.id);
      changedSymbols.push(sym);
      const code = await snippet(dir, f.path, sym.startLine, Math.min(sym.endLine, sym.startLine + 400));
      if (code)
        items.push({
          id: `enclosing:${f.path}:${sym.startLine}`,
          section: "enclosing",
          title: `${f.path}:${sym.startLine}-${sym.endLine} ${sym.parent ? sym.parent + "." : ""}${sym.name}`,
          content: code,
          priority: 90,
          file: f.path,
          startLine: sym.startLine,
          endLine: sym.endLine,
        });
    }
  }

  // Callers: who depends on what changed? (Catches "signature changed, callers not updated".)
  for (const sym of changedSymbols.filter((s) => s.kind !== "class").slice(0, 12)) {
    const callers = await index.callers(repo, sym.name, 6);
    let rank = 0;
    for (const { edge, caller } of callers) {
      if (
        edge.line == null ||
        (edge.srcFile === sym.file && edge.line >= sym.startLine && edge.line <= sym.endLine)
      )
        continue;
      const code = await snippet(dir, edge.srcFile, edge.line - 3, edge.line + 3);
      if (!code) continue;
      items.push({
        id: `caller:${sym.name}:${edge.srcFile}:${edge.line}`,
        section: "callers",
        title: `${edge.srcFile}:${edge.line} calls ${sym.name}${caller ? ` (inside ${caller.name})` : ""}`,
        content: code,
        priority: 80 - rank++,
        file: edge.srcFile,
        startLine: edge.line - 3,
        endLine: edge.line + 3,
      });
    }

    const callees = await index.callees(repo, sym.id, 15);
    const sigs = callees
      .filter((c) => c.callee)
      .map((c) => `${c.callee!.file}:${c.callee!.startLine}  ${c.callee!.signature}`);
    if (sigs.length)
      items.push({
        id: `callees:${sym.name}`,
        section: "callees",
        title: `called by ${sym.name}`,
        content: [...new Set(sigs)].join("\n"),
        priority: 70,
      });
  }

  // Related types: capitalised identifiers in the added lines AND in the signatures of
  // the changed functions (a one-line change to a function returning Promise<User | null>
  // is only reviewable if you know what User looks like).
  const typeNames = new Set<string>();
  const typeSources = [...input.files.map(addedText), ...changedSymbols.map((s) => s.signature)];
  for (const text of typeSources)
    for (const m of text.matchAll(/\b([A-Z][A-Za-z0-9_]{2,})\b/g)) typeNames.add(m[1]!);
  let tRank = 0;
  for (const name of [...typeNames].slice(0, 20)) {
    const defs = (await index.findSymbolsByName(repo, name)).filter((s) =>
      ["interface", "type", "class"].includes(s.kind),
    );
    for (const d of defs.slice(0, 1)) {
      const code = await snippet(dir, d.file, d.startLine, Math.min(d.endLine, d.startLine + 40));
      if (code)
        items.push({
          id: `type:${d.file}:${d.startLine}`,
          section: "types",
          title: `${d.file}:${d.startLine} ${d.kind} ${d.name}`,
          content: code,
          priority: 65 - tRank++ * 0.1,
          file: d.file,
          startLine: d.startLine,
          endLine: Math.min(d.endLine, d.startLine + 40),
        });
    }
  }

  // Semantic neighbours: similar code elsewhere (duplicated logic, conventions to follow).
  const query = input.files.map(addedText).join("\n").slice(0, 2000);
  if (query.trim()) {
    const hits = await hybridSearch(index, input.embedder, repo, query, 8);
    let rank = 0;
    for (const h of hits) {
      if (reviewed.has(h.file)) continue;
      items.push({
        id: `semantic:${h.file}:${h.startLine}`,
        section: "semantic",
        title: `${h.file}:${h.startLine}-${h.endLine}${h.symbolName ? ` ${h.symbolName}` : ""}`,
        content: h.content,
        priority: 50 - rank++,
        file: h.file,
        startLine: h.startLine,
        endLine: h.endLine,
      });
    }
  }

  const packed = await packContext(items, input.budget, { compress: input.compress });
  return { ...packed, text: renderPack(packed) };
}

export function renderPack(p: PackResult): string {
  const out: string[] = [];
  for (const section of SECTION_ORDER) {
    const its = p.included.filter((i) => i.section === section);
    if (!its.length) continue;
    out.push(`## ${SECTION_TITLES[section]}`);
    for (const it of its)
      out.push(fenceUntrusted(it.content, `${section}: ${it.title}${it.compressed ? " (compressed)" : ""}`));
  }
  return out.join("\n\n");
}

/** Human-readable report of a pack (used by `pnpm context` and logs). */
export function describePack(p: PackResult): string {
  const lines = [
    `Context pack: ${p.totalTokens}/${p.budget} tokens, ${p.included.length} items included, ${p.dropped.length} dropped`,
  ];
  for (const s of SECTION_ORDER) {
    const b = p.bySection[s];
    if (b) lines.push(`  ${s.padEnd(10)} ${String(b.tokens).padStart(6)} tokens  ${b.items} item(s)`);
  }
  for (const d of p.dropped) lines.push(`  dropped ${d.section}/${d.id} (${d.tokens} tokens): ${d.reason}`);
  return lines.join("\n");
}
