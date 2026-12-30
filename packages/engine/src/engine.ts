import { join } from "node:path";
import type { ChangeInput, ChangeReport, PrIndex, RepoRef, Stack } from "@strata/core";
import type { CreateEngine, EngineConfig, ResolvedChange } from "./api.js";
import { type ChatTools, runChat } from "./chat/chat.js";
import { type ReadFile, resolveAnchors } from "./chat/context.js";
import { runChatOnPlan } from "./chat/plan-chat.js";
import { levelComments } from "./comments/levels.js";
import { NotImplementedError } from "./errors.js";
import { RepoCache } from "./git/cache.js";
import { git } from "./git/run.js";
import { findAssigned } from "./github/assigned.js";
import { findAuthored } from "./github/authored.js";
import { mergePrs } from "./github/merge.js";
import { readOpenThreads } from "./github/open-comments.js";
import { createGitHubPort, GitHubError, type GitHubPort } from "./github/port.js";
import { loadPrIndex, readCachedPrIndex, splitRepo } from "./github/pr-index.js";
import { readPrStatus } from "./github/pr-status.js";
import { readPrTexts } from "./github/pr-text.js";
import { readPrThreads } from "./github/pr-threads.js";
import { requestReview } from "./github/request-review.js";
import { approvePr, readLivePr, submitReview } from "./github/reviews.js";
import { readSkills, saveSkill } from "./github/skills.js";
import { createLlmLayerJudge, type LayerJudge } from "./layers/judge.js";
import { type AskJson, cachedAsk, createLlm, type LlmSettings, tagUsage } from "./llm.js";
import { serialize } from "./lock.js";
import { rangeReport, resolveRangeChange } from "./range.js";
import { runReview } from "./review/review.js";
import { loadRepoSettings, type RepoSettings } from "./settings.js";
import {
  resolveStackChange,
  type StackInput,
  StackInputError,
  stackReport,
} from "./stack/change.js";
import { discoverStacks, groupsToFind } from "./stack/discover.js";
import { ENGINE_VERSION } from "./version.js";

/**
 * Wires the engine together. Stacks and ranges on GitHub repos, reading files,
 * anchors and chat work; ranges in a local checkout are still a stub.
 */
