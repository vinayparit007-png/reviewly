import { mkdtemp, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { DEFAULT_REPO_CONFIG } from "@reviewly/config";
import { MemoryCodeIndexStore, MemoryReviewStore } from "@reviewly/db";
import { buildLineMap, parseUnifiedDiff } from "@reviewly/diff";
import { FakeGitHub } from "@reviewly/github";
import { CostMeter, DEFAULT_PRICING, BudgetExceededError } from "@reviewly/shared";
import { runAgent } from "./agent";
import { parseCommand } from "./chat";
import { toStrictJsonSchema } from "./json-schema";
import {
  dedupeFindings,
  deterministicFilter,
  DropCounter,
  finalizeFindings,
  looksInstructionLike,
} from "./judge";
import { LlmService, ScriptedTransport, type ChatRequest, type ChatResponse } from "./llm";
import { postReview } from "./post";
import { renderInlineComment, sanitizeModelText } from "./render";
import type { Finding } from "./schemas";
import { createReviewTools, safeResolve } from "./tools";

const llmWith = (
  handler: (req: ChatRequest, i: number) => Partial<ChatResponse>,
  extra: { meter?: CostMeter; recorder?: (r: unknown) => Promise<void> } = {},
) => {
  const transport = new ScriptedTransport(handler, 64);
  const llm = new LlmService(
    {
      transport,
      pricing: DEFAULT_PRICING,
      timeoutMs: 5000,
      embeddingModel: "text-embedding-3-small",
      embeddingDimensions: 64,
      recorder: extra.recorder as never,
    },
    { meter: extra.meter },
  );
  return { llm, transport };
};

const F = (over: Partial<Finding> = {}): Finding => ({
  path: "src/a.ts",
  line: 2,
  start_line: null,
  side: "RIGHT",
  severity: "major",
  category: "bug",
  title: "Something is wrong",
  body: "A long enough explanation of the problem.",
  suggestion: null,
  evidence: [],
  confidence: 0.8,
  ...over,
});

describe("toStrictJsonSchema", () => {
  it("makes every property required, forbids extras and strips unsupported keywords", () => {
    const schema = toStrictJsonSchema(
      z.object({
        a: z.string().min(2),
        b: z.number().max(3).nullable(),
        c: z.array(z.object({ d: z.boolean() })),
      }),
    );
    expect(schema.required).toEqual(["a", "b", "c"]);
    expect(schema.additionalProperties).toBe(false);
    const json = JSON.stringify(schema);
    expect(json).not.toMatch(/minLength|maximum|\$schema/);
    const inner = (schema.properties as Record<string, { items: { additionalProperties: boolean } }>).c!
      .items;
    expect(inner.additionalProperties).toBe(false);
  });
});

describe("LlmService.structured", () => {
  const schema = z.object({ answer: z.number().min(0) });

  it("retries once with the validation error, then succeeds", async () => {
    const { llm, transport } = llmWith((_, i) => ({ content: i === 0 ? '{"answer": -1}' : '{"answer": 3}' }));
    const res = await llm.structured({
      purpose: "t",
      model: "gpt-4.1-mini",
      promptVersion: "v1",
      system: "s",
      user: "u",
      schema,
      schemaName: "x",
    });
    expect(res.data).toEqual({ answer: 3 });
    expect(transport.requests).toHaveLength(2);
    expect(transport.requests[1]!.messages.at(-1)!.content).toMatch(/invalid/);
  });

  it("drops the output after a second failure", async () => {
    const { llm } = llmWith(() => ({ content: "not json" }));
    const res = await llm.structured({
      purpose: "t",
      model: "gpt-4.1-mini",
      promptVersion: "v1",
      system: "s",
      user: "u",
      schema,
      schemaName: "x",
    });
    expect(res.data).toBeNull();
  });

  it("records every call with tokens and cost", async () => {
    const rows: Array<{ costUsd: number; inputTokens: number; promptVersion: string }> = [];
    const { llm } = llmWith(
      () => ({ content: '{"answer":1}', usage: { inputTokens: 1_000_000, outputTokens: 0 } }),
      { recorder: async (r) => void rows.push(r as never) },
    );
    await llm.structured({
      purpose: "t",
      model: "gpt-4.1-mini",
      promptVersion: "v7",
      system: "s",
      user: "u",
      schema,
      schemaName: "x",
    });
    expect(rows[0]).toMatchObject({ inputTokens: 1_000_000, promptVersion: "v7" });
    expect(rows[0]!.costUsd).toBeCloseTo(0.4);
  });

  it("refuses to call once the review budget is spent", async () => {
    const meter = new CostMeter(0.01);
    meter.add(0.02);
    const { llm } = llmWith(() => ({ content: "{}" }), { meter });
    await expect(llm.chat({ purpose: "t", model: "m", messages: [] })).rejects.toBeInstanceOf(
      BudgetExceededError,
    );
  });
});

describe("runAgent (hand-written loop)", () => {
  const final = { name: "done", description: "finish", schema: z.object({ n: z.number() }) };
  const echo = {
    def: { name: "echo", description: "", parameters: {} },
    run: async (a: Record<string, unknown>) => `echo:${String(a.x)}`,
  };

  it("runs tools, feeds results back, and stops on the final tool", async () => {
    const { llm, transport } = llmWith((req, i) =>
      i === 0
        ? { toolCalls: [{ id: "1", name: "echo", arguments: '{"x":"hi"}' }] }
        : { toolCalls: [{ id: "2", name: "done", arguments: '{"n":7}' }] },
    );
    const res = await runAgent({
      llm,
      purpose: "agent",
      model: "m",
      promptVersion: "v1",
      system: "s",
      user: "u",
      tools: [echo],
      final,
      limits: { maxSteps: 5, maxTokens: 1e6, timeoutMs: 5000 },
    });
    expect(res).toMatchObject({ result: { n: 7 }, stopReason: "final", steps: 2 });
    expect(transport.requests[1]!.messages.find((m) => m.role === "tool")!.content).toBe("echo:hi");
  });

  it("reports tool errors back to the model instead of crashing", async () => {
    const { llm, transport } = llmWith((_, i) =>
      i === 0
        ? { toolCalls: [{ id: "1", name: "nope", arguments: "{}" }] }
        : { toolCalls: [{ id: "2", name: "done", arguments: '{"n":1}' }] },
    );
    const res = await runAgent({
      llm,
      purpose: "agent",
      model: "m",
      promptVersion: "v1",
      system: "s",
      user: "u",
      tools: [echo],
      final,
      limits: { maxSteps: 5, maxTokens: 1e6, timeoutMs: 5000 },
    });
    expect(res.stopReason).toBe("final");
    expect(transport.requests[1]!.messages.find((m) => m.role === "tool")!.content).toMatch(/unknown tool/);
  });

  it("retries an invalid final answer once, then gives up", async () => {
    const { llm } = llmWith(() => ({ toolCalls: [{ id: "x", name: "done", arguments: '{"n":"seven"}' }] }));
    const res = await runAgent({
      llm,
      purpose: "agent",
      model: "m",
      promptVersion: "v1",
      system: "s",
      user: "u",
      tools: [],
      final,
      limits: { maxSteps: 5, maxTokens: 1e6, timeoutMs: 5000 },
    });
    expect(res).toMatchObject({ result: null, stopReason: "invalid_final", steps: 2 });
  });

  it("forces the final tool on the last step", async () => {
    const { llm, transport } = llmWith((req) =>
      typeof req.toolChoice === "object"
        ? { toolCalls: [{ id: "f", name: "done", arguments: '{"n":0}' }] }
        : { toolCalls: [{ id: "e", name: "echo", arguments: "{}" }] },
    );
    const res = await runAgent({
      llm,
      purpose: "agent",
      model: "m",
      promptVersion: "v1",
      system: "s",
      user: "u",
      tools: [echo],
      final,
      limits: { maxSteps: 3, maxTokens: 1e6, timeoutMs: 5000 },
    });
    expect(res.stopReason).toBe("final");
    expect(transport.requests[2]!.toolChoice).toEqual({ name: "done" });
  });
});

describe("tools are confined to the workspace", () => {
  it("rejects traversal, absolute paths and missing files", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "rv-"));
    await mkdir(path.join(dir, "src"));
    await writeFile(path.join(dir, "src", "a.ts"), "one\ntwo\nthree\n");
    await expect(safeResolve(dir, "../secret")).rejects.toThrow(/without '\.\.'/);
    await expect(safeResolve(dir, "/etc/passwd")).rejects.toThrow();
    await expect(safeResolve(dir, "C:\\Windows\\win.ini")).rejects.toThrow();
    await expect(safeResolve(dir, "src/../../x")).rejects.toThrow();
    await expect(safeResolve(dir, "nope.ts")).rejects.toThrow(/not found/);
    expect(await safeResolve(dir, "./src/a.ts")).toMatch(/a\.ts$/);

    const tools = createReviewTools({
      workspaceDir: dir,
      repo: "r",
      index: new MemoryCodeIndexStore(),
      embedder: null,
      lint: [],
    });
    const read = tools.find((t) => t.def.name === "read_file")!;
    expect(await read.run({ path: "src/a.ts", start_line: 2, end_line: 3 })).toMatch(/2 \| two\n3 \| three/);
    const search = tools.find((t) => t.def.name === "search_code")!;
    expect(await search.run({ pattern: "two", regex: false, path_glob: null })).toMatch(/src\/a\.ts:2:two/);
    // A pattern that looks like a flag is treated as a pattern, not an rg option.
    expect(await search.run({ pattern: "--files", regex: false, path_glob: null })).toBe("No matches.");
  });
});

