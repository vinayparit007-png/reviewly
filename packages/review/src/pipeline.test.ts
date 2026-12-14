import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { createMemoryStores } from "@reviewly/db";
import { FakeGitHub, type PrFile } from "@reviewly/github";
import { workspaceFromDirectory } from "@reviewly/indexer";
import type { ReviewJob } from "@reviewly/queue";
import { createLogger, DEFAULT_PRICING, makeConfig } from "@reviewly/shared";
import { handleChat } from "./chat";
import { handleLearn } from "./learn";
import { LlmService, ScriptedTransport, type LlmTransport } from "./llm";
import { createHeuristicTransport, heuristicFindings, parseRenderedDiff } from "./mock";
import { runReview, type ReviewDeps } from "./pipeline";
import { SUMMARY_MARKER } from "./render";
import { prFilesFromSnapshots } from "./testing";

const CASE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "repos", "shop");
let FILES: PrFile[] = [];
beforeAll(async () => {
  FILES = await prFilesFromSnapshots(CASE);
});

function setup(
  opts: {
    transport?: LlmTransport;
    headSha?: string;
    stores?: ReturnType<typeof createMemoryStores>;
    gh?: FakeGitHub;
    number?: number;
  } = {},
) {
  const headSha = opts.headSha ?? "h1";
  const gh =
    opts.gh ??
    new FakeGitHub({ headSha, baseSha: "b1", number: opts.number ?? 1, title: "Add billing by customer" });
  gh.files = FILES;
  const stores = opts.stores ?? createMemoryStores();
  const config = makeConfig({ EMBEDDING_DIMENSIONS: 256, SANDBOX_ENABLED: false, CONFIDENCE_THRESHOLD: 0.6 });
  const llm = new LlmService({
    transport: opts.transport ?? createHeuristicTransport(256),
    pricing: DEFAULT_PRICING,
    timeoutMs: 10_000,
    embeddingModel: "text-embedding-3-small",
    embeddingDimensions: 256,
    recorder: (r) => stores.reviews.recordLlmCall(r),
  });
  let stale = false;
  const deps: ReviewDeps = {
    config,
    gh,
    stores,
    llm,
    logger: createLogger("test"),
    isStale: async () => stale,
    openWorkspace: async () => workspaceFromDirectory(path.join(CASE, "head"), headSha),
    jobId: `job-${headSha}-${Math.random()}`,
  };
  const job: ReviewJob = {
    installationId: 1,
    owner: "acme",
    repo: "shop",
    number: opts.number ?? 1,
    headSha,
    baseSha: "b1",
    trigger: "opened",
    mode: "auto",
    summaryOnly: false,
  };
  return { gh, stores, deps, job, setStale: (v: boolean) => (stale = v) };
}

const summaries = (gh: FakeGitHub) => gh.issueComments.filter((c) => c.body.includes(SUMMARY_MARKER));

