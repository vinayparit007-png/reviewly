import { loadRepoConfig, type RepoConfig } from "@reviewly/config";
import {
  buildContextPack,
  clearLineCache,
  countTokens,
  truncateToTokens,
  type Compressor,
  type LintIssue,
} from "@reviewly/context";
import { MemoryCodeIndexStore, type Stores } from "@reviewly/db";
import {
  buildLineMap,
  fileDiffFromGitHub,
  filterAndRankFiles,
  renderFileForLlm,
  type FileDiff,
  type LineMap,
  type SkippedFile,
} from "@reviewly/diff";
import type { GitHubClient, PullRequestInfo } from "@reviewly/github";
import { indexRepository, LayeredIndex, type Workspace } from "@reviewly/indexer";
import { applicableLearnings } from "@reviewly/learnings";
import type { ReviewJob } from "@reviewly/queue";
import {
  BudgetExceededError,
  CostMeter,
  fenceUntrusted,
  metrics,
  prKey,
  repoKey,
  StaleJobError,
  withSpan,
  type AppConfig,
  type Embedder,
  type Logger,
  type PrRef,
  type ReviewState,
} from "@reviewly/shared";
import { runAgent } from "./agent";
import {
  applyLearnings,
  dedupeFindings,
  deterministicFilter,
  DropCounter,
  embedFindings,
  finalizeFindings,
  judgeFindings,
} from "./judge";
import type { LlmService } from "./llm";
import { findSummaryComment, postReview, upsertSummaryComment } from "./post";
import { loadPrompt, resolvePromptVersions, type PromptVersions } from "./prompts";
import { readPrState, renderPlaceholderSummary, renderSummaryComment, type PrState } from "./render";
import { submitFindingsSchema, type Finding, type Summary } from "./schemas";
import { fallbackSummary, runSummaryPass } from "./summary";
import { createReviewTools } from "./tools";

export const CHECK_RUN_NAME = "Reviewly";

export interface ReviewDeps {
  config: AppConfig;
  gh: GitHubClient;
  stores: Stores;
  llm: LlmService;
  logger: Logger;
  /** true when a newer head SHA has been queued for this PR. */
  isStale: () => Promise<boolean>;
  openWorkspace: (args: { owner: string; repo: string; sha: string; prNumber: number }) => Promise<Workspace>;
  lint?: (dir: string, files: string[], cfg: RepoConfig) => Promise<{ issues: LintIssue[]; ran: boolean }>;
  embedder?: Embedder;
  promptVersions?: Partial<PromptVersions>;
  /** Unique per attempt so a retried job gets a fresh review row. */
  jobId: string;
  attempt?: number;
  isFinalAttempt?: boolean;
  /** false → no OpenAI key: post a placeholder summary and stop (lets the plumbing run end to end). */
  llmAvailable?: boolean;
}

export interface ReviewOutcome {
  reviewId: number | null;
  state: ReviewState;
  mode: "full" | "incremental" | "summary";
  proposed: number;
  posted: number;
  overflow: number;
  dropped: Record<string, number>;
  costUsd: number;
  notes: string[];
  reason?: string;
  postedFindings: Finding[];
  timings: Record<string, number>;
}

const startOfUtcDay = () => {
  const d = new Date();
  d.setUTCHours(0, 0, 0, 0);
  return d;
};

const addedLineSet = (f: FileDiff) =>
  new Set(f.hunks.flatMap((h) => h.lines.filter((l) => l.type === "add").map((l) => l.newLine!)));

/** Split files into batches whose rendered diffs fit `maxTokens`, so huge PRs become several agent runs. */
export function groupFilesByBudget(files: FileDiff[], maxTokens: number): FileDiff[][] {
  const groups: FileDiff[][] = [];
  let cur: FileDiff[] = [];
  let used = 0;
  for (const f of files) {
    const t = countTokens(renderFileForLlm(f));
    if (cur.length && used + t > maxTokens) {
      groups.push(cur);
      cur = [];
      used = 0;
    }
    cur.push(f);
    used += t;
  }
  if (cur.length) groups.push(cur);
  return groups;
}

