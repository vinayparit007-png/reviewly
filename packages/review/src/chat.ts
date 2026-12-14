import { truncateToTokens } from "@reviewly/context";
import { MemoryCodeIndexStore, type Stores } from "@reviewly/db";
import { fileDiffFromGitHub, filterAndRankFiles, renderFileForLlm } from "@reviewly/diff";
import type { GitHubClient } from "@reviewly/github";
import { indexRepository, LayeredIndex, type Workspace } from "@reviewly/indexer";
import { formatLearnings } from "@reviewly/learnings";
import type { ChatJob, ReviewJob } from "@reviewly/queue";
import { DEFAULT_REPO_CONFIG } from "@reviewly/config";
import { fenceUntrusted, repoKey, type AppConfig, type Logger, type PrRef } from "@reviewly/shared";
import { runAgent } from "./agent";
import type { LlmService } from "./llm";
import { findSummaryComment, upsertSummaryComment } from "./post";
import { loadPrompt, resolvePromptVersions, type PromptVersions } from "./prompts";
import {
  readPrState,
  renderPlaceholderSummary,
  sanitizeModelText,
  SUMMARY_MARKER,
  writePrState,
} from "./render";
import { chatReplySchema } from "./schemas";
import { createReviewTools } from "./tools";

export type Command =
  | { kind: "review" }
  | { kind: "summary" }
  | { kind: "ignore" }
  | { kind: "learnings" }
  | { kind: "forget"; id: number }
  | { kind: "help" }
  | { kind: "question"; text: string };

/** Parse "@reviewly <command|question>". Only the text after the FIRST mention counts. */
export function parseCommand(body: string, slug: string): Command {
  const m = new RegExp(`@${slug}\\b([\\s\\S]*)`, "i").exec(body);
  const rest = (m?.[1] ?? "").trim();
  const word = rest.split(/\s+/)[0]?.toLowerCase() ?? "";
  if (word === "review" && rest.split(/\s+/).length <= 2) return { kind: "review" };
  if (word === "summary" && rest.split(/\s+/).length <= 2) return { kind: "summary" };
  if (word === "ignore" && rest.split(/\s+/).length <= 3) return { kind: "ignore" };
  if (word === "learnings") return { kind: "learnings" };
  if (word === "forget") {
    const id = Number(rest.split(/\s+/)[1]?.replace("#", ""));
    if (Number.isInteger(id)) return { kind: "forget", id };
  }
  if (word === "help" || !rest) return { kind: "help" };
  return { kind: "question", text: rest };
}

const HELP = [
  "**Reviewly commands**",
  "- `@reviewly review` — run a full review of the latest commit now",
  "- `@reviewly summary` — regenerate only the summary comment",
  "- `@reviewly ignore` — stop automatic reviews on this PR",
  "- `@reviewly learnings` — list rules I learned from your feedback",
  "- `@reviewly forget <#>` — delete a learned rule",
  "- `@reviewly <question>` — ask anything about this PR's code",
].join("\n");

export interface ChatDeps {
  config: AppConfig;
  gh: GitHubClient;
  stores: Stores;
  llm: LlmService;
  logger: Logger;
  openWorkspace: (args: { owner: string; repo: string; sha: string; prNumber: number }) => Promise<Workspace>;
  enqueueReview: (job: ReviewJob, idSuffix: string) => Promise<void>;
  promptVersions?: Partial<PromptVersions>;
  llmAvailable?: boolean;
}