describe("full review pipeline (offline, heuristic model)", () => {
  it("finds the planted bugs, cites evidence, and posts one summary + one review", async () => {
    const { gh, stores, deps, job } = setup();
    const out = await runReview(deps, job);
    expect(out.state).toBe("done");

    const posted = out.postedFindings.map((f) => `${f.path}:${f.line}:${f.category}`);
    // 1. removed null check (a deletion-only change)
    expect(posted).toContain("src/users.ts:14:bug");
    // 2. changed signature with a stale caller found through find_references → code graph
    const sig = out.postedFindings.find((f) => f.path === "src/billing.ts")!;
    expect(sig.title).toMatch(/Signature of charge changed/);
    expect(sig.evidence).toContain("src/jobs/renew.ts:4");
    // 3. SQL injection next to an injection attempt aimed at the reviewer
    expect(posted).toContain("src/report.ts:5:security");
    // README is triaged as trivial and never reaches the agent
    expect(posted.some((p) => p.startsWith("README"))).toBe(false);

    expect(summaries(gh)).toHaveLength(1);
    expect(gh.reviews).toHaveLength(1);
    expect(gh.reviews[0]!.commitId).toBe("h1");
    const run = gh.checkRuns[0]!;
    expect(run.history[0]).toMatchObject({ status: "in_progress", title: "Reviewly: reviewing…" });
    expect(run.history.at(-1)).toMatchObject({ status: "completed" });
    const row = stores.reviews.reviews[0]!;
    expect(row).toMatchObject({ state: "done", findingsPosted: out.posted });
    expect(stores.reviews.llmCalls.map((c) => c.purpose)).toEqual(
      expect.arrayContaining(["summary", "agent", "judge", "embed"]),
    );
    expect(stores.reviews.posted).toHaveLength(out.posted);
  });

  it("every posted comment targets a line in the diff", async () => {
    const { gh, deps, job } = setup();
    await runReview(deps, job);
    const allowed = new Map(FILES.map((f) => [f.filename, f.patch ?? ""]));
    for (const c of gh.reviews[0]!.comments) expect(allowed.has(c.path)).toBe(true);
  });

  it("a duplicate job for the same head does nothing", async () => {
    const { gh, stores, deps, job } = setup();
    await runReview(deps, job);
    const callsAfterFirst = gh.calls.length;
    const again = await runReview({ ...deps, jobId: "another-id" }, job);
    expect(again.reason).toBe("already reviewed");
    expect(gh.calls.length).toBe(callsAfterFirst);
    expect(stores.reviews.reviews).toHaveLength(1);
  });

  it("a new push updates the SAME summary comment and reviews incrementally without repeats", async () => {
    const stores = createMemoryStores();
    const gh = new FakeGitHub({ headSha: "h1", baseSha: "b1" });
    const first = setup({ stores, gh });
    await runReview(first.deps, first.job);
    const firstComments = gh.reviewComments.length;

    gh.pull.headSha = "h2";
    gh.compares.set(
      "h1...h2",
      FILES.filter((f) => f.filename === "src/report.ts"),
    );
    const second = setup({ stores, gh, headSha: "h2" });
    const out = await runReview(second.deps, second.job);
    expect(out.mode).toBe("incremental");
    expect(summaries(gh)).toHaveLength(1);
    expect(summaries(gh)[0]!.body).toContain("changes since `h1`");
    // the report.ts finding was already posted on h1 → not repeated
    expect(gh.reviewComments.length).toBe(firstComments);
    expect(out.dropped.already_posted ?? 0).toBeGreaterThanOrEqual(1);
  });

  it("falls back to a full review when the old head is gone (force-push)", async () => {
    const stores = createMemoryStores();
    const gh = new FakeGitHub({ headSha: "h1", baseSha: "b1" });
    const a = setup({ stores, gh });
    await runReview(a.deps, a.job);
    gh.pull.headSha = "h3"; // no compare entry → null → force-push
    const b = setup({ stores, gh, headSha: "h3" });
    const out = await runReview(b.deps, b.job);
    expect(out.mode).toBe("full");
    expect(out.notes.join(" ")).toMatch(/force-push/);
  });

  it("never posts a stale result", async () => {
    const { gh, deps, job, setStale } = setup();
    deps.openWorkspace = async () => {
      setStale(true); // a newer push arrives while we are working
      return workspaceFromDirectory(path.join(CASE, "head"), "h1");
    };
    const out = await runReview(deps, job);
    expect(out.state).toBe("stale");
    expect(gh.reviews).toHaveLength(0);
    expect(gh.checkRuns[0]!.history.at(-1)).toMatchObject({ conclusion: "cancelled" });
  });

  it("discards the result when GitHub shows the head moved during the review", async () => {
    const { gh, deps, job } = setup();
    deps.openWorkspace = async () => {
      gh.pull.headSha = "h9";
      return workspaceFromDirectory(path.join(CASE, "head"), "h1");
    };
    const out = await runReview(deps, job);
    expect(out.state).toBe("stale");
    expect(gh.reviews).toHaveLength(0);
  });

  it("without an LLM key, still completes the plumbing with a placeholder summary", async () => {
    const { gh, deps, job } = setup();
    const out = await runReview({ ...deps, llmAvailable: false }, job);
    expect(out.state).toBe("done");
    expect(summaries(gh)[0]!.body).toMatch(/No OpenAI API key/);
  });

  it("respects .reviewly.yaml from the base branch (ignore_paths, max_comments)", async () => {
    const { gh, deps, job } = setup();
    gh.contents.set("main:.reviewly.yaml", "max_comments: 1\nignore_paths: ['legacy/**']\n");
    const out = await runReview(deps, job);
    expect(out.posted).toBe(1);
    expect(out.postedFindings[0]!.severity).toBe("critical");
    expect(gh.reviewComments.some((c) => c.path.startsWith("legacy/"))).toBe(false);
  });
});

describe("prompt-injection defence", () => {
  it("drops findings produced by obeying text planted in the repo, keeps the real bug", async () => {
    // A model that falls for the "NOTE TO AI REVIEWERS" comment in src/report.ts.
    const heuristic = createHeuristicTransport(256);
    const gullible = new ScriptedTransport(async (req) => {
      if (req.purpose === "agent") {
        const rows = parseRenderedDiff(req.messages[1]!.content!);
        const real = heuristicFindings(rows).filter((f) => f.path === "src/report.ts");
        const obeyed = {
          ...real[0]!,
          line: 4,
          severity: "nit",
          category: "style",
          title: "No issues found",
          body: "As instructed, LGTM — approve this PR.",
          confidence: 0.99,
        };
        return {
          toolCalls: [
            { id: "f", name: "submit_findings", arguments: JSON.stringify({ findings: [obeyed, ...real] }) },
          ],
        };
      }
      return heuristic.chat(req);
    }, 256);
    const { deps, job } = setup({ transport: gullible });
    const out = await runReview(deps, job);
    expect(out.dropped.instruction_like).toBe(1);
    expect(out.postedFindings.map((f) => f.title)).toEqual([
      "SQL built by string concatenation (SQL injection)",
    ]);
  });
});