/** Use the cheap model to shrink big code blocks; fall back to truncation if anything goes wrong. */
export function llmCompressor(llm: LlmService, model: string, version: string, logger?: Logger): Compressor {
  return async (item, target) => {
    if (!["enclosing", "types", "semantic"].includes(item.section))
      return truncateToTokens(item.content, target);
    try {
      const res = await llm.chat({
        purpose: "compress",
        model,
        promptVersion: version,
        maxOutputTokens: target,
        messages: [
          { role: "system", content: loadPrompt("compress", version) },
          {
            role: "user",
            content: `Focus: ${item.title}\nTarget size: about ${target} tokens.\n\n${item.content}`,
          },
        ],
      });
      const out = res.content ?? "";
      return countTokens(out) <= target && out.trim() ? out : truncateToTokens(item.content, target);
    } catch (err) {
      logger?.warn({ err: (err as Error).message }, "compression failed; truncating");
      return truncateToTokens(item.content, target);
    }
  };
}

function renderReviewTask(args: {
  pr: PullRequestInfo;
  summary: Summary;
  mode: string;
  fromSha: string | null;
  files: FileDiff[];
  context: string;
  batch: string;
}): string {
  return [
    "# Pull request",
    fenceUntrusted(`Title: ${args.pr.title}\n\n${args.pr.body || "(no description)"}`, "pr description"),
    `# Intent (from the summary pass)\n${args.summary.intent}`,
    `# Review scope\n${
      args.mode === "incremental"
        ? `INCREMENTAL review: the author pushed new commits since ${args.fromSha?.slice(0, 7)}. Only comment on lines changed in those new commits; earlier code was already reviewed.`
        : "Full review of the pull request."
    }`,
    `# Files in this batch ${args.batch}\n${args.files.map((f) => `- ${f.path}`).join("\n")}`,
    "# Context",
    args.context,
    "Investigate with the tools as needed, then call submit_findings.",
  ].join("\n\n");
}

