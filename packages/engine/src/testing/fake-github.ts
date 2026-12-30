/**
 * A stand-in for GitHub's GraphQL API that serves a fixed list of PRs the way
 * the real one does: newest-updated first, in pages, with cursors. It records
 * each query so tests can check how much was asked for.
 */
import {
  ASSIGNED_QUERY,
  type AssignedNode,
  type AssignedPage,
  VIEWER_QUERY,
  type ViewerPage,
} from "../github/assigned.js";
import {
  AUTHORED_QUERY,
  type AuthoredNode,
  type AuthoredPage,
  REQUIRED_CHECKS_QUERY,
  type RequiredChecksPage,
} from "../github/authored.js";
import {
  PR_PAGE_QUERY,
  PR_TIMELINE_QUERY,
  type PrNode,
  type PrPage,
  type PrTimelinePage,
  type TimelineNode,
} from "../github/graphql.js";
import {
  MERGE_MUTATION,
  MERGE_READ_QUERY,
  type MergePage,
  type MergeReadPage,
  RETARGET_MUTATION,
} from "../github/merge.js";
import {
  OPEN_COMMENTS_QUERY,
  type OpenCommentsPage,
  type OpenThreadNode,
} from "../github/open-comments.js";
import { GitHubError, type GitHubPort } from "../github/port.js";
import {
  type CommentNode,
  PR_THREADS_QUERY,
  type PrThreadsNode,
  type PrThreadsPage,
} from "../github/pr-threads.js";
import {
  REQUEST_REVIEWS_MUTATION,
  REVIEW_REQUEST_READ_QUERY,
  type ReviewRequestReadPage,
} from "../github/request-review.js";
import {
  APPROVE_MUTATION,
  type ApprovePage,
  PR_REVIEW_QUERY,
  REVIEW_MUTATION,
  type ReviewNode,
  type ReviewPage,
} from "../github/reviews.js";
import {
  gitBlobOid,
  SAVE_SKILL_MUTATION,
  SKILL_FILE_QUERY,
  SKILLS_QUERY,
} from "../github/skills.js";
import type { VerificationNode, VerificationPage } from "../github/verification.js";

export interface FakeGitHub extends GitHubPort {
  calls: {
    query:
      | "page"
      | "timeline"
      | "search"
      | "verification"
      | "review"
      | "approve"
      | "submit-review"
      | "status"
      | "text"
      | "threads"
      | "open-comments"
      | "merge-read"
      | "required-checks"
      | "review-request-read"
      | "request-reviews"
      | "retarget"
      | "merge"
      | "skills";
    variables: Record<string, unknown>;
  }[];
  prs: PrNode[];
  /** The login the token belongs to. */
  viewer: string;
  /** Who each PR is assigned to and whose review it asks for, by PR number. */
  requests: Record<number, FakeRequests>;
  /** Checks, reviews, comments and bodies by PR number, for the verification query. */
  verification: Record<number, Partial<VerificationNode>>;
  /** Reviews by PR number, oldest first. Approvals sent through the fake land here. */
  reviews: Record<number, FakeReview[]>;
  /** Replies on the PR's line comments sent through the fake, by PR number and comment body. */
  replies: Record<number, { to: string; by: string; body: string }[]>;
  /** Review threads for the open comments on Your PRs, by PR number. */
  openThreads: Record<number, FakeThread[]>;
  /** Comments on the PR as a whole, by PR number. */
  comments: Record<number, { by: string; body: string }[]>;
  /** An error GitHub gives for an approval of the PR, such as a missing permission. */
  refuseApproval: Record<number, string>;
  /** GitHub's `mergeable` by PR number; MERGEABLE when not given. */
  mergeable: Record<number, "MERGEABLE" | "CONFLICTING" | "UNKNOWN">;
  /** An error GitHub gives for a merge of the PR, such as a branch rule. */
  refuseMerge: Record<number, string>;
  /**
   * PRs that GitHub's search index still lists as open after they closed or
   * merged, as it does for a while (and sometimes for days).
   */
  staleSearch: Set<number>;
  /** GitHub's `mergeStateStatus` by PR number; CLEAN when not given. */
  mergeState: Record<number, NonNullable<AuthoredNode["mergeStateStatus"]>>;
  /** Check names the base branch's rules require. */
  requiredChecks: string[];
  /** Checks on each PR's head commit, by PR number. */
  checkRuns: Record<number, { name: string; conclusion: string | null }[]>;
  /**
   * A skills repo the token can read and write, by `owner/name`: the branch's
   * head commit and its files. Commits sent through the fake land here.
   */
  skillRepos: Record<string, FakeSkillRepo>;
  /** Runs on each merge the fake accepts, and gives the merge commit, such as a real squash in a repo. */
  onMerge?: (pr: PrNode, trunk: string) => Promise<string>;
}

