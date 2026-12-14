import { validateCommentTarget, type LineMap } from "@reviewly/diff";
import { httpStatusOf, type GitHubClient, type NewReviewComment } from "@reviewly/github";
import type { Logger, PrRef } from "@reviewly/shared";
import { fingerprint } from "./judge";
import { renderInlineComment, SUMMARY_MARKER } from "./render";
import type { Finding } from "./schemas";

/** Create or update THE summary comment (found by its hidden marker). Returns its id. */
export async function upsertSummaryComment(
  gh: GitHubClient,
  ref: PrRef,
  body: string,
  knownId?: number | null,
): Promise<number> {
  if (knownId) {
    try {
      await gh.updateIssueComment(ref, knownId, body);
      return knownId;
    } catch (err) {
      if (httpStatusOf(err) !== 404) throw err; // deleted by a human → recreate below
    }
  }
  const existing = (await gh.listIssueComments(ref)).find(
    (c) => c.user === gh.botLogin && c.body.includes(SUMMARY_MARKER),
  );
  if (existing) {
    await gh.updateIssueComment(ref, existing.id, body);
    return existing.id;
  }
  return gh.createIssueComment(ref, body);
}

export async function findSummaryComment(gh: GitHubClient, ref: PrRef) {
  return (
    (await gh.listIssueComments(ref)).find(
      (c) => c.user === gh.botLogin && c.body.includes(SUMMARY_MARKER),
    ) ?? null
  );
}

export interface PostResult {
  posted: Array<{ finding: Finding; githubCommentId: number | null; fingerprint: string }>;
  /** Findings we couldn't post inline (422 twice) — they go into the summary instead. */
  demoted: Finding[];
  retried: boolean;
}

const toComment = (f: Finding, multiLine: boolean): NewReviewComment => ({
  path: f.path,
  line: f.line,
  side: f.side,
  ...(multiLine && f.start_line && f.start_line < f.line
    ? { startLine: f.start_line, startSide: f.side }
    : {}),
  body: renderInlineComment(
    multiLine ? f : { ...f, suggestion: f.start_line && f.start_line < f.line ? null : f.suggestion },
    fingerprint(f),
  ),
});

/**
 * Post ONE review containing all inline comments (one notification for the author,
 * not fifteen). commit_id pins it to the commit we reviewed.
 *
 * GitHub rejects the ENTIRE review with 422 if any single comment targets a line it
 * doesn't accept. We validated against the line map already, so a 422 usually means a
 * multi-line range or a subtle mismatch. Recovery:
 *   1. retry with single-line comments only (multi-line ranges are the usual culprit);
 *   2. if that fails too, post no inline comments and demote them all to the summary.
 */
export async function postReview(
  gh: GitHubClient,
  ref: PrRef,
  headSha: string,
  findings: Finding[],
  lineMap: LineMap,
  logger?: Logger,
): Promise<PostResult> {
  // Last line of defence for "never comment on a line that isn't in the diff".
  const valid = findings.filter(
    (f) =>
      validateCommentTarget(lineMap, { path: f.path, line: f.line, side: f.side, startLine: f.start_line })
        .ok,
  );
  const invalid = findings.filter((f) => !valid.includes(f));
  if (!valid.length) return { posted: [], demoted: invalid, retried: false };

  const attempt = async (multiLine: boolean) => {
    const comments = valid.map((f) => toComment(f, multiLine));
    const res = await gh.createReview(ref, { commitId: headSha, body: "", comments });
    return valid.map((f, i) => {
      const c = res.comments.find(
        (x) => x.path === f.path && x.line === f.line && x.body === comments[i]!.body,
      );
      return { finding: f, githubCommentId: c?.id ?? null, fingerprint: fingerprint(f) };
    });
  };

  try {
    return { posted: await attempt(true), demoted: invalid, retried: false };
  } catch (err) {
    if (httpStatusOf(err) !== 422) throw err;
    logger?.warn({ comments: valid.length }, "review rejected with 422; retrying with single-line comments");
  }
  try {
    return { posted: await attempt(false), demoted: invalid, retried: true };
  } catch (err) {
    if (httpStatusOf(err) !== 422) throw err;
    logger?.error(
      { comments: valid.length },
      "review rejected twice with 422; demoting all findings to the summary",
    );
    return { posted: [], demoted: [...valid, ...invalid], retried: true };
  }
}