export const createEngine: CreateEngine = (config) => {
  const runLlm = createLlm(config);
  config.log?.(
    runLlm
      ? `LLM steps enabled (${Object.entries(runLlm.models)
          .map(([task, model]) => `${task}: ${model}`)
          .join(", ")})`
      : "LLM steps disabled: there is no Anthropic API key",
  );
  if (runLlm?.claudeCode)
    config.log?.(
      `Claude plan backend on: layers, summaries, reviews and Ask run through the local Claude Code${runLlm.client ? ", with the API key as fallback" : ""}`,
    );

  return {
    discoverStacks(repo, options = {}) {
      const { signal, onProgress, open = false } = options;
      return serialize(lockKey(config, repo), async () => {
        const index = await loadIndex(config, repo, onProgress);
        signal?.throwIfAborted();
        const cache = await openCache(config, repo, onProgress);
        await cache.fetch({ pulls: groupsToFind(index, open).flat() });
        signal?.throwIfAborted();
        return discoverStacks(index, cache.gitDir, { open, ...(onProgress ? { onProgress } : {}) });
      });
    },
    // Two small searches; nothing in the repo's caches, so no lock.
    findAssigned(repo) {
      return findAssigned(githubPort(config), repo);
    },
    findAuthored(repo) {
      return findAuthored(githubPort(config), repo);
    },
    readPrStatus(repo, numbers) {
      return readPrStatus(githubPort(config), repo, numbers);
    },
    async readOpenComments(repo, numbers) {
      const threads = await readOpenThreads(githubPort(config), repo, numbers);
      const settings = await loadRepoSettings(config.dataDir, repo);
      const notes: string[] = [];
      if (!runLlm)
        notes.push(
          "Strata has no Anthropic key, so only comments marked nit or optional have a level.",
        );
      else if (!settings.sendCodeToAnthropic)
        notes.push(
          `${repo} does not send code to Anthropic, so only comments marked nit or optional have a level.`,
        );
      const llm = runLlm && settings.sendCodeToAnthropic ? tagUsage(runLlm, { repo }) : null;
      const ask = llm
        ? cachedAsk(llm, join(config.dataDir, "llm-cache", "comment-levels", "requests"))
        : null;
      const comments = await levelComments(
        threads,
        ask,
        join(config.dataDir, "llm-cache", "comment-levels", "threads"),
        config.log,
      );
      return { comments, notes };
    },
    readPr(repo, number) {
      return readLivePr(githubPort(config), repo, number);
    },
    readReviewSkills(source) {
      return readSkills(githubPort(config), source);
    },
    saveReviewSkill(save) {
      return saveSkill(githubPort(config), save);
    },
    mergePrs(repo, prs) {
      return mergePrs(githubPort(config), repo, prs);
    },
    requestReview(repo, number, logins) {
      return requestReview(githubPort(config), repo, number, logins);
    },
    approvePr(read, commitOid) {
      return approvePr(githubPort(config), read.nodeId, commitOid);
    },
    submitReview(read, review) {
      return submitReview(githubPort(config), read.nodeId, review);
    },
    async resolveChange(input, options = {}) {
      const gh = githubInput(input);
      if (options.cached && gh.kind !== "range") {
        const quick = await resolveFromCache(config, gh).catch((error: unknown) => {
          config.log?.(`Resolving ${repoName(gh)} from the cache failed: ${String(error)}`);
          return null;
        });
        if (quick) return quick;
      }
      return serialize(lockKey(config, repoName(gh)), async () =>
        gh.kind === "range"
          ? resolveRangeChange(gh, await openCache(config, repoName(gh), options.onProgress))
          : resolveStackInput(config, gh, options.onProgress),
      );
    },
    async analyzeChange(input, options = {}) {
      const startedAt = new Date();
      const gh = githubInput(input);
      const repo = repoName(gh);
      // The diffs write commits into the cache and read its branches, so they
      // run under the same lock as the fetch.
      // Each usage line of the run names the repo and the Change.
      const llm =
        runLlm &&
        tagUsage(runLlm, { repo, ...(options.changeId ? { changeId: options.changeId } : {}) });
      // Only finding the stack (the index read and the git fetch) holds the
      // repo's lock. The diffs and Claude's steps run after it, so opening a
      // PR or the assignment search does not wait for another Change's
      // summaries. The diffs only read the cache and add objects to it, which
      // git allows while a fetch runs.
      {
        const settings = await loadRepoSettings(config.dataDir, repo);
        const allowed = Boolean(settings.sendCodeToAnthropic && llm);
        const deferred = allowed && options.deferSummaries === true;
        const ask = allowed && llm && !deferred ? summaryAsk(config, llm) : null;
        const meta = {
          engineVersion: ENGINE_VERSION,
          startedAt,
          settings,
          judge: layerJudge(config, llm, settings),
          ask,
          deferred,
          ...(llm ? { model: llm.models["whole-summary"] } : {}),
        };
        if (gh.kind === "range") {
          options.onProgress?.("Finding the range");
          const resolved = await serialize(lockKey(config, repo), async () =>
            resolveRangeChange(gh, await openCache(config, repo, options.onProgress)),
          );
          options.signal?.throwIfAborted();
          options.onProgress?.("Building the diff");
          return rangeReport(resolved, options, meta);
        }
        options.onProgress?.("Finding the stack");
        const resolved = await serialize(lockKey(config, repo), () =>
          resolveStackInput(config, gh, options.onProgress),
        );
        options.signal?.throwIfAborted();
        options.onProgress?.("Building the diffs");
        return stackReport(resolved, options, { ...meta, github: githubPort(config) });
      }
    },
    async readFile(repo, revision, path) {
      if (repo.kind !== "github")
        throw new NotImplementedError("Reading files in a local checkout");
      const cache = await openCache(config, `${repo.owner}/${repo.name}`);
      return showFile(cache.gitDir, revision, path);
    },
    async resolveAnchors(report, anchors) {
      return resolveAnchors(report, anchors, await reportFiles(config, report));
    },
    async *chat(request) {
      const { report } = request;
      const repo = reportRepo(report);
      const llm = await codeAllowed(repo);
      const readFile = await reportFiles(config, report);
      const history = await Promise.all(
        request.history.map(async (message) => ({
          message,
          anchors: await resolveAnchors(report, message.anchors, readFile),
        })),
      );
      const path = report.stack?.selectedPath ?? report.parts.map((part) => part.pr);
      // Live, so an edited description reaches the next question. A failure costs only the descriptions.
      const descriptions = await readPrTexts(githubPort(config), repo, path).catch((error) => {
        config.log?.(`Cannot read the PR descriptions of ${repo}: ${String(error)}`);
        return null;
      });
      const chatRun = {
        model: llm.models.chat,
        recordUsage: tagUsage(llm, {
          repo,
          ...(request.changeId ? { changeId: request.changeId } : {}),
        }).recordUsage,
        report,
        history,
        descriptions,
        text: request.text,
        anchors: await resolveAnchors(report, request.anchors, readFile),
        tools: await reportTools(config, report, readFile),
        ...(request.signal ? { signal: request.signal } : {}),
      };
      if (llm.claudeCode) {
        // On the Claude plan. A failure before the first word falls back to the API key.
        let started = false;
        try {
          for await (const chunk of runChatOnPlan({
            ...chatRun,
            ...(config.claudeCodePath ? { claudePath: config.claudeCodePath } : {}),
          })) {
            started = true;
            yield chunk;
          }
          return;
        } catch (error) {
          if (started || request.signal?.aborted || !llm.client) throw error;
          config.log?.(
            `Claude Code failed, using the API key for Ask instead: ${error instanceof Error ? error.message : String(error)}`,
          );
          yield { type: "status", text: "Claude plan unavailable, using the API key" };
        }
      }
      if (!llm.client) throw new ChatUnavailableError("Strata does not have an Anthropic API key.");
      yield* runChat({
        ...chatRun,
        client: llm.client,
        ...(llm.claudeCode
          ? { recordUsage: (entry) => chatRun.recordUsage({ ...entry, fallback: true }) }
          : {}),
      });
    },
    async reviewChange(request) {
      const { report } = request;
      const repo = reportRepo(report);
      const llm = await codeAllowed(repo);
      const readFile = await reportFiles(config, report);
      const { gitDir } = await openCache(config, repo);
      return runReview(request, {
        llm: tagUsage(llm, {
          repo,
          ...(request.changeId ? { changeId: request.changeId } : {}),
        }),
        dataDir: config.dataDir,
        tools: await reportTools(config, report, readFile),
        readFile,
        readTexts: (prs) => readPrTexts(githubPort(config), repo, prs),
        readThreads: (prs) => readPrThreads(githubPort(config), repo, prs),
        async diffHeads(from, to, paths) {
          const result = await git(gitDir, ["diff", "--no-color", from, to, "--", ...paths]);
          return result.code === 0 ? result.stdout : null;
        },
        ...(config.claudeCodePath ? { claudePath: config.claudeCodePath } : {}),
      });
    },
  };

  /** Claude, when there is a way to ask it and the repo's settings let its code go out. */
  async function codeAllowed(repo: string): Promise<LlmSettings> {
    const settings = await loadRepoSettings(config.dataDir, repo);
    if (!runLlm) throw new ChatUnavailableError("Strata does not have an Anthropic API key.");
    if (!settings.sendCodeToAnthropic) {
      throw new ChatUnavailableError(
        `The settings of ${repo} do not let Strata send its code to Claude.`,
      );
    }
    return runLlm;
  }
};

