import { Queue, type Job, type JobsOptions, type Worker } from "bullmq";
import { Redis } from "ioredis";
import { prKey, type AppConfig } from "@reviewly/shared";
import {
  QUEUE,
  indexJobId,
  reviewJobId,
  type ChatJob,
  type IndexJob,
  type LearnJob,
  type ReviewJob,
} from "./jobs";
import type { LatestHeadRegistry } from "./state";

export function createRedis(url: string): Redis {
  // BullMQ workers use blocking commands; maxRetriesPerRequest must be null for them.
  return new Redis(url, { maxRetriesPerRequest: null });
}

export function defaultJobOptions(config: AppConfig): JobsOptions {
  return {
    attempts: config.JOB_ATTEMPTS,
    // Exponential backoff: 5s, 10s, 20s... gives GitHub/OpenAI hiccups time to clear
    // without hammering them.
    backoff: { type: "exponential", delay: config.JOB_BACKOFF_MS },
    // Keep finished jobs around for a while: their ids are what make re-adds no-ops.
    removeOnComplete: { age: 24 * 3600, count: 5000 },
    removeOnFail: { age: 7 * 24 * 3600 },
  };
}

export interface Queues {
  review: Queue<ReviewJob>;
  index: Queue<IndexJob>;
  chat: Queue<ChatJob>;
  learn: Queue<LearnJob>;
  deadLetter: Queue;
  close(): Promise<void>;
}

export function createQueues(connection: Redis, config: AppConfig): Queues {
  const defaultJobOptionsValue = defaultJobOptions(config);
  const mk = <T>(name: string) =>
    new Queue<T>(name, { connection, defaultJobOptions: defaultJobOptionsValue });
  const q = {
    review: mk<ReviewJob>(QUEUE.review),
    index: mk<IndexJob>(QUEUE.index),
    chat: mk<ChatJob>(QUEUE.chat),
    learn: mk<LearnJob>(QUEUE.learn),
    deadLetter: new Queue(QUEUE.deadLetter, { connection }),
  };
  return {
    ...q,
    async close() {
      await Promise.all(Object.values(q).map((x) => x.close()));
    },
  };
}

/**
 * Enqueue a review and supersede older work for the same PR:
 *  1. record the new head as "latest" — running jobs for older SHAs see this and stop;
 *  2. remove a still-WAITING job for the previous SHA (it never needs to start);
 *  3. add the new job with a deterministic id (duplicate deliveries become no-ops).
 */
export async function enqueueReview(
  queue: Queue<ReviewJob>,
  latest: LatestHeadRegistry,
  job: ReviewJob,
  opts: { idSuffix?: string } = {},
): Promise<{ jobId: string; added: boolean }> {
  const key = prKey(job);
  const previous = await latest.getLatest(key);
  await latest.setLatest(key, job.headSha);
  if (previous && previous !== job.headSha) {
    const old = await queue.getJob(reviewJobId({ ...job, headSha: previous }));
    const state = await old?.getState();
    if (old && (state === "waiting" || state === "delayed" || state === "prioritized")) await old.remove();
  }
  const jobId = reviewJobId(job, opts.idSuffix);
  const existing = await queue.getJob(jobId);
  if (existing) return { jobId, added: false };
  await queue.add("review", job, { jobId });
  return { jobId, added: true };
}

export async function enqueueIndex(queue: Queue<IndexJob>, job: IndexJob) {
  const jobId = indexJobId(job);
  await queue.add("index", job, { jobId });
  return jobId;
}

/**
 * BullMQ has no built-in dead-letter queue. When a job has used all its attempts we
 * copy it to `dead-letter` with the error, so failures are inspectable and replayable
 * instead of silently aging out.
 */
export function attachDeadLetter(worker: Worker, dlq: Queue, onDead?: (job: Job, err: Error) => void) {
  worker.on("failed", async (job, err) => {
    if (!job) return;
    const attempts = job.opts.attempts ?? 1;
    // UnrecoverableError = we told BullMQ "do not retry", so it is dead on the first failure.
    const exhausted = job.attemptsMade >= attempts || err.name === "UnrecoverableError";
    if (!exhausted) return;
    await dlq.add(
      `${job.queueName}:dead`,
      {
        queue: job.queueName,
        jobId: job.id,
        data: job.data,
        error: err.message,
        failedAt: new Date().toISOString(),
      },
      { removeOnComplete: false, removeOnFail: false },
    );
    onDead?.(job, err);
  });
}
