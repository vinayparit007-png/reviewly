import { z } from "zod";

/**
 * Queue names and job payloads shared by the producer (api) and consumers (worker).
 * Payloads are validated on BOTH sides: a job can sit in Redis across a deploy, so the
 * worker must not trust that it matches the current code's expectations.
 */
export const QUEUE = {
  review: "review",
  index: "index",
  chat: "chat",
  learn: "learn",
  deadLetter: "dead-letter",
} as const;
export type QueueName = (typeof QUEUE)[keyof typeof QUEUE];

const traceCarrier = z.record(z.string(), z.string()).optional();

export const reviewJobSchema = z.object({
  installationId: z.number().int(),
  owner: z.string(),
  repo: z.string(),
  number: z.number().int(),
  headSha: z.string(),
  baseSha: z.string().optional(),
  trigger: z.enum(["opened", "synchronize", "reopened", "ready_for_review", "command"]),
  /** auto = incremental when possible; full = ignore previous reviews (e.g. `@reviewly review`). */
  mode: z.enum(["auto", "full"]).default("auto"),
  /** Only post the summary (from `@reviewly summary`). */
  summaryOnly: z.boolean().default(false),
  deliveryId: z.string().optional(),
  trace: traceCarrier,
});
export type ReviewJob = z.infer<typeof reviewJobSchema>;

export const indexJobSchema = z.object({
  installationId: z.number().int(),
  owner: z.string(),
  repo: z.string(),
  ref: z.string(),
  sha: z.string().optional(),
  trace: traceCarrier,
});
export type IndexJob = z.infer<typeof indexJobSchema>;

export const chatJobSchema = z.object({
  installationId: z.number().int(),
  owner: z.string(),
  repo: z.string(),
  number: z.number().int(),
  commentId: z.number().int(),
  body: z.string(),
  author: z.string(),
  /** true when the mention was in an inline review thread (pull_request_review_comment). */
  inReviewThread: z.boolean().default(false),
  inReplyToId: z.number().int().optional(),
  path: z.string().optional(),
  line: z.number().int().optional(),
  trace: traceCarrier,
});
export type ChatJob = z.infer<typeof chatJobSchema>;

export const learnJobSchema = z.object({
  installationId: z.number().int(),
  owner: z.string(),
  repo: z.string(),
  number: z.number().int().optional(),
  /** reply: a human replied to a bot comment. reaction_sweep: poll reactions on bot comments. */
  kind: z.enum(["reply", "reaction_sweep"]),
  commentId: z.number().int().optional(),
  inReplyToId: z.number().int().optional(),
  body: z.string().optional(),
  author: z.string().optional(),
  trace: traceCarrier,
});
export type LearnJob = z.infer<typeof learnJobSchema>;

/**
 * Deterministic job id = idempotency. BullMQ ignores `add()` for an id it already
 * holds, so a redelivered webhook for the same head commit cannot start a second review.
 * (BullMQ forbids ":" in custom ids, hence "#" and "@".)
 */
export function reviewJobId(
  j: Pick<ReviewJob, "owner" | "repo" | "number" | "headSha">,
  suffix?: string,
): string {
  const base = `${j.owner}/${j.repo}#${j.number}@${j.headSha}`.toLowerCase();
  return suffix ? `${base}~${suffix}` : base;
}

export const indexJobId = (j: Pick<IndexJob, "owner" | "repo" | "sha" | "ref">) =>
  `${j.owner}/${j.repo}@${j.sha ?? j.ref}`.toLowerCase();
