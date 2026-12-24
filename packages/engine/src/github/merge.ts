/**
 * Merging your own PRs on GitHub, one at a time from the bottom of a stack.
 * Strata sends a merge only when a person presses Merge on its page. Each
 * merge names the head commit the page showed, so a new commit stops it.
 *
 * For a stack, the PR above a merged one targets the branch below; Strata
 * moves it onto the default branch first, then merges it, as GitHub's own
 * "merge the stack" does.
 */
import type { MergeResult } from "@strata/core";
import { GitHubError, type GitHubPort } from "./port.js";
import { splitRepo } from "./pr-index.js";

export const MERGE_READ_QUERY = `
query StrataMergeRead($owner: String!, $name: String!, $number: Int!) {
  viewer { login }
  repository(owner: $owner, name: $name) {
    defaultBranchRef { name }
    squashMergeAllowed mergeCommitAllowed rebaseMergeAllowed
    pullRequest(number: $number) {
      id number url state isDraft headRefOid headRefName baseRefName
      author { login }
    }
  }
}`;

export const RETARGET_MUTATION = `
mutation StrataRetarget($id: ID!, $base: String!) {
  updatePullRequest(input: { pullRequestId: $id, baseRefName: $base }) {
    pullRequest { baseRefName }
  }
}`;

export const MERGE_MUTATION = `
mutation StrataMerge($id: ID!, $head: GitObjectID!, $method: PullRequestMergeMethod!) {
  mergePullRequest(input: { pullRequestId: $id, expectedHeadOid: $head, mergeMethod: $method }) {
    pullRequest { state url mergeCommit { oid } }
  }
}`;

export interface MergeReadNode {
  id: string;
  number: number;
  url: string;
  state: "OPEN" | "MERGED" | "CLOSED";
  isDraft: boolean;
  headRefOid: string;
  headRefName: string;
  baseRefName: string;
  author: { login: string } | null;
}

export interface MergeReadPage {
  viewer: { login: string };
  repository: {
    defaultBranchRef: { name: string } | null;
    squashMergeAllowed: boolean;
    mergeCommitAllowed: boolean;
    rebaseMergeAllowed: boolean;
    pullRequest: MergeReadNode | null;
  } | null;
}

export interface MergePage {
  mergePullRequest: {
    pullRequest: { state: string; url: string; mergeCommit: { oid: string } | null } | null;
  } | null;
}

export type MergeMethod = "SQUASH" | "MERGE" | "REBASE";

export interface MergeOptions {
  /** Waits between tries while GitHub catches up with a moved base. */
  sleep?: (ms: number) => Promise<void>;
}

/** Thrown when Strata refuses to start: nothing was sent to GitHub. */
export class MergeRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MergeRefused";
  }
}

/**
 * Merges `prs` (bottom first) in order and stops at the first that GitHub
 * refuses. Checks every PR before it sends anything: each must be open, not a
 * draft, yours, still at `headOid`, and sit on the one below it (the first on
 * the default branch). Uses squash when the repo allows it, else a merge
 * commit, else rebase.
 */
