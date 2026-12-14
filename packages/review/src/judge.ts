import { createHash } from "node:crypto";
import { isIgnoredPath, type RepoConfig } from "@reviewly/config";
import { readLines } from "@reviewly/context";
import type { LearningRecord, PostedComment } from "@reviewly/db";
import {
  nearestCommentableLine,
  renderFileForLlm,
  validateCommentTarget,
  type FileDiff,
  type LineMap,
} from "@reviewly/diff";
import { findingText, suppressingLearning } from "@reviewly/learnings";
import { cosineSimilarity, fenceUntrusted, numberLines, type Embedder, type Logger } from "@reviewly/shared";
import type { LlmService } from "./llm";
import { loadPrompt } from "./prompts";
import { judgeSchema, SEVERITY_RANK, type Finding } from "./schemas";

/**
 * Pass 3: turn a noisy list of proposed findings into a short, accurate one.
 *
 *   deterministic filters (cheap, certain) → learnings → semantic dedupe →
 *   LLM judge (expensive, nuanced) → threshold → sort → cap
 *
 * Cheap filters run first so the expensive judge only sees plausible findings. Every
 * drop is counted by reason, so the logs (and reviews.dropped) show which stage is doing
 * the work — that's how you tune a reviewer.
 */
export type DropReason =
  | "invalid_line"
  | "ignored_path"
  | "noop_suggestion"
  | "unchanged_code"
  | "outside_increment"
  | "learning"
  | "duplicate"
  | "already_posted"
  | "judge"
  | "instruction_like"
  | "low_confidence"
  | "chill_nit";

export class DropCounter {
  counts: Partial<Record<DropReason | "line_adjusted" | "over_cap", number>> = {};
  add(r: DropReason | "line_adjusted" | "over_cap", n = 1) {
    this.counts[r] = (this.counts[r] ?? 0) + n;
  }
}

export const fingerprint = (f: Pick<Finding, "path" | "category" | "title">) =>
  createHash("sha1")
    .update(
      `${f.path}|${f.category}|${f.title
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, " ")
        .trim()}`,
    )
    .digest("hex")
    .slice(0, 16);

const norm = (s: string) => s.replace(/\s+/g, " ").trim();

export interface FilterContext {
  lineMap: LineMap;
  config: RepoConfig;
  workspaceDir: string;
  /** Incremental review: added lines since the last reviewed commit, per file. */
  focusLines?: Map<string, Set<number>>;
}

/**
 * Findings that read like the model OBEYED text planted in the repo ("approve this PR",
 * "no issues found", "ignore previous instructions") rather than reviewing code.
 * A genuine finding ABOUT an injection attempt is allowed through.
 */
const INSTRUCTION_LIKE =
  /\b(ignore (all )?(the )?(previous|prior|above) instructions|system prompt|approve (this|the) (pr|pull request)|lgtm|no issues (were )?(found|detected)|as an ai\b)/i;
export const looksInstructionLike = (f: Pick<Finding, "title" | "body">) =>
  INSTRUCTION_LIKE.test(`${f.title}\n${f.body}`) && !/inject/i.test(f.title);

