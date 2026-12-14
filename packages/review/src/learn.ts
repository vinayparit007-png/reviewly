import type { Stores } from "@reviewly/db";
import type { GitHubClient } from "@reviewly/github";
import { learnFromDownvote, learnFromReply, type LearnDeps, type RuleExtractor } from "@reviewly/learnings";
import type { LearnJob } from "@reviewly/queue";
import { fenceUntrusted, metrics, repoKey, type AppConfig, type Logger } from "@reviewly/shared";
import type { LlmService } from "./llm";
import { loadPrompt, resolvePromptVersions, type PromptVersions } from "./prompts";
import { sanitizeModelText } from "./render";
import { learningRuleSchema } from "./schemas";

/** The cheap model distils feedback into a rule (or decides there is nothing to learn). */
export function makeRuleExtractor(llm: LlmService, model: string, version: string): RuleExtractor {
  return async ({ comment, reply, reaction }) => {
    const { data } = await llm.structured({
      purpose: "learn",
      model,
      promptVersion: version,
      system: loadPrompt("learn", version),
      user: [
        "# Bot comment",
        fenceUntrusted(
          `File: ${comment.path}:${comment.line}\nCategory: ${comment.category} (${comment.severity})\nTitle: ${comment.title}\n\n${comment.body}`,
          "bot comment",
        ),
        "# Developer feedback",
        reply
          ? fenceUntrusted(reply, "reply")
          : `Reaction: ${reaction === "-1" ? "👎" : "none"} (no reply text)`,
      ].join("\n\n"),
      schema: learningRuleSchema,
      schemaName: "learning_rule",
      maxOutputTokens: 500,
    });
    return data;
  };
}

export interface LearnHandlerDeps {
  config: AppConfig;
  gh: GitHubClient;
  stores: Stores;
  llm: LlmService;
  logger: Logger;
  promptVersions?: Partial<PromptVersions>;
}

export async function handleLearn(deps: LearnHandlerDeps, job: LearnJob): Promise<{ learned: number }> {
  const repo = repoKey(job);
  const versions = resolvePromptVersions(deps.promptVersions);
  const llm = deps.llm.withContext({ installationId: job.installationId, repo });
  const learnDeps: LearnDeps = {
    reviews: deps.stores.reviews,
    learnings: deps.stores.learnings,
    embedder: llm,
    extract: makeRuleExtractor(llm, deps.config.MODEL_CHEAP, versions.learn),
  };
  const ref = { owner: job.owner, repo: job.repo, number: job.number ?? 0 };

  if (job.kind === "reply" && job.inReplyToId && job.commentId && job.body && job.author) {
    const res = await learnFromReply(learnDeps, {
      repo,
      inReplyToId: job.inReplyToId,
      commentId: job.commentId,
      body: job.body,
      author: job.author,
    });
    deps.logger.info({ repo, reason: res.reason }, "processed reply feedback");
    if (res.learning && job.number) {
      // Close the loop visibly: the human sees exactly what was learned and how to undo it.
      await deps.gh.replyToReviewComment(
        ref,
        job.inReplyToId,
        `📝 Thanks — I'll remember: _${sanitizeModelText(res.learning.rule)}_${res.learning.pathGlob ? ` (applies to \`${res.learning.pathGlob}\`)` : ""}. See all rules with \`@reviewly learnings\`, remove with \`@reviewly forget ${res.learning.id}\`.`,
      );
      metrics.inc("learnings_stored_total", { source: "reply" });
      return { learned: 1 };
    }
    return { learned: 0 };
  }

  if (job.kind === "reaction_sweep" && job.number) {
    // GitHub sends NO webhook for reactions, so we poll the reactions on our own comments
    // when something else happens on the PR (a push, close).
    const posted = (await deps.stores.reviews.listPostedComments(repo, job.number)).filter(
      (p) => p.githubCommentId,
    );
    let learned = 0;
    for (const c of posted.slice(-50)) {
      const reactions = await deps.gh.listReviewCommentReactions(ref, c.githubCommentId!);
      for (const r of reactions) {
        if (r.user === deps.gh.botLogin) continue;
        if (r.content === "+1") {
          if (
            await deps.stores.reviews.recordFeedback({
              repo,
              githubCommentId: c.githubCommentId!,
              kind: "reaction_up",
              author: r.user,
            })
          )
            metrics.inc("feedback_total", { kind: "up" });
        } else if (r.content === "-1") {
          metrics.inc("feedback_total", { kind: "down" });
          const res = await learnFromDownvote(learnDeps, { repo, comment: c, author: r.user });
          if (res.learning) learned++;
        }
      }
    }
    deps.logger.info({ repo, pr: job.number, comments: posted.length, learned }, "reaction sweep done");
    return { learned };
  }
  return { learned: 0 };
}
