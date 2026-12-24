/**
 * The PR index: every PR in a repo updated in the last 90 days, in every
 * state. Stacks are found from the whole repo, not from one PR's links,
 * because GitHub retargets a child when its merged parent's branch is
 * deleted, so the child's base alone no longer names its parent.
 *
 * The index is cached as JSON in the data folder. A refresh asks for PRs
 * newest-updated first and stops at the last fetch, so it is usually one
 * small query.
 */
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { PrIndex, StackPr } from "@strata/core";
import {
  PR_PAGE_QUERY,
  PR_TIMELINE_QUERY,
  type PrNode,
  type PrPage,
  type PrTimelinePage,
  type TimelineNode,
  toStackPr,
} from "./graphql.js";
import { GitHubError, type GitHubPort } from "./port.js";

/** 2: PRs carry baseOid. 3: PRs carry additions, deletions and reviewers. 4: those lines leave tests out. */
const CACHE_VERSION = 5;
const DAY = 24 * 60 * 60 * 1000;
/** Overlap with the last fetch, for PRs that changed while it ran. */
const SLACK = 10 * 60 * 1000;

interface CachedIndex {
  version: number;
  repo: string;
  defaultBranch: string;
  fetchedAt: string;
  prs: StackPr[];
}

export interface PrIndexOptions {
  port: GitHubPort;
  dataDir: string;
  /** Defaults to 90. */
  windowDays?: number;
  now?: () => Date;
  log?: (message: string) => void;
  /** Told how many PRs have been read after each page, while more pages follow. */
  onProgress?: (step: string) => void;
}

export async function loadPrIndex(repo: string, options: PrIndexOptions): Promise<PrIndex> {
  const [owner, name] = splitRepo(repo);
  const now = (options.now ?? (() => new Date()))();
  // Times are compared as numbers: GitHub's timestamps and toISOString() differ in format.
  const windowStart = now.getTime() - (options.windowDays ?? 90) * DAY;
  const path = cachePath(options.dataDir, owner, name);
  const cached = await readCache(path, repo);
  const stopAt = cached ? Math.max(windowStart, Date.parse(cached.fetchedAt) - SLACK) : windowStart;

  const fetched: StackPr[] = [];
  let defaultBranch = cached?.defaultBranch;
  let cursor: string | null = null;
  for (;;) {
    const page: PrPage = await options.port.graphql<PrPage>(PR_PAGE_QUERY, { owner, name, cursor });
    if (!page.repository)
      throw new GitHubError(`GitHub does not have the repo ${repo}, or the token cannot see it.`);
    defaultBranch = page.repository.defaultBranchRef?.name ?? defaultBranch;
    const { nodes, pageInfo } = page.repository.pullRequests;
    let reachedOld = false;
    for (const node of nodes) {
      if (!node) continue;
      if (Date.parse(node.updatedAt) < stopAt) {
        reachedOld = true;
        break;
      }
      fetched.push(toStackPr(node, await allEvents(options.port, owner, name, node)));
    }
    if (reachedOld || !pageInfo.hasNextPage) break;
    options.onProgress?.(`Reading PRs from GitHub: ${fetched.length} so far`);
    cursor = pageInfo.endCursor;
  }
  if (!defaultBranch) throw new GitHubError(`${repo} has no default branch.`);

  const byNumber = new Map<number, StackPr>();
  // The index no longer reads comment counts (too heavy for 50 PRs a page);
  // drop any an older read saved, so a stale count is never shown.
  for (const { comments: _stale, ...pr } of cached?.prs ?? []) byNumber.set(pr.number, pr);
  for (const pr of fetched) byNumber.set(pr.number, pr);
  const prs = [...byNumber.values()]
    .filter((pr) => Date.parse(pr.updatedAt) >= windowStart)
    .sort((a, b) => a.number - b.number);
  options.log?.(
    `${repo}: ${fetched.length} PRs fetched, ${prs.length} in the ${options.windowDays ?? 90}-day index`,
  );

  await writeCache(path, {
    version: CACHE_VERSION,
    repo,
    defaultBranch,
    fetchedAt: now.toISOString(),
    prs,
  });
  return { repo, defaultBranch, prs };
}

export function splitRepo(repo: string): [owner: string, name: string] {
  const match = /^([\w.-]+)\/([\w.-]+)$/.exec(repo);
  if (!match) throw new Error(`The repo must be owner/name, not "${repo}".`);
  return [match[1] as string, match[2] as string];
}

async function allEvents(
  port: GitHubPort,
  owner: string,
  name: string,
  node: PrNode,
): Promise<(TimelineNode | null)[]> {
  const events = [...node.timelineItems.nodes];
  let { hasNextPage, endCursor } = node.timelineItems.pageInfo;
  while (hasNextPage) {
    const page = await port.graphql<PrTimelinePage>(PR_TIMELINE_QUERY, {
      owner,
      name,
      number: node.number,
      cursor: endCursor,
    });
    const timeline = page.repository?.pullRequest?.timelineItems;
    if (!timeline) break;
    events.push(...timeline.nodes);
    ({ hasNextPage, endCursor } = timeline.pageInfo);
  }
  return events;
}

/**
 * The cached index as the last read left it, with no call to GitHub, or null
 * when there is none or it is older than `maxAgeMs`.
 */
export async function readCachedPrIndex(
  repo: string,
  options: { dataDir: string; maxAgeMs: number; now?: () => Date },
): Promise<PrIndex | null> {
  const [owner, name] = splitRepo(repo);
  const cached = await readCache(cachePath(options.dataDir, owner, name), repo);
  if (!cached) return null;
  const now = (options.now ?? (() => new Date()))().getTime();
  if (now - Date.parse(cached.fetchedAt) > options.maxAgeMs) return null;
  const prs = cached.prs.map(({ comments: _stale, ...pr }) => pr);
  return { repo, defaultBranch: cached.defaultBranch, prs };
}

function cachePath(dataDir: string, owner: string, name: string): string {
  return join(dataDir, "github", owner, `${name}.prs.json`);
}

async function readCache(path: string, repo: string): Promise<CachedIndex | null> {
  try {
    const cached = JSON.parse(await readFile(path, "utf8")) as CachedIndex;
    return cached.version === CACHE_VERSION && cached.repo === repo ? cached : null;
  } catch {
    return null;
  }
}

async function writeCache(path: string, index: CachedIndex): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temp, `${JSON.stringify(index, null, 2)}\n`);
  await rename(temp, path);
}
