import { execFile } from "node:child_process";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

/** A temporary checkout of one commit. Always call cleanup() — in a `finally`. */
export interface Workspace {
  dir: string;
  sha: string;
  cleanup(): Promise<void>;
}

export interface CloneOptions {
  owner: string;
  repo: string;
  /** Commit SHA, or a ref name like "main" / "HEAD". */
  ref: string;
  token: string;
  root?: string;
  timeoutMs?: number;
  /** For fork PRs: fall back to refs/pull/<n>/head if the SHA isn't fetchable directly. */
  prNumber?: number;
}

async function git(args: string[], cwd: string, env: NodeJS.ProcessEnv, timeoutMs: number) {
  const { stdout } = await run("git", args, {
    cwd,
    env,
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
  });
  return stdout.trim();
}

export async function makeTempDir(root?: string) {
  return mkdtemp(path.join(root || tmpdir(), "reviewly-"));
}

export async function removeDir(dir: string) {
  // maxRetries: on Windows, antivirus or a lingering git process can briefly lock files.
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

/**
 * Shallow-clone exactly one commit.
 *
 * Safety choices (we are checking out UNTRUSTED code):
 * - depth 1, no tags, no submodules, LFS smudge disabled: fetch only what we read.
 * - core.symlinks=false: a symlink in the PR becomes a plain text file, so
 *   `read_file("innocent.txt")` can never be redirected to /etc/passwd.
 * - the fresh `git init` has no hooks, and we never run anything from the checkout.
 * - the token goes in via GIT_CONFIG_* env vars, not the URL or argv, so it never
 *   shows up in `ps`, in .git/config, or in error messages.
 */
export async function cloneAtRef(opts: CloneOptions): Promise<Workspace> {
  const timeout = opts.timeoutMs ?? 120_000;
  const dir = await makeTempDir(opts.root);
  const basic = Buffer.from(`x-access-token:${opts.token}`).toString("base64");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    GIT_LFS_SKIP_SMUDGE: "1",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}`,
  };
  try {
    await git(["init", "-q"], dir, env, timeout);
    await git(["config", "core.symlinks", "false"], dir, env, timeout);
    await git(["config", "core.autocrlf", "false"], dir, env, timeout);
    await git(
      ["remote", "add", "origin", `https://github.com/${opts.owner}/${opts.repo}.git`],
      dir,
      env,
      timeout,
    );
    try {
      await git(
        ["fetch", "-q", "--depth", "1", "--no-tags", "--no-recurse-submodules", "origin", opts.ref],
        dir,
        env,
        timeout,
      );
    } catch (err) {
      if (!opts.prNumber) throw err;
      await git(
        ["fetch", "-q", "--depth", "1", "--no-tags", "origin", `refs/pull/${opts.prNumber}/head`],
        dir,
        env,
        timeout,
      );
    }
    await git(["checkout", "-q", "--detach", "FETCH_HEAD"], dir, env, timeout);
    const sha = await git(["rev-parse", "HEAD"], dir, env, timeout);
    return { dir, sha, cleanup: () => removeDir(dir) };
  } catch (err) {
    await removeDir(dir);
    // Never surface git's raw message (or attach it as `cause`): it can echo the remote URL/headers.
    // eslint-disable-next-line preserve-caught-error
    throw new Error(
      `git clone of ${opts.owner}/${opts.repo}@${opts.ref.slice(0, 12)} failed: ${(err as { code?: string }).code ?? "error"}`,
    );
  }
}

/** Copy a local directory into a temp workspace (evals, tests, local CLI runs). */
export async function workspaceFromDirectory(
  source: string,
  sha = "local",
  root?: string,
): Promise<Workspace> {
  const dir = await makeTempDir(root);
  await cp(source, dir, {
    recursive: true,
    verbatimSymlinks: true,
    filter: (src) => !src.includes(`${path.sep}.git${path.sep}`) && !src.endsWith(`${path.sep}.git`),
  });
  return { dir, sha, cleanup: () => removeDir(dir) };
}

/** List tracked files (falls back to a directory walk when the folder isn't a git repo). */
export async function listWorkspaceFiles(dir: string): Promise<string[]> {
  try {
    const out = await git(["ls-files", "-z"], dir, process.env, 30_000);
    const files = out.split("\0").filter(Boolean);
    if (files.length) return files;
  } catch {
    /* not a git checkout */
  }
  const { readdir } = await import("node:fs/promises");
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  return entries
    .filter((e) => e.isFile())
    .map((e) => path.relative(dir, path.join(e.parentPath, e.name)).split(path.sep).join("/"))
    .filter((p) => !p.startsWith(".git/") && !p.includes("node_modules/"));
}