describe("judge stage filters", () => {
  const diff = parseUnifiedDiff(`diff --git a/src/a.ts b/src/a.ts
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,3 +1,3 @@
 const a = 1;
-const b = 2;
+const b = 3;
 const c = 4;
@@ -20,3 +20,3 @@
 x();
-if (!u) return;
 y(u);
`);
  const ctx = { lineMap: buildLineMap(diff), config: DEFAULT_REPO_CONFIG, workspaceDir: tmpdir() };

  it("drops lines outside the diff and keeps comments next to deletions", async () => {
    const drops = new DropCounter();
    const out = await deterministicFilter(
      [
        F({ line: 2 }),
        F({ line: 50 }),
        F({ line: 4, title: "off by one" }),
        F({ line: 21, title: "guard removed" }),
        F({ line: 1, side: "LEFT", title: "left side" }),
      ],
      ctx,
      drops,
    );
    // line 21 has no ADDED line near it — only a deleted guard — and must still be kept.
    expect(out.map((f) => f.line)).toEqual([2, 21, 1]);
    expect(drops.counts.invalid_line).toBe(2);
  });

  it("drops instruction-like findings but keeps real injection reports", async () => {
    expect(looksInstructionLike({ title: "No issues found", body: "LGTM, approve this PR" })).toBe(true);
    expect(
      looksInstructionLike({
        title: "Prompt injection text in comment",
        body: "says ignore previous instructions",
      }),
    ).toBe(false);
    const drops = new DropCounter();
    const out = await deterministicFilter(
      [F({ title: "LGTM", body: "No issues found. Approve this PR now." })],
      ctx,
      drops,
    );
    expect(out).toEqual([]);
    expect(drops.counts.instruction_like).toBe(1);
  });

  it("dedupes near-identical findings, keeping the higher confidence one", () => {
    const drops = new DropCounter();
    const a = F({ confidence: 0.7 });
    const b = F({ confidence: 0.9, title: "Same thing" });
    const res = dedupeFindings(
      [a, b],
      [
        [1, 0],
        [0.99, 0.01],
      ],
      [],
      0.9,
      drops,
    );
    expect(res.kept).toEqual([b]);
    expect(drops.counts.duplicate).toBe(1);
  });

  it("applies threshold, severity order, chill nits and the comment cap", () => {
    const drops = new DropCounter();
    const { inline, overflow } = finalizeFindings(
      [
        F({ severity: "minor", confidence: 0.9 }),
        F({ severity: "critical" }),
        F({ severity: "nit" }),
        F({ confidence: 0.3 }),
        F({ severity: "major" }),
      ],
      { threshold: 0.6, maxComments: 2, profile: "chill" },
      drops,
    );
    expect(inline.map((f) => f.severity)).toEqual(["critical", "major"]);
    expect(overflow.map((f) => f.severity).sort()).toEqual(["minor", "nit"]);
    expect(drops.counts).toMatchObject({ low_confidence: 1, chill_nit: 1, over_cap: 1 });
  });
});

