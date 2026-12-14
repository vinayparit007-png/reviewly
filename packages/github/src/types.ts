import type { PrRef, RepoRef } from "@reviewly/shared";

export interface PullRequestInfo {
  number: number;
  title: string;
  body: string;
  state: string;
  draft: boolean;
  author: string;
  headSha: string;
  headRef: string;
  baseSha: string;
  baseRef: string;
  /** Clone URL owner/name of the HEAD repo — differs from the base repo for forks. */
  headRepoFullName: string;
  htmlUrl: string;
}

export type FileStatus = "added" | "removed" | "modified" | "renamed" | "copied" | "changed" | "unchanged";

export interface PrFile {
  filename: string;
  previousFilename?: string;
  status: FileStatus;
  additions: number;
  deletions: number;
  /** Unified diff hunks for this file. GitHub omits it for binary or very large files. */
  patch?: string;
}

export interface IssueComment {
  id: number;
  body: string;
  user: string;
  userType: string;
}

export interface ReviewComment {
  id: number;
  body: string;
  user: string;
  userType: string;
  path: string;
  line: number | null;
  inReplyToId?: number;
}

export interface NewReviewComment {
  path: string;
  line: number;
  side: "RIGHT" | "LEFT";
  startLine?: number;
  startSide?: "RIGHT" | "LEFT";
  body: string;
}

export interface CheckRunUpdate {
  status: "queued" | "in_progress" | "completed";
  conclusion?: "success" | "neutral" | "failure" | "skipped" | "cancelled";
  title: string;
  summary: string;
}

export interface Reaction {
  content: string; // "+1" | "-1" | "laugh" | ...
  user: string;
}

/**
 * Everything the bot needs from GitHub, as one narrow interface. The pipeline only
 * knows this interface; Octokit is an implementation detail and FakeGitHub replaces it
 * in tests and evals.
 */
export interface GitHubClient {
  readonly botLogin: string;
  getPull(ref: PrRef): Promise<PullRequestInfo>;
  listPullFiles(ref: PrRef): Promise<PrFile[]>;
  /** Files changed between two commits. null when `base` no longer exists (force-push). */
  compareCommits(repo: RepoRef, base: string, head: string): Promise<PrFile[] | null>;
  getFileContent(repo: RepoRef, path: string, ref: string): Promise<string | null>;
  createCheckRun(repo: RepoRef, headSha: string, name: string, update: CheckRunUpdate): Promise<number>;
  updateCheckRun(repo: RepoRef, id: number, update: CheckRunUpdate): Promise<void>;
  listIssueComments(ref: PrRef): Promise<IssueComment[]>;
  createIssueComment(ref: PrRef, body: string): Promise<number>;
  updateIssueComment(repo: RepoRef, id: number, body: string): Promise<void>;
  /** Post ONE review with many inline comments. Returns the created comment ids by path+line. */
  createReview(
    ref: PrRef,
    review: { commitId: string; body: string; comments: NewReviewComment[] },
  ): Promise<{
    reviewId: number;
    comments: Array<{ id: number; path: string; line: number | null; body: string }>;
  }>;
  listReviewComments(ref: PrRef): Promise<ReviewComment[]>;
  replyToReviewComment(ref: PrRef, commentId: number, body: string): Promise<number>;
  listReviewCommentReactions(repo: RepoRef, commentId: number): Promise<Reaction[]>;
  addIssueCommentReaction(repo: RepoRef, commentId: number, content: "eyes" | "+1"): Promise<void>;
}

/** Error shape both Octokit and FakeGitHub throw for HTTP failures. */
export const httpStatusOf = (err: unknown): number | undefined =>
  typeof err === "object" && err && "status" in err ? Number((err as { status: unknown }).status) : undefined;
