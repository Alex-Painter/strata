/**
 * HTTP contract between `apps/server` and `apps/web`. Both import these types,
 * so a change here is a compile error on both sides rather than a runtime 404.
 */
import type { AssignedReason } from "./assigned.js";
import type { Evidence } from "./change.js";
import type { ContextKind, ContextSource } from "./context.js";
import type { ChangeReport } from "./report.js";
import type { ReviewSummary } from "./review-run.js";
import type { LinkState, PrState, StackIssue, StackPr } from "./stack.js";

export interface MeResponse {
  login: string;
  name: string | null;
  avatarUrl: string | null;
}

export interface NewContextSource {
  kind: ContextKind;
  title: string;
  content: string;
  url?: string;
}

export interface CreateChangeRequest {
  /** Anything `parseChangeInput` accepts, except local ranges. */
  input: string;
  /** For a stack that forks: the tip PR whose path to review. */
  leaf?: number;
  sources?: NewContextSource[];
}

/** One PR in a stack, as the stack list shows it. */
export interface StackPrSummary {
  number: number;
  title: string;
  url: string;
  author: string | null;
  state: PrState;
  draft: boolean;
  /** When the PR was opened. */
  createdAt: string;
  updatedAt: string;
  mergedAt: string | null;
  baseRef: string;
  headRef: string;
  /** For merged PRs: the commit it landed as. */
  mergeCommitOid: string | null;
  /** Null for the bottom PR. */
  parent: number | null;
  /** How it sits on its parent; null for the bottom PR. */
  link: LinkState | null;
  /** The commits and PRs the link rests on. */
  linkEvidence: Evidence[];
  review: StackPr["review"];
  latestReview?: StackPr["latestReview"];
  checks: StackPr["checks"];
  additions?: StackPr["additions"];
  deletions?: StackPr["deletions"];
  reviewers?: StackPr["reviewers"];
  comments?: StackPr["comments"];
}

/**
 * What a list of Changes, and a Change page before its first report, shows
 * for each PR on a path. Changes saved before Strata kept the title, URL and
 * branches lack them until Strata reads the path again.
 */
export type PathPr = Pick<
  StackPrSummary,
  "number" | "author" | "createdAt" | "state" | "draft" | "review" | "checks"
> &
  Partial<
    Pick<StackPrSummary, "latestReview" | "additions" | "deletions" | "reviewers" | "comments">
  > &
  Partial<Pick<StackPrSummary, "title" | "url" | "baseRef" | "headRef">> & {
    /** The PR's head commit, as GitHub last showed it; missing on Changes read before Strata kept it. */
    headOid?: string;
  };

export interface StackSummary {
  id: string;
  repo: string;
  trunk: string;
  /** Where the stack left the trunk; null when git couldn't tell. */
  base: string | null;
  root: number;
  /** Depth first from the bottom, siblings by PR number. */
  prs: StackPrSummary[];
  /** Every bottom-to-tip path; each one is a Change. */
  paths: number[][];
  /** The path a Change gets when no tip is chosen. */
  defaultPath: number[];
  issues: StackIssue[];
  /** The newest updatedAt among its PRs. */
  updatedAt: string;
}

export interface StacksResponse {
  repo: string;
  /** Newest activity first. */
  stacks: StackSummary[];
  /** When this list was read; it may be a few minutes old. */
  readAt: string;
  /** True while a newer read runs behind this list. */
  refreshing: boolean;
}

/**
 * A 202 from a request that's still working, such as the first read of a big
 * repo: send the same request again for newer progress or the result.
 */
export interface PendingResponse {
  pending: true;
  /** The latest step, such as "Reading PRs from GitHub: 350 so far". */
  progress: string | null;
}

export type RunStatus = "queued" | "running" | "done" | "failed";

