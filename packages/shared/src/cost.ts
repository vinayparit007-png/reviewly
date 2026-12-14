/**
 * Cost accounting. Every LLM call is priced from its token usage and recorded, so we
 * can answer "what does one review cost?" and enforce budgets.
 *
 * The numbers below are PLACEHOLDERS (USD per 1M tokens) based on published list
 * prices at the time of writing. Override them with MODEL_PRICING_JSON in .env —
 * prices change and differ per account/region, so code should never be the source of truth.
 */
export interface ModelPrice {
  input: number;
  cachedInput?: number;
  output: number;
}

export const DEFAULT_PRICING: Record<string, ModelPrice> = {
  "gpt-4.1-mini": { input: 0.4, cachedInput: 0.1, output: 1.6 },
  "gpt-4.1": { input: 2.0, cachedInput: 0.5, output: 8.0 },
  "o4-mini": { input: 1.1, cachedInput: 0.275, output: 4.4 },
  o3: { input: 2.0, cachedInput: 0.5, output: 8.0 },
  "text-embedding-3-small": { input: 0.02, output: 0 },
  "text-embedding-3-large": { input: 0.13, output: 0 },
};

export interface TokenUsage {
  inputTokens: number;
  cachedInputTokens?: number;
  outputTokens: number;
}

export function parsePricing(json?: string): Record<string, ModelPrice> {
  if (!json) return DEFAULT_PRICING;
  try {
    return { ...DEFAULT_PRICING, ...(JSON.parse(json) as Record<string, ModelPrice>) };
  } catch {
    return DEFAULT_PRICING;
  }
}

/** Price a call. Unknown models cost 0 but are flagged so the gap is visible in logs. */
export function computeCostUsd(
  model: string,
  usage: TokenUsage,
  pricing: Record<string, ModelPrice> = DEFAULT_PRICING,
): { usd: number; known: boolean } {
  // Dated snapshots like "gpt-4.1-mini-2025-04-14" price like their base name.
  const price = pricing[model] ?? Object.entries(pricing).find(([k]) => model.startsWith(k))?.[1];
  if (!price) return { usd: 0, known: false };
  const cached = usage.cachedInputTokens ?? 0;
  const uncached = Math.max(0, usage.inputTokens - cached);
  const usd =
    (uncached * price.input +
      cached * (price.cachedInput ?? price.input) +
      usage.outputTokens * price.output) /
    1_000_000;
  return { usd, known: true };
}

/** Running total for one review, used to stop gracefully when the budget is spent. */
export class CostMeter {
  private spent = 0;
  constructor(readonly budgetUsd: number) {}
  add(usd: number) {
    this.spent += usd;
  }
  get totalUsd() {
    return this.spent;
  }
  get remainingUsd() {
    return Math.max(0, this.budgetUsd - this.spent);
  }
  get exhausted() {
    return this.spent >= this.budgetUsd;
  }
}