export async function mergePrs(
  port: GitHubPort,
  repo: string,
  prs: { number: number; headOid: string }[],
  options: MergeOptions = {},
): Promise<MergeResult[]> {
  const [owner, name] = splitRepo(repo);
  const sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const pages = await Promise.all(
    prs.map((pr) =>
      port.graphql<MergeReadPage>(MERGE_READ_QUERY, { owner, name, number: pr.number }),
    ),
  );
  const first = pages[0]?.repository;
  const trunk = first?.defaultBranchRef?.name;
  if (!first || !trunk) throw new MergeRefused(`GitHub cannot find ${repo}.`);
  const method: MergeMethod | null = first.squashMergeAllowed
    ? "SQUASH"
    : first.mergeCommitAllowed
      ? "MERGE"
      : first.rebaseMergeAllowed
        ? "REBASE"
        : null;
  if (!method) throw new MergeRefused(`${repo} allows no merge method.`);

  const nodes: MergeReadNode[] = [];
  for (const [i, asked] of prs.entries()) {
    const page = pages[i] as MergeReadPage;
    const node = page.repository?.pullRequest;
    const n = asked.number;
    if (!node) throw new MergeRefused(`GitHub cannot find ${repo}#${n}.`);
    if (node.state !== "OPEN") throw new MergeRefused(`#${n} is ${node.state.toLowerCase()}.`);
    if (node.isDraft) throw new MergeRefused(`#${n} is a draft.`);
    if (node.author?.login.toLowerCase() !== page.viewer.login.toLowerCase()) {
      throw new MergeRefused(`#${n} is not yours. Strata merges only your own PRs.`);
    }
    if (node.headRefOid !== asked.headOid) {
      throw new MergeRefused(`#${n} has new commits. Look at it again before you merge.`);
    }
    const below = nodes[i - 1];
    if (!below && node.baseRefName !== trunk) {
      throw new MergeRefused(
        `#${n} targets ${node.baseRefName}, not ${trunk}. Merge the PR below it first.`,
      );
    }
    if (below && node.baseRefName !== below.headRefName && node.baseRefName !== trunk) {
      throw new MergeRefused(`#${n} does not sit on #${below.number}.`);
    }
    nodes.push(node);
  }

  const results: MergeResult[] = [];
  for (const [i, node] of nodes.entries()) {
    try {
      if (i > 0) {
        // The branch below has merged; point this PR at the default branch.
        await port.graphql(RETARGET_MUTATION, { id: node.id, base: trunk });
      }
      const page = await mergeWithRetry(port, node, method, i > 0 ? 3 : 0, sleep);
      results.push({
        number: node.number,
        ok: true,
        url: page.mergePullRequest?.pullRequest?.url ?? node.url,
      });
    } catch (error) {
      if (!(error instanceof GitHubError)) throw error;
      results.push({
        number: node.number,
        ok: false,
        error: mergeRefusal(node, error.message),
      });
      break;
    }
  }
  return results;
}

/** Right after a base moves, GitHub can refuse a merge until it has looked again. */
async function mergeWithRetry(
  port: GitHubPort,
  node: MergeReadNode,
  method: MergeMethod,
  retries: number,
  sleep: (ms: number) => Promise<void>,
): Promise<MergePage> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await port.graphql<MergePage>(MERGE_MUTATION, {
        id: node.id,
        head: node.headRefOid,
        method,
      });
    } catch (error) {
      if (!(error instanceof GitHubError) || attempt >= retries) throw error;
      await sleep(1500 * (attempt + 1));
    }
  }
}

/**
 * GitHub's refusal as a plain sentence. GitHub's own words stay after it
 * when Strata does not know the case.
 */
export function mergeRefusal(
  node: Pick<MergeReadNode, "number" | "baseRefName">,
  raw: string,
): string {
  const n = `#${node.number}`;
  const message = raw.replace(/^GitHub GraphQL:\s*/, "").trim();
  const checks = [
    ...message.matchAll(
      /Required status checks? "([^"]+)" (?:is|are) (expected|failing|in progress|pending)/gi,
    ),
  ];
  if (checks.length > 0) {
    const names = [...new Set(checks.map((m) => `"${m[1]}"`))].join(", ");
    const one = checks.length === 1;
    const state = checks[0]?.[2]?.toLowerCase();
    const why =
      state === "expected"
        ? `${one ? "has" : "have"} not reported on its latest commit`
        : state === "failing"
          ? `${one ? "is" : "are"} failing`
          : `${one ? "is" : "are"} still running`;
    return `GitHub did not merge ${n}: the required ${one ? "check" : "checks"} ${names} ${why}.`;
  }
  if (/out of date|up to date|behind/i.test(message)) {
    return `GitHub did not merge ${n}: it is behind ${node.baseRefName}. Update the branch on GitHub, then merge again.`;
  }
  if (/approving review|review is required|reviews? required/i.test(message)) {
    return `GitHub did not merge ${n}: a branch rule wants more approving reviews.`;
  }
  if (/conversation|unresolved/i.test(message)) {
    return `GitHub did not merge ${n}: a branch rule wants every review thread resolved.`;
  }
  const clean = message.replace(/^Repository rule violations found\s*/i, "").trim();
  return `GitHub did not merge ${n}. ${clean || message}`;
}
