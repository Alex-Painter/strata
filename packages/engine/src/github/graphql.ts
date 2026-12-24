/**
 * The GraphQL queries behind the PR index, and the mapping from GitHub's
 * shapes to the core model. Retarget events only exist in GraphQL (the REST
 * timeline doesn't name the old base), which is why the index uses it.
 */
import {
  type BaseChange,
  createPathClassifier,
  type ForcePush,
  type PrComments,
  type PrReviewer,
  type StackPr,
} from "@strata/core";

const TIMELINE_FIELDS = `
  pageInfo { hasNextPage endCursor }
  nodes {
    __typename
    ... on BaseRefChangedEvent { createdAt previousRefName currentRefName }
    ... on HeadRefForcePushedEvent { createdAt beforeCommit { oid } afterCommit { oid } }
  }`;

const TIMELINE_ITEMS = "itemTypes: [BASE_REF_CHANGED_EVENT, HEAD_REF_FORCE_PUSHED_EVENT]";

/**
 * Each reviewer's latest approval or request for changes, bots included.
 * GitHub's reviewDecision leaves out reviews that do not count towards its
 * rules (a bot's, or any review on a repo with no required reviews).
 */
export const LATEST_REVIEWS = "latestOpinionatedReviews(first: 20) { nodes { state } }";

/**
 * Lines added and removed, with each file's own so tests can be left out,
 * and each reviewer's latest review with who they are (a person or a bot)
 * and their avatar, for the PR boxes on the list pages.
 */
export const PR_SIZE_FIELDS = `additions deletions
        files(first: 100) { nodes { path additions deletions } }
        reviewers: latestReviews(first: 20) { nodes { state author { __typename login avatarUrl(size: 48) } } }`;

/**
 * PR_SIZE_FIELDS plus comment and review-thread counts, for queries about a
 * few PRs (status, your PRs). The PR index leaves the counts out: up to 100
 * threads for each of 50 PRs a page made GitHub fail the page with a 502.
 */
export const PR_DETAIL_FIELDS = `${PR_SIZE_FIELDS}
        comments { totalCount }
        reviewThreads(first: 100) { totalCount nodes { isResolved comments { totalCount } } }`;

export interface ThreadNodes {
  totalCount: number;
  nodes: ({ isResolved: boolean; comments: { totalCount: number } | null } | null)[] | null;
}

/**
 * The PR's comments: those on the PR as a whole plus those in its review
 * threads, and how many threads are resolved. GitHub lists up to 100
 * threads; comments in threads past those are not counted. Missing when
 * GitHub gave neither.
 */
export function commentsOf(node: {
  comments?: { totalCount: number } | null;
  reviewThreads?: ThreadNodes | null;
}): PrComments | undefined {
  if (!node.comments && !node.reviewThreads) return undefined;
  const threads = (node.reviewThreads?.nodes ?? []).flatMap((t) => (t ? [t] : []));
  return {
    total:
      (node.comments?.totalCount ?? 0) +
      threads.reduce((sum, t) => sum + (t.comments?.totalCount ?? 0), 0),
    threads: node.reviewThreads?.totalCount ?? threads.length,
    resolved: threads.filter((t) => t.isResolved).length,
  };
}

export interface ReviewerNodes {
  nodes:
    | ({
        state: string;
        author: { __typename: string; login: string; avatarUrl?: string | null } | null;
      } | null)[]
    | null;
}

export interface FileNodes {
  nodes: ({ path: string; additions: number; deletions: number } | null)[] | null;
}

/** Strata's default layer rules, which put test files in Tests. */
const layerOf = createPathClassifier();

/**
 * The PR's lines without its test files: GitHub's totals less the lines of
 * each file the layer rules put in Tests. GitHub lists up to 100 files, so a
 * test file past those still counts. Missing when GitHub gave no totals.
 */
export function implementationSize(node: {
  additions?: number;
  deletions?: number;
  files?: FileNodes | null;
}): { additions?: number; deletions?: number } {
  if (node.additions === undefined || node.deletions === undefined) return {};
  let { additions, deletions } = node;
  for (const file of node.files?.nodes ?? []) {
    if (!file || layerOf(file.path).layer !== "tests") continue;
    additions -= file.additions;
    deletions -= file.deletions;
  }
  return { additions, deletions };
}

const REVIEWER_STATES: Record<string, PrReviewer["state"]> = {
  APPROVED: "approved",
  CHANGES_REQUESTED: "changes-requested",
  COMMENTED: "commented",
  DISMISSED: "dismissed",
};

/** Each reviewer GitHub lists, with a known state; a deleted account ("ghost") is left out. */
export function reviewersOf(reviews: ReviewerNodes | null | undefined): PrReviewer[] | undefined {
  if (!reviews) return undefined;
  return (reviews.nodes ?? []).flatMap((node) => {
    const state = node && REVIEWER_STATES[node.state];
    if (!node?.author || !state) return [];
    const { __typename, login, avatarUrl } = node.author;
    return [{ login, avatarUrl: avatarUrl ?? null, bot: __typename === "Bot", state }];
  });
}

/** Newest-updated first, so a refresh can stop once it reaches what it has. */
export const PR_PAGE_QUERY = `
query StrataPrPage($owner: String!, $name: String!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    defaultBranchRef { name }
    pullRequests(first: 50, after: $cursor, orderBy: { field: UPDATED_AT, direction: DESC }) {
      pageInfo { hasNextPage endCursor }
      nodes {
        number title url
        author { login }
        state isDraft createdAt updatedAt mergedAt closedAt
        baseRefName baseRefOid headRefName headRefOid isCrossRepository
        mergeCommit { oid }
        reviewDecision
        ${LATEST_REVIEWS}
        ${PR_SIZE_FIELDS}
        commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
        timelineItems(first: 50, ${TIMELINE_ITEMS}) {${TIMELINE_FIELDS}
        }
      }
    }
  }
}`;