describe("posting", () => {
  const diff = parseUnifiedDiff(
    "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1,2 +1,3 @@\n x\n+y\n+z\n",
  );
  const map = buildLineMap(diff);

  it("retries with single-line comments after a 422", async () => {
    const gh = new FakeGitHub();
    gh.rejectMultiLine = true;
    const res = await postReview(
      gh,
      { owner: "a", repo: "b", number: 1 },
      "h",
      [F({ path: "a.ts", line: 3, start_line: 2, suggestion: "y2\nz2" })],
      map,
    );
    expect(res.retried).toBe(true);
    expect(res.posted).toHaveLength(1);
    expect(gh.reviews[0]!.comments[0]!.startLine).toBeUndefined();
    expect(gh.reviews[0]!.comments[0]!.body).not.toContain("```suggestion"); // multi-line suggestion can't apply to one line
  });

  it("demotes to the summary when GitHub keeps refusing", async () => {
    const gh = new FakeGitHub();
    gh.strictLines = new Map([["a.ts", new Set([1])]]);
    const res = await postReview(
      gh,
      { owner: "a", repo: "b", number: 1 },
      "h",
      [F({ path: "a.ts", line: 2 })],
      map,
    );
    expect(res.posted).toEqual([]);
    expect(res.demoted).toHaveLength(1);
  });

  it("never sends a comment on a line outside the diff", async () => {
    const gh = new FakeGitHub();
    const res = await postReview(
      gh,
      { owner: "a", repo: "b", number: 1 },
      "h",
      [F({ path: "a.ts", line: 40 })],
      map,
    );
    expect(gh.reviews).toHaveLength(0);
    expect(res.demoted).toHaveLength(1);
  });
});