/** Thrown by chat and by reviews when Claude cannot be asked about this repo. */
export class ChatUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ChatUnavailableError";
  }
}

function reportRepo(report: ChangeReport): string {
  const repo = report.change.repo;
  if (repo.kind !== "github") throw new NotImplementedError("Chat about a local checkout");
  return `${repo.owner}/${repo.name}`;
}

/** Where one PR's own diff starts (base) or ends (head). Throws for a PR that is not on the path. */
function partRevision(report: ChangeReport, pr: number, side: "base" | "head"): string | null {
  const part = report.parts.find((p) => p.pr === pr);
  if (!part) throw new Error(`#${pr} is not on this path.`);
  return side === "base" ? part.from : part.to;
}

/** Reads files at the report's base or head, from the repo's cache. */
async function reportFiles(config: EngineConfig, report: ChangeReport): Promise<ReadFile> {
  const revisions = report.change.revisions;
  if (!revisions) return async () => null;
  const cache = await openCache(config, reportRepo(report));
  return (path, side) => showFile(cache.gitDir, revisions[side], path);
}

/** The read-only tools that Ask and review runs give Claude, inside the report's own repo. */
async function reportTools(
  config: EngineConfig,
  report: ChangeReport,
  readFile: ReadFile,
): Promise<ChatTools> {
  const repo = reportRepo(report);
  const { gitDir } = await openCache(config, repo);
  const head = report.change.revisions?.head;
  return {
    readFile,
    readPrFile: async (pr, path, side) => {
      const at = partRevision(report, pr, side);
      return at ? showFile(gitDir, at, path) : null;
    },
    search: async (text, pr) => {
      const at = pr === undefined ? head : partRevision(report, pr, "head");
      return at ? grep(gitDir, at, text) : "";
    },
    readPr: async (pr) => (await readPrTexts(githubPort(config), repo, [pr]))[0] ?? null,
  };
}