export interface FakeSkillRepo {
  branch: string;
  head: string;
  files: Record<string, string>;
  /** The commits made through the fake, oldest first. */
  commits: { oid: string; headline: string; paths: string[] }[];
}

export interface FakeReview {
  by: string;
  state: "APPROVED" | "CHANGES_REQUESTED" | "COMMENTED";
  commit: string;
  submittedAt: string;
  /** The summary of a review sent through the fake. */
  body?: string;
  /** Its line comments. */
  threads?: { path: string; line: number; side: string; body: string }[];
}

export interface FakeThread {
  id: string;
  path: string;
  line: number;
  resolved?: boolean;
  outdated?: boolean;
  hunk?: string;
  /** In order; `bot` marks a GitHub App. */
  comments: { by: string; body: string; at: string; bot?: boolean }[];
}

export interface FakeRequests {
  assignees?: string[];
  /** Who has reviewed it. */
  reviewedBy?: string[];
  reviewers?: string[];
  teams?: { slug: string; members: string[] }[];
  /** When the reviewers and teams were asked; defaults to a minute after the PR opened. */
  requestedAt?: string;
}

export function fakeGitHub(
  repo: string,
  prs: PrNode[],
  options: {
    defaultBranch?: string;
    pageSize?: number;
    timelinePageSize?: number;
    viewer?: string;
  } = {},
): FakeGitHub {
  const pageSize = options.pageSize ?? 50;
  const timelinePageSize = options.timelinePageSize ?? 50;
  const fake: FakeGitHub = {
    calls: [],
    prs,
    viewer: options.viewer ?? "reviewer",
    requests: {},
    verification: {},
    reviews: {},
    refuseApproval: {},
    mergeable: {},
    refuseMerge: {},
    staleSearch: new Set(),
    mergeState: {},
    requiredChecks: [],
    checkRuns: {},
    replies: {},
    comments: {},
    openThreads: {},
    skillRepos: {},
    async graphql<T>(query: string, variables: Record<string, unknown>): Promise<T> {
      if (query === VIEWER_QUERY) {
        const page: ViewerPage = { viewer: { login: fake.viewer } };
        return page as T;
      }
      if (query === ASSIGNED_QUERY) {
        fake.calls.push({ query: "search", variables });
        return search(fake, repo, String(variables.q), variables.cursor, pageSize) as T;
      }
      if (query === AUTHORED_QUERY) {
        fake.calls.push({ query: "search", variables });
        return authoredSearch(
          fake,
          repo,
          options.defaultBranch ?? "main",
          String(variables.q),
          variables.cursor,
          pageSize,
        ) as T;
      }
      if (query === APPROVE_MUTATION) {
        fake.calls.push({ query: "approve", variables });
        return approve(fake, repo, String(variables.id), String(variables.commit)) as T;
      }
      if (query === REVIEW_MUTATION) {
        fake.calls.push({ query: "submit-review", variables });
        return review(fake, repo, variables) as T;
      }
      if (query === MERGE_READ_QUERY) {
        fake.calls.push({ query: "merge-read", variables });
        const node = fake.prs.find((pr) => pr.number === variables.number);
        const page: MergeReadPage = {
          viewer: { login: fake.viewer },
          repository:
            `${variables.owner}/${variables.name}` === repo
              ? {
                  defaultBranchRef: { name: options.defaultBranch ?? "main" },
                  squashMergeAllowed: true,
                  mergeCommitAllowed: true,
                  rebaseMergeAllowed: true,
                  pullRequest: node
                    ? {
                        id: `PR_${node.number}`,
                        number: node.number,
                        url: node.url,
                        state: node.state,
                        isDraft: node.isDraft,
                        headRefOid: node.headRefOid,
                        headRefName: node.headRefName,
                        baseRefName: node.baseRefName,
                        author: node.author,
                      }
                    : null,
                }
              : null,
        };
        return page as T;
      }
      if (query === REVIEW_REQUEST_READ_QUERY) {
        fake.calls.push({ query: "review-request-read", variables });
        const node = fake.prs.find((pr) => pr.number === variables.number);
        const page: ReviewRequestReadPage = {
          viewer: { login: fake.viewer },
          repository: {
            pullRequest: node
              ? {
                  id: `PR_${node.number}`,
                  number: node.number,
                  state: node.state,
                  author: node.author,
                  latestReviews: {
                    nodes: (node.reviewers?.nodes ?? []).map((n) => ({
                      author: n?.author
                        ? {
                            __typename: n.author.__typename,
                            login: n.author.login,
                            ...(n.author.__typename === "User"
                              ? { id: `U_${n.author.login}` }
                              : {}),
                          }
                        : null,
                    })),
                  },
                }
              : null,
          },
        };
        return page as T;
      }
      if (query === REQUEST_REVIEWS_MUTATION) {
        fake.calls.push({ query: "request-reviews", variables });
        const pr = byNodeId(fake, String(variables.id));
        const asks = fake.requests[pr.number] ?? {};
        fake.requests[pr.number] = asks;
        const logins = (variables.users as string[]).map((id) => id.replace(/^U_/, ""));
        asks.reviewers = [...new Set([...(asks.reviewers ?? []), ...logins])];
        return { requestReviews: { pullRequest: { number: pr.number } } } as T;
      }
      if (query === REQUIRED_CHECKS_QUERY) {
        fake.calls.push({ query: "required-checks", variables });
        const node = fake.prs.find((pr) => pr.number === variables.number);
        const page: RequiredChecksPage = {
          repository: {
            pullRequest: node
              ? {
                  baseRef: {
                    branchProtectionRule: null,
                    rules: {
                      nodes: [
                        {
                          parameters: {
                            __typename: "RequiredStatusChecksParameters",
                            requiredStatusChecks: fake.requiredChecks.map((context) => ({
                              context,
                            })),
                          },
                        },
                      ],
                    },
                  },
                  commits: {
                    nodes: [
                      {
                        commit: {
                          statusCheckRollup: {
                            contexts: {
                              nodes: (fake.checkRuns[node.number] ?? []).map((c) => ({
                                __typename: "CheckRun" as const,
                                ...c,
                              })),
                            },
                          },
                        },
                      },
                    ],
                  },
                }
              : null,
          },
        };
        return page as T;
      }
      if (query === RETARGET_MUTATION) {
        fake.calls.push({ query: "retarget", variables });
        const pr = byNodeId(fake, String(variables.id));
        const base = String(variables.base);
        if (pr.baseRefName !== base) {
          const at = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
          pr.timelineItems.nodes.push({
            __typename: "BaseRefChangedEvent",
            createdAt: at,
            previousRefName: pr.baseRefName,
            currentRefName: base,
          });
          pr.baseRefName = base;
          pr.updatedAt = at;
        }
        return { updatePullRequest: { pullRequest: { baseRefName: base } } } as T;
      }
      if (query === MERGE_MUTATION) {
        fake.calls.push({ query: "merge", variables });
        return (await merge(
          fake,
          String(variables.id),
          String(variables.head),
          options.defaultBranch ?? "main",
        )) as T;
      }
      if (query === PR_REVIEW_QUERY) {
        fake.calls.push({ query: "review", variables });
        const node = fake.prs.find((pr) => pr.number === variables.number);
        const page: ReviewPage = {
          viewer: { login: fake.viewer },
          repository:
            `${variables.owner}/${variables.name}` === repo
              ? { pullRequest: node ? reviewNode(fake, repo, node) : null }
              : null,
        };
        return page as T;
      }
      if (query === SKILLS_QUERY || query === SKILL_FILE_QUERY || query === SAVE_SKILL_MUTATION) {
        fake.calls.push({ query: "skills", variables });
        return skillsAnswer(fake, query, variables) as T;
      }
      if (`${variables.owner}/${variables.name}` !== repo) {
        return { repository: null } as T;
      }
      if (query === OPEN_COMMENTS_QUERY) {
        fake.calls.push({ query: "open-comments", variables });
        const node = fake.prs.find((pr) => pr.number === variables.number);
        const page: OpenCommentsPage = {
          repository: {
            pullRequest: node
              ? {
                  number: node.number,
                  author: node.author,
                  reviewThreads: {
                    nodes: (fake.openThreads[node.number] ?? []).map(
                      (t): OpenThreadNode => ({
                        id: t.id,
                        isResolved: t.resolved ?? false,
                        isOutdated: t.outdated ?? false,
                        path: t.path,
                        line: t.outdated ? null : t.line,
                        originalLine: t.line,
                        first: { nodes: [{ diffHunk: t.hunk ?? "" }] },
                        comments: {
                          totalCount: t.comments.length,
                          nodes: t.comments.map((c, i) => ({
                            body: c.body,
                            createdAt: c.at,
                            url: `https://github.com/${repo}/pull/${node.number}#discussion_${t.id}_${i}`,
                            author: { __typename: c.bot ? "Bot" : "User", login: c.by },
                          })),
                        },
                      }),
                    ),
                  },
                }
              : null,
          },
        };
        return page as T;
      }
      if (query === PR_THREADS_QUERY) {
        fake.calls.push({ query: "threads", variables });
        const node = fake.prs.find((pr) => pr.number === variables.number);
        const page: PrThreadsPage = {
          viewer: { login: fake.viewer },
          repository: { pullRequest: node ? threadsNode(fake, node) : null },
        };
        return page as T;
      }
      if (query.startsWith("query StrataPrStatus")) {
        fake.calls.push({ query: "status", variables });
        const repository: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(variables)) {
          if (!/^n\d+$/.test(key)) continue;
          const node = fake.prs.find((pr) => pr.number === value);
          repository[`p${key.slice(1)}`] = node ?? null;
        }
        return { repository } as T;
      }
      if (query === PR_PAGE_QUERY) {
        fake.calls.push({ query: "page", variables });
        const sorted = [...fake.prs].sort(
          (a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.number - a.number,
        );
        const start = variables.cursor ? Number(variables.cursor) : 0;
        const nodes = sorted.slice(start, start + pageSize).map((node) => ({
          ...node,
          timelineItems: timelinePage(node.timelineItems.nodes, 0, timelinePageSize),
        }));
        const end = start + nodes.length;
        const page: PrPage = {
          repository: {
            defaultBranchRef: { name: options.defaultBranch ?? "main" },
            pullRequests: {
              pageInfo: { hasNextPage: end < sorted.length, endCursor: String(end) },
              nodes,
            },
          },
        };
        return page as T;
      }
      if (query === PR_TIMELINE_QUERY) {
        fake.calls.push({ query: "timeline", variables });
        const node = fake.prs.find((pr) => pr.number === variables.number);
        const start = variables.cursor ? Number(variables.cursor) : 0;
        const page: PrTimelinePage = {
          repository: {
            pullRequest: node
              ? { timelineItems: timelinePage(node.timelineItems.nodes, start, 100) }
              : null,
          },
        };
        return page as T;
      }
      if (query.startsWith("query StrataVerification")) {
        fake.calls.push({ query: "verification", variables });
        const page: VerificationPage = { repository: {} };
        for (const match of query.matchAll(/pr(\d+): pullRequest/g)) {
          const n = Number(match[1]);
          const node = fake.prs.find((pr) => pr.number === n);
          (page.repository as Record<string, VerificationNode | null>)[`pr${n}`] = node
            ? verificationNode(node, fake.verification[n] ?? {})
            : null;
        }
        return page as T;
      }
      if (query.startsWith("query StrataPrText")) {
        fake.calls.push({ query: "text", variables });
        const repository: Record<string, unknown> = {};
        for (const match of query.matchAll(/pr(\d+): pullRequest/g)) {
          const n = Number(match[1]);
          const node = fake.prs.find((pr) => pr.number === n);
          const given = fake.verification[n] ?? {};
          repository[`pr${n}`] = node
            ? {
                number: n,
                title: node.title,
                url: node.url,
                body: given.body ?? null,
                closingIssuesReferences: given.closingIssuesReferences ?? null,
              }
            : null;
        }
        return { repository } as T;
      }
      throw new Error("The fake GitHub doesn't know this query.");
    },
  };
  return fake;
}

