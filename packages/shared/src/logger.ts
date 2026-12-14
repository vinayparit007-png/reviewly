import { pino, type Logger } from "pino";

/**
 * Structured JSON logs. Redaction is the safety net for "never log tokens or code":
 * even if someone logs a whole object by accident, these keys are replaced.
 * The primary defence is still not passing secrets/code to the logger at all.
 */
export const REDACT_PATHS = [
  "token",
  "*.token",
  "authorization",
  "*.authorization",
  "headers.authorization",
  "*.headers.authorization",
  "privateKey",
  "*.privateKey",
  "apiKey",
  "*.apiKey",
  "secret",
  "*.secret",
  "code",
  "*.code",
  "patch",
  "*.patch",
  "content",
  "*.content",
];

export function createLogger(name: string, level = process.env.LOG_LEVEL ?? "info"): Logger {
  return pino({
    name,
    level: process.env.VITEST ? "silent" : level,
    redact: { paths: REDACT_PATHS, censor: "[redacted]" },
    base: { service: name },
    timestamp: pino.stdTimeFunctions.isoTime,
  });
}

export type { Logger };
