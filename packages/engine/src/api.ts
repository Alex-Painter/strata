/**
 * The engine's public contract. `apps/cli` and `apps/server` depend only on
 * what this file declares, so treat changes here as API changes: update both
 * callers in the same commit.
 */
import type Anthropic from "@anthropic-ai/sdk";
import type {
  Anchor,
  AssignedPrs,
  ChangeHint,
  ChangeInput,
  ChangeReport,
  ChangeRevisions,
  ChatMessage,
  ChatRead,
  CommentSide,
  ContextSource,
  FindingAnchor,
  FindingLens,
  FindingPlace,
  FindingStatus,
  FindingText,
  LeftOut,
  MergeResult,
  OpenComment,
  RepoRef,
  ReviewEvent,
  ReviewFinding,
  ReviewMethod,
  SkillsRepo,
  SkillText,
  SkippedPr,
  Stack,
} from "@strata/core";
import type { ClaudeCodeAsk } from "./claude-code.js";
import type { AuthoredPrs } from "./github/authored.js";
import type { GitHubPort } from "./github/port.js";
import type { PrStatus } from "./github/pr-status.js";
import type { LivePrRead } from "./github/reviews.js";
import type { RepoSkills, SaveSkill } from "./github/skills.js";
import type { LayerJudge } from "./layers/judge.js";
import type { LlmTask, UsageEntry } from "./llm.js";

/**
 * The model for each task. Sorting files into layers and summing up one PR
 * are small, closed jobs, so Haiku does them. The whole-stack summary (its
 * name, summary and Guide order) and chat need more judgement, so Sonnet does
 * them. The why only restates reasons that its sources state, so Haiku does
 * it. Config can move any task to another model.
 */
export const DEFAULT_MODELS: Readonly<Record<LlmTask, string>> = {
  layers: "claude-haiku-5-5",
  "pr-summary": "claude-haiku-5-5",
  "whole-summary": "claude-sonnet-5-5",
  "change-why": "claude-haiku-5-5",
  chat: "claude-sonnet-5-5",
  /** The extra Ask round when an answer says it read code but made no tool call. */
  "chat-read-check": "claude-sonnet-5-5",
  /** The level of each open review comment on Your PRs: a small, closed job. */
  "comment-level": "claude-haiku-5-5",
  /** Review runs; Settings can move all four to another of REVIEW_MODELS. */
  "review-bugs": "claude-sonnet-5-6",
  "review-quality": "claude-sonnet-5-6",
  "review-merge": "claude-sonnet-5-6",
  "review-again": "claude-sonnet-5-6",
};

/** The models that Settings offers for review runs, the default first. */
export const REVIEW_MODELS = ["claude-sonnet-5-6", "claude-opus-5-6"] as const;
export type ReviewModel = (typeof REVIEW_MODELS)[number];

export interface EngineConfig {
  /** Root for the git clone cache and the LLM response cache. */
  dataDir: string;
  /** Token for the GitHub API and git over HTTPS. Not needed for local repos. */
  githubToken?: string;
  /**
   * Local checkouts by `owner/name`. Strata's own clone borrows their objects
   * once and never writes to them. Paths stay here, out of the model.
   */
  checkouts?: Record<string, string>;
  /** Replaces the GitHub API client; tests pass a fake. */
  githubPort?: GitHubPort;
  /** Where to clone `owner/name` from. Defaults to GitHub over HTTPS; tests use local repos. */
  gitRemote?: (repo: string) => string;
  /** The clock for the PR index window. Tests fix it. */
  now?: () => Date;
  /** Without a key, LLM steps are skipped and the report says so. */
  anthropicApiKey?: string;
  /** Where the client made from the key sends requests; dev servers point it at a stand-in. */
  anthropicBaseUrl?: string;
  /** Replaces the Anthropic client made from the key; tests pass a fake. */
  anthropicClient?: Anthropic;
  /**
   * "subscription" sends the JSON questions (layers, summaries, the why) and
   * Ask to the local Claude Code CLI, on the person's own Claude plan, with the
   * API key as the fallback. For a local Strata only. Defaults to "api".
   */
  claudeBackend?: "api" | "subscription";
  /** The `claude` command for the subscription backend. Defaults to `claude` on the PATH. */
  claudeCodePath?: string;
  /** Replaces the Claude Code runner; tests pass a fake. */
  claudeCodeAsk?: ClaudeCodeAsk;
  /**
   * Replaces the Anthropic-backed judge of layers for files no rule matched;
   * tests pass a fake. Either way it's only asked for repos whose settings
   * turn on sendCodeToAnthropic.
   */
  layerJudge?: LayerJudge;
  /** One model for every task, in place of DEFAULT_MODELS. `models` overrides it per task. */
  model?: string;
  /** The model for some tasks, in place of `model` and DEFAULT_MODELS. */
  models?: Partial<Record<LlmTask, string>>;
  /**
   * Receives the token usage of each Claude request. Defaults to appending it
   * to llm-usage.jsonl in the data folder; tests pass a spy.
   */
  recordUsage?: (entry: UsageEntry) => void;
  log?: (message: string) => void;
  /**
   * Also sends clone and fetch steps to `log` when a caller follows progress.
   * A server sets it so its log keeps them; a CLI that prints progress doesn't.
   */
  logProgress?: boolean;
}