function byNodeId(fake: FakeGitHub, id: string): PrNode {
  const pr = fake.prs.find((node) => `PR_${node.number}` === id);
  if (!pr) throw new GitHubError(`Could not resolve to a node with the global id of '${id}'.`);
  return pr;
}

/** Acts as GitHub does: refuses a closed PR, a moved head and a refused merge; then records it. */
async function merge(
  fake: FakeGitHub,
  id: string,
  head: string,
  trunk: string,
): Promise<MergePage> {
  const pr = byNodeId(fake, id);
  if (pr.state !== "OPEN") throw new GitHubError("Pull request is not open.");
  if (pr.isDraft) throw new GitHubError("Pull request is still a draft.");
  if (pr.headRefOid !== head) {
    throw new GitHubError("Head branch was modified. Review and try the merge again.");
  }
  if ((fake.mergeable[pr.number] ?? "MERGEABLE") !== "MERGEABLE") {
    throw new GitHubError("Pull request is not mergeable.");
  }
  if (fake.mergeState[pr.number] === "BLOCKED") {
    const passed = new Set(
      (fake.checkRuns[pr.number] ?? [])
        .filter((c) => c.conclusion === "SUCCESS")
        .map((c) => c.name),
    );
    const missing = fake.requiredChecks.find((c) => !passed.has(c));
    throw new GitHubError(
      missing
        ? `Repository rule violations found\n\nRequired status check "${missing}" is expected.`
        : "Repository rule violations found",
    );
  }
  const refused = fake.refuseMerge[pr.number];
  if (refused) throw new GitHubError(refused);
  const oid = fake.onMerge ? await fake.onMerge(pr, trunk) : `merge-${pr.number}`;
  const at = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  Object.assign(pr, {
    state: "MERGED",
    mergedAt: at,
    closedAt: at,
    updatedAt: at,
    mergeCommit: { oid },
  });
  return {
    mergePullRequest: { pullRequest: { state: "MERGED", url: pr.url, mergeCommit: { oid } } },
  };
}

