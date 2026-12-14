/** Identifies one pull request across the system. */
export interface PrRef {
  owner: string;
  repo: string;
  number: number;
}

export interface RepoRef {
  owner: string;
  repo: string;
}

export const repoKey = (r: RepoRef) => `${r.owner}/${r.repo}`.toLowerCase();
export const prKey = (r: PrRef) => `${repoKey(r)}#${r.number}`;

/** The review lifecycle. Stored in `reviews.state`; transitions are enforced in packages/db. */
export const REVIEW_STATES = [
  "queued",
  "fetching",
  "indexing",
  "reviewing",
  "judging",
  "posting",
  "done",
  "failed",
  "stale",
  "skipped",
] as const;
export type ReviewState = (typeof REVIEW_STATES)[number];

/** Allowed state transitions. Terminal states have none. */
export const REVIEW_TRANSITIONS: Record<ReviewState, ReviewState[]> = {
  queued: ["fetching", "failed", "stale", "skipped"],
  fetching: ["indexing", "reviewing", "failed", "stale", "skipped"],
  indexing: ["reviewing", "failed", "stale"],
  reviewing: ["judging", "posting", "failed", "stale"],
  judging: ["posting", "failed", "stale"],
  posting: ["done", "failed", "stale"],
  done: [],
  failed: ["queued"], // a manual `@reviewly review` may re-queue a failed review
  stale: [],
  skipped: [],
};

export function canTransition(from: ReviewState, to: ReviewState): boolean {
  return REVIEW_TRANSITIONS[from].includes(to);
}