export async function runReview(deps: ReviewDeps, job: ReviewJob): Promise<ReviewOutcome> {
  const { config: cfg, gh, stores } = deps;
  const ref: PrRef = { owner: job.owner, repo: job.repo, number: job.number };
  const repo = repoKey(ref);
  const log = deps.logger.child({ pr: prKey(ref), sha: job.headSha.slice(0, 7) });
  const versions = resolvePromptVersions(deps.promptVersions);
  const timings: Record<string, number> = {};
  const drops = new DropCounter();
  const notes: string[] = [];
  const outcome: ReviewOutcome = {
    reviewId: null,
    state: "queued",
    mode: job.summaryOnly ? "summary" : "full",
    proposed: 0,
    posted: 0,
    overflow: 0,
    dropped: drops.counts as Record<string, number>,
    costUsd: 0,
    notes,
    postedFindings: [],
    timings,
  };

  // Idempotency: this exact commit was already reviewed (redelivered webhook, retried job).
  const last = await stores.reviews.lastCompletedReview(repo, job.number);
  if (last && last.headSha === job.headSha && job.trigger !== "command") {
    log.info("head already reviewed; nothing to do");
    return { ...outcome, state: "done", reason: "already reviewed" };
  }

  const review = await stores.reviews.createReview({
    jobId: deps.jobId,
    installationId: job.installationId,
    repo,
    prNumber: job.number,
    headSha: job.headSha,
    baseSha: job.baseSha ?? null,
    mode: outcome.mode,
  });
  outcome.reviewId = review.id;
  const meter = new CostMeter(cfg.REVIEW_BUDGET_USD);
  const llm = deps.llm.withContext({ reviewId: review.id, installationId: job.installationId, repo, meter });
  const embedder = deps.embedder ?? llm;
  let workspace: Workspace | null = null;
  let checkRunId: number | null = null;
  let summaryId: number | null = null;
  let state: PrState = {};
  // The line map of the WHOLE PR diff (what GitHub accepts). Scoped to this review: never shared state.
  let lineMap: LineMap = new Map();
  const reviewStarted = performance.now();

  const stage = async <T>(name: string, fn: () => Promise<T>): Promise<T> => {
    const t0 = performance.now();
    try {
      return await withSpan(`review.${name}`, { "review.id": review.id }, fn);
    } finally {
      timings[name] = Math.round(performance.now() - t0);
      metrics.observe("review_stage_ms", timings[name]!, { stage: name });
    }
  };
  const move = async (to: ReviewState) => {
    await stores.reviews.transition(review.id, to);
    outcome.state = to;
  };
  const ensureFresh = async () => {
    if (await deps.isStale()) throw new StaleJobError();
  };
  const skip = async (reason: string) => {
    await move("skipped");
    log.info({ reason }, "review skipped");
    return { ...outcome, reason };
  };

  try {
    // Per-installation daily budget: one noisy org can't run up an unbounded bill.
    const spent = await stores.reviews.installationSpendSince(job.installationId, startOfUtcDay());
    if (spent >= cfg.INSTALLATION_DAILY_BUDGET_USD)
      return await skip(`installation daily budget reached ($${spent.toFixed(2)})`);

    // ---------- 1. fetch ----------
    await move("fetching");
    const pull = await stage("fetch_pr", () => gh.getPull(ref));
    if (pull.headSha !== job.headSha) throw new StaleJobError("PR head moved before the review started");
    if (pull.state !== "open") return await skip("PR is not open");

    // Config comes from the BASE branch so a PR can't switch off its own review.
    const { config: repoCfg, warnings } = await loadRepoConfig((p) =>
      gh.getFileContent(ref, p, pull.baseRef),
    );
    notes.push(...warnings);
    const existing = await findSummaryComment(gh, ref);
    state = existing ? readPrState(existing.body) : {};
    const manual = job.trigger === "command";
    if (manual) state = { ...state, ignored: false };
    else {
      if (state.ignored) return await skip("ignored via @reviewly ignore");
      if (!repoCfg.auto_review.enabled) return await skip("auto_review disabled in .reviewly.yaml");
      if (pull.draft && !repoCfg.auto_review.drafts) return await skip("draft PR");
      if (
        repoCfg.auto_review.base_branches.length &&
        !repoCfg.auto_review.base_branches.includes(pull.baseRef)
      )
        return await skip(`base branch ${pull.baseRef} not in auto_review.base_branches`);
    }

    checkRunId = await gh.createCheckRun(ref, job.headSha, CHECK_RUN_NAME, {
      status: "in_progress",
      title: "Reviewly: reviewing…",
      summary: `Reviewing ${job.headSha.slice(0, 7)}.`,
    });
    summaryId = await upsertSummaryComment(
      gh,
      ref,
      renderPlaceholderSummary(job.headSha, state),
      existing?.id,
    );
    await stores.reviews.update(review.id, { checkRunId, summaryCommentId: summaryId });

    const prFiles = (await stage("fetch_files", () => gh.listPullFiles(ref))).map(fileDiffFromGitHub);

    // Incremental: if we already reviewed an older head, only review what changed since.
    let mode: ReviewOutcome["mode"] = job.summaryOnly ? "summary" : "full";
    let fromSha: string | null = null;
    let focusLines: Map<string, Set<number>> | undefined;
    if (!job.summaryOnly && job.mode === "auto" && last && last.headSha !== job.headSha) {
      const delta = await gh.compareCommits(ref, last.headSha, job.headSha);
      if (delta) {
        mode = "incremental";
        fromSha = last.headSha;
        const inPr = new Set(prFiles.map((f) => f.path));
        // Intersect with the PR's files: a merge from main brings in changes that aren't this PR's.
        focusLines = new Map(
          delta
            .map(fileDiffFromGitHub)
            .filter((d) => inPr.has(d.path))
            .map((d) => [d.path, addedLineSet(d)]),
        );
      } else {
        notes.push(
          "The previously reviewed commit is no longer in the branch (force-push?), so the whole PR was reviewed again.",
        );
      }
    }
    outcome.mode = mode;
    await stores.reviews.update(review.id, { mode, fromSha });

    const { kept, skipped } = filterAndRankFiles(prFiles, repoCfg, { maxFiles: cfg.MAX_FILES_PER_REVIEW });
    if (skipped.some((s) => s.reason === "over_file_limit"))
      notes.push(
        `Review partially skipped: PR too large (only the ${cfg.MAX_FILES_PER_REVIEW} most important files were reviewed).`,
      );
    let reviewFiles = mode === "incremental" ? kept.filter((f) => focusLines!.get(f.path)?.size) : kept;
    const withinBudget: FileDiff[] = [];
    let lines = 0;
    for (const f of reviewFiles) {
      const n = f.additions + f.deletions;
      if (withinBudget.length && lines + n > cfg.MAX_DIFF_LINES_PER_REVIEW) {
        skipped.push({ path: f.path, reason: "too_large" });
        continue;
      }
      lines += n;
      withinBudget.push(f);
    }
    if (withinBudget.length < reviewFiles.length)
      notes.push(
        `Review partially skipped: PR too large — reviewed ${withinBudget.length} of ${reviewFiles.length} files (limit ${cfg.MAX_DIFF_LINES_PER_REVIEW} changed lines).`,
      );
    reviewFiles = withinBudget;
    // The line map covers the WHOLE PR diff: that's what GitHub accepts comments on.
    lineMap = buildLineMap(prFiles);
    await ensureFresh();

    // No LLM configured: finish the plumbing with a placeholder so the flow is testable.
    if (deps.llmAvailable === false) {
      const summary = fallbackSummary({ pr: pull, files: kept });
      notes.push(
        "No OpenAI API key configured: posted the file list only. Set OPENAI_API_KEY to enable AI reviews.",
      );
      await move("reviewing");
      await move("posting");
      return await finish(summary, [], [], skipped, mode, fromSha);
    }

    // ---------- summary-only (`@reviewly summary`) ----------
    if (mode === "summary") {
      await move("reviewing");
      const { summary } = await stage("summary", () =>
        runSummaryPass(llm, {
          pr: pull,
          files: kept,
          skipped,
          model: cfg.MODEL_CHEAP,
          promptVersion: versions.summary,
        }),
      );
      await move("posting");
      return await finish(summary, [], [], skipped, mode, fromSha);
    }

    // ---------- 2–3. workspace + index + lint ----------
    await move("indexing");
    workspace = await stage("clone", () =>
      deps.openWorkspace({ owner: job.owner, repo: job.repo, sha: job.headSha, prNumber: job.number }),
    );
    const ws = workspace;
    const changedPaths = new Set(prFiles.flatMap((f) => [f.path, ...(f.oldPath ? [f.oldPath] : [])]));
    const overlay = new MemoryCodeIndexStore();
    const [, , lint] = await Promise.all([
      stage("index_base", async () => {
        const st = await stores.index.getIndexState(repo);
        if (st?.lastIndexedSha === pull.baseSha) return;
        // Unchanged files in the head checkout == the base branch, so we can refresh the
        // shared index from here while skipping the PR's own (unmerged) files.
        try {
          await indexRepository({
            repo,
            dir: ws.dir,
            sha: pull.baseSha,
            store: stores.index,
            embedder,
            skip: changedPaths,
            logger: log,
          });
        } catch (err) {
          if (err instanceof BudgetExceededError) throw err;
          log.warn(
            { err: (err as Error).message },
            "base index refresh failed; continuing with the existing index",
          );
        }
      }),
      stage("index_overlay", () =>
        indexRepository({
          repo,
          dir: ws.dir,
          sha: job.headSha,
          store: overlay,
          embedder,
          only: kept.map((f) => f.path),
          logger: log,
        }),
      ),
      stage("lint", async () =>
        deps.lint
          ? deps.lint(
              ws.dir,
              kept.map((f) => f.path),
              repoCfg,
            )
          : { issues: [], ran: false },
      ),
    ]);
    const index = new LayeredIndex(stores.index, overlay, changedPaths);
    await ensureFresh();

    // ---------- 5. pass 1: summary + triage (cheap model) ----------
    await move("reviewing");
    const { summary } = await stage("summary", () =>
      runSummaryPass(llm, {
        pr: pull,
        files: kept,
        skipped,
        model: cfg.MODEL_CHEAP,
        promptVersion: versions.summary,
      }),
    );
    // Show the walkthrough right away; inline comments follow.
    await upsertSummaryComment(
      gh,
      ref,
      renderSummaryComment({
        summary,
        headSha: job.headSha,
        mode,
        fromSha,
        postedCount: 0,
        lowPriority: [],
        skipped,
        notes: [...notes, "Inline review in progress…"],
        state,
      }),
      summaryId,
    );
    const triaged = new Map(summary.files.map((f) => [f.path, f.triage]));
    const toReview = reviewFiles.filter((f) => triaged.get(f.path) !== "trivial");
    const allLearnings = await stores.learnings.listLearnings(repo);
    const relevant = allLearnings.filter((l) =>
      toReview.some((f) => applicableLearnings([l], f.path).length),
    );

    // ---------- 4 + 6. context pack + agent (strong model), batch by batch ----------
    const proposed: Finding[] = [];
    const groups = groupFilesByBudget(toReview, Math.floor(cfg.CONTEXT_TOKEN_BUDGET * 0.5));
    for (const [gi, group] of groups.entries()) {
      await ensureFresh();
      if (meter.exhausted) {
        notes.push(
          `Review partially skipped: the per-review budget ($${cfg.REVIEW_BUDGET_USD}) was reached after ${gi} of ${groups.length} batches.`,
        );
        break;
      }
      try {
        const pack = await stage(`context_${gi}`, () =>
          buildContextPack({
            repo,
            workspaceDir: ws.dir,
            files: group,
            index,
            embedder,
            config: repoCfg,
            learnings: relevant,
            lint: lint.issues,
            budget: cfg.CONTEXT_TOKEN_BUDGET,
            focusLines,
            compress: llmCompressor(llm, cfg.MODEL_CHEAP, versions.compress, log),
          }),
        );
        log.info(
          { batch: gi, tokens: pack.totalTokens, sections: pack.bySection, dropped: pack.dropped.length },
          "context pack built",
        );
        const run = await stage(`agent_${gi}`, () =>
          runAgent({
            llm,
            purpose: "agent",
            model: cfg.MODEL_STRONG,
            promptVersion: versions.review,
            system: loadPrompt("review", versions.review, { profile: repoCfg.profile }),
            user: renderReviewTask({
              pr: pull,
              summary,
              mode,
              fromSha,
              files: group,
              context: pack.text,
              batch: `${gi + 1}/${groups.length}`,
            }),
            tools: createReviewTools({ workspaceDir: ws.dir, repo, index, embedder, lint: lint.issues }),
            final: {
              name: "submit_findings",
              description: "Submit your review findings (possibly an empty list). Ends the review.",
              schema: submitFindingsSchema,
            },
            limits: {
              maxSteps: cfg.AGENT_MAX_STEPS,
              maxTokens: cfg.AGENT_MAX_TOKENS,
              timeoutMs: cfg.AGENT_TIMEOUT_MS,
            },
            logger: log,
            isStale: deps.isStale,
          }),
        );
        if (run.result) proposed.push(...run.result.findings);
        else notes.push(`One batch of files could not be reviewed (${run.stopReason.replace("_", " ")}).`);
      } catch (err) {
        if (!(err instanceof BudgetExceededError)) throw err;
        notes.push(
          `Review partially skipped: the per-review budget ($${cfg.REVIEW_BUDGET_USD}) was reached.`,
        );
        break;
      }
    }
    outcome.proposed = proposed.length;

    // ---------- 7. judge ----------
    await move("judging");
    const filtered = await deterministicFilter(
      proposed,
      { lineMap, config: repoCfg, workspaceDir: ws.dir, focusLines },
      drops,
    );
    const embeddings = await embedFindings(embedder, filtered);
    const afterLearnings = applyLearnings(filtered, embeddings, allLearnings, cfg.LEARNING_SIMILARITY, drops);
    const previous = await stores.reviews.listPostedComments(repo, job.number);
    const deduped = dedupeFindings(
      afterLearnings.kept,
      afterLearnings.embeddings,
      previous,
      cfg.DEDUPE_SIMILARITY,
      drops,
    );
    let judged = deduped.kept;
    if (judged.length) {
      try {
        judged = await stage("judge", () =>
          judgeFindings(
            {
              llm,
              model: cfg.MODEL_JUDGE,
              promptVersion: versions.judge,
              findings: deduped.kept,
              files: reviewFiles,
              workspaceDir: ws.dir,
              learnings: relevant,
              logger: log,
            },
            drops,
          ),
        );
      } catch (err) {
        if (!(err instanceof BudgetExceededError)) throw err;
        notes.push("Budget reached before verification: only high-confidence findings were kept.");
        judged = deduped.kept.filter((f) => f.confidence >= 0.8);
      }
    }
    const { inline, overflow } = finalizeFindings(
      judged,
      { threshold: cfg.CONFIDENCE_THRESHOLD, maxComments: repoCfg.max_comments, profile: repoCfg.profile },
      drops,
    );
    log.info(
      {
        proposed: proposed.length,
        afterFilters: filtered.length,
        judged: judged.length,
        inline: inline.length,
        overflow: overflow.length,
        dropped: drops.counts,
      },
      "findings filtered",
    );

    // ---------- 8. post ----------
    await move("posting");
    const embByFinding = new Map(
      deduped.kept.map((f, i) => [`${f.path}:${f.title}`, deduped.embeddings[i]!]),
    );
    return await finish(summary, inline, overflow, skipped, mode, fromSha, embByFinding);
  } catch (err) {
    if (err instanceof StaleJobError) {
      log.info({ reason: err.message }, "review superseded; results discarded");
      await stores.reviews.transition(review.id, "stale", { error: err.message }).catch(() => {});
      outcome.state = "stale";
      if (checkRunId)
        await gh
          .updateCheckRun(ref, checkRunId, {
            status: "completed",
            conclusion: "cancelled",
            title: "Reviewly: superseded",
            summary: "A newer commit was pushed; it is being reviewed instead.",
          })
          .catch(() => {});
      metrics.inc("reviews_total", { result: "stale" });
      return { ...outcome, reason: err.message };
    }
    log.error({ err: (err as Error).message }, "review failed");
    metrics.inc("reviews_total", { result: "failed" });
    await stores.reviews
      .transition(review.id, "failed", {
        error: (err as Error).message.slice(0, 500),
        costUsd: meter.totalUsd,
      })
      .catch(() => {});
    if (deps.isFinalAttempt !== false && checkRunId)
      await gh
        .updateCheckRun(ref, checkRunId, {
          status: "completed",
          conclusion: "neutral",
          title: "Reviewly: review failed",
          summary: "The review could not be completed. Comment `@reviewly review` to try again.",
        })
        .catch(() => {});
    throw err;
  } finally {
    await workspace
      ?.cleanup()
      .catch((e) => log.warn({ err: (e as Error).message }, "workspace cleanup failed"));
    clearLineCache();
    outcome.costUsd = meter.totalUsd;
    metrics.observe("review_cost_usd", meter.totalUsd);
  }

  async function finish(
    summary: Summary,
    inline: Finding[],
    overflow: Finding[],
    skipped: SkippedFile[],
    mode: ReviewOutcome["mode"],
    fromSha: string | null,
    embByFinding = new Map<string, number[]>(),
  ): Promise<ReviewOutcome> {
    // Never post a stale result: re-check both our registry AND GitHub right before writing.
    await ensureFresh();
    const current = await gh.getPull(ref);
    if (current.headSha !== job.headSha) throw new StaleJobError("PR head moved during the review");

    const result = await stage("post", () => postReview(gh, ref, job.headSha, inline, lineMap, log));
    if (result.retried)
      notes.push("GitHub rejected some comment positions; multi-line suggestions were simplified.");
    await stores.reviews.savePostedComments(
      result.posted.map((p) => ({
        reviewId: review.id,
        repo,
        prNumber: job.number,
        githubCommentId: p.githubCommentId,
        path: p.finding.path,
        line: p.finding.line,
        side: p.finding.side,
        severity: p.finding.severity,
        category: p.finding.category,
        title: p.finding.title,
        body: p.finding.body,
        fingerprint: p.fingerprint,
        embedding: embByFinding.get(`${p.finding.path}:${p.finding.title}`) ?? null,
      })),
    );
    const lowPriority = [...overflow, ...result.demoted];
    outcome.posted = result.posted.length;
    outcome.overflow = lowPriority.length;
    outcome.postedFindings = result.posted.map((p) => p.finding);
    outcome.mode = mode;
    await upsertSummaryComment(
      gh,
      ref,
      renderSummaryComment({
        summary,
        headSha: job.headSha,
        mode,
        fromSha,
        postedCount: result.posted.length,
        lowPriority,
        skipped,
        notes,
        costUsd: meter.totalUsd,
        state,
      }),
      summaryId,
    );
    if (checkRunId) {
      const critical = result.posted.filter((p) => p.finding.severity === "critical").length;
      await gh.updateCheckRun(ref, checkRunId, {
        status: "completed",
        // Neutral (not failure) by default: blocking merges on an AI opinion is a team decision.
        conclusion: critical ? "neutral" : "success",
        title: `Reviewly: ${result.posted.length} comment(s)${critical ? `, ${critical} critical` : ""}`,
        summary: `${mode} review of ${job.headSha.slice(0, 7)}. ${lowPriority.length} lower-priority finding(s) in the summary comment.`,
      });
    }
    await stores.reviews.transition(review.id, "done", {
      findingsProposed: outcome.proposed,
      findingsPosted: result.posted.length,
      dropped: drops.counts as Record<string, number>,
      stageTimings: timings,
      costUsd: meter.totalUsd,
    });
    outcome.state = "done";
    metrics.inc("reviews_total", { result: "done", mode });
    metrics.inc("findings_proposed_total", {}, outcome.proposed);
    metrics.inc("findings_posted_total", {}, result.posted.length);
    metrics.observe("review_total_ms", performance.now() - reviewStarted);
    return outcome;
  }
}
