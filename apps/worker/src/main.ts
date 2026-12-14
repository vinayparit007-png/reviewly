import Fastify from "fastify";
import { UnrecoverableError, Worker, type Job } from "bullmq";
import { indexRepository } from "@reviewly/indexer";
import {
  attachDeadLetter,
  chatJobSchema,
  createQueues,
  createRedis,
  enqueueReview,
  indexJobSchema,
  learnJobSchema,
  QUEUE,
  RedisLatestHeadRegistry,
  reviewJobSchema,
} from "@reviewly/queue";
import { handleChat, handleLearn, runReview } from "@reviewly/review";
import {
  createLogger,
  getConfig,
  initTracing,
  isRetryable,
  metrics,
  prKey,
  repoKey,
  withExtractedContext,
  withSpan,
} from "@reviewly/shared";
import { createRuntime } from "./runtime";

const config = getConfig();
const logger = createLogger("worker", config.LOG_LEVEL);
initTracing("reviewly-worker", {
  otlpEndpoint: config.OTEL_EXPORTER_OTLP_ENDPOINT,
  console: config.OTEL_CONSOLE,
});

const rt = await createRuntime(config, logger, { allowMemoryStores: true });
const redis = createRedis(config.REDIS_URL);
redis.on("error", (err) => logger.error({ err: err.message }, "redis error"));
const queues = createQueues(redis, config);
const latest = new RedisLatestHeadRegistry(redis);

/**
 * Wrap a processor: validate the payload, join the webhook's trace, time it, and
 * translate "don't retry" errors into BullMQ's UnrecoverableError so they skip backoff.
 */
function processor<T>(
  name: string,
  schema: { parse(d: unknown): T },
  fn: (data: T, job: Job) => Promise<unknown>,
) {
  return async (job: Job) => {
    const data = schema.parse(job.data);
    const started = performance.now();
    return withExtractedContext((job.data as { trace?: Record<string, string> }).trace, () =>
      withSpan(`job.${name}`, { "job.id": job.id ?? "", "job.attempt": job.attemptsMade + 1 }, async () => {
        try {
          const res = await fn(data, job);
          metrics.inc("jobs_total", { queue: name, result: "ok" });
          return res;
        } catch (err) {
          metrics.inc("jobs_total", { queue: name, result: "error" });
          logger.error(
            { queue: name, jobId: job.id, attempt: job.attemptsMade + 1, err: (err as Error).message },
            "job failed",
          );
          if (!isRetryable(err)) throw new UnrecoverableError((err as Error).message);
          throw err;
        } finally {
          metrics.observe("job_duration_ms", performance.now() - started, { queue: name });
        }
      }),
    );
  };
}

const workerOpts = (concurrency: number) => ({
  connection: redis,
  concurrency,
  // A review can hold the event loop briefly (tree-sitter parsing); a generous lock
  // avoids BullMQ wrongly declaring the job "stalled" and running it twice.
  lockDuration: 120_000,
  maxStalledCount: 1,
});

const reviewWorker = new Worker(
  QUEUE.review,
  processor("review", reviewJobSchema, async (job, bull) => {
    const attempts = bull.opts.attempts ?? 1;
    return runReview(
      {
        config,
        gh: rt.github(job.installationId),
        stores: rt.stores,
        llm: rt.llm,
        logger,
        // Superseded = Redis says a newer head was enqueued for this PR.
        isStale: async () => {
          const newest = await latest.getLatest(prKey(job));
          return newest !== null && newest !== job.headSha;
        },
        openWorkspace: rt.openWorkspace(job.installationId),
        lint: rt.lint,
        jobId: `${bull.id}#${bull.attemptsMade + 1}`,
        attempt: bull.attemptsMade + 1,
        isFinalAttempt: bull.attemptsMade + 1 >= attempts,
        llmAvailable: rt.llmAvailable,
      },
      job,
    );
  }),
  workerOpts(config.REVIEW_CONCURRENCY),
);

const indexWorker = new Worker(
  QUEUE.index,
  processor("index", indexJobSchema, async (job) => {
    const ws = await rt.openWorkspace(job.installationId)({
      owner: job.owner,
      repo: job.repo,
      sha: job.sha ?? job.ref,
    });
    try {
      return await indexRepository({
        repo: repoKey(job),
        dir: ws.dir,
        sha: ws.sha,
        store: rt.stores.index,
        embedder: rt.llm,
        logger,
      });
    } finally {
      await ws.cleanup();
    }
  }),
  workerOpts(config.INDEX_CONCURRENCY),
);

const chatWorker = new Worker(
  QUEUE.chat,
  processor("chat", chatJobSchema, (job) =>
    handleChat(
      {
        config,
        gh: rt.github(job.installationId),
        stores: rt.stores,
        llm: rt.llm,
        logger,
        openWorkspace: rt.openWorkspace(job.installationId) as never,
        enqueueReview: async (review, suffix) =>
          void (await enqueueReview(queues.review, latest, review, { idSuffix: suffix })),
        llmAvailable: rt.llmAvailable,
      },
      job,
    ),
  ),
  workerOpts(config.CHAT_CONCURRENCY),
);

const learnWorker = new Worker(
  QUEUE.learn,
  processor("learn", learnJobSchema, (job) =>
    handleLearn({ config, gh: rt.github(job.installationId), stores: rt.stores, llm: rt.llm, logger }, job),
  ),
  workerOpts(config.LEARN_CONCURRENCY),
);

const workers = [reviewWorker, indexWorker, chatWorker, learnWorker];
for (const w of workers) {
  attachDeadLetter(w, queues.deadLetter, (job, err) =>
    logger.error({ queue: job.queueName, jobId: job.id, err: err.message }, "job moved to dead-letter queue"),
  );
  w.on("error", (err) => logger.error({ err: err.message }, "worker error"));
}

// Small HTTP server for Prometheus scraping (+ queue depth gauges).
const metricsServer = Fastify();
metricsServer.get("/metrics", async (_req, reply) => {
  for (const [name, q] of Object.entries({
    review: queues.review,
    index: queues.index,
    chat: queues.chat,
    learn: queues.learn,
  })) {
    const counts = await q.getJobCounts("waiting", "active", "delayed", "failed");
    for (const [state, n] of Object.entries(counts)) metrics.set("queue_jobs", n, { queue: name, state });
  }
  return reply.type("text/plain; version=0.0.4").send(metrics.toPrometheus());
});
metricsServer.get("/healthz", async () => ({ ok: true, llm: rt.llmMode }));
await metricsServer.listen({ port: config.WORKER_METRICS_PORT, host: "0.0.0.0" });

logger.info(
  {
    llm: rt.llmMode,
    concurrency: { review: config.REVIEW_CONCURRENCY, index: config.INDEX_CONCURRENCY },
    metricsPort: config.WORKER_METRICS_PORT,
  },
  "worker started",
);

const shutdown = async () => {
  logger.info("shutting down worker (finishing active jobs)…");
  // close() waits for in-flight jobs, so a deploy doesn't kill a review mid-post.
  await Promise.all(workers.map((w) => w.close()));
  await metricsServer.close();
  await queues.close();
  await rt.close();
  redis.disconnect();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