function reviewNode(fake: FakeGitHub, repo: string, pr: PrNode): ReviewNode {
  const mine = (fake.reviews[pr.number] ?? []).filter(
    (review) => review.by.toLowerCase() === fake.viewer.toLowerCase(),
  );
  const latest = mine[mine.length - 1];
  return {
    id: `PR_${pr.number}`,
    number: pr.number,
    url: pr.url,
    state: pr.state,
    isDraft: pr.isDraft,
    headRefOid: pr.headRefOid,
    reviewDecision: pr.reviewDecision,
    author: pr.author,
    viewerLatestReview: latest
      ? {
          state: latest.state,
          url: `https://github.com/${repo}/pull/${pr.number}#pullrequestreview-${mine.length}`,
          submittedAt: latest.submittedAt,
          commit: { oid: latest.commit },
        }
      : null,
  };
}

/** The PR's conversation: reviews sent through the fake, with the replies and comments a test adds. */
function threadsNode(fake: FakeGitHub, pr: PrNode): PrThreadsNode {
  const n = pr.number;
  const node = (id: string, by: string, body: string): CommentNode => ({
    id: `${id}_${n}`,
    body,
    author: { login: by },
  });
  const reviews = fake.reviews[n] ?? [];
  return {
    number: n,
    author: pr.author,
    reviewThreads: {
      nodes: reviews.flatMap((review, r) =>
        (review.threads ?? []).map((thread, t) => ({
          isResolved: false,
          path: thread.path,
          line: thread.line,
          originalLine: thread.line,
          comments: {
            nodes: [
              node(`T${r}.${t}`, review.by, thread.body),
              ...(fake.replies[n] ?? [])
                .filter((reply) => reply.to === thread.body)
                .map((reply, i) => node(`T${r}.${t}.${i}`, reply.by, reply.body)),
            ],
          },
        })),
      ),
    },
    reviews: { nodes: reviews.map((review, r) => node(`R${r}`, review.by, review.body ?? "")) },
    comments: { nodes: (fake.comments[n] ?? []).map((c, i) => node(`C${i}`, c.by, c.body)) },
  };
}