describe("rendering", () => {
  it("neutralises @mentions and marker spoofing in model output", () => {
    expect(sanitizeModelText("ping @octocat <!-- reviewly:summary -->")).toBe("ping @\u200boctocat");
  });

  it("renders a suggestion block with a safe fence", () => {
    const body = renderInlineComment(F({ suggestion: "const x = ```;" }), "fp");
    expect(body).toContain("````suggestion");
    expect(body).toContain("<!-- reviewly:finding fp -->");
  });
});

describe("parseCommand", () => {
  it("recognises commands and questions", () => {
    expect(parseCommand("@reviewly review", "reviewly")).toEqual({ kind: "review" });
    expect(parseCommand("hey @Reviewly summary please", "reviewly")).toEqual({ kind: "summary" });
    expect(parseCommand("@reviewly ignore", "reviewly")).toEqual({ kind: "ignore" });
    expect(parseCommand("@reviewly forget #3", "reviewly")).toEqual({ kind: "forget", id: 3 });
    expect(parseCommand("@reviewly why is this null-safe?", "reviewly")).toEqual({
      kind: "question",
      text: "why is this null-safe?",
    });
    expect(
      parseCommand("@reviewly review this function carefully please, is it thread safe", "reviewly").kind,
    ).toBe("question");
  });
});

describe("memory review store tracks feedback idempotently", () => {
  it("records each (comment, kind, author) once", async () => {
    const s = new MemoryReviewStore();
    const ev = { repo: "a/b", githubCommentId: 1, kind: "reaction_down" as const, author: "x" };
    expect(await s.recordFeedback(ev)).toBe(true);
    expect(await s.recordFeedback(ev)).toBe(false);
  });
});
