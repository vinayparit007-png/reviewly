import { createDb, PgReviewStore } from "@reviewly/db";
import {
  createQueues,
  createRedis,
  enqueueIndex,
  enqueueReview,
  RedisDeliveryDedupe,
  RedisLatestHeadRegistry,
} from "@reviewly/queue";
import { createLogger, getConfig, initTracing } from "@reviewly/shared";
import { buildServer, type Enqueuer } from "./server";

const config = getConfig();
const logger = createLogger("api", config.LOG_LEVEL);
initTracing("reviewly-api", {
  otlpEndpoint: config.OTEL_EXPORTER_OTLP_ENDPOINT,
  console: config.OTEL_CONSOLE,
});

if (!config.GITHUB_WEBHOOK_SECRET) {
  logger.warn("GITHUB_WEBHOOK_SECRET is not set: every webhook will be rejected with 401 (fail closed)");
}

const redis = createRedis(config.REDIS_URL);
redis.on("error", (err) => logger.error({ err: err.message }, "redis error"));
const queues = createQueues(redis, config);
const latest = new RedisLatestHeadRegistry(redis);
const { db, close: closeDb } = createDb(config.DATABASE_URL);
const reviewStore = new PgReviewStore(db);

const enqueuer: Enqueuer = {
  async enqueue(j) {
    switch (j.queue) {
      case "review":
        return enqueueReview(queues.review, latest, j.job);
      case "index":
        return { jobId: await enqueueIndex(queues.index, j.job), added: true };
      case "chat": {
        const jobId = `chat-${j.job.commentId}`;
        await queues.chat.add("chat", j.job, { jobId });
        return { jobId, added: true };
      }
      case "learn": {
        const jobId =
          j.job.kind === "reply"
            ? `learn-reply-${j.job.commentId}`
            : `learn-sweep-${j.job.owner}/${j.job.repo}#${j.job.number}-${Date.now()}`;
        await queues.learn.add("learn", j.job, { jobId });
        return { jobId, added: true };
      }
    }
  },
};

const app = buildServer({
  webhookSecret: config.GITHUB_WEBHOOK_SECRET,
  appSlug: config.GITHUB_APP_SLUG,
  dedupe: new RedisDeliveryDedupe(redis),
  enqueuer,
  logger,
  adminToken: config.ADMIN_TOKEN,
  extraMetrics: async () => {
    const lines: string[] = [];
    for (const [name, q] of Object.entries({
      review: queues.review,
      index: queues.index,
      chat: queues.chat,
      learn: queues.learn,
      dead_letter: queues.deadLetter,
    })) {
      const c = await q.getJobCounts("waiting", "active", "delayed", "failed");
      for (const [state, n] of Object.entries(c))
        lines.push(`queue_jobs{queue="${name}",state="${state}"} ${n}`);
    }
    return lines.join("\n") + "\n";
  },
  admin: {
    recentReviews: () => reviewStore.listReviews(50),
    deadLetters: async () =>
      (await queues.deadLetter.getJobs(["waiting", "completed", "failed"], 0, 50)).map((j) => j.data),
  },
});

const shutdown = async () => {
  logger.info("shutting down api");
  await app.close();
  await queues.close();
  await closeDb();
  redis.disconnect();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

app
  .listen({ port: config.API_PORT, host: "0.0.0.0" })
  .then(() => logger.info({ port: config.API_PORT }, "api listening — POST /webhooks/github"))
  .catch((err) => {
    logger.error({ err }, "api failed to start");
    process.exit(1);
  });
