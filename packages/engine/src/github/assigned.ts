/**
 * Open PRs in a repo that GitHub lists for the token's user: assigned to
 * them, with their review requested directly or through a team they're on,
 * or already reviewed by them. Their own PRs are left out. One search per
 * reason, since GitHub's search can't OR qualifiers, after asking whose
 * token it is.
 */
import type { AssignedPr, AssignedPrs, AssignedReason } from "@strata/core";
import type { PageInfo } from "./graphql.js";
import { GitHubError, type GitHubPort } from "./port.js";
import { splitRepo } from "./pr-index.js";

/** Whose token this is: the searches name them, rather than trusting `@me` in GraphQL. */
export const VIEWER_QUERY = `
query StrataViewer {
  viewer { login }
}`;

export const ASSIGNED_QUERY = `
query StrataAssigned($q: String!, $cursor: String) {
  search(query: $q, type: ISSUE, first: 50, after: $cursor) {
    pageInfo { hasNextPage endCursor }
    nodes {
      __typename
      ... on PullRequest {
        number title url state updatedAt headRefOid
        repository { nameWithOwner }
        assignees(first: 50) { nodes { login } }
        reviewRequests(first: 50) {
          nodes { requestedReviewer { __typename ... on User { login } ... on Team { combinedSlug } } }
        }
        timelineItems(itemTypes: [REVIEW_REQUESTED_EVENT], last: 10) {
          nodes {
            ... on ReviewRequestedEvent {
              createdAt
              requestedReviewer { __typename ... on User { login } ... on Team { combinedSlug } }
            }
          }
        }
      }
    }
  }
}`;

export type Reviewer =
  | { __typename: "User"; login: string }
  | { __typename: "Team"; combinedSlug: string }
  | { __typename: "Bot" | "Mannequin" };

export interface AssignedNode {
  __typename: "PullRequest";
  number: number;
  title: string;
  url: string;
  /** The PR's state now. Search can still list a PR as open after it closed. */
  state?: "OPEN" | "CLOSED" | "MERGED";
  updatedAt: string;
  headRefOid: string;
  repository: { nameWithOwner: string };
  assignees: { nodes: ({ login: string } | null)[] };
  reviewRequests: { nodes: ({ requestedReviewer: Reviewer | null } | null)[] };
  /** The latest review requests, oldest first. Older Strata fakes may leave it out. */
  timelineItems?: {
    nodes: ({ createdAt?: string; requestedReviewer?: Reviewer | null } | null)[];
  };
}

export interface ViewerPage {
  viewer: { login: string };
}

export interface AssignedPage {
  search: { pageInfo: PageInfo; nodes: (AssignedNode | { __typename: string } | null)[] };
}

/** The search qualifier behind each reason. review-requested includes the user's teams. */
const QUALIFIERS: Record<AssignedReason["kind"], string> = {
  assignee: "assignee",
  "review-requested": "review-requested",
  reviewed: "reviewed-by",
};

export async function findAssigned(port: GitHubPort, repo: string): Promise<AssignedPrs> {
  splitRepo(repo);
  const viewer = (await port.graphql<ViewerPage>(VIEWER_QUERY, {})).viewer?.login;
  if (!viewer) throw new GitHubError("GitHub did not give the owner of the token.");
  const found = new Map<number, { node: AssignedNode; kinds: Set<AssignedReason["kind"]> }>();
  for (const [kind, qualifier] of Object.entries(QUALIFIERS) as [
    AssignedReason["kind"],
    string,
  ][]) {
    const q = `repo:${repo} is:pr is:open ${qualifier}:${viewer} -author:${viewer}`;
    let cursor: string | null = null;
    for (;;) {
      const page: AssignedPage = await port.graphql<AssignedPage>(ASSIGNED_QUERY, { q, cursor });
      for (const node of page.search.nodes) {
        if (node?.__typename !== "PullRequest") continue;
        const pr = node as AssignedNode;
        // Search matches case-insensitively; a renamed repo can still match by its old name.
        if (pr.repository.nameWithOwner.toLowerCase() !== repo.toLowerCase()) continue;
        // GitHub's search index lags: it can list a closed or merged PR as open.
        if (pr.state && pr.state !== "OPEN") continue;
        const entry = found.get(pr.number) ?? { node: pr, kinds: new Set() };
        entry.kinds.add(kind);
        found.set(pr.number, entry);
      }
      if (!page.search.pageInfo.hasNextPage) break;
      cursor = page.search.pageInfo.endCursor;
    }
  }
  const prs = [...found.values()]
    .map(({ node, kinds }) => toAssignedPr(node, kinds, viewer))
    .sort((a, b) => a.number - b.number);
  return { viewer, prs };
}

function toAssignedPr(
  node: AssignedNode,
  kinds: Set<AssignedReason["kind"]>,
  viewer: string,
): AssignedPr {
  const same = (login: string) => login.toLowerCase() === viewer.toLowerCase();
  const reasons: AssignedReason[] = [];
  if (kinds.has("assignee")) reasons.push({ kind: "assignee" });
  if (kinds.has("review-requested")) {
    const reviewers = node.reviewRequests.nodes.flatMap((n) =>
      n?.requestedReviewer ? [n.requestedReviewer] : [],
    );
    const direct = reviewers.some((r) => r.__typename === "User" && same(r.login));
    const teams = direct
      ? []
      : reviewers.flatMap((r) => (r.__typename === "Team" ? [r.combinedSlug] : [])).sort();
    const requestedAt = requestedAtOf(node, (r) =>
      direct
        ? r.__typename === "User" && same(r.login)
        : r.__typename === "Team" && (teams.length === 0 || teams.includes(r.combinedSlug)),
    );
    reasons.push({
      kind: "review-requested",
      direct,
      teams,
      ...(requestedAt ? { requestedAt } : {}),
    });
  }
  if (kinds.has("reviewed")) reasons.push({ kind: "reviewed" });
  return {
    number: node.number,
    title: node.title,
    url: node.url,
    headOid: node.headRefOid,
    updatedAt: node.updatedAt,
    reasons,
  };
}

/**
 * When the open request was made: the newest review-request event for a
 * reviewer that `asks` picks. A request made again after a review is a new
 * event, so the time restarts. Undefined when GitHub gave no such event.
 */
function requestedAtOf(node: AssignedNode, asks: (r: Reviewer) => boolean): string | undefined {
  let latest: string | undefined;
  for (const event of node.timelineItems?.nodes ?? []) {
    if (!event?.createdAt || !event.requestedReviewer || !asks(event.requestedReviewer)) continue;
    if (!latest || event.createdAt > latest) latest = event.createdAt;
  }
  return latest;
}