/** The rest of one PR's events, for the rare PR with more than one page. */
export const PR_TIMELINE_QUERY = `
query StrataPrTimeline($owner: String!, $name: String!, $number: Int!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      timelineItems(first: 100, after: $cursor, ${TIMELINE_ITEMS}) {${TIMELINE_FIELDS}
      }
    }
  }
}`;

export interface PageInfo {
  hasNextPage: boolean;
  endCursor: string | null;
}

export type TimelineNode =
  | {
      __typename: "BaseRefChangedEvent";
      createdAt: string;
      previousRefName: string;
      currentRefName: string;
    }
  | {
      __typename: "HeadRefForcePushedEvent";
      createdAt: string;
      beforeCommit: { oid: string } | null;
      afterCommit: { oid: string } | null;
    };

export interface Timeline {
  pageInfo: PageInfo;
  nodes: (TimelineNode | null)[];
}

export interface PrNode {
  number: number;
  title: string;
  url: string;
  author: { login: string } | null;
  state: "OPEN" | "MERGED" | "CLOSED";
  isDraft: boolean;
  createdAt: string;
  updatedAt: string;
  mergedAt: string | null;
  closedAt: string | null;
  baseRefName: string;
  baseRefOid: string | null;
  headRefName: string;
  headRefOid: string;
  isCrossRepository: boolean;
  mergeCommit: { oid: string } | null;
  reviewDecision: "APPROVED" | "CHANGES_REQUESTED" | "REVIEW_REQUIRED" | null;
  latestOpinionatedReviews?: LatestReviews | null;
  additions?: number;
  deletions?: number;
  files?: FileNodes | null;
  reviewers?: ReviewerNodes | null;
  reviewThreads?: ThreadNodes | null;
  comments?: { totalCount: number } | null;
  commits: {
    nodes: ({ commit: { statusCheckRollup: { state: string } | null } } | null)[];
  };
  timelineItems: Timeline;
}

export interface PrPage {
  repository: {
    defaultBranchRef: { name: string } | null;
    pullRequests: { pageInfo: PageInfo; nodes: (PrNode | null)[] };
  } | null;
}

export interface PrTimelinePage {
  repository: { pullRequest: { timelineItems: Timeline } | null } | null;
}

const STATES = { OPEN: "open", MERGED: "merged", CLOSED: "closed" } as const;

export const REVIEWS = {
  APPROVED: "approved",
  CHANGES_REQUESTED: "changes-requested",
  REVIEW_REQUIRED: "review-required",
} as const;

export interface LatestReviews {
  nodes: ({ state: string } | null)[] | null;
}

/** What reviewers say now, whoever they are: one request for changes outweighs any approval. */
export function latestReviewOf(reviews: LatestReviews | null | undefined): StackPr["latestReview"] {
  const states = (reviews?.nodes ?? []).map((node) => node?.state);
  if (states.includes("CHANGES_REQUESTED")) return "changes-requested";
  if (states.includes("APPROVED")) return "approved";
  return null;
}

export const CHECKS: Record<string, StackPr["checks"]> = {
  SUCCESS: "success",
  FAILURE: "failure",
  ERROR: "failure",
  PENDING: "pending",
  EXPECTED: "pending",
};

/** Maps one PR, given all of its timeline events oldest first. */
export function toStackPr(node: PrNode, events: (TimelineNode | null)[]): StackPr {
  const baseChanges: BaseChange[] = [];
  const forcePushes: ForcePush[] = [];
  for (const event of events) {
    if (event?.__typename === "BaseRefChangedEvent") {
      baseChanges.push({
        from: event.previousRefName,
        to: event.currentRefName,
        at: event.createdAt,
      });
    } else if (event?.__typename === "HeadRefForcePushedEvent") {
      // GitHub drops a side when the commit is gone; such a push can't anchor anything.
      if (event.beforeCommit && event.afterCommit) {
        forcePushes.push({
          before: event.beforeCommit.oid,
          after: event.afterCommit.oid,
          at: event.createdAt,
        });
      }
    }
  }
  const rollup = node.commits.nodes[0]?.commit.statusCheckRollup?.state;
  return {
    number: node.number,
    title: node.title,
    url: node.url,
    author: node.author?.login ?? null,
    state: STATES[node.state],
    draft: node.isDraft,
    createdAt: node.createdAt,
    updatedAt: node.updatedAt,
    mergedAt: node.mergedAt,
    closedAt: node.closedAt,
    baseRef: node.baseRefName,
    baseOid: node.baseRefOid,
    headRef: node.headRefName,
    headOid: node.headRefOid,
    crossRepository: node.isCrossRepository,
    mergeCommitOid: node.mergeCommit?.oid ?? null,
    baseChanges,
    forcePushes,
    review: node.reviewDecision ? REVIEWS[node.reviewDecision] : null,
    latestReview: latestReviewOf(node.latestOpinionatedReviews),
    checks: rollup ? (CHECKS[rollup] ?? null) : null,
    ...implementationSize(node),
    reviewers: reviewersOf(node.reviewers),
    comments: commentsOf(node),
  };
}
