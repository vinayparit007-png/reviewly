import { getEncoding, type Tiktoken } from "js-tiktoken";

/**
 * Token counting with the real tokenizer. o200k_base is the encoding used by the
 * GPT-4o / GPT-4.1 / o-series families. Counting characters/4 is fine for rough
 * estimates but can be off by 30%+ on code (lots of symbols), which is the
 * difference between fitting the budget and a context-length error.
 */
let enc: Tiktoken | null = null;
const encoder = () => (enc ??= getEncoding("o200k_base"));

export function countTokens(text: string): number {
  if (!text) return 0;
  return encoder().encode(text, "all").length;
}

/** Cut text to at most `max` tokens, on a line boundary when possible. */
export function truncateToTokens(text: string, max: number, marker = "\n… [truncated]"): string {
  if (countTokens(text) <= max) return text;
  const tokens = encoder()
    .encode(text, "all")
    .slice(0, Math.max(0, max - 8));
  const cut = encoder().decode(tokens);
  const lastNl = cut.lastIndexOf("\n");
  return (lastNl > cut.length * 0.6 ? cut.slice(0, lastNl) : cut) + marker;
}

/** Fast approximation for budgeting hot paths (rate limiter estimates). */
export const approxTokens = (text: string) => Math.ceil(text.length / 3.5);