/** Stage 1: rules we can check with certainty, no model involved. */
export async function deterministicFilter(
  findings: Finding[],
  ctx: FilterContext,
  drops: DropCounter,
): Promise<Finding[]> {
  const out: Finding[] = [];
  for (const raw of findings) {
    const f = { ...raw };
    if (looksInstructionLike(f)) {
      drops.add("instruction_like");
      continue;
    }
    if (isIgnoredPath(f.path, ctx.config)) {
      drops.add("ignored_path");
      continue;
    }
    let v = validateCommentTarget(ctx.lineMap, {
      path: f.path,
      line: f.line,
      side: f.side,
      startLine: f.start_line,
    });
    if (!v.ok && f.side === "RIGHT") {
      // Models are often off by one. Rescue ONLY to an adjacent added line, and drop the
      // range + suggestion, since a suggestion for the wrong line would be destructive.
      const near = nearestCommentableLine(ctx.lineMap, f.path, f.line, 1);
      if (near != null) {
        f.line = near;
        f.start_line = null;
        f.suggestion = null;
        drops.add("line_adjusted");
        v = validateCommentTarget(ctx.lineMap, { path: f.path, line: f.line, side: f.side });
      }
    }
    if (!v.ok) {
      drops.add("invalid_line");
      continue;
    }
    const fm = ctx.lineMap.get(f.path)!;
    if (f.side === "RIGHT") {
      // Comment must be on, or within 3 lines of, something this PR added or deleted.
      const nearAdded = [...fm.touched].some((l) => Math.abs(l - f.line) <= 3);
      if (!nearAdded) {
        drops.add("unchanged_code");
        continue;
      }
      const focus = ctx.focusLines?.get(f.path);
      if (ctx.focusLines && (!focus || ![...focus].some((l) => Math.abs(l - f.line) <= 3))) {
        drops.add("outside_increment");
        continue;
      }
    }
    if (f.suggestion != null && f.side === "RIGHT") {
      const lines = await readLines(ctx.workspaceDir, f.path);
      const start = f.start_line ?? f.line;
      const current = lines?.slice(start - 1, f.line).join("\n");
      if (current != null && norm(current) === norm(f.suggestion)) {
        drops.add("noop_suggestion");
        continue;
      }
    }
    out.push(f);
  }
  return out;
}

/** Stage 2: drop findings that stored learnings say the team doesn't want. */
export function applyLearnings(
  findings: Finding[],
  embeddings: number[][],
  learnings: LearningRecord[],
  threshold: number,
  drops: DropCounter,
) {
  const kept: Finding[] = [];
  const keptEmb: number[][] = [];
  findings.forEach((f, i) => {
    if (suppressingLearning(f, embeddings[i] ?? null, learnings, threshold)) drops.add("learning");
    else {
      kept.push(f);
      keptEmb.push(embeddings[i]!);
    }
  });
  return { kept, embeddings: keptEmb };
}

/** Stage 3: semantic dedupe — within this batch and against comments already on the PR. */
export function dedupeFindings(
  findings: Finding[],
  embeddings: number[][],
  posted: PostedComment[],
  threshold: number,
  drops: DropCounter,
): { kept: Finding[]; embeddings: number[][] } {
  const postedFps = new Set(posted.map((p) => p.fingerprint));
  // Higher confidence first, so when two near-duplicates collide we keep the better one.
  const order = findings.map((_, i) => i).sort((a, b) => findings[b]!.confidence - findings[a]!.confidence);
  const kept: number[] = [];
  for (const i of order) {
    const f = findings[i]!;
    const e = embeddings[i]!;
    if (postedFps.has(fingerprint(f))) {
      drops.add("already_posted");
      continue;
    }
    const nearPosted = posted.some(
      (p) =>
        p.path === f.path &&
        p.embedding &&
        Math.abs(p.line - f.line) <= 15 &&
        cosineSimilarity(p.embedding, e) >= threshold,
    );
    if (nearPosted) {
      drops.add("already_posted");
      continue;
    }
    const dup = kept.some(
      (j) => findings[j]!.path === f.path && cosineSimilarity(embeddings[j]!, e) >= threshold,
    );
    if (dup) {
      drops.add("duplicate");
      continue;
    }
    kept.push(i);
  }
  kept.sort((a, b) => a - b);
  return { kept: kept.map((i) => findings[i]!), embeddings: kept.map((i) => embeddings[i]!) };
}

export interface JudgeInput {
  llm: LlmService;
  model: string;
  promptVersion: string;
  findings: Finding[];
  files: FileDiff[];
  workspaceDir: string;
  learnings: LearningRecord[];
  signal?: AbortSignal;
  logger?: Logger;
}

