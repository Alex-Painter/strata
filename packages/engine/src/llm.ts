/**
 * The Anthropic client, configured once. LLM steps (the layer fallback, the
 * summaries and the Guide, later chat) are optional: without a key the engine
 * runs the deterministic analysis only and the report says which steps were
 * skipped.
 */
import { createHash } from "node:crypto";
import { appendFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { DEFAULT_MODELS, type EngineConfig } from "./api.js";
import { type ClaudeCodeAsk, createClaudeCodeAsk } from "./claude-code.js";

/** What Strata asks Claude for. Each task is logged apart, so its cost shows. */
export type LlmTask =
  | "layers"
  | "pr-summary"
  | "whole-summary"
  | "change-why"
  | "chat"
  | "chat-read-check"
  | "comment-level"
  | ReviewTask;

/** The calls of a review run: two passes, the check that merges them, and a later round. */
export type ReviewTask = "review-bugs" | "review-quality" | "review-merge" | "review-again";

export const REVIEW_TASKS: readonly ReviewTask[] = [
  "review-bugs",
  "review-quality",
  "review-merge",
  "review-again",
];

export const LLM_TASKS: readonly LlmTask[] = [
  "layers",
  "pr-summary",
  "whole-summary",
  "change-why",
  "chat",
  "chat-read-check",
  "comment-level",
  ...REVIEW_TASKS,
];

export interface LlmSettings {
  /** Null when Strata has no API key and runs on the Claude plan only. */
  client: Anthropic | null;
  /**
   * Set when STRATA_CLAUDE_BACKEND is "subscription": JSON questions go to the
   * local `claude` on the person's own plan, and fall back to `client` when it fails.
   */
  claudeCode?: ClaudeCodeAsk | null;
  log?: (message: string) => void;
  models: Record<LlmTask, string>;
  /** Called once for each request to Claude, and for each answer read from the cache. */
  recordUsage: (entry: UsageEntry) => void;
}

export function createLlm(config: EngineConfig): LlmSettings | null {
  const { anthropicApiKey: apiKey, anthropicBaseUrl: baseURL } = config;
  const client =
    config.anthropicClient ??
    (apiKey ? new Anthropic({ apiKey, ...(baseURL ? { baseURL } : {}) }) : null);
  const claudeCode =
    config.claudeCodeAsk ??
    (config.claudeBackend === "subscription"
      ? createClaudeCodeAsk(config.claudeCodePath ? { path: config.claudeCodePath } : {})
      : null);
  if (!client && !claudeCode) return null;
  return {
    client,
    claudeCode,
    ...(config.log ? { log: config.log } : {}),
    models: modelsOf(config),
    recordUsage: config.recordUsage ?? usageFile(config.dataDir, config.log),
  };
}

/** For each task: `models`, then `model`, then DEFAULT_MODELS. */
export function modelsOf(config: Pick<EngineConfig, "model" | "models">): Record<LlmTask, string> {
  return Object.fromEntries(
    LLM_TASKS.map((task) => [task, config.models?.[task] ?? config.model ?? DEFAULT_MODELS[task]]),
  ) as Record<LlmTask, string>;
}

/** One request to Claude, or one answer read from Strata's cache, in `<dataDir>/llm-usage.jsonl`. */
export interface UsageEntry {
  at: string;
  task: LlmTask;
  model: string;
  /** True when Strata used a cached answer and Claude was not asked. */
  cached: boolean;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** From PRICES; null for a model that is not in it. */
  costUsd: number | null;
  /** `owner/name`, when the request was for one repo. Lines written before 2026-11-12 have none. */
  repo?: string;
  /** The server's Change id, when the request was for one Change. */
  changeId?: string;
  /** "subscription" when the request ran on the Claude plan through Claude Code; its costUsd is 0. */
  backend?: "subscription";
  /** True when the API key answered because the Claude plan did not. */
  fallback?: true;
}

/** What one run or chat was for, added to each usage line it writes. */
export interface UsageTag {
  repo?: string;
  changeId?: string;
}

/** The same settings, with every usage line tagged. */
export function tagUsage(llm: LlmSettings, tag: UsageTag): LlmSettings {
  return { ...llm, recordUsage: (entry) => llm.recordUsage({ ...entry, ...tag }) };
}

export const USAGE_FILE = "llm-usage.jsonl";

/**
 * US dollars per million tokens: input, output, and cache reads when they do
 * not cost 0.1 of input. 5-minute cache writes cost 1.25 of input.
 */
const PRICES: Record<string, [number, number, number?]> = {
  "claude-opus-5-6": [4, 20, 0.2],
  "claude-sonnet-5-6": [2, 10, 0.1],
  "claude-opus-5-5": [4, 20],
  "claude-opus-5": [5, 25],
  "claude-sonnet-5-5": [2, 10],
  "claude-sonnet-5": [2, 10],
  "claude-haiku-5-5": [0.1, 0.5],
};

export function usageEntry(
  task: LlmTask,
  model: string,
  usage: Partial<Anthropic.Usage> | null | undefined,
  cached = false,
): UsageEntry {
  const inputTokens = usage?.input_tokens ?? 0;
  const outputTokens = usage?.output_tokens ?? 0;
  const cacheReadTokens = usage?.cache_read_input_tokens ?? 0;
  const cacheWriteTokens = usage?.cache_creation_input_tokens ?? 0;
  const price = PRICES[model];
  const costUsd = cached
    ? 0
    : price
      ? (price[0] * (inputTokens + 1.25 * cacheWriteTokens) +
          (price[2] ?? 0.1 * price[0]) * cacheReadTokens +
          price[1] * outputTokens) /
        1_000_000
      : null;
  return {
    at: new Date().toISOString(),
    task,
    model,
    cached,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    costUsd,
  };
}

/** Appends each entry to the usage file. A failed write is logged; it never fails the run. */
function usageFile(dataDir: string, log?: (message: string) => void): (entry: UsageEntry) => void {
  const path = join(dataDir, USAGE_FILE);
  let chain: Promise<void> = Promise.resolve();
  return (entry) => {
    chain = chain
      .then(async () => {
        await mkdir(dataDir, { recursive: true });
        await appendFile(path, `${JSON.stringify(entry)}\n`);
      })
      .catch((error: unknown) => log?.(`Strata cannot write the token usage: ${String(error)}`));
  };
}

/**
 * Strata writes the text Claude generates for a person (summaries, the why,
 * the Guide, layer reasons) in ASD-STE100 Simplified Technical English (see
 * AGENTS.md). Those prompts end with this. Ask answers are the exception: they
 * are plain, natural English.
 */
export const STE_RULE = [
  "Write all text that a person reads in ASD-STE100 Simplified Technical English:",
  "- Use short sentences: 20 words at most for an instruction, 25 words at most for a description.",
  "- Give one topic in each sentence, and one instruction in each sentence.",
  "- Use the active voice and simple tenses (present, simple past, future).",
  "- Use the imperative for instructions.",
  "- Use the approved ASD-STE100 words, with their approved meanings. Use one word for one meaning, and one meaning for one word.",
  '- Do not use phrasal verbs (for example, use "start", not "set up"), or -ing forms that are not technical names.',
  '- Use "a", "an" and "the" where English permits them. Do not use contractions.',
  "- Technical names (paths, symbols, product names, code terms) are permitted as they are.",
].join("\n");

/** A request for JSON that fits a schema. */
export interface JsonQuestion {
  task: LlmTask;
  /** Bump when the prompt or schema changes, so cached answers aren't reused. */
  version: number;
  system: string;
  prompt: string;
  schema: Record<string, unknown>;
  effort: "low" | "medium" | "high";
  maxTokens: number;
}

/** Returns Claude's answer parsed, but not checked against the schema. */
export type AskJson = (question: JsonQuestion, signal?: AbortSignal) => Promise<unknown>;

export class ClaudeError extends Error {}

/**
 * Asks Claude, with answers cached under `cacheDir` by a hash of the exact
 * request: the same input gets the same answer on every run, and costs nothing
 * the second time. Refusals, cut-off answers and bad JSON throw and aren't
 * cached.
 */
export function cachedAsk(llm: LlmSettings, cacheDir: string): AskJson {
  return async (question, signal) => {
    const body = {
      model: llm.models[question.task],
      max_tokens: question.maxTokens,
      system: question.system,
      messages: [{ role: "user" as const, content: question.prompt }],
      output_config: {
        effort: question.effort,
        format: { type: "json_schema" as const, schema: question.schema },
      },
    };
    const key = createHash("sha256")
      .update(JSON.stringify({ version: question.version, body }))
      .digest("hex");
    const path = join(cacheDir, `${key}.json`);
    const cached = await readCached(path);
    if (cached !== null) {
      llm.recordUsage(usageEntry(question.task, body.model, null, true));
      return cached;
    }

    const viaPlan = await askPlan(llm, question, body.model, signal);
    if (viaPlan) {
      await writeCached(cacheDir, path, viaPlan);
      return viaPlan;
    }
    if (!llm.client) throw new ClaudeError("Strata does not have an Anthropic API key.");
    const message = await llm.client.messages.create(body, signal ? { signal } : {});
    // Claude bills a request whatever its answer, so it is logged before the checks.
    llm.recordUsage({
      ...usageEntry(question.task, message.model ?? body.model, message.usage),
      ...(llm.claudeCode ? { fallback: true as const } : {}),
    });
    if (message.stop_reason === "refusal") throw new ClaudeError("Claude did not answer.");
    if (message.stop_reason === "max_tokens") {
      throw new ClaudeError("Claude's answer is not complete.");
    }
    const text = message.content.flatMap((block) => (block.type === "text" ? [block.text] : []));
    let answer: unknown;
    try {
      answer = JSON.parse(text.join(""));
    } catch {
      throw new ClaudeError("Claude's answer is not valid JSON.");
    }
    await writeCached(cacheDir, path, answer);
    return answer;
  };
}

/**
 * Asks through Claude Code on the Claude plan, when that backend is on.
 * Returns null when it is off, or when it fails and the API key can answer.
 */
async function askPlan(
  llm: LlmSettings,
  question: JsonQuestion,
  model: string,
  signal?: AbortSignal,
): Promise<unknown> {
  if (!llm.claudeCode) return null;
  try {
    const {
      answer,
      model: used,
      usage,
    } = await llm.claudeCode(
      {
        model,
        system: question.system,
        prompt: question.prompt,
        schema: question.schema,
        effort: question.effort,
      },
      signal,
    );
    llm.recordUsage({
      ...usageEntry(question.task, used, usage),
      costUsd: 0,
      backend: "subscription",
    });
    return answer;
  } catch (error) {
    if (signal?.aborted) throw error;
    const why = error instanceof Error ? error.message : String(error);
    if (!llm.client) throw new ClaudeError(why);
    llm.log?.(`Claude Code failed, using the API key instead: ${why}`);
    return null;
  }
}

export async function writeCached(cacheDir: string, path: string, answer: unknown): Promise<void> {
  await mkdir(cacheDir, { recursive: true });
  // Written whole, then renamed, so a crash never leaves half an answer.
  await writeFile(`${path}.tmp`, JSON.stringify(answer));
  await rename(`${path}.tmp`, path);
}

/** Null when there's no answer yet, or the file can't be read; either way, Claude is asked. */
export async function readCached(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    return null;
  }
}
