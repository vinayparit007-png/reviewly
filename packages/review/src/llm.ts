import OpenAI from "openai";
import type { z } from "zod";
import type { LlmCallRecord } from "@reviewly/db";
import {
  BudgetExceededError,
  computeCostUsd,
  HashEmbedder,
  metrics,
  withSpan,
  withTimeout,
  type CostMeter,
  type Embedder,
  type Logger,
  type ModelPrice,
  type TokenBucket,
  type TokenUsage,
} from "@reviewly/shared";
import { toStrictJsonSchema } from "./json-schema";

// ---------------------------------------------------------------------------------
// Transport: the thinnest possible wrapper around a chat API. Swappable for tests.
// ---------------------------------------------------------------------------------

export interface ToolCall {
  id: string;
  name: string;
  /** Raw JSON string, exactly as the model produced it (may be invalid!). */
  arguments: string;
}

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  toolCalls?: ToolCall[];
  toolCallId?: string;
}

export interface ToolDef {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface ChatRequest {
  /** What this call is for (summary, agent, judge...). Recorded in llm_calls; mocks switch on it. */
  purpose: string;
  model: string;
  messages: ChatMessage[];
  tools?: ToolDef[];
  toolChoice?: "auto" | "required" | { name: string };
  responseFormat?: { name: string; schema: Record<string, unknown> };
  maxOutputTokens?: number;
  reasoningEffort?: "low" | "medium" | "high";
}

export interface ChatResponse {
  content: string | null;
  toolCalls: ToolCall[];
  usage: TokenUsage;
  finishReason: string;
  model: string;
}

export interface LlmTransport {
  chat(req: ChatRequest, signal: AbortSignal): Promise<ChatResponse>;
  embed(
    model: string,
    texts: string[],
    signal: AbortSignal,
  ): Promise<{ vectors: number[][]; usage: TokenUsage }>;
}

/** Reasoning models (o-series, gpt-5) take `reasoning_effort` and reject `temperature`. */
export const isReasoningModel = (model: string) => /^(o\d|gpt-5)/.test(model);

export class OpenAITransport implements LlmTransport {
  private client: OpenAI;
  constructor(apiKey: string, baseURL?: string) {
    // The SDK already retries 429/5xx with backoff (maxRetries); we add the overall timeout.
    this.client = new OpenAI({ apiKey, baseURL, maxRetries: 2 });
  }

  async chat(req: ChatRequest, signal: AbortSignal): Promise<ChatResponse> {
    const messages = req.messages.map((m): OpenAI.Chat.ChatCompletionMessageParam => {
      if (m.role === "tool") return { role: "tool", tool_call_id: m.toolCallId!, content: m.content ?? "" };
      if (m.role === "assistant")
        return {
          role: "assistant",
          content: m.content,
          ...(m.toolCalls?.length
            ? {
                tool_calls: m.toolCalls.map((t) => ({
                  id: t.id,
                  type: "function" as const,
                  function: { name: t.name, arguments: t.arguments },
                })),
              }
            : {}),
        };
      // Reasoning models use the "developer" role for what used to be "system".
      if (m.role === "system")
        return { role: isReasoningModel(req.model) ? "developer" : "system", content: m.content ?? "" };
      return { role: "user", content: m.content ?? "" };
    });
    const res = await this.client.chat.completions.create(
      {
        model: req.model,
        messages,
        ...(req.tools?.length
          ? {
              tools: req.tools.map((t) => ({
                type: "function" as const,
                function: { name: t.name, description: t.description, parameters: t.parameters },
              })),
              tool_choice:
                typeof req.toolChoice === "object"
                  ? { type: "function" as const, function: { name: req.toolChoice.name } }
                  : (req.toolChoice ?? "auto"),
            }
          : {}),
        ...(req.responseFormat
          ? {
              response_format: {
                type: "json_schema" as const,
                json_schema: {
                  name: req.responseFormat.name,
                  schema: req.responseFormat.schema,
                  strict: true,
                },
              },
            }
          : {}),
        ...(req.maxOutputTokens ? { max_completion_tokens: req.maxOutputTokens } : {}),
        ...(isReasoningModel(req.model) && req.reasoningEffort
          ? { reasoning_effort: req.reasoningEffort }
          : {}),
      },
      { signal },
    );
    const choice = res.choices[0];
    return {
      content: choice?.message.content ?? null,
      toolCalls: (choice?.message.tool_calls ?? [])
        .filter((t) => t.type === "function")
        .map((t) => {
          const fn = (t as { function: { name: string; arguments: string } }).function;
          return { id: t.id, name: fn.name, arguments: fn.arguments };
        }),
      usage: {
        inputTokens: res.usage?.prompt_tokens ?? 0,
        cachedInputTokens: res.usage?.prompt_tokens_details?.cached_tokens ?? 0,
        outputTokens: res.usage?.completion_tokens ?? 0,
      },
      finishReason: choice?.finish_reason ?? "unknown",
      model: res.model,
    };
  }