export interface ProgressOptions {
  /**
   * Called with a short, human-readable step as the work progresses. The first
   * read of a big repo takes minutes, so some steps repeat with new counts.
   */
  onProgress?: (step: string) => void;
  signal?: AbortSignal;
}

export interface ResolveOptions extends ProgressOptions {
  /**
   * Answer from what the data folder already has when it can: the cached PR
   * index (if read in the last 15 minutes) and PR heads already in the git
   * cache. Then nothing waits for GitHub or for the repo's lock. Falls back
   * to a full resolve when the cache cannot answer.
   */
  cached?: boolean;
}

export interface DiscoverStacksOptions extends ProgressOptions {
  /**
   * Only stacks with an open PR. Most of a busy repo's stacks are fully
   * merged, and skipping their git work makes the read many times quicker.
   */
  open?: boolean;
}

export interface AnalyzeOptions extends ProgressOptions {
  /** Intent sources linked to the Change (spec, ticket, design, notes). */
  sources?: ContextSource[];
  /**
   * Leaves out Claude's summaries and Guide (the costly part of a run), and
   * marks the report so a later run can add them. For runs nobody waits for,
   * such as the server's runs when an assigned PR moves. Layers still use Claude.
   */
  deferSummaries?: boolean;
  /** The server's Change id, written on each usage line of the run, so its cost shows per Change. */
  changeId?: string;
}

/** Where a ChangeInput points, once PR numbers and refs are resolved to SHAs. */
export interface ResolvedChange {
  repo: RepoRef;
  /** A local git directory holding both revisions. */
  gitDir: string;
  /** Null when git couldn't tell where a stack left its trunk. */
  revisions: ChangeRevisions | null;
  title: string;
  hints: ChangeHint[];
  /** One per PR; shown as context, never used to build the ledger. */
  prDescriptions: ContextSource[];
  /** For stack inputs: the whole stack, with `selectedPath` as this Change. */
  stack: Stack | null;
}

/** An anchor turned into text for the chat prompt. */
export interface ResolvedAnchor {
  anchor: Anchor;
  /** e.g. "src/models/user.py:12-18 (head)" or "Spec: Billing admins". */
  label: string;
  /** The highlighted text with a few lines of surrounding context. */
  text: string;
  /** True when the quote can no longer be found in the source. */
  orphaned: boolean;
}

export interface ChatRequest {
  report: ChangeReport;
  /** Earlier messages in the thread, oldest first. */
  history: ChatMessage[];
  text: string;
  anchors: Anchor[];
  signal?: AbortSignal;
  /** The server's Change id, written on each usage line of the chat. */
  changeId?: string;
}

export type ChatChunk =
  | { type: "text"; text: string }
  | { type: "status"; text: string }
  /** A tool read behind the answer. */
  | { type: "read"; read: ChatRead }
  /** A comment Ask drafted. The engine checked its line; it is not on GitHub. */
  | { type: "draft"; draft: CommentDraft };

/** A comment Ask drafted for a PR's pending review. */
export interface CommentDraft {
  pr: number;
  path: string | null;
  line: number | null;
  side: CommentSide;
  body: string;
  /** The head the line refers to; null for a comment on the PR as a whole. */
  commitOid: string | null;
}

