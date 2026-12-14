/**
 * Unified diff parser.
 *
 * A hunk header `@@ -10,7 +10,8 @@ function foo` means: this hunk covers 7 lines of the
 * old file starting at line 10 and 8 lines of the new file starting at line 10.
 * Each following line starts with one marker character:
 *   ' ' context (exists in both files)   '+' added (new file only)
 *   '-' deleted (old file only)           '\' "\ No newline at end of file" (metadata, not a line)
 * We walk the lines keeping two counters (old, new) — that is all "line mapping" is.
 */
export type DiffLineType = "add" | "del" | "context";

export interface DiffLine {
  type: DiffLineType;
  content: string;
  oldLine: number | null;
  newLine: number | null;
  /** The line is the last in its file and has no trailing newline. */
  noNewlineAtEof?: boolean;
}

export interface Hunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  /** Text after the second @@ — git puts the enclosing function signature here. */
  section: string;
  lines: DiffLine[];
}

export type FileStatus = "added" | "removed" | "modified" | "renamed" | "copied" | "changed" | "unchanged";

export interface FileDiff {
  path: string;
  oldPath?: string;
  status: FileStatus;
  hunks: Hunk[];
  binary: boolean;
  /** GitHub omits `patch` for binary and very large files. */
  patchMissing: boolean;
  additions: number;
  deletions: number;
}

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@ ?(.*)$/;

/** Parse the hunks of ONE file (the `patch` field GitHub returns per file). */
export function parseHunks(patch: string): Hunk[] {
  const hunks: Hunk[] = [];
  let cur: Hunk | null = null;
  let oldNo = 0;
  let newNo = 0;
  let oldLeft = 0;
  let newLeft = 0;

  for (const rawLine of patch.split("\n")) {
    // Files with Windows line endings keep a trailing \r on each line; it is not content we want to show.
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    const m = HUNK_RE.exec(line);
    if (m) {
      cur = {
        oldStart: Number(m[1]),
        // A missing count means 1 ("@@ -5 +5 @@").
        oldLines: m[2] === undefined ? 1 : Number(m[2]),
        newStart: Number(m[3]),
        newLines: m[4] === undefined ? 1 : Number(m[4]),
        section: m[5] ?? "",
        lines: [],
      };
      hunks.push(cur);
      oldNo = cur.oldStart;
      newNo = cur.newStart;
      oldLeft = cur.oldLines;
      newLeft = cur.newLines;
      continue;
    }
    if (!cur) continue; // file headers (diff --git, ---, +++) before the first hunk

    const marker = line[0];
    if (marker === "\\") {
      const last = cur.lines[cur.lines.length - 1];
      if (last) last.noNewlineAtEof = true;
      continue;
    }
    // Once both counters hit zero the hunk is complete; anything else is trailing noise
    // (e.g. the empty string after a final "\n").
    if (oldLeft <= 0 && newLeft <= 0) continue;

    const content = line.slice(1);
    if (marker === "+") {
      cur.lines.push({ type: "add", content, oldLine: null, newLine: newNo++ });
      newLeft--;
    } else if (marker === "-") {
      cur.lines.push({ type: "del", content, oldLine: oldNo++, newLine: null });
      oldLeft--;
    } else {
      // ' ' context — or an empty line, which some tools emit for context lines whose
      // trailing space was stripped.
      cur.lines.push({
        type: "context",
        content: marker === " " ? content : line,
        oldLine: oldNo++,
        newLine: newNo++,
      });
      oldLeft--;
      newLeft--;
    }
  }
  return hunks;
}

const countChanges = (hunks: Hunk[]) => {
  let additions = 0;
  let deletions = 0;
  for (const h of hunks)
    for (const l of h.lines) {
      if (l.type === "add") additions++;
      else if (l.type === "del") deletions++;
    }
  return { additions, deletions };
};

/** Build a FileDiff from GitHub's "list PR files" item. */
export function fileDiffFromGitHub(f: {
  filename: string;
  previousFilename?: string;
  status: FileStatus;
  additions: number;
  deletions: number;
  patch?: string;
}): FileDiff {
  const hunks = f.patch ? parseHunks(f.patch) : [];
  return {
    path: f.filename,
    oldPath: f.previousFilename,
    status: f.status,
    hunks,
    binary: !f.patch && f.additions + f.deletions === 0 && f.status !== "renamed",
    patchMissing: !f.patch,
    additions: f.additions,
    deletions: f.deletions,
  };
}

/**
 * Parse a full multi-file `git diff` (used by evals, CLIs and tests). Understands
 * new/deleted files, renames and binary markers.
 */
export function parseUnifiedDiff(text: string): FileDiff[] {
  const files: FileDiff[] = [];
  const sections = text.split(/^(?=diff --git )/m).filter((s) => s.startsWith("diff --git "));
  for (const section of sections) {
    const header = /^diff --git a\/(.+?) b\/(.+)$/m.exec(section);
    let oldPath = header?.[1] ?? "";
    let newPath = header?.[2] ?? "";
    let status: FileStatus = "modified";
    if (/^new file mode/m.test(section)) status = "added";
    if (/^deleted file mode/m.test(section)) status = "removed";
    const renameFrom = /^rename from (.+)$/m.exec(section);
    const renameTo = /^rename to (.+)$/m.exec(section);
    if (renameFrom && renameTo) {
      status = "renamed";
      oldPath = renameFrom[1]!;
      newPath = renameTo[1]!;
    }
    const minus = /^--- (?:a\/(.+)|\/dev\/null)$/m.exec(section);
    const plus = /^\+\+\+ (?:b\/(.+)|\/dev\/null)$/m.exec(section);
    if (minus?.[1]) oldPath = minus[1];
    if (plus?.[1]) newPath = plus[1];
    const binary = /^Binary files .* differ$/m.test(section) || /^GIT binary patch$/m.test(section);
    const hunkStart = section.search(/^@@ /m);
    const hunks = hunkStart >= 0 ? parseHunks(section.slice(hunkStart)) : [];
    const { additions, deletions } = countChanges(hunks);
    files.push({
      path: status === "removed" ? oldPath : newPath,
      oldPath: status === "renamed" ? oldPath : undefined,
      status,
      hunks,
      binary,
      patchMissing: hunkStart < 0,
      additions,
      deletions,
    });
  }
  return files;
}