/** Acts as GitHub does: refuses the author's own PR, and records the review. */
function approve(fake: FakeGitHub, repo: string, id: string, commit: string): ApprovePage {
  const pr = fake.prs.find((node) => `PR_${node.number}` === id);
  if (!pr) throw new Error(`Could not resolve to a node with the global id of '${id}'`);
  const refusal = fake.refuseApproval[pr.number];
  // GitHub answers with GraphQL errors, which the real port turns into GitHubErrors.
  if (refusal) throw new GitHubError(refusal);
  if (pr.author?.login.toLowerCase() === fake.viewer.toLowerCase()) {
    throw new GitHubError("Review Can not approve your own pull request");
  }
  const submittedAt = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  const reviews = fake.reviews[pr.number] ?? [];
  fake.reviews[pr.number] = reviews;
  reviews.push({ by: fake.viewer, state: "APPROVED", commit, submittedAt });
  pr.reviewDecision = "APPROVED";
  pr.updatedAt = submittedAt;
  const count = reviews.filter((r) => r.by === fake.viewer).length;
  return {
    addPullRequestReview: {
      pullRequestReview: {
        url: `https://github.com/${repo}/pull/${pr.number}#pullrequestreview-${count}`,
        state: "APPROVED",
        commit: { oid: commit },
      },
    },
  };
}

