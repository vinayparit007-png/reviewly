import type { SkippedFile } from "@reviewly/diff";
import type { Finding, Summary } from "./schemas";

/**
 * Markdown rendering for everything the bot posts.
 *
 * The summary comment carries a hidden HTML marker. To "upsert" it we list the PR's
 * comments, find ours by the marker, and edit it — so each push updates ONE comment
 * instead of stacking a new one every time. A second hidden marker stores small state
 * (e.g. `ignored`) right on the PR, which keeps `@reviewly ignore` stateless for us.
 */
export const SUMMARY_MARKER = "<!-- reviewly:summary -->";
const STATE_RE = /<!-- reviewly:state (\{.*?\}) -->/;

export interface PrState {
  ignored?: boolean;
  lastReviewedSha?: string;
}

export function readPrState(body: string): PrState {
  const m = STATE_RE.exec(body);
  if (!m) return {};
  try {
    return JSON.parse(m[1]!) as PrState;
  } catch {
    return {};
  }
}

export const writePrState = (state: PrState) => `<!-- reviewly:state ${JSON.stringify(state)} -->`;

/**
 * Model output is untrusted too: it could contain @mentions (pinging people), HTML
 * comments that spoof our markers, or broken fences. Neutralise those before posting.
 */
export function sanitizeModelText(text: string): string {
  return text
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/(^|[^\w`])@([A-Za-z0-9-]+)/g, "$1@\u200b$2")
    .trim();
}

const SEVERITY_ICON: Record<string, string> = { critical: "🔴", major: "🟠", minor: "🟡", nit: "⚪" };

export function renderPlaceholderSummary(headSha: string, state: PrState = {}): string {
  return [
    SUMMARY_MARKER,
    "## 🔍 Reviewly",
    "",
    `⏳ Reviewing \`${headSha.slice(0, 7)}\`… this comment will update when the review is done.`,
    "",
    writePrState(state),
  ].join("\n");
}

export interface SummaryRenderInput {
  summary: Summary;
  headSha: string;
  mode: "full" | "incremental" | "summary";
  fromSha?: string | null;
  postedCount: number;
  lowPriority: Finding[];
  skipped: SkippedFile[];
  notes: string[];
  costUsd?: number;
  state: PrState;
}

export function renderSummaryComment(i: SummaryRenderInput): string {
  const s = i.summary;
  const rows = s.files.map(
    (f) => `| \`${f.path}\` | ${sanitizeModelText(f.summary).replace(/\|/g, "\\|").replace(/\n/g, " ")} |`,
  );
  const out = [
    SUMMARY_MARKER,
    "## 🔍 Reviewly summary",
    "",
    `**Intent:** ${sanitizeModelText(s.intent)}`,
    `**Risk:** ${s.risk}`,
    "",
    "### Walkthrough",
    sanitizeModelText(s.walkthrough),
    "",
    "### Changes",
    "| File | Summary |",
    "|------|---------|",
    ...rows,
  ];
  if (s.mermaid && /^\s*sequenceDiagram/.test(s.mermaid)) {
    out.push("", "### Sequence diagram", "```mermaid", s.mermaid.replace(/```/g, "").trim(), "```");
  }
  if (i.notes.length) out.push("", ...i.notes.map((n) => `> ⚠️ ${n}`));
  if (i.lowPriority.length) {
    out.push("", `<details><summary>Lower-priority findings (${i.lowPriority.length})</summary>`, "");
    for (const f of i.lowPriority)
      out.push(
        `- ${SEVERITY_ICON[f.severity] ?? ""} **${sanitizeModelText(f.title)}** — \`${f.path}:${f.line}\` (${f.category})  `,
        `  ${sanitizeModelText(f.body).split("\n")[0]!.slice(0, 300)}`,
      );
    out.push("", "</details>");
  }
  if (i.skipped.length) {
    out.push("", `<details><summary>Files not reviewed (${i.skipped.length})</summary>`, "");
    for (const sk of i.skipped) out.push(`- \`${sk.path}\` — ${sk.reason.replace(/_/g, " ")}`);
    out.push("", "</details>");
  }
  const scope =
    i.mode === "incremental" && i.fromSha
      ? `changes since \`${i.fromSha.slice(0, 7)}\``
      : i.mode === "summary"
        ? "summary only"
        : "full review";
  out.push(
    "",
    "---",
    `<sub>Reviewed \`${i.headSha.slice(0, 7)}\` (${scope}) · ${i.postedCount} inline comment(s)${i.costUsd != null ? ` · $${i.costUsd.toFixed(4)}` : ""} · Commands: \`@reviewly review\`, \`@reviewly summary\`, \`@reviewly ignore\`, \`@reviewly learnings\`</sub>`,
    writePrState({ ...i.state, lastReviewedSha: i.headSha }),
  );
  return out.join("\n");
}

/** One inline comment. The ```suggestion block renders as a one-click "Commit suggestion" button on GitHub. */
export function renderInlineComment(f: Finding, fingerprint: string): string {
  const parts = [
    `**${SEVERITY_ICON[f.severity] ?? ""} ${cap(f.severity)} · ${f.category}** — ${sanitizeModelText(f.title)}`,
    "",
    sanitizeModelText(f.body),
  ];
  if (f.evidence.length) {
    parts.push(
      "",
      "<details><summary>Evidence</summary>",
      "",
      ...f.evidence.slice(0, 8).map((e) => `- \`${e.replace(/`/g, "")}\``),
      "",
      "</details>",
    );
  }
  if (f.suggestion != null) {
    // A suggestion containing ``` would end our fence early; use a longer fence instead.
    const fence = f.suggestion.includes("```") ? "````" : "```";
    parts.push("", `${fence}suggestion`, f.suggestion.replace(/\n$/, ""), fence);
  }
  parts.push(
    "",
    `<sub>Reviewly · confidence ${(f.confidence * 100).toFixed(0)}% · reply to tell me if this is wrong; I learn from replies and 👍/👎</sub>`,
  );
  parts.push(`<!-- reviewly:finding ${fingerprint} -->`);
  return parts.join("\n");
}

const cap = (s: string) => s[0]!.toUpperCase() + s.slice(1);
