import type { ChatJob, IndexJob, LearnJob, ReviewJob } from "@reviewly/queue";

/**
 * Map a GitHub webhook (event name + payload) to zero or more jobs. Pure function:
 * no I/O, so every routing rule is unit-testable with a JSON fixture.
 */
export type RoutedJob =
  | { queue: "review"; job: ReviewJob }
  | { queue: "index"; job: IndexJob }
  | { queue: "chat"; job: ChatJob }
  | { queue: "learn"; job: LearnJob };

export interface RouteContext {
  /** e.g. "reviewly" — we react to "@reviewly". */
  appSlug: string;
  deliveryId: string;
}

// Minimal structural types for the parts of payloads we read. We validate shape by
// optional chaining instead of trusting GitHub's full (huge) payload types.
type Any = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const REVIEW_ACTIONS = new Set(["opened", "synchronize", "reopened", "ready_for_review"]);

export function mentions(body: string | undefined, slug: string): boolean {
  if (!body) return false;
  return new RegExp(`(^|\\s)@${slug.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(body);
}

/** Bots (including us) must never trigger work — otherwise our own comments could loop. */
const isBot = (user: Any | undefined) => user?.type === "Bot" || String(user?.login ?? "").endsWith("[bot]");

export function routeEvent(event: string, payload: Any, ctx: RouteContext): RoutedJob[] {
  const installationId: number | undefined = payload.installation?.id;
  const owner: string | undefined = payload.repository?.owner?.login;
  const repo: string | undefined = payload.repository?.name;

  switch (event) {
    case "pull_request": {
      if (!installationId || !owner || !repo) return [];
      const pr = payload.pull_request;
      if (REVIEW_ACTIONS.has(payload.action) && pr?.state === "open") {
        const jobs: RoutedJob[] = [
          {
            queue: "review",
            job: {
              installationId,
              owner,
              repo,
              number: pr.number,
              headSha: pr.head.sha,
              baseSha: pr.base?.sha,
              trigger: payload.action,
              mode: "auto",
              summaryOnly: false,
              deliveryId: ctx.deliveryId,
            },
          },
        ];
        // Reactions don't produce webhooks, so a new push is our cue to sweep 👍/👎 on
        // earlier bot comments before the next review uses the learnings.
        if (payload.action === "synchronize")
          jobs.push({
            queue: "learn",
            job: { installationId, owner, repo, number: pr.number, kind: "reaction_sweep" },
          });
        return jobs;
      }
      if (payload.action === "closed")
        return [
          { queue: "learn", job: { installationId, owner, repo, number: pr.number, kind: "reaction_sweep" } },
        ];
      return [];
    }

    case "issue_comment": {
      // Issue comments fire for issues AND PRs; only PRs carry `issue.pull_request`.
      if (payload.action !== "created" || !payload.issue?.pull_request) return [];
      if (!installationId || !owner || !repo || isBot(payload.comment?.user)) return [];
      if (!mentions(payload.comment?.body, ctx.appSlug)) return [];
      return [
        {
          queue: "chat",
          job: {
            installationId,
            owner,
            repo,
            number: payload.issue.number,
            commentId: payload.comment.id,
            body: payload.comment.body,
            author: payload.comment.user.login,
            inReviewThread: false,
          },
        },
      ];
    }

    case "pull_request_review_comment": {
      if (payload.action !== "created" || !installationId || !owner || !repo) return [];
      const c = payload.comment;
      if (!c || isBot(c.user)) return [];
      const number = payload.pull_request.number;
      if (mentions(c.body, ctx.appSlug)) {
        return [
          {
            queue: "chat",
            job: {
              installationId,
              owner,
              repo,
              number,
              commentId: c.id,
              body: c.body,
              author: c.user.login,
              inReviewThread: true,
              inReplyToId: c.in_reply_to_id,
              path: c.path,
              line: c.line ?? undefined,
            },
          },
        ];
      }
      // A plain reply in a thread may be feedback on one of OUR comments; the learn
      // worker checks whether the parent was posted by the bot.
      if (c.in_reply_to_id) {
        return [
          {
            queue: "learn",
            job: {
              installationId,
              owner,
              repo,
              number,
              kind: "reply",
              commentId: c.id,
              inReplyToId: c.in_reply_to_id,
              body: c.body,
              author: c.user.login,
            },
          },
        ];
      }
      return [];
    }

    case "installation":
    case "installation_repositories": {
      if (!installationId) return [];
      const added: Any[] =
        event === "installation"
          ? payload.action === "created"
            ? (payload.repositories ?? [])
            : []
          : (payload.repositories_added ?? []);
      const ownerLogin = payload.installation?.account?.login;
      return added
        .filter((r) => r.full_name || (ownerLogin && r.name))
        .map((r) => {
          const [o, n] = String(r.full_name ?? `${ownerLogin}/${r.name}`).split("/");
          return { queue: "index", job: { installationId, owner: o!, repo: n!, ref: "HEAD" } } as RoutedJob;
        });
    }

    case "push": {
      // Keep the index of the DEFAULT branch fresh; feature-branch pushes are covered by PR events.
      if (!installationId || !owner || !repo) return [];
      const defaultBranch = payload.repository?.default_branch;
      if (payload.ref !== `refs/heads/${defaultBranch}` || payload.deleted) return [];
      return [
        { queue: "index", job: { installationId, owner, repo, ref: defaultBranch, sha: payload.after } },
      ];
    }

    default:
      return [];
  }
}
