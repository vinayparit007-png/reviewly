import Fastify from "fastify";
import { verifyWebhookSignature } from "@reviewly/github";
import type { DeliveryDedupe } from "@reviewly/queue";
import { injectTraceContext, metrics, withSpan, type Logger, type MetricsRegistry } from "@reviewly/shared";
import { routeEvent, type RoutedJob } from "./router";

export interface Enqueuer {
  enqueue(job: RoutedJob): Promise<{ jobId: string; added: boolean }>;
}

export interface ServerDeps {
  webhookSecret: string | undefined;
  appSlug: string;
  dedupe: DeliveryDedupe;
  enqueuer: Enqueuer;
  logger: Logger;
  adminToken?: string;
  metrics?: MetricsRegistry;
  /** Extra Prometheus lines (e.g. queue depths) appended to /metrics. */
  extraMetrics?: () => Promise<string>;
  /** Read-only admin data source (recent reviews, dead letters). */
  admin?: { recentReviews(): Promise<unknown>; deadLetters(): Promise<unknown> };
}

export function buildServer(deps: ServerDeps) {
  const reg = deps.metrics ?? metrics;
  // GitHub caps webhook payloads at 25 MB.
  const app = Fastify({ loggerInstance: deps.logger, bodyLimit: 25 * 1024 * 1024 });

  // Encapsulated plugin: the raw-Buffer JSON parser applies ONLY to the webhook route,
  // so admin routes keep Fastify's normal JSON parsing.
  app.register(async (scope) => {
    scope.addContentTypeParser("application/json", { parseAs: "buffer" }, (_req, body, done) =>
      done(null, body),
    );

    scope.post("/webhooks/github", async (req, reply) => {
      const raw = req.body as Buffer;
      const event = req.headers["x-github-event"] as string | undefined;
      const deliveryId = req.headers["x-github-delivery"] as string | undefined;
      const signature = req.headers["x-hub-signature-256"] as string | undefined;

      // Fail closed: with no secret configured we accept NOTHING, rather than everything.
      if (!deps.webhookSecret || !verifyWebhookSignature(deps.webhookSecret, raw, signature)) {
        reg.inc("webhooks_total", { result: "bad_signature" });
        deps.logger.warn({ deliveryId, event }, "rejected webhook: invalid signature");
        return reply.code(401).send({ error: "invalid signature" });
      }
      if (!event || !deliveryId) return reply.code(400).send({ error: "missing GitHub headers" });

      let payload: Record<string, unknown>;
      try {
        payload = JSON.parse(raw.toString("utf8"));
      } catch {
        return reply.code(400).send({ error: "invalid JSON" });
      }

      return withSpan(
        "webhook.receive",
        { "github.event": event, "github.delivery": deliveryId },
        async () => {
          // GitHub retries deliveries and you can redeliver by hand: same id → do nothing.
          if (!(await deps.dedupe.firstSeen(deliveryId))) {
            reg.inc("webhooks_total", { result: "duplicate" });
            return reply.code(200).send({ status: "duplicate" });
          }
          const jobs = routeEvent(event, payload, { appSlug: deps.appSlug, deliveryId });
          const trace = injectTraceContext();
          const results = [];
          for (const j of jobs) {
            (j.job as { trace?: Record<string, string> }).trace = trace;
            results.push({ queue: j.queue, ...(await deps.enqueuer.enqueue(j)) });
          }
          reg.inc("webhooks_total", { result: jobs.length ? "enqueued" : "ignored", event });
          deps.logger.info({ deliveryId, event, action: payload.action, jobs: results }, "webhook verified");
          // 202 Accepted: we've taken responsibility for the work, it isn't done yet.
          // Responding fast matters — GitHub times out deliveries after 10 seconds.
          return reply.code(202).send({ status: "accepted", jobs: results });
        },
      );
    });
  });

  app.get("/healthz", async () => ({ ok: true }));

  app.get("/metrics", async (_req, reply) => {
    const extra = deps.extraMetrics ? await deps.extraMetrics() : "";
    return reply.type("text/plain; version=0.0.4").send(reg.toPrometheus() + extra);
  });

  app.register(async (admin) => {
    admin.addHook("onRequest", async (req, reply) => {
      if (!deps.adminToken || req.headers.authorization !== `Bearer ${deps.adminToken}`) {
        return reply.code(401).send({ error: "unauthorized" });
      }
    });
    admin.get("/admin/reviews", async () => deps.admin?.recentReviews() ?? []);
    admin.get("/admin/dead-letters", async () => deps.admin?.deadLetters() ?? []);
  });

  return app;
}
