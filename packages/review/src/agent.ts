import type { z } from "zod";
import { metrics, StaleJobError, ToolError, type Logger } from "@reviewly/shared";
import { toStrictJsonSchema } from "./json-schema";
import { parseAndValidate, type ChatMessage, type LlmService, type ToolDef } from "./llm";
import type { ToolImpl } from "./tools";

/**
 * The agent loop, written by hand. An "agent" is just this:
 *
 *   messages = [system, task]
 *   repeat:
 *     ask the model (with tool definitions)
 *     if it called tools → run them, append results, loop
 *     if it called the FINAL tool → validate its arguments → done
 *   until a limit is hit
 *
 * Everything else (frameworks, "agent executors") is packaging around this. The parts
 * that matter in production are the LIMITS: max steps, max tokens, wall-clock timeout,
 * and a forced final answer, so a confused model can't loop (and bill) forever.
 */
export interface AgentLimits {
  maxSteps: number;
  maxTokens: number;
  timeoutMs: number;
}

export interface AgentRunInput<T> {
  llm: LlmService;
  purpose: string;
  model: string;
  promptVersion: string;
  system: string;
  user: string;
  tools: ToolImpl[];
  /** The tool that ends the loop; its arguments are the agent's result. */
  final: { name: string; description: string; schema: z.ZodType<T> };
  limits: AgentLimits;
  logger?: Logger;
  signal?: AbortSignal;
  /** Checked between steps; a newer push makes further work pointless. */
  isStale?: () => Promise<boolean>;
}

export type StopReason = "final" | "max_steps" | "max_tokens" | "timeout" | "invalid_final";

export interface AgentRunResult<T> {
  result: T | null;
  stopReason: StopReason;
  steps: number;
  tokens: number;
  toolCalls: Array<{ name: string; ok: boolean; ms: number }>;
}

const MAX_TOOL_RESULT_CHARS = 14_000;

export async function runAgent<T>(input: AgentRunInput<T>): Promise<AgentRunResult<T>> {
  const started = Date.now();
  const toolsByName = new Map(input.tools.map((t) => [t.def.name, t]));
  const finalDef: ToolDef = {
    name: input.final.name,
    description: input.final.description,
    parameters: toStrictJsonSchema(input.final.schema),
  };
  const toolDefs = [...input.tools.map((t) => t.def), finalDef];
  const messages: ChatMessage[] = [
    { role: "system", content: input.system },
    { role: "user", content: input.user },
  ];
  const toolCalls: AgentRunResult<T>["toolCalls"] = [];
  let tokens = 0;
  let invalidFinals = 0;

  for (let step = 1; step <= input.limits.maxSteps; step++) {
    if (Date.now() - started > input.limits.timeoutMs) return done(null, "timeout", step - 1);
    if (tokens > input.limits.maxTokens) return done(null, "max_tokens", step - 1);
    if (input.isStale && (await input.isStale())) throw new StaleJobError();

    const lastStep = step === input.limits.maxSteps || tokens > input.limits.maxTokens * 0.85;
    if (lastStep)
      messages.push({
        role: "user",
        content: `You are out of investigation budget. Call ${input.final.name} now with what you have.`,
      });

    const res = await input.llm.chat(
      {
        purpose: input.purpose,
        model: input.model,
        promptVersion: input.promptVersion,
        messages,
        tools: toolDefs,
        // On the last step we FORCE the final tool, so we always get a structured answer.
        toolChoice: lastStep ? { name: input.final.name } : "required",
        maxOutputTokens: 8000,
      },
      input.signal,
    );
    tokens += res.usage.inputTokens + res.usage.outputTokens;
    messages.push({ role: "assistant", content: res.content, toolCalls: res.toolCalls });

    if (!res.toolCalls.length) {
      messages.push({
        role: "user",
        content: `Use the tools to investigate, then call ${input.final.name}.`,
      });
      continue;
    }

    for (const call of res.toolCalls) {
      if (call.name === input.final.name) {
        const parsed = parseAndValidate(call.arguments, input.final.schema);
        if (parsed.ok) {
          // Answer any sibling tool calls so the transcript stays well-formed, then stop.
          return done(parsed.data, "final", step);
        }
        invalidFinals++;
        metrics.inc("agent_invalid_final_total", { purpose: input.purpose });
        // Schema rule: retry once, then give up on this output.
        if (invalidFinals >= 2) return done(null, "invalid_final", step);
        messages.push({
          role: "tool",
          toolCallId: call.id,
          content: `Invalid arguments: ${parsed.error}. Fix them and call ${input.final.name} again.`,
        });
        continue;
      }
      const tool = toolsByName.get(call.name);
      const t0 = performance.now();
      let output: string;
      let ok = true;
      try {
        if (!tool) throw new ToolError(`unknown tool "${call.name}"`);
        const args = JSON.parse(call.arguments || "{}") as Record<string, unknown>;
        output = await tool.run(args);
      } catch (err) {
        ok = false;
        // Tool errors go BACK TO THE MODEL as results — it can correct a bad path and retry.
        output = `Error: ${err instanceof ToolError || err instanceof SyntaxError ? err.message : "tool failed"}`;
        if (!(err instanceof ToolError) && !(err instanceof SyntaxError))
          input.logger?.warn({ tool: call.name, err: (err as Error).message }, "tool crashed");
      }
      const ms = Math.round(performance.now() - t0);
      toolCalls.push({ name: call.name, ok, ms });
      metrics.inc("agent_tool_calls_total", { tool: call.name, ok: String(ok) });
      messages.push({
        role: "tool",
        toolCallId: call.id,
        content:
          output.length > MAX_TOOL_RESULT_CHARS
            ? `${output.slice(0, MAX_TOOL_RESULT_CHARS)}\n… [truncated]`
            : output,
      });
    }
  }
  return done(null, "max_steps", input.limits.maxSteps);

  function done(result: T | null, stopReason: StopReason, steps: number): AgentRunResult<T> {
    metrics.inc("agent_runs_total", { purpose: input.purpose, stop: stopReason });
    metrics.observe("agent_steps", steps, { purpose: input.purpose });
    input.logger?.info(
      { purpose: input.purpose, stopReason, steps, tokens, tools: toolCalls.length },
      "agent finished",
    );
    return { result, stopReason, steps, tokens, toolCalls };
  }
}