const REVIEW_STATE = {
  APPROVE: "APPROVED",
  REQUEST_CHANGES: "CHANGES_REQUESTED",
  COMMENT: "COMMENTED",
} as const;

/** Acts as GitHub does for a review with a summary and line comments. */
function review(fake: FakeGitHub, repo: string, variables: Record<string, unknown>): ApprovePage {
  const id = String(variables.id);
  const pr = fake.prs.find((node) => `PR_${node.number}` === id);
  if (!pr) throw new Error(`Could not resolve to a node with the global id of '${id}'`);
  const event = String(variables.event) as keyof typeof REVIEW_STATE;
  const state = REVIEW_STATE[event];
  const refusal = fake.refuseApproval[pr.number];
  if (refusal) throw new GitHubError(refusal);
  const own = pr.author?.login.toLowerCase() === fake.viewer.toLowerCase();
  if (own && event === "APPROVE") {
    throw new GitHubError("Review Can not approve your own pull request");
  }
  if (own && event === "REQUEST_CHANGES") {
    throw new GitHubError("Review Can not request changes on your own pull request");
  }
  const threads = (variables.threads ?? []) as FakeReview["threads"] & object;
  const body = typeof variables.body === "string" ? variables.body : "";
  if (event !== "APPROVE" && body === "" && threads.length === 0) {
    throw new GitHubError("Review body can't be blank");
  }
  const commit = String(variables.commit);
  const submittedAt = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  const reviews = fake.reviews[pr.number] ?? [];
  fake.reviews[pr.number] = reviews;
  reviews.push({ by: fake.viewer, state, commit, submittedAt, body, threads });
  if (event === "APPROVE") pr.reviewDecision = "APPROVED";
  if (event === "REQUEST_CHANGES") pr.reviewDecision = "CHANGES_REQUESTED";
  pr.updatedAt = submittedAt;
  const count = reviews.filter((r) => r.by === fake.viewer).length;
  return {
    addPullRequestReview: {
      pullRequestReview: {
        url: `https://github.com/${repo}/pull/${pr.number}#pullrequestreview-${count}`,
        state,
        commit: { oid: commit },
      },
    },
  };
}

/** Understands only the searches findAssigned and findAuthored send, for the viewer's own login. */
function searchMatches(fake: FakeGitHub, repo: string, q: string): PrNode[] {
  const terms = q.toLowerCase().split(/\s+/);
  const me = fake.viewer.toLowerCase();
  const matches = fake.prs.filter((pr) => {
    const asks = fake.requests[pr.number] ?? {};
    const has = (list: string[] | undefined) => (list ?? []).some((l) => l.toLowerCase() === me);
    if (!terms.includes(`repo:${repo.toLowerCase()}`)) return false;
    if (terms.includes("is:open") && pr.state !== "OPEN" && !fake.staleSearch.has(pr.number))
      return false;
    if (terms.includes(`-author:${me}`) && pr.author?.login.toLowerCase() === me) return false;
    if (terms.includes(`author:${me}`) && pr.author?.login.toLowerCase() !== me) return false;
    if (terms.includes(`assignee:${me}`) && !has(asks.assignees)) return false;
    if (terms.includes(`reviewed-by:${me}`) && !has(asks.reviewedBy)) return false;
    if (
      terms.includes(`review-requested:${me}`) &&
      !has(asks.reviewers) &&
      !(asks.teams ?? []).some((team) => has(team.members))
    )
      return false;
    return true;
  });
  return matches.sort((a, b) => b.number - a.number);
}

