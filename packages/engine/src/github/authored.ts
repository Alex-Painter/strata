/**
 * Open PRs in a repo that the token's user opened. One search, after asking
 * whose token it is. The web app groups them into stacks with the stack list.
 */
import type { AuthoredPr } from "@strata/core";
import { VIEWER_QUERY, type ViewerPage } from "./assigned.js";
import {
  CHECKS,
  commentsOf,
  type FileNodes,
  implementationSize,
  type PageInfo,
  PR_DETAIL_FIELDS,
  REVIEWS,
  type ReviewerNodes,
  reviewersOf,
  type ThreadNodes,
} from "./graphql.js";
import { GitHubError, type GitHubPort } from "./port.js";
import { splitRepo } from "./pr-index.js";

export const AUTHORED_QUERY = `
query StrataAuthored($q: String!, $cursor: String) {
  search(query: $q, type: ISSUE, first: 50, after: $cursor) {
    pageInfo { hasNextPage endCursor }
    nodes {
      __typename
      ... on PullRequest {
        number title url state isDraft createdAt updatedAt
        headRefOid headRefName baseRefName mergeable mergeStateStatus
        author { login }
        repository { nameWithOwner defaultBranchRef { name } }
        reviewDecision
        reviewRequests(first: 10) {
          nodes {
            requestedReviewer {
              __typename
              ... on User { login }
              ... on Bot { login }
              ... on Mannequin { login }
              ... on Team { name }
            }
          }
        }
        ${PR_DETAIL_FIELDS}
        commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
      }
    }
  }
}`;

export interface AuthoredNode {
  __typename: "PullRequest";
  number: number;
  title: string;
  url: string;
  /** The PR's state now. Search can still list a PR as open after it closed. */
  state?: "OPEN" | "CLOSED" | "MERGED";
  isDraft: boolean;
  createdAt: string;
  updatedAt: string;
  author: { login: string } | null;
  /** Missing from nodes recorded before Strata asked for them. */
  headRefOid?: string;
  headRefName?: string;
  baseRefName?: string;
  mergeable?: "MERGEABLE" | "CONFLICTING" | "UNKNOWN";
  mergeStateStatus?: keyof typeof MERGE_STATE;
  repository: { nameWithOwner: string; defaultBranchRef?: { name: string } | null };
  reviewDecision: "APPROVED" | "CHANGES_REQUESTED" | "REVIEW_REQUIRED" | null;
  /** Missing from nodes recorded before Strata asked for it. */
  reviewRequests?: {
    nodes: ({
      requestedReviewer: { __typename: string; login?: string; name?: string } | null;
    } | null)[];
  } | null;
  additions?: number;
  deletions?: number;
  files?: FileNodes | null;
  reviewers?: ReviewerNodes | null;
  reviewThreads?: ThreadNodes | null;
  comments?: { totalCount: number } | null;
  commits: { nodes: ({ commit: { statusCheckRollup: { state: string } | null } } | null)[] };
}

export interface AuthoredPage {
  search: { pageInfo: PageInfo; nodes: (AuthoredNode | { __typename: string } | null)[] };
}

export interface AuthoredPrs {
  /** The GitHub login the token belongs to. */
  viewer: string;
  /** Open PRs that the viewer opened, newest update first. */
  prs: AuthoredPr[];
}

