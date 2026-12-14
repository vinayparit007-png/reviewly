import type { PrRef, RepoRef } from "@reviewly/shared";
import type {
  CheckRunUpdate,
  GitHubClient,
  IssueComment,
  NewReviewComment,
  PrFile,
  PullRequestInfo,
  Reaction,
  ReviewComment,
} from "./types";

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/**
 * In-memory GitHub used by tests and offline evals. It records every write so tests
 * can assert "exactly one summary comment", "one review with 3 comments", etc.
 *
 * `strictLines` mimics GitHub's 422 "line must be part of the diff": when set, a review
 * containing any comment outside those lines is rejected as a whole, like the real API.
 */
export class FakeGitHub implements GitHubClient {
  readonly botLogin: string;
  pull: PullRequestInfo;
  files: PrFile[] = [];
  /** compare results keyed by "base...head"; missing key → null (force-push). */
  compares = new Map<string, PrFile[]>();
  contents = new Map<string, string>(); // `${ref}:${path}`
  issueComments: IssueComment[] = [];
  reviewComments: ReviewComment[] = [];
  reviews: Array<{ id: number; commitId: string; body: string; comments: NewReviewComment[] }> = [];
  checkRuns: Array<{ id: number; headSha: string; name: string; history: CheckRunUpdate[] }> = [];
  reactions = new Map<number, Reaction[]>();
  strictLines?: Map<string, Set<number>>;
  /** Reject any review containing a multi-line comment (simulates a bad start_line). */
  rejectMultiLine = false;
  calls: string[] = [];
  private nextId = 1000;

  constructor(pull: Partial<PullRequestInfo> = {}, botLogin = "reviewly[bot]") {
    this.botLogin = botLogin;
    this.pull = {
      number: 1,
      title: "Test PR",
      body: "",
      state: "open",
      draft: false,
      author: "dev",
      headSha: "head",
      headRef: "feature",
      baseSha: "base",
      baseRef: "main",
      headRepoFullName: "acme/app",
      htmlUrl: "https://github.com/acme/app/pull/1",
      ...pull,
    };
  }

  async getPull(_ref: PrRef) {
    this.calls.push("getPull");
    return { ...this.pull };
  }
  async listPullFiles(_ref: PrRef) {
    this.calls.push("listPullFiles");
    return this.files;
  }
  async compareCommits(_repo: RepoRef, base: string, head: string) {
    this.calls.push(`compare:${base}...${head}`);
    return this.compares.get(`${base}...${head}`) ?? null;
  }
  async getFileContent(_repo: RepoRef, path: string, ref: string) {
    return this.contents.get(`${ref}:${path}`) ?? null;
  }
  async createCheckRun(_repo: RepoRef, headSha: string, name: string, update: CheckRunUpdate) {
    const id = this.nextId++;
    this.checkRuns.push({ id, headSha, name, history: [update] });
    return id;
  }
  async updateCheckRun(_repo: RepoRef, id: number, update: CheckRunUpdate) {
    this.checkRuns.find((c) => c.id === id)?.history.push(update);
  }
  async listIssueComments(_ref: PrRef) {
    return [...this.issueComments];
  }
  async createIssueComment(_ref: PrRef, body: string) {
    const id = this.nextId++;
    this.issueComments.push({ id, body, user: this.botLogin, userType: "Bot" });
    this.calls.push("createIssueComment");
    return id;
  }
  async updateIssueComment(_repo: RepoRef, id: number, body: string) {
    const c = this.issueComments.find((x) => x.id === id);
    if (!c) throw new HttpError(404, "comment not found");
    c.body = body;
    this.calls.push("updateIssueComment");
  }
  async createReview(_ref: PrRef, review: { commitId: string; body: string; comments: NewReviewComment[] }) {
    this.calls.push(`createReview:${review.comments.length}`);
    if (this.rejectMultiLine && review.comments.some((c) => c.startLine))
      throw new HttpError(422, "Unprocessable Entity: start_line must be part of the same hunk");
    if (this.strictLines) {
      for (const c of review.comments) {
        if (!this.strictLines.get(c.path)?.has(c.line)) {
          throw new HttpError(
            422,
            "Unprocessable Entity: pull_request_review_thread.line must be part of the diff",
          );
        }
      }
    }
    const id = this.nextId++;
    this.reviews.push({ id, ...review });
    const comments = review.comments.map((c) => {
      const cid = this.nextId++;
      this.reviewComments.push({
        id: cid,
        body: c.body,
        user: this.botLogin,
        userType: "Bot",
        path: c.path,
        line: c.line,
      });
      return { id: cid, path: c.path, line: c.line, body: c.body };
    });
    return { reviewId: id, comments };
  }
  async listReviewComments(_ref: PrRef) {
    return [...this.reviewComments];
  }
  async replyToReviewComment(_ref: PrRef, commentId: number, body: string) {
    const parent = this.reviewComments.find((c) => c.id === commentId);
    const id = this.nextId++;
    this.reviewComments.push({
      id,
      body,
      user: this.botLogin,
      userType: "Bot",
      path: parent?.path ?? "",
      line: parent?.line ?? null,
      inReplyToId: commentId,
    });
    return id;
  }
  async listReviewCommentReactions(_repo: RepoRef, commentId: number) {
    return this.reactions.get(commentId) ?? [];
  }
  async addIssueCommentReaction() {
    this.calls.push("reaction");
  }
}