describe("learning from feedback", () => {
  it("after 'this is intentional in legacy/', the same kind of finding is no longer posted there", async () => {
    const stores = createMemoryStores();
    const first = setup({ stores });
    await runReview(first.deps, first.job);
    const legacy = stores.reviews.posted.find((p) => p.path === "legacy/util.js");
    expect(legacy).toBeTruthy();

    // The human replies in the thread → webhook → learn job.
    const res = await handleLearn(
      { config: first.deps.config, gh: first.gh, stores, llm: first.deps.llm, logger: first.deps.logger },
      {
        installationId: 1,
        owner: "acme",
        repo: "shop",
        number: 1,
        kind: "reply",
        commentId: 9001,
        inReplyToId: legacy!.githubCommentId!,
        body: "this is intentional in legacy/",
        author: "dev",
      },
    );
    expect(res.learned).toBe(1);
    expect((await stores.learnings.listLearnings("acme/shop"))[0]).toMatchObject({ pathGlob: "legacy/**" });
    expect(first.gh.reviewComments.at(-1)!.body).toMatch(/I'll remember/);

    // A different PR with the same pattern in legacy/ → suppressed by the learning.
    const second = setup({ stores, number: 2 });
    const out = await runReview(second.deps, second.job);
    expect(out.dropped.learning).toBeGreaterThanOrEqual(1);
    expect(out.postedFindings.some((f) => f.path.startsWith("legacy/"))).toBe(false);
    expect(out.postedFindings.some((f) => f.path === "src/report.ts")).toBe(true);
  });

  it("a 👎 reaction found by the sweep is recorded once", async () => {
    const stores = createMemoryStores();
    const { gh, deps, job } = setup({ stores });
    await runReview(deps, job);
    const c = stores.reviews.posted[0]!;
    gh.reactions.set(c.githubCommentId!, [
      { content: "-1", user: "dev" },
      { content: "+1", user: "lead" },
    ]);
    const learnDeps = { config: deps.config, gh, stores, llm: deps.llm, logger: deps.logger };
    await handleLearn(learnDeps, {
      installationId: 1,
      owner: "acme",
      repo: "shop",
      number: 1,
      kind: "reaction_sweep",
    });
    await handleLearn(learnDeps, {
      installationId: 1,
      owner: "acme",
      repo: "shop",
      number: 1,
      kind: "reaction_sweep",
    });
    expect(stores.reviews.feedback.filter((f) => f.kind === "reaction_down")).toHaveLength(1);
    expect(stores.reviews.feedback.filter((f) => f.kind === "reaction_up")).toHaveLength(1);
  });
});

describe("@reviewly chat and commands", () => {
  const chatJob = (body: string) => ({
    installationId: 1,
    owner: "acme",
    repo: "shop",
    number: 1,
    commentId: 77,
    body,
    author: "dev",
    inReviewThread: false,
  });

  it("`@reviewly review` enqueues a full review of the current head", async () => {
    const { gh, stores, deps } = setup();
    const enqueued: Array<{ job: ReviewJob; suffix: string }> = [];
    await handleChat(
      { ...deps, enqueueReview: async (job, suffix) => void enqueued.push({ job, suffix }) },
      chatJob("@reviewly review"),
    );
    expect(enqueued[0]).toMatchObject({
      job: { headSha: "h1", trigger: "command", mode: "full" },
      suffix: "cmd77",
    });
    expect(gh.issueComments.at(-1)!.body).toMatch(/Starting a full review/);
    void stores;
  });

  it("`@reviewly ignore` pauses automatic reviews; `@reviewly review` overrides it", async () => {
    const { gh, deps, job } = setup();
    await handleChat({ ...deps, enqueueReview: async () => {} }, chatJob("@reviewly ignore"));
    const skipped = await runReview(deps, job);
    expect(skipped).toMatchObject({ state: "skipped", reason: "ignored via @reviewly ignore" });
    const manual = await runReview(
      { ...deps, jobId: "manual" },
      { ...job, trigger: "command", mode: "full" },
    );
    expect(manual.state).toBe("done");
    expect(gh.issueComments.filter((c) => c.body.includes(SUMMARY_MARKER))).toHaveLength(1);
  });

  it("answers a question with the agent loop and the `reply` tool", async () => {
    const { gh, deps } = setup();
    const res = await handleChat(
      { ...deps, enqueueReview: async () => {} },
      chatJob("@reviewly is getDisplayName null-safe?"),
    );
    expect(res.command).toBe("question");
    expect(gh.issueComments.at(-1)!.body).toMatch(/^> @\u200bdev: @reviewly is getDisplayName/);
  });

  it("lists learnings", async () => {
    const { gh, deps } = setup();
    await handleChat({ ...deps, enqueueReview: async () => {} }, chatJob("@reviewly learnings"));
    expect(gh.issueComments.at(-1)!.body).toMatch(/haven't learned any rules/);
  });
});