  async embed(model: string, texts: string[], signal: AbortSignal) {
    const res = await this.client.embeddings.create({ model, input: texts }, { signal });
    return {
      vectors: [...res.data].sort((a, b) => a.index - b.index).map((d) => d.embedding),
      usage: { inputTokens: res.usage.prompt_tokens, outputTokens: 0 },
    };
  }
}

/**
 * Test/eval transport: a function decides each response. Embeddings use the offline
 * HashEmbedder so similarity-based features still behave sensibly.
 */
export class ScriptedTransport implements LlmTransport {
  readonly requests: ChatRequest[] = [];
  private readonly hash: HashEmbedder;
  constructor(
    private readonly handler: (
      req: ChatRequest,
      index: number,
    ) => Partial<ChatResponse> | Promise<Partial<ChatResponse>>,
    dims = 1536,
  ) {
    this.hash = new HashEmbedder(dims);
  }
  async chat(req: ChatRequest): Promise<ChatResponse> {
    this.requests.push(req);
    const r = await this.handler(req, this.requests.length - 1);
    const inputChars = req.messages.reduce((s, m) => s + (m.content?.length ?? 0), 0);
    return {
      content: r.content ?? null,
      toolCalls: r.toolCalls ?? [],
      usage: r.usage ?? {
        inputTokens: Math.ceil(inputChars / 4),
        outputTokens: Math.ceil((r.content?.length ?? 200) / 4),
      },
      finishReason: r.finishReason ?? (r.toolCalls?.length ? "tool_calls" : "stop"),
      model: req.model,
    };
  }
  async embed(_model: string, texts: string[]) {
    return {
      vectors: await this.hash.embed(texts),
      usage: { inputTokens: texts.join(" ").length / 4, outputTokens: 0 },
    };
  }
}

// ---------------------------------------------------------------------------------
// LlmService: every LLM call in the system goes through here.
// ---------------------------------------------------------------------------------

export interface LlmServiceOptions {
  transport: LlmTransport;
  pricing: Record<string, ModelPrice>;
  timeoutMs: number;
  embeddingModel: string;
  embeddingDimensions: number;
  reasoningEffort?: "low" | "medium" | "high";
  /** Tokens-per-minute limiter shared by all calls in this process. */
  tpm?: TokenBucket;
  recorder?: (rec: LlmCallRecord) => Promise<void>;
  logger?: Logger;
}

export interface CallContext {
  reviewId?: number;
  installationId?: number;
  repo?: string;
  meter?: CostMeter;
}

export interface StructuredRequest<T> {
  purpose: string;
  model: string;
  promptVersion: string;
  system: string;
  user: string;
  schema: z.ZodType<T>;
  schemaName: string;
  maxOutputTokens?: number;
}

const MAX_EMBED_CHARS = 24_000; // ~8k tokens, the embedding model's input limit

const warnedModels = new Set<string>();

export class LlmService implements Embedder {
  readonly model: string;
  readonly dimensions: number;

  constructor(
    readonly opts: LlmServiceOptions,
    readonly ctx: CallContext = {},
  ) {
    this.model = opts.embeddingModel;
    this.dimensions = opts.embeddingDimensions;
  }

  /** Same service, different attribution (review id, budget meter). */
  withContext(ctx: CallContext): LlmService {
    return new LlmService(this.opts, { ...this.ctx, ...ctx });
  }

  private async record(
    purpose: string,
    model: string,
    promptVersion: string | null,
    usage: TokenUsage,
    latencyMs: number,
    error?: string,
  ) {
    const { usd, known } = computeCostUsd(model, usage, this.opts.pricing);
    // Warn once per model: a missing price silently disables budgets, so it must be visible — but not 1000 times.
    if (!known && !model.startsWith("hash-") && !model.startsWith("mock") && !warnedModels.has(model)) {
      warnedModels.add(model);
      this.opts.logger?.warn(
        { model },
        "no price configured for model; cost recorded as 0 (set MODEL_PRICING_JSON)",
      );
    }
    this.ctx.meter?.add(usd);
    metrics.inc("llm_calls_total", { purpose, ok: error ? "false" : "true" });
    metrics.inc("llm_cost_usd_total", { purpose }, usd);
    metrics.inc("llm_tokens_total", { purpose, kind: "input" }, usage.inputTokens);
    metrics.inc("llm_tokens_total", { purpose, kind: "output" }, usage.outputTokens);
    metrics.observe("llm_latency_ms", latencyMs, { purpose });
    try {
      await this.opts.recorder?.({
        reviewId: this.ctx.reviewId ?? null,
        installationId: this.ctx.installationId ?? null,
        repo: this.ctx.repo ?? null,
        purpose,
        model,
        promptVersion,
        inputTokens: usage.inputTokens,
        cachedInputTokens: usage.cachedInputTokens ?? 0,
        outputTokens: usage.outputTokens,
        costUsd: usd,
        latencyMs: Math.round(latencyMs),
        ok: !error,
        error: error ?? null,
      });
    } catch (err) {
      // Losing a cost row must never fail a review.
      this.opts.logger?.warn({ err: (err as Error).message }, "failed to record llm call");
    }
    return usd;
  }

