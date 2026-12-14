import { Octokit } from "@octokit/rest";
import { metrics, type PrRef, type RepoRef, type TokenBucket } from "@reviewly/shared";
import type { InstallationTokenCache } from "./token-cache";
import {
  httpStatusOf,
  type CheckRunUpdate,
  type GitHubClient,
  type NewReviewComment,
  type PrFile,
  type PullRequestInfo,
} from "./types";

export interface OctokitClientOptions {
  installationId: number;
  tokens: InstallationTokenCache;
  bucket: TokenBucket;
  timeoutMs: number;
  botLogin: string;
}

const MAX_PR_FILES = 3000; // GitHub's own cap for the list-files endpoint

export class OctokitGitHubClient implements GitHubClient {
  readonly botLogin: string;
  private readonly octokit: Octokit;

  constructor(opts: OctokitClientOptions) {
    this.botLogin = opts.botLogin;
    this.octokit = new Octokit({ userAgent: "reviewly-bot" });
    // One hook wraps EVERY request: it is the single place for auth, rate limiting and timeouts.
    this.octokit.hook.wrap("request", async (request, options) => {
      await opts.bucket.take(1);
      const token = await opts.tokens.get(opts.installationId);
      options.headers.authorization = `token ${token}`;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), opts.timeoutMs);
      const started = performance.now();
      try {
        return await request({ ...options, request: { ...options.request, signal: controller.signal } });
      } catch (err) {
        if (httpStatusOf(err) === 401) opts.tokens.invalidate(opts.installationId);
        metrics.inc("github_errors_total", { status: httpStatusOf(err) ?? "network" });
        throw err;
      } finally {
        clearTimeout(timer);
        metrics.observe("github_request_ms", performance.now() - started);
      }
    });
  }

  async getPull(ref: PrRef): Promise<PullRequestInfo> {
    const { data } = await this.octokit.pulls.get({
      owner: ref.owner,
      repo: ref.repo,
      pull_number: ref.number,
    });
    return {
      number: data.number,
      title: data.title,
      body: data.body ?? "",
      state: data.state,
      draft: Boolean(data.draft),
      author: data.user?.login ?? "unknown",
      headSha: data.head.sha,
      headRef: data.head.ref,
      baseSha: data.base.sha,
      baseRef: data.base.ref,
      headRepoFullName: data.head.repo?.full_name ?? `${ref.owner}/${ref.repo}`,
      htmlUrl: data.html_url,
    };
  }

  async listPullFiles(ref: PrRef): Promise<PrFile[]> {
    // Paginated: a PR can have up to 3000 files, 100 per page.
    const files = await this.octokit.paginate(this.octokit.pulls.listFiles, {
      owner: ref.owner,
      repo: ref.repo,
      pull_number: ref.number,
      per_page: 100,
    });
    return files.slice(0, MAX_PR_FILES).map((f) => ({
      filename: f.filename,
      previousFilename: f.previous_filename,
      status: f.status as PrFile["status"],
      additions: f.additions,
      deletions: f.deletions,
      patch: f.patch,
    }));
  }

  async compareCommits(repo: RepoRef, base: string, head: string): Promise<PrFile[] | null> {
    try {
      const { data } = await this.octokit.repos.compareCommitsWithBasehead({
        owner: repo.owner,
        repo: repo.repo,
        basehead: `${base}...${head}`,
        per_page: 100,
      });
      // After a force-push the old head is not an ancestor: the "delta" would include
      // unrelated changes, so the caller falls back to a full review.
      if (data.status === "diverged" || data.status === "behind") return null;
      return (data.files ?? []).map((f) => ({
        filename: f.filename,
        previousFilename: f.previous_filename,
        status: f.status as PrFile["status"],
        additions: f.additions,
        deletions: f.deletions,
        patch: f.patch,
      }));
    } catch (err) {
      if (httpStatusOf(err) === 404) return null; // old SHA garbage-collected
      throw err;
    }
  }

  async getFileContent(repo: RepoRef, path: string, ref: string): Promise<string | null> {
    try {
      const { data } = await this.octokit.repos.getContent({ owner: repo.owner, repo: repo.repo, path, ref });
      if (Array.isArray(data) || data.type !== "file" || !("content" in data)) return null;
      return Buffer.from(data.content, "base64").toString("utf8");
    } catch (err) {
      if (httpStatusOf(err) === 404) return null;
      throw err;
    }
  }

  async createCheckRun(repo: RepoRef, headSha: string, name: string, u: CheckRunUpdate) {
    const { data } = await this.octokit.checks.create({
      owner: repo.owner,
      repo: repo.repo,
      head_sha: headSha,
      name,
      status: u.status,
      conclusion: u.conclusion,
      output: { title: u.title, summary: u.summary },
    });
    return data.id;
  }

  async updateCheckRun(repo: RepoRef, id: number, u: CheckRunUpdate) {
    await this.octokit.checks.update({
      owner: repo.owner,
      repo: repo.repo,
      check_run_id: id,
      status: u.status,
      conclusion: u.conclusion,
      output: { title: u.title, summary: u.summary },
    });
  }

  async listIssueComments(ref: PrRef) {
    const items = await this.octokit.paginate(this.octokit.issues.listComments, {
      owner: ref.owner,
      repo: ref.repo,
      issue_number: ref.number,
      per_page: 100,
    });
    return items.map((c) => ({
      id: c.id,
      body: c.body ?? "",
      user: c.user?.login ?? "",
      userType: c.user?.type ?? "",
    }));
  }

  async createIssueComment(ref: PrRef, body: string) {
    const { data } = await this.octokit.issues.createComment({
      owner: ref.owner,
      repo: ref.repo,
      issue_number: ref.number,
      body,
    });
    return data.id;
  }

  async updateIssueComment(repo: RepoRef, id: number, body: string) {
    await this.octokit.issues.updateComment({ owner: repo.owner, repo: repo.repo, comment_id: id, body });
  }

  async createReview(ref: PrRef, review: { commitId: string; body: string; comments: NewReviewComment[] }) {
    const { data } = await this.octokit.pulls.createReview({
      owner: ref.owner,
      repo: ref.repo,
      pull_number: ref.number,
      // commit_id pins the comments to the commit we actually reviewed; if the PR moved
      // on, GitHub shows them as "outdated" instead of attaching them to the wrong lines.
      commit_id: review.commitId,
      event: "COMMENT",
      body: review.body,
      comments: review.comments.map((c) => ({
        path: c.path,
        line: c.line,
        side: c.side,
        ...(c.startLine && c.startLine < c.line
          ? { start_line: c.startLine, start_side: c.startSide ?? c.side }
          : {}),
        body: c.body,
      })),
    });
    const posted = await this.octokit.paginate(this.octokit.pulls.listCommentsForReview, {
      owner: ref.owner,
      repo: ref.repo,
      pull_number: ref.number,
      review_id: data.id,
      per_page: 100,
    });
    return {
      reviewId: data.id,
      comments: posted.map((c) => ({
        id: c.id,
        path: c.path,
        line: (c as { line?: number | null }).line ?? null,
        body: c.body,
      })),
    };
  }

  async listReviewComments(ref: PrRef) {
    const items = await this.octokit.paginate(this.octokit.pulls.listReviewComments, {
      owner: ref.owner,
      repo: ref.repo,
      pull_number: ref.number,
      per_page: 100,
    });
    return items.map((c) => ({
      id: c.id,
      body: c.body,
      user: c.user?.login ?? "",
      userType: c.user?.type ?? "",
      path: c.path,
      line: c.line ?? null,
      inReplyToId: c.in_reply_to_id,
    }));
  }

  async replyToReviewComment(ref: PrRef, commentId: number, body: string) {
    const { data } = await this.octokit.pulls.createReplyForReviewComment({
      owner: ref.owner,
      repo: ref.repo,
      pull_number: ref.number,
      comment_id: commentId,
      body,
    });
    return data.id;
  }

  async listReviewCommentReactions(repo: RepoRef, commentId: number) {
    const items = await this.octokit.paginate(this.octokit.reactions.listForPullRequestReviewComment, {
      owner: repo.owner,
      repo: repo.repo,
      comment_id: commentId,
      per_page: 100,
    });
    return items.map((r) => ({ content: r.content, user: r.user?.login ?? "" }));
  }

  async addIssueCommentReaction(repo: RepoRef, commentId: number, content: "eyes" | "+1") {
    await this.octokit.reactions.createForIssueComment({
      owner: repo.owner,
      repo: repo.repo,
      comment_id: commentId,
      content,
    });
  }
}