export interface Engine {
  /** Every stack among the PRs updated in the last 90 days, bottom PR first. */
  discoverStacks(repo: string, options?: DiscoverStacksOptions): Promise<Stack[]>;
  /**
   * Open PRs in `repo` assigned to the token's user or asking for their
   * review (directly or through a team), leaving out their own.
   */
  findAssigned(repo: string): Promise<AssignedPrs>;
  /** Open PRs in `repo` that the token's user opened, newest update first. */
  findAuthored(repo: string): Promise<AuthoredPrs>;
  /**
   * The live status of some PRs (state, draft, review, checks, title), in one
   * GraphQL request per 100 PRs. No clone, no lock, no Claude.
   */
  readPrStatus(repo: string, numbers: number[]): Promise<Map<number, PrStatus>>;
  /**
   * The open review threads that people started on some of the token's
   * user's PRs, each with a level: fixed rules first, then one Claude request
   * per PR for the rest, cached per thread. Only call it for a page someone
   * opened.
   */
  readOpenComments(repo: string, numbers: number[]): Promise<OpenCommentsResult>;
  /** One PR as GitHub shows it to the token's user now, with their latest review. */
  readPr(repo: string, number: number): Promise<LivePrRead>;
  /**
   * Merges the token's user's own PRs, bottom first, and stops at the first
   * that GitHub refuses. Throws MergeRefused, having sent nothing, when a PR
   * moved or cannot merge. Only call it when a person pressed Merge.
   */
  mergePrs(repo: string, prs: { number: number; headOid: string }[]): Promise<MergeResult[]>;
  /**
   * Re-requests a review of the token's user's own PR from people who
   * reviewed it before. Throws ReviewRequestRefused, having sent nothing, when
   * it does not fit. It notifies them: only call it when a person pressed it.
   */
  requestReview(repo: string, number: number, logins: string[]): Promise<void>;
  /**
   * Submits an approving review of `commitOid` as the token's user. Only call
   * it when a person asked for this approval.
   */
  approvePr(read: LivePrRead, commitOid: string): Promise<{ url: string; commitOid: string }>;
  /**
   * Submits a review of `commitOid` as the token's user: a summary, an event,
   * and line comments. Only call it when a person pressed a review button.
   */
  submitReview(read: LivePrRead, review: ReviewSubmission): Promise<{ url: string }>;
  resolveChange(input: ChangeInput, options?: ResolveOptions): Promise<ResolvedChange>;
  analyzeChange(input: ChangeInput, options?: AnalyzeOptions): Promise<ChangeReport>;
  /** Null when the file does not exist at that revision. */
  readFile(repo: RepoRef, revision: string, path: string): Promise<string | null>;
  resolveAnchors(report: ChangeReport, anchors: Anchor[]): Promise<ResolvedAnchor[]>;
  /** Streams the assistant's reply. Throws if no Anthropic key is configured. */
  chat(request: ChatRequest): AsyncIterable<ChatChunk>;
  /**
   * Reviews a Change and says what it found; nothing goes to GitHub. With
   * `previous`, reviews only what is new since that round. Only call it when a
   * person asked for a review: it is the costliest thing Strata asks Claude.
   */
  reviewChange(request: ReviewChangeRequest): Promise<ReviewOutcome>;
  /** The reviewer's skills from their repo, in one GraphQL request; a file that is not there is null. */
  readReviewSkills(source: SkillsRepo): Promise<RepoSkills>;
  /** Saves one skill as one commit on the repo's branch. Throws SkillConflictError when the file moved on. */
  saveReviewSkill(save: SaveSkill): Promise<{ skill: SkillText; commitUrl: string }>;
}

export interface ReviewChangeRequest extends ProgressOptions {
  report: ChangeReport;
  /** PRs to leave out, such as the ones the reviewer approved. Their code is context only. */
  skip: SkippedPr[];
  previous: PreviousReview | null;
  /** 1 for the first review of the Change; new findings are labelled with it. */
  round: number;
  /** The server's Change id, written on each usage line of the run. */
  changeId?: string;
  /** The skills and rules to review with; Strata's built-in method when not given. */
  method?: ReviewMethod;
}

/** The last round, and what it read. */
export interface PreviousReview {
  /** Each with the comment that went to GitHub from it, as it was sent. */
  findings: Array<ReviewFinding & { posted: string | null }>;
  heads: Record<string, string>;
  seen: ReviewSeen;
}

/** What a round read, so the next one can tell what is new. */
export interface ReviewSeen {
  /** Content-derived ids, so a rebase alone is not new code. */
  hunks: string[];
  /** GitHub ids of the comments that other people wrote. */
  comments: string[];
}

export interface OutcomeFinding extends FindingText, FindingPlace {
  label: string;
  status: FindingStatus;
  statusNote: string | null;
  lenses: FindingLens[];
  anchor: FindingAnchor;
  /** The previous round's finding it carries on; null for a new one. */
  previousId: string | null;
}

export interface ReviewOutcome {
  /** False when nothing was new since `previous`: Claude was not asked, and the findings are only placed again. */
  reviewed: boolean;
  model: string;
  heads: Record<string, string>;
  seen: ReviewSeen;
  findings: OutcomeFinding[];
  leftOut: LeftOut[];
  notes: string[];
  changed: string | null;
}

export interface ReviewSubmission {
  event: ReviewEvent;
  body: string;
  commitOid: string;
  /** Line comments; comments on the PR as a whole go in `body`. */
  threads: Array<{ path: string; line: number; side: CommentSide; body: string }>;
}

export interface OpenCommentsResult {
  comments: OpenComment[];
  /** Why some comments have no level. */
  notes: string[];
}

export type CreateEngine = (config: EngineConfig) => Engine;