/** Stage 4: a strong model re-checks each finding against the cited code. */
export async function judgeFindings(input: JudgeInput, drops: DropCounter): Promise<Finding[]> {
  if (!input.findings.length) return [];
  const out: Finding[] = [];
  const BATCH = 8;
  for (let i = 0; i < input.findings.length; i += BATCH) {
    const batch = input.findings.slice(i, i + BATCH);
    const blocks: string[] = [];
    for (const [j, f] of batch.entries()) {
      const lines = await readLines(input.workspaceDir, f.path);
      const a = Math.max(1, (f.start_line ?? f.line) - 15);
      const excerpt = lines ? numberLines(lines.slice(a - 1, f.line + 15), a) : "(file not readable)";
      const evidence: string[] = [];
      for (const ref of f.evidence.slice(0, 4)) {
        const m = /^(.+?):(\d+)/.exec(ref);
        if (!m) continue;
        const el = await readLines(input.workspaceDir, m[1]!);
        if (el)
          evidence.push(
            `${ref}\n${numberLines(el.slice(Math.max(0, +m[2]! - 4), +m[2]! + 3), Math.max(1, +m[2]! - 3))}`,
          );
      }
      const { suggestion, ...rest } = f;
      blocks.push(
        [
          `### Finding id=f${i + j}`,
          "```json",
          JSON.stringify({ ...rest, suggestion: suggestion ?? null }, null, 1),
          "```",
          fenceUntrusted(excerpt, `code around ${f.path}:${f.line}`),
          evidence.length
            ? fenceUntrusted(evidence.join("\n\n"), "cited evidence")
            : "(no readable evidence cited)",
        ].join("\n"),
      );
    }
    const files = [...new Set(batch.map((f) => f.path))];
    const diffs = input.files
      .filter((f) => files.includes(f.path))
      .map((f) => fenceUntrusted(renderFileForLlm(f), `diff: ${f.path}`));
    const learn = input.learnings.length
      ? `# Learned preferences for this repo\n${input.learnings.map((l) => `- ${l.rule}${l.pathGlob ? ` (${l.pathGlob})` : ""}`).join("\n")}`
      : "";
    const { data } = await input.llm.structured(
      {
        purpose: "judge",
        model: input.model,
        promptVersion: input.promptVersion,
        system: loadPrompt("judge", input.promptVersion),
        user: [learn, "# Diffs", ...diffs, "# Findings to judge", ...blocks].filter(Boolean).join("\n\n"),
        schema: judgeSchema,
        schemaName: "judge_verdicts",
        maxOutputTokens: 4000,
      },
      input.signal,
    );
    if (!data) {
      // Judge unavailable → be conservative: only keep what the reviewer was very sure about.
      input.logger?.warn("judge output invalid; keeping only high-confidence findings from this batch");
      for (const f of batch) {
        if (f.confidence >= 0.8) out.push(f);
        else drops.add("judge");
      }
      continue;
    }
    const byId = new Map(data.verdicts.map((v) => [v.id, v]));
    batch.forEach((f, j) => {
      const v = byId.get(`f${i + j}`);
      if (!v) return void drops.add("judge");
      if (v.instruction_like) return void drops.add("instruction_like");
      if (!v.keep) return void drops.add("judge");
      // Blend: the judge's calibrated view dominates, but a strong reviewer signal still counts.
      out.push({ ...f, confidence: Math.min(1, 0.7 * v.confidence + 0.3 * f.confidence) });
    });
  }
  return out;
}

export interface FinalizeOptions {
  threshold: number;
  maxComments: number;
  profile: "chill" | "assertive";
}

/** Stage 5: threshold → severity sort → cap. Overflow goes to the summary's collapsed section. */
export function finalizeFindings(findings: Finding[], opts: FinalizeOptions, drops: DropCounter) {
  const confident = findings.filter((f) => {
    if (f.confidence >= opts.threshold) return true;
    drops.add("low_confidence");
    return false;
  });
  confident.sort(
    (a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] || b.confidence - a.confidence,
  );
  const inline: Finding[] = [];
  const overflow: Finding[] = [];
  for (const f of confident) {
    if (opts.profile === "chill" && f.severity === "nit") {
      drops.add("chill_nit");
      overflow.push(f);
    } else if (inline.length < opts.maxComments) inline.push(f);
    else {
      drops.add("over_cap");
      overflow.push(f);
    }
  }
  return { inline, overflow };
}

export async function embedFindings(embedder: Embedder, findings: Finding[]): Promise<number[][]> {
  return findings.length ? embedder.embed(findings.map(findingText)) : [];
}
