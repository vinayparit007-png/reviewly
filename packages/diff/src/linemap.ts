import type { FileDiff } from "./parse";

/**
 * Which (path, line, side) targets GitHub will accept for an inline review comment.
 *
 *  RIGHT side = the new file. Commentable: added lines and context lines in a hunk.
 *  LEFT side  = the old file. Commentable: deleted lines and context lines in a hunk.
 *
 * Anything outside the hunks makes GitHub reject the WHOLE review with 422, which is why
 * every finding is checked against this map before posting (non-negotiable #1).
 * A multi-line comment's start and end must also fall in the SAME hunk.
 */
export interface FileLineMap {
  right: Set<number>;
  left: Set<number>;
  /** Lines this PR actually added/changed (a subset of `right`). */
  added: Set<number>;
  deleted: Set<number>;
  /**
   * RIGHT lines this PR "touched": added lines PLUS context lines right next to a
   * deletion. A PR that only deletes a null check has no added lines, yet the bug lives
   * exactly there — so a comment on the neighbouring line must count as on-change.
   */
  touched: Set<number>;
  /** [start, end] new-file line ranges per hunk, for multi-line validation. */
  rightHunks: Array<[number, number]>;
  leftHunks: Array<[number, number]>;
}

export type LineMap = Map<string, FileLineMap>;

export function buildLineMap(files: FileDiff[]): LineMap {
  const map: LineMap = new Map();
  for (const f of files) {
    const fm: FileLineMap = {
      right: new Set(),
      left: new Set(),
      added: new Set(),
      deleted: new Set(),
      touched: new Set(),
      rightHunks: [],
      leftHunks: [],
    };
    for (const h of f.hunks) {
      let rMin = Infinity, rMax = -Infinity, lMin = Infinity, lMax = -Infinity; // prettier-ignore
      for (const l of h.lines) {
        if (l.newLine != null) {
          fm.right.add(l.newLine);
          rMin = Math.min(rMin, l.newLine);
          rMax = Math.max(rMax, l.newLine);
          if (l.type === "add") fm.added.add(l.newLine);
        }
        if (l.oldLine != null) {
          fm.left.add(l.oldLine);
          lMin = Math.min(lMin, l.oldLine);
          lMax = Math.max(lMax, l.oldLine);
          if (l.type === "del") fm.deleted.add(l.oldLine);
        }
      }
      h.lines.forEach((l, i) => {
        if (l.type === "add") fm.touched.add(l.newLine!);
        if (l.type !== "del") return;
        // nearest new-side line before and after the deletion
        for (let j = i - 1; j >= 0; j--)
          if (h.lines[j]!.newLine != null) {
            fm.touched.add(h.lines[j]!.newLine!);
            break;
          }
        for (let j = i + 1; j < h.lines.length; j++)
          if (h.lines[j]!.newLine != null) {
            fm.touched.add(h.lines[j]!.newLine!);
            break;
          }
      });
      if (rMin <= rMax) fm.rightHunks.push([rMin, rMax]);
      if (lMin <= lMax) fm.leftHunks.push([lMin, lMax]);
    }
    map.set(f.path, fm);
  }
  return map;
}

export interface CommentTarget {
  path: string;
  line: number;
  side: "RIGHT" | "LEFT";
  startLine?: number | null;
}

export type ValidationResult = { ok: true } | { ok: false; reason: string };

export function validateCommentTarget(map: LineMap, t: CommentTarget): ValidationResult {
  const fm = map.get(t.path);
  if (!fm) return { ok: false, reason: `file ${t.path} is not in the diff` };
  if (!Number.isInteger(t.line) || t.line < 1) return { ok: false, reason: `invalid line ${t.line}` };
  const lines = t.side === "RIGHT" ? fm.right : fm.left;
  if (!lines.has(t.line))
    return { ok: false, reason: `${t.side} line ${t.line} is not in a diff hunk of ${t.path}` };
  if (t.startLine != null && t.startLine !== t.line) {
    if (t.startLine > t.line) return { ok: false, reason: "start_line is after line" };
    const hunks = t.side === "RIGHT" ? fm.rightHunks : fm.leftHunks;
    const sameHunk = hunks.some(([a, b]) => a <= t.startLine! && t.line <= b);
    if (!sameHunk) return { ok: false, reason: "start_line and line are in different hunks" };
  }
  return { ok: true };
}

/** Nearest commentable RIGHT line to `line` within `maxDistance` (used to rescue off-by-one findings). */
export function nearestCommentableLine(
  map: LineMap,
  path: string,
  line: number,
  maxDistance = 2,
): number | null {
  const fm = map.get(path);
  if (!fm) return null;
  for (let d = 0; d <= maxDistance; d++) {
    if (fm.added.has(line - d)) return line - d;
    if (fm.added.has(line + d)) return line + d;
  }
  return null;
}