/** Null when the path is not a file at the revision. */
async function showFile(gitDir: string, revision: string, path: string): Promise<string | null> {
  const clean = path.replace(/^\/+/, "");
  if (clean === "" || clean.split("/").includes("..")) return null;
  const result = await git(gitDir, ["cat-file", "blob", `${revision}:${clean}`]);
  return result.code === 0 ? result.stdout : null;
}

/** Lines with a fixed string at a revision, as path:line:text, 60 at most. */
async function grep(gitDir: string, revision: string, text: string): Promise<string> {
  const result = await git(gitDir, [
    "grep",
    "-n",
    "-I",
    "-F",
    "--max-count=5",
    "-e",
    text,
    revision,
    "--",
  ]);
  // 1 means no match; anything else past 0 is an error, reported as no match.
  if (result.code !== 0) return "";
  return result.stdout
    .split("\n")
    .filter(Boolean)
    .slice(0, 60)
    .map((line) => line.slice(revision.length + 1))
    .join("\n");
}

/** Claude sorts unmatched files only for repos whose settings allow their code to be sent. */
function layerJudge(
  config: EngineConfig,
  llm: LlmSettings | null,
  settings: RepoSettings,
): LayerJudge | null {
  if (!settings.sendCodeToAnthropic) return null;
  if (config.layerJudge) return config.layerJudge;
  return llm ? createLlmLayerJudge(llm, join(config.dataDir, "llm-cache", "layers")) : null;
}

/** Summaries are cached apart from layer answers, so either can be cleared alone. */
function summaryAsk(config: EngineConfig, llm: LlmSettings): AskJson {
  return cachedAsk(llm, join(config.dataDir, "llm-cache", "summaries"));
}

function githubPort(config: EngineConfig): GitHubPort {
  if (config.githubPort) return config.githubPort;
  if (!config.githubToken)
    throw new GitHubError("Strata must have a GitHub token (GITHUB_TOKEN) to find stacks.");
  return createGitHubPort({ token: config.githubToken });
}

/** The cache says when it clones or fetches, in the log and as progress to a caller following it. */
function openCache(
  config: EngineConfig,
  repo: string,
  onProgress?: (step: string) => void,
): Promise<RepoCache> {
  const checkout = config.checkouts?.[repo];
  const remoteUrl = config.gitRemote?.(repo);
  const log =
    onProgress && config.log && config.logProgress
      ? (message: string) => {
          config.log?.(message);
          onProgress(message);
        }
      : (onProgress ?? config.log);
  return RepoCache.open(repo, {
    dataDir: config.dataDir,
    ...(checkout ? { checkout } : {}),
    ...(config.githubToken ? { token: config.githubToken } : {}),
    ...(remoteUrl ? { remoteUrl } : {}),
    ...(log ? { log } : {}),
  });
}

