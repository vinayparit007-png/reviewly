import type { FileDiff, Hunk } from "./parse";

/**
 * Render hunks for the LLM with EXPLICIT line numbers in a margin.
 *
 * Why: LLMs are bad at counting. If we gave the raw diff and asked "which line?", the
 * model would have to add up `@@ +10` plus the number of lines it saw — and it gets that
 * wrong often. With the number printed next to every line, picking the right line is
 * a copy, not arithmetic.
 *
 *   NEW  OLD
 *    11   10     const a = 1;
 *    12        + const b = 2;
 *         11   - const c = 3;
 */
const pad = (n: number | null, w: number) => (n == null ? "".padStart(w) : String(n).padStart(w));

export function renderHunk(h: Hunk, width = 5): string {
  const out = [`@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@ ${h.section}`.trimEnd()];
  for (const l of h.lines) {
    const mark = l.type === "add" ? "+" : l.type === "del" ? "-" : " ";
    out.push(
      `${pad(l.newLine, width)} ${pad(l.oldLine, width)} ${mark} ${l.content}${l.noNewlineAtEof ? "  ⏎(no newline at EOF)" : ""}`,
    );
  }
  return out.join("\n");
}

export function renderFileForLlm(f: FileDiff): string {
  const header =
    f.status === "renamed" && f.oldPath
      ? `File: ${f.path} (renamed from ${f.oldPath})`
      : `File: ${f.path} (${f.status})`;
  if (f.binary) return `${header}\n[binary file — not shown]`;
  if (f.patchMissing && f.hunks.length === 0)
    return `${header}\n[diff too large to show — use read_file to inspect]`;
  return [header, `${"NEW".padStart(5)} ${"OLD".padStart(5)}`, ...f.hunks.map((h) => renderHunk(h))].join(
    "\n",
  );
}

/** Plain text of only the added lines — handy for embeddings/search queries about the change. */
export const addedText = (f: FileDiff) =>
  f.hunks.flatMap((h) => h.lines.filter((l) => l.type === "add").map((l) => l.content)).join("\n");
