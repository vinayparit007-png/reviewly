import { truncateToTokens } from "@reviewly/context";
import { renderFileForLlm, type FileDiff, type SkippedFile } from "@reviewly/diff";
import { fenceUntrusted } from "@reviewly/shared";
import type { LlmService } from "./llm";
import { loadPrompt } from "./prompts";
import { summarySchema, type Summary } from "./schemas";

export interface SummaryInput {
  pr: { title: string; body: string; author: string };
  files: FileDiff[];
  skipped: SkippedFile[];
  model: string;
  promptVersion: string;
  /** Token budget for the diff part of the prompt. The cheap model sees a lot, but not unlimited. */
  diffBudget?: number;
}

/**
 * Pass 1 (cheap model): understand the PR and triage files.
 * Triage is a cost lever: files marked `trivial` skip the expensive agent pass.
 */
export async function runSummaryPass(
  llm: LlmService,
  input: SummaryInput,
  signal?: AbortSignal,
): Promise<{ summary: Summary; fallback: boolean }> {
  const budget = input.diffBudget ?? 12_000;
  const perFile = Math.max(300, Math.floor(budget / Math.max(1, input.files.length)));
  const diffs = input.files.map((f) =>
    fenceUntrusted(truncateToTokens(renderFileForLlm(f), perFile), `diff: ${f.path}`),
  );

  const user = [
    `# Pull request`,
    fenceUntrusted(
      `Title: ${input.pr.title}\nAuthor: ${input.pr.author}\n\n${input.pr.body || "(no description)"}`,
      "pr description",
    ),
    `# Changed files to summarise (${input.files.length})`,
    input.files.map((f) => `- ${f.path} (${f.status}, +${f.additions}/-${f.deletions})`).join("\n"),
    input.skipped.length
      ? `# Files skipped from review\n${input.skipped.map((s) => `- ${s.path} (${s.reason})`).join("\n")}`
      : "",
    `# Diffs`,
    ...diffs,
  ]
    .filter(Boolean)
    .join("\n\n");

  const { data } = await llm.structured(
    {
      purpose: "summary",
      model: input.model,
      promptVersion: input.promptVersion,
      system: loadPrompt("summary", input.promptVersion),
      user,
      schema: summarySchema,
      schemaName: "pr_summary",
      maxOutputTokens: 4000,
    },
    signal,
  );

  if (!data) return { summary: fallbackSummary(input), fallback: true };
  return { summary: normaliseTriage(data, input.files), fallback: false };
}

/** Every reviewed file must appear exactly once; anything the model forgot defaults to needs_review. */
export function normaliseTriage(summary: Summary, files: FileDiff[]): Summary {
  const byPath = new Map(summary.files.map((f) => [f.path, f]));
  return {
    ...summary,
    files: files.map(
      (f) => byPath.get(f.path) ?? { path: f.path, summary: "—", triage: "needs_review" as const },
    ),
  };
}

export function fallbackSummary(input: Pick<SummaryInput, "pr" | "files">): Summary {
  return {
    intent: input.pr.title,
    walkthrough: "_Automatic walkthrough unavailable for this run._",
    files: input.files.map((f) => ({
      path: f.path,
      summary: `${f.status} (+${f.additions}/-${f.deletions})`,
      triage: "needs_review" as const,
    })),
    mermaid: null,
    risk: "medium",
  };
}