  async chat(req: ChatRequest & { promptVersion?: string }, signal?: AbortSignal): Promise<ChatResponse> {
    if (this.ctx.meter?.exhausted)
      throw new BudgetExceededError(`review budget of $${this.ctx.meter.budgetUsd} spent`);
    // Reserve our estimated tokens before calling, so concurrent jobs can't jointly exceed the TPM limit.
    const estimate =
      Math.ceil(
        req.messages.reduce((s, m) => s + (m.content?.length ?? 0) + (m.toolCalls ? 200 : 0), 0) / 3.5,
      ) + (req.maxOutputTokens ?? 2000);
    await this.opts.tpm?.take(estimate, signal);
    const started = performance.now();
    return withSpan(
      `llm.${req.purpose}`,
      { "llm.model": req.model, "llm.prompt_version": req.promptVersion ?? "" },
      async () => {
        try {
          const res = await withTimeout(
            (s) =>
              this.opts.transport.chat(
                { ...req, reasoningEffort: req.reasoningEffort ?? this.opts.reasoningEffort },
                s,
              ),
            this.opts.timeoutMs,
            `llm ${req.purpose}`,
            signal,
          );
          await this.record(
            req.purpose,
            res.model || req.model,
            req.promptVersion ?? null,
            res.usage,
            performance.now() - started,
          );
          return res;
        } catch (err) {
          await this.record(
            req.purpose,
            req.model,
            req.promptVersion ?? null,
            { inputTokens: 0, outputTokens: 0 },
            performance.now() - started,
            (err as Error).message,
          );
          throw err;
        }
      },
    );
  }

  /**
   * Structured output: JSON-schema constrained, then Zod-validated.
   * On a validation failure we retry ONCE, telling the model exactly what was wrong;
   * on a second failure we return null and the caller drops the result.
   */
  async structured<T>(
    req: StructuredRequest<T>,
    signal?: AbortSignal,
  ): Promise<{ data: T | null; error?: string }> {
    const messages: ChatMessage[] = [
      { role: "system", content: req.system },
      { role: "user", content: req.user },
    ];
    const responseFormat = { name: req.schemaName, schema: toStrictJsonSchema(req.schema) };
    let lastError = "";
    for (let attempt = 1; attempt <= 2; attempt++) {
      const res = await this.chat(
        {
          purpose: req.purpose,
          model: req.model,
          promptVersion: req.promptVersion,
          messages,
          responseFormat,
          maxOutputTokens: req.maxOutputTokens,
        },
        signal,
      );
      const parsed = parseAndValidate(res.content, req.schema);
      if (parsed.ok) return { data: parsed.data };
      lastError = parsed.error;
      metrics.inc("llm_validation_failures_total", { purpose: req.purpose, attempt });
      this.opts.logger?.warn(
        { purpose: req.purpose, attempt, error: lastError },
        "structured output failed validation",
      );
      messages.push({ role: "assistant", content: res.content ?? "" });
      messages.push({
        role: "user",
        content: `Your previous answer was invalid: ${lastError}\nReturn ONLY corrected JSON matching the schema.`,
      });
    }
    return { data: null, error: lastError };
  }

  async embed(texts: string[]): Promise<number[][]> {
    if (!texts.length) return [];
    const input = texts.map((t) => (t.length > MAX_EMBED_CHARS ? t.slice(0, MAX_EMBED_CHARS) : t || " "));
    const started = performance.now();
    const res = await withTimeout(
      (s) => this.opts.transport.embed(this.opts.embeddingModel, input, s),
      this.opts.timeoutMs,
      "embeddings",
    );
    await this.record("embed", this.opts.embeddingModel, null, res.usage, performance.now() - started);
    return res.vectors;
  }
}

export function parseAndValidate<T>(
  content: string | null,
  schema: z.ZodType<T>,
): { ok: true; data: T } | { ok: false; error: string } {
  if (!content) return { ok: false, error: "empty response" };
  let json: unknown;
  try {
    json = JSON.parse(content);
  } catch (err) {
    return { ok: false, error: `not valid JSON (${(err as Error).message})` };
  }
  const result = schema.safeParse(json);
  if (result.success) return { ok: true, data: result.data };
  return {
    ok: false,
    error: result.error.issues
      .slice(0, 8)
      .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
      .join("; "),
  };
}