export async function findAuthored(port: GitHubPort, repo: string): Promise<AuthoredPrs> {
  splitRepo(repo);
  const viewer = (await port.graphql<ViewerPage>(VIEWER_QUERY, {})).viewer?.login;
  if (!viewer) throw new GitHubError("GitHub did not give the owner of the token.");
  const q = `repo:${repo} is:pr is:open author:${viewer}`;
  const found = new Map<number, AuthoredPr>();
  let cursor: string | null = null;
  for (;;) {
    const page: AuthoredPage = await port.graphql<AuthoredPage>(AUTHORED_QUERY, { q, cursor });
    for (const node of page.search.nodes) {
      if (node?.__typename !== "PullRequest") continue;
      const pr = node as AuthoredNode;
      // Search matches case-insensitively; a renamed repo can still match by its old name.
      if (pr.repository.nameWithOwner.toLowerCase() !== repo.toLowerCase()) continue;
      // GitHub's search index lags: it can list a closed or merged PR as open.
      if (pr.state && pr.state !== "OPEN") continue;
      found.set(pr.number, toAuthoredPr(pr));
    }
    if (!page.search.pageInfo.hasNextPage) break;
    cursor = page.search.pageInfo.endCursor;
  }
  // Only for a PR that looks ready but that GitHub blocks: which required checks it waits for.
  for (const pr of found.values()) {
    if (looksReadyButBlocked(pr) && pr.merge) {
      pr.merge.missingChecks = await missingChecks(port, repo, pr.number);
    }
  }
  const prs = [...found.values()].sort(
    (a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.number - a.number,
  );
  return { viewer, prs };
}

function toAuthoredPr(node: AuthoredNode): AuthoredPr {
  const rollup = node.commits.nodes[0]?.commit.statusCheckRollup?.state;
  return {
    number: node.number,
    title: node.title,
    url: node.url,
    author: node.author?.login ?? null,
    state: "open",
    draft: node.isDraft,
    createdAt: node.createdAt,
    updatedAt: node.updatedAt,
    review: node.reviewDecision ? REVIEWS[node.reviewDecision] : null,
    checks: rollup ? (CHECKS[rollup] ?? null) : null,
    ...implementationSize(node),
    reviewers: reviewersOf(node.reviewers),
    comments: commentsOf(node),
    ...(node.reviewRequests
      ? {
          requested: node.reviewRequests.nodes.flatMap((n) => {
            const who = n?.requestedReviewer;
            const name = who?.login ?? who?.name;
            return name ? [name] : [];
          }),
        }
      : {}),
    ...(node.headRefOid && node.headRefName && node.baseRefName
      ? {
          merge: {
            headOid: node.headRefOid,
            headRef: node.headRefName,
            baseRef: node.baseRefName,
            onTrunk: node.baseRefName === node.repository.defaultBranchRef?.name,
            mergeable: MERGEABLE[node.mergeable ?? "UNKNOWN"],
            ...(node.mergeStateStatus ? { state: MERGE_STATE[node.mergeStateStatus] } : {}),
          },
        }
      : {}),
  };
}

const MERGEABLE = {
  MERGEABLE: "mergeable",
  CONFLICTING: "conflicting",
  UNKNOWN: "unknown",
} as const;

const MERGE_STATE = {
  CLEAN: "clean",
  UNSTABLE: "unstable",
  HAS_HOOKS: "has-hooks",
  BLOCKED: "blocked",
  BEHIND: "behind",
  DIRTY: "dirty",
  DRAFT: "draft",
  UNKNOWN: "unknown",
} as const;

/**
 * The branch rules on the PR's base and the checks on its head commit, to
 * name the required checks that have not passed. Classic branch protection
 * and rulesets both count.
 */
export const REQUIRED_CHECKS_QUERY = `
query StrataRequiredChecks($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      baseRef {
        branchProtectionRule { requiredStatusCheckContexts }
        rules(first: 50) {
          nodes {
            parameters {
              __typename
              ... on RequiredStatusChecksParameters { requiredStatusChecks { context } }
            }
          }
        }
      }
      commits(last: 1) {
        nodes {
          commit {
            statusCheckRollup {
              contexts(first: 100) {
                nodes {
                  __typename
                  ... on CheckRun { name conclusion }
                  ... on StatusContext { context state }
                }
              }
            }
          }
        }
      }
    }
  }
}`;

export interface RequiredChecksPage {
  repository: {
    pullRequest: {
      baseRef: {
        branchProtectionRule: { requiredStatusCheckContexts: (string | null)[] | null } | null;
        rules: {
          nodes: ({
            parameters: {
              __typename: string;
              requiredStatusChecks?: { context: string }[];
            } | null;
          } | null)[];
        } | null;
      } | null;
      commits: {
        nodes: ({
          commit: {
            statusCheckRollup: {
              contexts: {
                nodes: (
                  | { __typename: "CheckRun"; name: string; conclusion: string | null }
                  | { __typename: "StatusContext"; context: string; state: string }
                  | null
                )[];
              };
            } | null;
          };
        } | null)[];
      };
    } | null;
  } | null;
}

/** Open, approved by a person, checks green, no conflicts, and still GitHub says blocked. */
function looksReadyButBlocked(pr: AuthoredPr): boolean {
  return (
    pr.merge?.state === "blocked" &&
    !pr.draft &&
    pr.review === "approved" &&
    pr.checks !== "failure" &&
    pr.checks !== "pending" &&
    pr.merge.mergeable === "mergeable"
  );
}

const PASSED = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);

/**
 * The required checks that have not passed on the PR's head commit, by name.
 * Undefined when GitHub does not give the rules (an old server, or no access).
 */
export async function missingChecks(
  port: GitHubPort,
  repo: string,
  number: number,
): Promise<string[] | undefined> {
  const [owner, name] = splitRepo(repo);
  let page: RequiredChecksPage;
  try {
    page = await port.graphql<RequiredChecksPage>(REQUIRED_CHECKS_QUERY, { owner, name, number });
  } catch (error) {
    if (error instanceof GitHubError) return undefined;
    throw error;
  }
  const pr = page.repository?.pullRequest;
  if (!pr?.baseRef) return undefined;
  const required = new Set<string>();
  for (const c of pr.baseRef.branchProtectionRule?.requiredStatusCheckContexts ?? []) {
    if (c) required.add(c);
  }
  for (const rule of pr.baseRef.rules?.nodes ?? []) {
    for (const check of rule?.parameters?.requiredStatusChecks ?? []) required.add(check.context);
  }
  const reported = new Map<string, boolean>();
  const contexts = pr.commits.nodes[0]?.commit.statusCheckRollup?.contexts.nodes ?? [];
  for (const c of contexts) {
    if (!c) continue;
    const [label, passed] =
      c.__typename === "CheckRun"
        ? [c.name, PASSED.has(c.conclusion ?? "")]
        : [c.context, c.state === "SUCCESS"];
    // A check and a status with the same name must both pass.
    reported.set(label, (reported.get(label) ?? true) && passed);
  }
  return [...required].filter((c) => reported.get(c) !== true).sort();
}
