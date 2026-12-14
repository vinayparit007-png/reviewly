import { existsSync, statSync } from "node:fs";
import path from "node:path";
import { parseArgs, type ParseArgsOptionsConfig } from "node:util";
import { createLogger, findRepoRoot, getConfig } from "@reviewly/shared";
import { createRuntime } from "../runtime";

/**
 * Shared bootstrap for developer CLIs. They use the same runtime as the worker, so
 * "it works in the CLI" means "it works in production" — just with a terminal instead
 * of a queue. Postgres is used when reachable, otherwise in-memory stores.
 */
export async function cliRuntime() {
  const config = getConfig();
  const logger = createLogger("cli", process.env.LOG_LEVEL ?? "warn");
  const rt = await createRuntime(config, logger, { allowMemoryStores: true });
  return { config, logger, rt };
}

export function args<T extends ParseArgsOptionsConfig>(options: T) {
  return parseArgs({ args: process.argv.slice(2), options, allowPositionals: true });
}

/** Positional paths are relative to where the user ran `pnpm`, not to the repo root. */
export function resolveUserPath(p: string): string {
  const cwd = process.env.INIT_CWD ?? process.cwd();
  return path.resolve(cwd, p);
}

export const isDir = (p: string) => existsSync(p) && statSync(p).isDirectory();

/** A stable repo key for a local folder: "local/<folder-name>". */
export const localRepoKey = (dir: string) => `local/${path.basename(dir).toLowerCase()}`;

export function die(msg: string): never {
  console.error(`\n✖ ${msg}\n`);
  process.exit(1);
}

export const repoRoot = findRepoRoot();