/** Engines with the same data folder share its caches, so they share its locks. */
function lockKey(config: EngineConfig, repo: string): string {
  return `${config.dataDir}\0${repo}`;
}

function loadIndex(
  config: EngineConfig,
  repo: string,
  onProgress?: (step: string) => void,
): Promise<PrIndex> {
  splitRepo(repo);
  return loadPrIndex(repo, {
    port: githubPort(config),
    dataDir: config.dataDir,
    ...(config.now ? { now: config.now } : {}),
    ...(config.log ? { log: config.log } : {}),
    ...(onProgress ? { onProgress } : {}),
  });
}

type GitHubInput = ChangeInput & { repo: Extract<RepoRef, { kind: "github" }> };

function repoName(input: GitHubInput): string {
  return `${input.repo.owner}/${input.repo.name}`;
}

/** Call with the repo's lock held. */
async function resolveStackInput(
  config: EngineConfig,
  input: StackInput & GitHubInput,
  onProgress?: (step: string) => void,
) {
  const repo = repoName(input);
  const index = await loadIndex(config, repo, onProgress);
  return resolveStackChange(input, index, await openCache(config, repo, onProgress));
}

/** How old a cached PR index may be for opening a PR from it. */
const CACHED_INDEX_MAX_AGE_MS = 15 * 60_000;

/**
 * Finds the stack from the cached PR index and the PR heads already in the
 * git cache, with no call to GitHub and without the repo's lock. Null when
 * the cache cannot answer: no recent index, the PR is not in it, or a head
 * is missing from git. The run that follows reads everything fresh.
 */
async function resolveFromCache(
  config: EngineConfig,
  input: StackInput & GitHubInput,
): Promise<(ResolvedChange & { stack: Stack }) | null> {
  const repo = repoName(input);
  const index = await readCachedPrIndex(repo, {
    dataDir: config.dataDir,
    maxAgeMs: CACHED_INDEX_MAX_AGE_MS,
    ...(config.now ? { now: config.now } : {}),
  });
  if (!index) return null;
  const seeds =
    input.kind === "stack-of" ? ("pr" in input.seed ? [input.seed.pr] : []) : input.numbers;
  if (seeds.length === 0 || seeds.some((n) => !index.prs.some((pr) => pr.number === n)))
    return null;
  const gitDir = join(config.dataDir, "repos", `${repo}.git`);
  if (!(await hasCommits(gitDir, []))) return null;
  // Stands in for the fetch: the stack can only be found if git has every head it names.
  const cache = {
    gitDir,
    async fetch({ pulls }: { pulls: number[] }) {
      const heads = pulls.flatMap((n) => index.prs.find((pr) => pr.number === n)?.headOid ?? []);
      if (!(await hasCommits(gitDir, heads))) throw new NotCachedError();
    },
  };
  try {
    return await resolveStackChange(input, index, cache);
  } catch (error) {
    if (error instanceof NotCachedError) return null;
    throw error;
  }
}

class NotCachedError extends Error {}

/** True when the bare repo exists and has every one of the commits. */
async function hasCommits(gitDir: string, oids: string[]): Promise<boolean> {
  const result = await git(
    gitDir,
    ["cat-file", "--batch-check"],
    undefined,
    oids.map((oid) => `${oid}^{commit}\n`).join(""),
  ).catch(() => null);
  return result?.code === 0 && !result.stdout.includes(" missing");
}

function githubInput(input: ChangeInput): GitHubInput {
  if (input.repo.kind === "github") return input as GitHubInput;
  if (input.kind === "range") throw new NotImplementedError("Ranges in a local checkout");
  throw new StackInputError("Stacks come from GitHub. Give the repo as owner/repo.");
}