function authoredSearch(
  fake: FakeGitHub,
  repo: string,
  trunk: string,
  q: string,
  cursor: unknown,
  pageSize: number,
): AuthoredPage {
  const sorted = searchMatches(fake, repo, q);
  const start = cursor ? Number(cursor) : 0;
  const nodes: AuthoredNode[] = sorted.slice(start, start + pageSize).map((pr) => ({
    __typename: "PullRequest",
    number: pr.number,
    title: pr.title,
    url: pr.url,
    state: pr.state,
    isDraft: pr.isDraft,
    createdAt: pr.createdAt,
    updatedAt: pr.updatedAt,
    headRefOid: pr.headRefOid,
    headRefName: pr.headRefName,
    baseRefName: pr.baseRefName,
    mergeable: fake.mergeable[pr.number] ?? "MERGEABLE",
    mergeStateStatus: fake.mergeState[pr.number] ?? "CLEAN",
    author: pr.author,
    repository: { nameWithOwner: repo, defaultBranchRef: { name: trunk } },
    reviewDecision: pr.reviewDecision,
    additions: pr.additions,
    deletions: pr.deletions,
    files: pr.files,
    reviewers: pr.reviewers,
    reviewRequests: {
      nodes: [
        ...(fake.requests[pr.number]?.reviewers ?? []).map((login) => ({
          requestedReviewer: { __typename: "User", login },
        })),
        ...(fake.requests[pr.number]?.teams ?? []).map((team) => ({
          requestedReviewer: { __typename: "Team", name: team.slug },
        })),
      ],
    },
    reviewThreads: pr.reviewThreads,
    comments: pr.comments,
    commits: pr.commits,
  }));
  const end = start + nodes.length;
  return {
    search: { pageInfo: { hasNextPage: end < sorted.length, endCursor: String(end) }, nodes },
  };
}

function search(
  fake: FakeGitHub,
  repo: string,
  q: string,
  cursor: unknown,
  pageSize: number,
): AssignedPage {
  const sorted = searchMatches(fake, repo, q);
  const start = cursor ? Number(cursor) : 0;
  const nodes: AssignedNode[] = sorted.slice(start, start + pageSize).map((pr) => {
    const asks = fake.requests[pr.number] ?? {};
    return {
      __typename: "PullRequest",
      number: pr.number,
      title: pr.title,
      url: pr.url,
      state: pr.state,
      updatedAt: pr.updatedAt,
      headRefOid: pr.headRefOid,
      repository: { nameWithOwner: repo },
      assignees: { nodes: (asks.assignees ?? []).map((login) => ({ login })) },
      reviewRequests: {
        nodes: [
          ...(asks.reviewers ?? []).map((login) => ({
            requestedReviewer: { __typename: "User" as const, login },
          })),
          ...(asks.teams ?? []).map((team) => ({
            requestedReviewer: { __typename: "Team" as const, combinedSlug: team.slug },
          })),
        ],
      },
      timelineItems: {
        nodes: [
          ...(asks.reviewers ?? []).map((login) => ({
            createdAt: asks.requestedAt ?? ghTime(pr.number + 1),
            requestedReviewer: { __typename: "User" as const, login },
          })),
          ...(asks.teams ?? []).map((team) => ({
            createdAt: asks.requestedAt ?? ghTime(pr.number + 1),
            requestedReviewer: { __typename: "Team" as const, combinedSlug: team.slug },
          })),
        ],
      },
    };
  });
  const end = start + nodes.length;
  return {
    search: { pageInfo: { hasNextPage: end < sorted.length, endCursor: String(end) }, nodes },
  };
}

function timelinePage(events: (TimelineNode | null)[], start: number, size: number) {
  const nodes = events.slice(start, start + size);
  const end = start + nodes.length;
  return { pageInfo: { hasNextPage: end < events.length, endCursor: String(end) }, nodes };
}

const T0 = Date.UTC(2026, 9, 1);
/** GitHub's timestamp format: whole seconds, `Z`. */
export const ghTime = (minute: number) =>
  new Date(T0 + minute * 60_000).toISOString().replace(/\.\d{3}Z$/, "Z");

