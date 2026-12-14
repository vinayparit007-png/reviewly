import { describe, expect, it } from "vitest";
import { signWebhookBody } from "@reviewly/github";
import { MemoryDeliveryDedupe } from "@reviewly/queue";
import { createLogger, MetricsRegistry } from "@reviewly/shared";
import { routeEvent, type RoutedJob } from "./router";
import { buildServer } from "./server";

const SECRET = "s3cret";

function setup() {
  const enqueued: RoutedJob[] = [];
  const app = buildServer({
    webhookSecret: SECRET,
    appSlug: "reviewly",
    dedupe: new MemoryDeliveryDedupe(),
    enqueuer: { enqueue: async (j) => (enqueued.push(j), { jobId: "x", added: true }) },
    logger: createLogger("test"),
    metrics: new MetricsRegistry(),
  });
  return { app, enqueued };
}

const prOpened = {
  action: "opened",
  installation: { id: 42 },
  repository: { name: "app", owner: { login: "acme" }, default_branch: "main" },
  pull_request: { number: 7, state: "open", head: { sha: "abc" }, base: { sha: "def" } },
};

function post(app: ReturnType<typeof setup>["app"], body: string, headers: Record<string, string>) {
  return app.inject({
    method: "POST",
    url: "/webhooks/github",
    payload: body,
    headers: { "content-type": "application/json", ...headers },
  });
}

describe("POST /webhooks/github", () => {
  it("verifies, enqueues and returns 202", async () => {
    const { app, enqueued } = setup();
    const body = JSON.stringify(prOpened);
    const res = await post(app, body, {
      "x-github-event": "pull_request",
      "x-github-delivery": "d1",
      "x-hub-signature-256": signWebhookBody(SECRET, body),
    });
    expect(res.statusCode).toBe(202);
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]!.queue).toBe("review");
    expect(enqueued[0]!.job).toMatchObject({
      owner: "acme",
      repo: "app",
      number: 7,
      headSha: "abc",
      installationId: 42,
    });
  });

  it("rejects a bad signature with 401 and enqueues nothing", async () => {
    const { app, enqueued } = setup();
    const body = JSON.stringify(prOpened);
    const res = await post(app, body, {
      "x-github-event": "pull_request",
      "x-github-delivery": "d1",
      "x-hub-signature-256": signWebhookBody("wrong", body),
    });
    expect(res.statusCode).toBe(401);
    expect(enqueued).toHaveLength(0);
  });

  it("rejects when the signature header is missing", async () => {
    const { app } = setup();
    const res = await post(app, JSON.stringify(prOpened), {
      "x-github-event": "pull_request",
      "x-github-delivery": "d1",
    });
    expect(res.statusCode).toBe(401);
  });

  it("ignores a duplicate delivery id", async () => {
    const { app, enqueued } = setup();
    const body = JSON.stringify(prOpened);
    const headers = {
      "x-github-event": "pull_request",
      "x-github-delivery": "same",
      "x-hub-signature-256": signWebhookBody(SECRET, body),
    };
    expect((await post(app, body, headers)).statusCode).toBe(202);
    const second = await post(app, body, headers);
    expect(second.statusCode).toBe(200);
    expect(second.json()).toEqual({ status: "duplicate" });
    expect(enqueued).toHaveLength(1);
  });

  it("verifies against raw bytes even with odd whitespace", async () => {
    const { app } = setup();
    const body = `{ "action":"opened",   "installation":{"id":42},"repository":{"name":"app","owner":{"login":"acme"}},"pull_request":{"number":7,"state":"open","head":{"sha":"abc"},"base":{"sha":"def"}} }`;
    const res = await post(app, body, {
      "x-github-event": "pull_request",
      "x-github-delivery": "d9",
      "x-hub-signature-256": signWebhookBody(SECRET, body),
    });
    expect(res.statusCode).toBe(202);
  });
});

describe("routeEvent", () => {
  const ctx = { appSlug: "reviewly", deliveryId: "d" };
  const base = {
    installation: { id: 1 },
    repository: { name: "app", owner: { login: "acme" }, default_branch: "main" },
  };

  it("routes @reviewly mentions on PR comments to chat, and ignores bots", () => {
    const human = {
      ...base,
      action: "created",
      issue: { number: 3, pull_request: {} },
      comment: { id: 9, body: "@reviewly why?", user: { login: "dev", type: "User" } },
    };
    expect(routeEvent("issue_comment", human, ctx)[0]?.queue).toBe("chat");
    const bot = { ...human, comment: { ...human.comment, user: { login: "reviewly[bot]", type: "Bot" } } };
    expect(routeEvent("issue_comment", bot, ctx)).toEqual([]);
    const noMention = { ...human, comment: { ...human.comment, body: "looks good" } };
    expect(routeEvent("issue_comment", noMention, ctx)).toEqual([]);
    const onIssue = { ...human, issue: { number: 3 } };
    expect(routeEvent("issue_comment", onIssue, ctx)).toEqual([]);
  });

  it("routes thread replies to learn", () => {
    const p = {
      ...base,
      action: "created",
      pull_request: { number: 3 },
      comment: {
        id: 11,
        in_reply_to_id: 10,
        body: "this is intentional in legacy/",
        path: "legacy/a.ts",
        user: { login: "dev", type: "User" },
      },
    };
    const jobs = routeEvent("pull_request_review_comment", p, ctx);
    expect(jobs[0]?.queue).toBe("learn");
  });

  it("indexes the default branch on push, not other branches", () => {
    expect(routeEvent("push", { ...base, ref: "refs/heads/main", after: "sha1" }, ctx)[0]?.queue).toBe(
      "index",
    );
    expect(routeEvent("push", { ...base, ref: "refs/heads/feature", after: "sha1" }, ctx)).toEqual([]);
  });

  it("indexes repos when the app is installed", () => {
    const p = {
      action: "created",
      installation: { id: 5, account: { login: "acme" } },
      repositories: [{ full_name: "acme/a" }, { full_name: "acme/b" }],
    };
    expect(routeEvent("installation", p, ctx).map((j) => j.queue)).toEqual(["index", "index"]);
  });

  it("adds a reaction sweep on synchronize", () => {
    const p = { ...prOpened, action: "synchronize" };
    expect(routeEvent("pull_request", p, ctx).map((j) => j.queue)).toEqual(["review", "learn"]);
  });
});
