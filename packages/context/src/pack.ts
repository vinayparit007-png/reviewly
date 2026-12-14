import { countTokens, truncateToTokens } from "./tokens";

/**
 * Packing = choosing which context items fit in the token budget.
 *
 * It's a knapsack problem; we use the greedy approximation that production systems use:
 * sort by priority (how much this item helps the review), take items while they fit,
 * and COMPRESS items that are valuable but too big instead of dropping them outright.
 */
export type SectionName =
  "diff" | "rules" | "learnings" | "enclosing" | "callers" | "callees" | "types" | "semantic" | "lint";

export interface ContextItem {
  id: string;
  section: SectionName;
  title: string;
  content: string;
  /** Higher = more important. Items with equal priority keep insertion order. */
  priority: number;
  /** Required items are always included (compressed if necessary). */
  required?: boolean;
  /** Source location, used for de-duplication and display. */
  file?: string;
  startLine?: number;
  endLine?: number;
}

export interface PackedItem extends ContextItem {
  tokens: number;
  compressed: boolean;
}

export interface PackResult {
  included: PackedItem[];
  dropped: Array<{ id: string; section: SectionName; tokens: number; reason: string }>;
  totalTokens: number;
  budget: number;
  bySection: Record<string, { items: number; tokens: number }>;
}

/** Shrinks an item to roughly `targetTokens`. Default: deterministic truncation. LLM compression can be plugged in. */
export type Compressor = (item: ContextItem, targetTokens: number) => Promise<string>;

export const truncatingCompressor: Compressor = async (item, target) =>
  truncateToTokens(item.content, target);

export async function packContext(
  items: ContextItem[],
  budget: number,
  opts: { compress?: Compressor; minCompressTokens?: number; maxItemShare?: number } = {},
): Promise<PackResult> {
  const compress = opts.compress ?? truncatingCompressor;
  const minCompress = opts.minCompressTokens ?? 200;
  // No single optional item may take more than this share of the budget.
  const maxItem = Math.floor(budget * (opts.maxItemShare ?? 0.35));

  // Stable sort: required first, then priority.
  const ordered = items
    .map((it, i) => ({ it, i }))
    .sort(
      (a, b) =>
        Number(!!b.it.required) - Number(!!a.it.required) || b.it.priority - a.it.priority || a.i - b.i,
    )
    .map((x) => x.it);

  const included: PackedItem[] = [];
  const dropped: PackResult["dropped"] = [];
  const seen = new Set<string>();
  let used = 0;

  for (const item of ordered) {
    // Same code region reached via two routes (e.g. caller AND semantic hit): keep the first.
    const loc = item.file && item.startLine ? `${item.file}:${item.startLine}-${item.endLine}` : null;
    if (loc && seen.has(loc)) {
      dropped.push({ id: item.id, section: item.section, tokens: 0, reason: "duplicate" });
      continue;
    }
    const tokens = countTokens(item.content);
    const remaining = budget - used;
    const cap = item.required ? remaining : Math.min(remaining, maxItem);
    if (tokens <= cap) {
      included.push({ ...item, tokens, compressed: false });
      used += tokens;
      if (loc) seen.add(loc);
      continue;
    }
    if (cap >= minCompress) {
      const content = await compress(item, cap);
      const t = countTokens(content);
      if (t <= cap) {
        included.push({ ...item, content, tokens: t, compressed: true });
        used += t;
        if (loc) seen.add(loc);
        continue;
      }
    }
    dropped.push({ id: item.id, section: item.section, tokens, reason: "over budget" });
  }

  const bySection: PackResult["bySection"] = {};
  for (const it of included) {
    const s = (bySection[it.section] ??= { items: 0, tokens: 0 });
    s.items++;
    s.tokens += it.tokens;
  }
  return { included, dropped, totalTokens: used, budget, bySection };
}
