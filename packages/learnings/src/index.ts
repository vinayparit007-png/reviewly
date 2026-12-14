import { matchesGlob } from "@reviewly/config";
import type { LearningRecord, LearningStore, PostedComment, ReviewStore } from "@reviewly/db";
import { cosineSimilarity, type Embedder } from "@reviewly/shared";

/**
 * Learnings = short, repo-scoped rules distilled from human feedback on the bot's
 * comments ("this is intentional in legacy/"). They are applied twice:
 *   1. as context for the review agent (so it doesn't raise the issue at all), and
 *   2. as a filter before posting (so it can't slip through anyway).
 *
 * This package holds the pure logic. The LLM call that turns a reply into a rule is
 * injected as `RuleExtractor`, which keeps this package free of any model dependency.
 */
export interface ExtractedRule {
  should_store: boolean;
  rule: string;
  path_glob: string | null;
  category: string | null;
}

export interface FeedbackInput {
  comment: Pick<PostedComment, "path" | "line" | "title" | "body" | "category" | "severity">;
  reply: string | null;
  reaction: "-1" | null;
}

export type RuleExtractor = (input: FeedbackInput) => Promise<ExtractedRule | null>;

export interface LearnDeps {
  reviews: ReviewStore;
  learnings: LearningStore;
  extract: RuleExtractor;
  embedder: Embedder;
}

/** Learnings whose path scope covers `path` (no glob = whole repo). */
export function applicableLearnings(all: LearningRecord[], path: string): LearningRecord[] {
  return all.filter((l) => !l.pathGlob || matchesGlob(path, l.pathGlob));
}

export interface FindingLike {
  path: string;
  title: string;
  body: string;
  category: string;
}

export const findingText = (f: FindingLike) => `${f.category}: ${f.title}\n${f.body}`;

/**
 * Does a stored learning suppress this finding? It must be in scope (path glob) AND
 * either be semantically close to the finding, or be a category-wide rule for this
 * path ("don't report style issues in legacy/").
 */
export function suppressingLearning(
  f: FindingLike,
  findingEmbedding: number[] | null,
  learnings: LearningRecord[],
  threshold: number,
): LearningRecord | null {
  for (const l of applicableLearnings(learnings, f.path)) {
    if (l.category && l.category === f.category && l.pathGlob) return l;
    if (findingEmbedding && l.embedding && cosineSimilarity(findingEmbedding, l.embedding) >= threshold)
      return l;
  }
  return null;
}

/** A human replied in a thread. If the parent is one of our comments, maybe learn a rule. */
export async function learnFromReply(
  deps: LearnDeps,
  input: { repo: string; inReplyToId: number; commentId: number; body: string; author: string },
): Promise<{ learning: LearningRecord | null; reason: string }> {
  const parent = await deps.reviews.findPostedComment(input.inReplyToId);
  if (!parent) return { learning: null, reason: "parent is not a bot comment" };
  const fresh = await deps.reviews.recordFeedback({
    repo: input.repo,
    githubCommentId: input.commentId,
    kind: "reply",
    author: input.author,
    body: input.body,
  });
  if (!fresh) return { learning: null, reason: "duplicate feedback" };
  return storeRule(
    deps,
    input.repo,
    parent,
    { comment: parent, reply: input.body, reaction: null },
    input.author,
  );
}

/** A 👎 on one of our comments (found by the reaction sweep). */
export async function learnFromDownvote(
  deps: LearnDeps,
  input: { repo: string; comment: PostedComment; author: string },
): Promise<{ learning: LearningRecord | null; reason: string }> {
  const fresh = await deps.reviews.recordFeedback({
    repo: input.repo,
    githubCommentId: input.comment.githubCommentId!,
    kind: "reaction_down",
    author: input.author,
  });
  if (!fresh) return { learning: null, reason: "duplicate feedback" };
  return storeRule(
    deps,
    input.repo,
    input.comment,
    { comment: input.comment, reply: null, reaction: "-1" },
    input.author,
  );
}

async function storeRule(
  deps: LearnDeps,
  repo: string,
  parent: PostedComment,
  input: FeedbackInput,
  author: string,
) {
  const rule = await deps.extract(input);
  if (!rule || !rule.should_store || !rule.rule.trim())
    return { learning: null, reason: "no generalisable rule" };
  const [embedding] = await deps.embedder.embed([rule.rule]);
  const learning = await deps.learnings.addLearning({
    repo,
    rule: rule.rule.trim().slice(0, 500),
    pathGlob: rule.path_glob,
    category: rule.category,
    sourceCommentId: parent.githubCommentId,
    author,
    embedding: embedding ?? null,
  });
  return { learning, reason: "stored" };
}

export function formatLearnings(list: LearningRecord[]): string {
  if (!list.length)
    return "I haven't learned any rules for this repository yet. Reply to one of my comments to teach me.";
  const rows = list.map(
    (l) =>
      `| ${l.id} | ${l.rule.replace(/\|/g, "\\|").replace(/\n/g, " ")} | ${l.pathGlob ? `\`${l.pathGlob}\`` : "all files"} | ${l.category ?? "—"} |`,
  );
  return [
    `**Learnings for this repository (${list.length})**`,
    "",
    "| # | Rule | Scope | Category |",
    "|---|------|-------|----------|",
    ...rows,
    "",
    "Remove one with `@reviewly forget <#>`.",
  ].join("\n");
}