export async function handleChat(
  deps: ChatDeps,
  job: ChatJob,
): Promise<{ command: Command["kind"]; replied: boolean }> {
  const ref: PrRef = { owner: job.owner, repo: job.repo, number: job.number };
  const repo = repoKey(ref);
  const cmd = parseCommand(job.body, deps.config.GITHUB_APP_SLUG);
  const log = deps.logger.child({ chat: job.commentId, command: cmd.kind });
  // 👀 = "I saw this" — instant feedback while the job runs.
  if (!job.inReviewThread) await deps.gh.addIssueCommentReaction(ref, job.commentId, "eyes").catch(() => {});

  const reply = async (body: string) => {
    if (job.inReviewThread) await deps.gh.replyToReviewComment(ref, job.inReplyToId ?? job.commentId, body);
    else {
      const quote = job.body.split("\n")[0]!.slice(0, 200);
      await deps.gh.createIssueComment(ref, `> @\u200b${job.author}: ${quote}\n\n${body}`);
    }
  };

  switch (cmd.kind) {
    case "help":
      await reply(HELP);
      return { command: cmd.kind, replied: true };

    case "review":
    case "summary": {
      const pull = await deps.gh.getPull(ref);
      await deps.enqueueReview(
        {
          installationId: job.installationId,
          owner: job.owner,
          repo: job.repo,
          number: job.number,
          headSha: pull.headSha,
          baseSha: pull.baseSha,
          trigger: "command",
          mode: "full",
          summaryOnly: cmd.kind === "summary",
        },
        `cmd${job.commentId}`,
      );
      await reply(
        cmd.kind === "review"
          ? `👍 Starting a full review of \`${pull.headSha.slice(0, 7)}\`.`
          : "👍 Regenerating the summary.",
      );
      return { command: cmd.kind, replied: true };
    }

    case "ignore": {
      // State lives in a hidden marker on the summary comment: no extra table, visible on the PR.
      const existing = await findSummaryComment(deps.gh, ref);
      const pull = await deps.gh.getPull(ref);
      const state = { ...(existing ? readPrState(existing.body) : {}), ignored: true };
      const body = existing
        ? existing.body.replace(/<!-- reviewly:state \{.*?\} -->/, "") + `\n${writePrState(state)}`
        : renderPlaceholderSummary(pull.headSha, state).replace(
            /⏳.*\n/,
            "Automatic reviews are paused for this PR.\n",
          );
      await upsertSummaryComment(
        deps.gh,
        ref,
        body.includes(SUMMARY_MARKER) ? body : `${SUMMARY_MARKER}\n${body}`,
        existing?.id,
      );
      await reply(
        "OK — I won't review new pushes to this PR automatically. Comment `@reviewly review` to review it anyway.",
      );
      return { command: cmd.kind, replied: true };
    }

    case "learnings":
      await reply(formatLearnings(await deps.stores.learnings.listLearnings(repo)));
      return { command: cmd.kind, replied: true };

    case "forget": {
      const ok = await deps.stores.learnings.deactivateLearning(repo, cmd.id);
      await reply(ok ? `🗑️ Forgot rule #${cmd.id}.` : `I couldn't find rule #${cmd.id}.`);
      return { command: cmd.kind, replied: true };
    }

    case "question": {
      if (deps.llmAvailable === false) {
        await reply("I can't answer questions yet: no OpenAI API key is configured for this installation.");
        return { command: cmd.kind, replied: true };
      }
      const answer = await answerQuestion(deps, job, ref, cmd.text, log);
      await reply(answer);
      return { command: cmd.kind, replied: true };
    }
  }
}

async function answerQuestion(
  deps: ChatDeps,
  job: ChatJob,
  ref: PrRef,
  question: string,
  log: Logger,
): Promise<string> {
  const repo = repoKey(ref);
  const versions = resolvePromptVersions(deps.promptVersions);
  const pull = await deps.gh.getPull(ref);
  const files = (await deps.gh.listPullFiles(ref)).map(fileDiffFromGitHub);
  const { kept } = filterAndRankFiles(files, DEFAULT_REPO_CONFIG, { maxFiles: 40 });
  // Thread context: when asked in an inline thread, the file and the comment being discussed matter most.
  let thread = "";
  if (job.inReviewThread && job.inReplyToId) {
    const parent = (await deps.gh.listReviewComments(ref)).find((c) => c.id === job.inReplyToId);
    if (parent)
      thread = fenceUntrusted(
        `${parent.path}:${parent.line ?? "?"} — comment by ${parent.user}:\n${parent.body}`,
        "review thread",
      );
  }
  const focus = job.path ? kept.filter((f) => f.path === job.path) : kept;
  const diff = truncateToTokens(focus.map(renderFileForLlm).join("\n\n"), 8000);

  const ws = await deps.openWorkspace({
    owner: ref.owner,
    repo: ref.repo,
    sha: pull.headSha,
    prNumber: ref.number,
  });
  try {
    const overlay = new MemoryCodeIndexStore();
    await indexRepository({
      repo,
      dir: ws.dir,
      sha: pull.headSha,
      store: overlay,
      embedder: deps.llm,
      only: kept.map((f) => f.path),
    });
    const changed = new Set(files.map((f) => f.path));
    const index = new LayeredIndex(deps.stores.index, overlay, changed);
    const run = await runAgent({
      llm: deps.llm.withContext({ installationId: job.installationId, repo }),
      purpose: "chat",
      model: deps.config.MODEL_STRONG,
      promptVersion: versions.chat,
      system: loadPrompt("chat", versions.chat),
      user: [
        `# Pull request: ${pull.title}`,
        thread && `# Thread\n${thread}`,
        `# Diff${job.path ? ` of ${job.path}` : ""}`,
        fenceUntrusted(diff, "diff"),
        `# Question from @${job.author}`,
        fenceUntrusted(question, "question"),
      ]
        .filter(Boolean)
        .join("\n\n"),
      tools: createReviewTools({ workspaceDir: ws.dir, repo, index, embedder: deps.llm, lint: [] }),
      final: { name: "reply", description: "Post your final answer.", schema: chatReplySchema },
      limits: {
        maxSteps: Math.min(8, deps.config.AGENT_MAX_STEPS),
        maxTokens: deps.config.AGENT_MAX_TOKENS / 2,
        timeoutMs: deps.config.AGENT_TIMEOUT_MS,
      },
      logger: log,
    });
    return run.result
      ? sanitizeModelText(run.result.body)
      : "Sorry — I couldn't produce a reliable answer to that. Try rephrasing or pointing me at a file.";
  } finally {
    await ws.cleanup().catch(() => {});
  }
}
