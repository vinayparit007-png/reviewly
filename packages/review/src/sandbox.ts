import { execFile } from "node:child_process";
import { z } from "zod";
import type { RepoConfig } from "@reviewly/config";
import type { LintIssue } from "@reviewly/context";
import type { Logger } from "@reviewly/shared";

/**
 * Run linters on the PR's files inside Docker — never on the host.
 *
 * PR code is untrusted. Linters execute config files (eslint.config.js IS JavaScript),
 * plugins and sometimes the code itself. So the container gets:
 *   --network none         no exfiltration, no downloading payloads
 *   read-only bind mount   it can't modify the workspace we later read
 *   --read-only rootfs     + a small tmpfs for scratch
 *   --cap-drop ALL, no-new-privileges, non-root user
 *   --cpus / --memory / --pids-limit, plus a wall-clock kill
 * And we never install the PR's dependencies — we ship our own linters in the image
 * and run them with OUR baseline config, not the repo's executable config.
 */
export interface SandboxSettings {
  enabled: boolean;
  image: string;
  timeoutMs: number;
  cpus: string;
  memory: string;
}

const outputSchema = z.object({
  issues: z.array(
    z.object({
      tool: z.string(),
      path: z.string(),
      line: z.number().int(),
      rule: z.string(),
      message: z.string(),
      severity: z.string(),
    }),
  ),
  errors: z.array(z.string()).default([]),
});

export function buildDockerArgs(
  workspaceDir: string,
  files: string[],
  tools: string[],
  s: SandboxSettings,
): string[] {
  return [
    "run",
    "--rm",
    "--network",
    "none",
    "--read-only",
    "--tmpfs",
    "/tmp:rw,noexec,nosuid,size=128m",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--user",
    "10001:10001",
    "--cpus",
    s.cpus,
    "--memory",
    s.memory,
    "--pids-limit",
    "256",
    // --mount instead of -v: Windows paths contain ":" (C:\...) which -v would misparse.
    "--mount",
    `type=bind,source=${workspaceDir},target=/work,readonly`,
    "--workdir",
    "/work",
    s.image,
    "--tools",
    tools.join(","),
    "--",
    ...files,
  ];
}

export async function runLinters(
  workspaceDir: string,
  files: string[],
  config: RepoConfig,
  s: SandboxSettings,
  logger?: Logger,
): Promise<{ issues: LintIssue[]; ran: boolean; errors: string[] }> {
  if (!s.enabled || !files.length) return { issues: [], ran: false, errors: [] };
  const tools = Object.entries(config.tools)
    .filter(([, on]) => on)
    .map(([t]) => t);
  if (!tools.length) return { issues: [], ran: false, errors: [] };
  // Only plain relative paths reach the container's argv.
  const safeFiles = files
    .filter((f) => !f.startsWith("-") && !f.includes("..") && !f.includes("\0"))
    .slice(0, 200);

  return new Promise((resolve) => {
    execFile(
      "docker",
      buildDockerArgs(workspaceDir, safeFiles, tools, s),
      { timeout: s.timeoutMs, maxBuffer: 8 * 1024 * 1024, killSignal: "SIGKILL", windowsHide: true },
      (err, stdout) => {
        if (err && !stdout) {
          // Docker missing/not running/timeout: the review continues without lint context.
          logger?.warn(
            { err: err.message.split("\n")[0] },
            "sandboxed linters unavailable; continuing without them",
          );
          return resolve({ issues: [], ran: false, errors: [err.message.split("\n")[0]!] });
        }
        try {
          const parsed = outputSchema.parse(JSON.parse(stdout));
          resolve({ issues: parsed.issues, ran: true, errors: parsed.errors });
        } catch {
          resolve({ issues: [], ran: false, errors: ["unparseable sandbox output"] });
        }
      },
    );
  });
}