export interface RunInfo {
  id: string;
  status: RunStatus;
  /** The step in progress, e.g. "Fetching PR head". */
  progress: string | null;
  error: string | null;
  queuedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

/** One of your PRs on a Change's path, and why GitHub lists it for you. */
export interface YourPr {
  number: number;
  reasons: AssignedReason[];
  /** False once GitHub stops listing it: merged, closed, or no longer yours. */
  active: boolean;
  /** When GitHub last listed it. */
  seenAt: string;
}

export interface ChangeSummary {
  id: string;
  title: string;
  repo: string;
  input: string;
  status: RunStatus | null;
  /** "assigned" when Strata found it from your GitHub assignments, "added" when you typed it in. */
  origin: "added" | "assigned";
  /** Your PRs on its path, active first, then by number. */
  yours: YourPr[];
  /**
   * True while one of its PRs is assigned to you or asks for your review.
   * A PR you've only reviewed doesn't wait on you.
   */
  waiting: boolean;
  /** Its path's bottom and tip PRs, to match it to a stack. */
  rootPr: number;
  tipPr: number;
  /**
   * Its PRs, bottom first, as GitHub showed them when Strata last read the
   * path. Empty for a Change that Strata has not read since it kept them.
   */
  prs: PathPr[];
  /** Its review runs, for the lists; null before the first review. */
  review: ReviewSummary | null;
  createdAt: string;
  updatedAt: string;
}

export interface ChangeDetail {
  change: ChangeSummary;
  run: RunInfo | null;
  /** The latest successful report, which may be older than `run`. */
  report: ChangeReport | null;
  sources: ContextSource[];
}

export interface FileContentResponse {
  path: string;
  side: "base" | "head";
  revision: string;
  lines: string[];
}

/** A repo's settings that the web app can change. */
export interface RepoSettingsResponse {
  repo: string;
  /** Claude reads the repo's code to write summaries and to place unclear files. */
  sendCodeToAnthropic: boolean;
  /** False when the server has no Anthropic API key, so the setting has no effect. */
  claudeAvailable: boolean;
}

/** The local Claude Code that Strata starts, and the account it is signed in to. */
export interface ClaudeCodeStatus {
  /** False when the command is not found or does not answer. */
  installed: boolean;
  signedIn: boolean;
  /** True when signed in with a Claude plan, not an API key. */
  plan: boolean;
  /** The plan's type as Claude Code names it, such as "team" or "max". */
  planType: string | null;
  /** The account's email address. Shown in Settings only; Strata does not store or log it. */
  email: string | null;
  /** CLAUDE_CONFIG_DIR, when Strata's Claude Code has its own folder and sign-in. */
  configDir: string | null;
}

/** Which backend runs Strata's Claude calls on this server. */
export interface ClaudeSettingsResponse {
  /** "subscription": your own Claude plan, through the Claude Code on this machine. */
  backend: "api" | "subscription";
  /** False in production: a Claude plan is for a local Strata only. */
  planAllowed: boolean;
  /** Whether the server has an Anthropic API key, for the API backend and as the fallback. */
  apiKey: boolean;
  /** The local Claude Code, from `claude auth status`; null when planAllowed is false. */
  claudeCode: ClaudeCodeStatus | null;
  /** The model for review runs, and the ones Settings offers. */
  reviewModel: string;
  reviewModels: string[];
}

/** Where the search for your assigned PRs stands. */
export interface AssignedStatus {
  /** The repos Strata searches. */
  repos: string[];
  running: boolean;
  /** The step in progress, e.g. "Finding the stack for GlyphicAI/maverick-backend#9338". */
  progress: string | null;
  /** When the last search finished, or null before the first. */
  lastFinishedAt: string | null;
  /** Problems from the last search, one per repo or PR that failed. */
  errors: string[];
}

/** One open PR that you opened, for the list of your own PRs and stacks. */
export type AuthoredPr = PathPr &
  Pick<StackPrSummary, "title" | "url" | "updatedAt"> & {
    /** What a merge needs to know; missing from PRs read before Strata kept it. */
    merge?: PrMergeInfo;
    /**
     * Who GitHub still waits on for a review: user logins and team names.
     * Missing from PRs read before Strata asked for it.
     */
    requested?: string[];
  };

/** A PR's branches and whether GitHub can merge it, from the list of your PRs. */
export interface PrMergeInfo {
  /** The head commit the page saw; a merge names it, so new commits stop it. */
  headOid: string;
  baseRef: string;
  headRef: string;
  /** True when the PR targets the repo's default branch. */
  onTrunk: boolean;
  /** GitHub's `mergeable`: whether the branch merges into its base without conflicts. */
  mergeable: "mergeable" | "conflicting" | "unknown";
  /**
   * GitHub's `mergeStateStatus`: what its own merge button says, branch
   * rules and required checks included. Missing on PRs read before Strata
   * asked for it.
   */
  state?: MergeState;
  /**
   * Required checks that have not passed on the head commit: missing, still
   * running or failed. Read only for a blocked PR; missing when GitHub did not
   * give the rules.
   */
  missingChecks?: string[];
}

/** GitHub's `mergeStateStatus`, lower case. */
export type MergeState =
  | "clean"
  | "unstable"
  | "has-hooks"
  | "blocked"
  | "behind"
  | "dirty"
  | "draft"
  | "unknown";

/** POST /api/repos/:owner/:name/merge: PRs to merge, bottom first. */
export interface MergeRequest {
  prs: { number: number; headOid: string }[];
}

export interface MergeResult {
  number: number;
  ok: boolean;
  /** GitHub's page of the merged PR. */
  url?: string;
  error?: string;
}

export interface MergeResponse {
  results: MergeResult[];
}

/** GET /api/repos/:owner/:name/authored: your open PRs in the repo, newest update first. */
export interface AuthoredResponse {
  repo: string;
  /** The GitHub login the token belongs to. */
  viewer: string;
  prs: AuthoredPr[];
}

export interface ApiError {
  error: string;
}

export interface CreateThreadRequest {
  title?: string;
}

/** GET /api/changes/:id/file: one file of a Change at a revision its report names. */
export interface FileResponse {
  path: string;
  revision: string;
  content: string;
}

/** Claude requests and their estimated cost, for one group of usage-log lines. */
export interface UsageTotals {
  /** Requests sent to Claude. */
  requests: number;
  /** Answers read from Strata's own cache; Claude was not asked. */
  cached: number;
  /** Input tokens, cache reads and cache writes included. */
  inputTokens: number;
  outputTokens: number;
  /** Strata's estimate from token counts and list prices, in US dollars. */
  costUsd: number;
  /** Requests to a model whose price Strata does not know; not in costUsd. */
  unpriced: number;
}

/** One feature: a task name in the usage log, such as "pr-summary". */
export interface UsageTaskRow extends UsageTotals {
  task: string;
  models: string[];
}

export interface UsageModelRow extends UsageTotals {
  model: string;
}

/** Requests by who pays: your own Claude plan ($0 here), or the API key. */
export interface UsageBackendRow extends UsageTotals {
  backend: "api" | "subscription";
}

/** One UTC day, with the cost of each task on that day. */
export interface UsageDayRow extends UsageTotals {
  day: string;
  costByTask: Record<string, number>;
}

/** One Change, or `changeId: null` for log lines that do not name one. */
export interface UsageChangeRow extends UsageTotals {
  changeId: string | null;
  repo: string | null;
  /** The Change's title, when the server still has the Change. */
  title: string | null;
}

/** What Strata sent to Claude in a period, grouped five ways. Every list is sorted by cost, days newest first. */
export interface UsageSummary {
  /** ISO time; the period runs from here to now. */
  since: string;
  total: UsageTotals;
  byTask: UsageTaskRow[];
  byModel: UsageModelRow[];
  /** Cached answers are left out: they used neither. */
  byBackend: UsageBackendRow[];
  /** API key requests made because the Claude plan did not answer. */
  fallbacks: number;
  byDay: UsageDayRow[];
  byChange: UsageChangeRow[];
}

/** The real spend from Anthropic's Admin API, for the server's API key or the whole organization. */
export interface BilledCost {
  costUsd: number;
  scope: "key" | "organization";
}

/** GET /api/usage?days=7|30|90 */
export interface UsageResponse extends UsageSummary {
  days: number;
  /** Null when the server has no admin key, or Anthropic did not answer (see billedError). */
  billed: BilledCost | null;
  billedError: string | null;
}