/** A PR as GitHub's GraphQL API returns it, open on `main` unless told otherwise. */
export function prNode(number: number, headRefOid: string, fields: Partial<PrNode> = {}): PrNode {
  return {
    number,
    title: `PR ${number}`,
    url: `https://github.com/acme/app/pull/${number}`,
    author: { login: "dev" },
    state: "OPEN",
    isDraft: false,
    createdAt: ghTime(number),
    updatedAt: ghTime(number),
    mergedAt: null,
    closedAt: null,
    baseRefName: "main",
    baseRefOid: null,
    headRefName: `b${number}`,
    headRefOid,
    isCrossRepository: false,
    mergeCommit: null,
    reviewDecision: null,
    commits: { nodes: [] },
    timelineItems: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
    ...fields,
  };
}

export const retargeted = (from: string, to: string, minute: number): TimelineNode => ({
  __typename: "BaseRefChangedEvent",
  createdAt: ghTime(minute),
  previousRefName: from,
  currentRefName: to,
});

export const forcePushed = (before: string, after: string, minute: number): TimelineNode => ({
  __typename: "HeadRefForcePushedEvent",
  createdAt: ghTime(minute),
  beforeCommit: { oid: before },
  afterCommit: { oid: after },
});

/** A PR's verification node: its own fields, then whatever the test gave for it. */
function verificationNode(pr: PrNode, given: Partial<VerificationNode>): VerificationNode {
  return {
    number: pr.number,
    title: pr.title,
    url: pr.url,
    body: null,
    closingIssuesReferences: null,
    createdAt: pr.createdAt,
    lastEditedAt: null,
    headRefOid: pr.headRefOid,
    commits: {
      nodes: [
        {
          commit: {
            oid: pr.headRefOid,
            committedDate: pr.createdAt,
            statusCheckRollup: null,
            deployments: null,
          },
        },
      ],
    },
    latestReviews: null,
    reviews: null,
    comments: null,
    ...given,
  };
}

function skillsAnswer(
  fake: FakeGitHub,
  query: string,
  variables: Record<string, unknown>,
): unknown {
  const blob = (repo: FakeSkillRepo, expression: unknown) => {
    const path = String(expression).slice(repo.branch.length + 1);
    const text = repo.files[path];
    return text === undefined ? null : { oid: gitBlobOid(text), text };
  };
  if (query === SAVE_SKILL_MUTATION) {
    const input = variables.input as {
      branch: { repositoryNameWithOwner: string; branchName: string };
      message: { headline: string };
      expectedHeadOid: string;
      fileChanges: { additions: { path: string; contents: string }[] };
    };
    const repo = fake.skillRepos[input.branch.repositoryNameWithOwner];
    if (!repo) throw new GitHubError(`GitHub GraphQL: Could not resolve to a Repository.`);
    if (input.expectedHeadOid !== repo.head) {
      throw new GitHubError(
        `GitHub GraphQL: Expected branch to point to "${input.expectedHeadOid}" but it did not.`,
      );
    }
    for (const file of input.fileChanges.additions) {
      repo.files[file.path] = Buffer.from(file.contents, "base64").toString("utf8");
    }
    const oid = `c${String(repo.commits.length + 1).padStart(39, "0")}`;
    repo.commits.push({
      oid,
      headline: input.message.headline,
      paths: input.fileChanges.additions.map((file) => file.path),
    });
    repo.head = oid;
    return {
      createCommitOnBranch: {
        commit: {
          oid,
          url: `https://github.com/${input.branch.repositoryNameWithOwner}/commit/${oid}`,
        },
      },
    };
  }
  const repo = fake.skillRepos[`${variables.owner}/${variables.name}`];
  if (!repo) return { repository: null };
  const ref = variables.ref === `refs/heads/${repo.branch}` ? repo.head : null;
  if (query === SKILL_FILE_QUERY) {
    return {
      repository: {
        ref: ref ? { target: { oid: ref } } : null,
        file: blob(repo, variables.file),
        plugin: blob(repo, variables.plugin),
      },
    };
  }
  const log = (path: unknown) => {
    const last = [...repo.commits].reverse().find((c) => c.paths.includes(String(path)));
    return { nodes: last ? [{ oid: last.oid }] : [] };
  };
  return {
    repository: {
      ref: ref
        ? {
            target: {
              oid: ref,
              reviewLog: log(variables.reviewPath),
              bugsLog: log(variables.bugsPath),
              qualityLog: log(variables.qualityPath),
            },
          }
        : null,
      review: blob(repo, variables.review),
      bugs: blob(repo, variables.bugs),
      quality: blob(repo, variables.quality),
    },
  };
}
