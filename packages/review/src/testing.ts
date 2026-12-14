import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { parseUnifiedDiff } from "@reviewly/diff";
import type { PrFile } from "@reviewly/github";

const run = promisify(execFile);

/**
 * Build GitHub-style PR files (with per-file `patch`) from two directory snapshots,
 * using `git diff --no-index`. Used by tests and the offline eval harness so every
 * dataset case is just "a base folder, a head folder, and the expected findings".
 */
export async function prFilesFromSnapshots(caseDir: string, base = "base", head = "head"): Promise<PrFile[]> {
  let out = "";
  try {
    await run("git", ["diff", "--no-index", "--no-color", "-M", "-U3", base, head], {
      cwd: caseDir,
      maxBuffer: 32 * 1024 * 1024,
    });
  } catch (err) {
    // git diff exits 1 when there ARE differences — that's the normal case here.
    const e = err as { code?: number; stdout?: string };
    if (e.code !== 1) throw err;
    out = e.stdout ?? "";
  }
  const strip = (p: string) => p.replace(new RegExp(`^(${base}|${head})/`), "");
  // Rewrite a/base/x → a/x and b/head/x → b/x so paths are repo-relative.
  const normalised = out
    .replace(/^diff --git a\/\S+ b\/\S+$/gm, (l) =>
      l
        .replace(` a/${base}/`, " a/")
        .replace(` b/${head}/`, " b/")
        .replace(` a/${head}/`, " a/")
        .replace(` b/${base}/`, " b/"),
    )
    .replace(
      /^(---|\+\+\+) (a|b)\/(\S+)$/gm,
      (_m, pre: string, side: string, p: string) => `${pre} ${side}/${strip(p)}`,
    )
    .replace(/^rename (from|to) (\S+)$/gm, (_m, dir: string, p: string) => `rename ${dir} ${strip(p)}`);
  const sections = normalised.split(/^(?=diff --git )/m).filter((s) => s.startsWith("diff --git"));
  return parseUnifiedDiff(normalised).map((f, i) => {
    const section = sections[i] ?? "";
    const at = section.search(/^@@ /m);
    return {
      filename: f.path,
      previousFilename: f.oldPath,
      status: f.status,
      additions: f.additions,
      deletions: f.deletions,
      patch: at >= 0 ? section.slice(at).replace(/\n$/, "") : undefined,
    };
  });
}

export const snapshotDir = (caseDir: string, which: "base" | "head") => path.join(caseDir, which);
