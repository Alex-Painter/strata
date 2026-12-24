/**
 * Asks Claude through the local Claude Code CLI (`claude -p`), so the request
 * runs on the person's own Claude plan instead of an API key.
 *
 * Anthropic's terms let an end user sign in to the unmodified Claude Code
 * binary with their own plan. So Strata never reads, stores or passes on the
 * plan's credentials: it starts the `claude` the person installed and signed
 * in to, and reads its answer. For a person's own local Strata only; the
 * server refuses it in production.
 *
 * Each call runs with no tools, no MCP servers, no settings, no CLAUDE.md and
 * no saved session, in an empty temp folder, so only Strata's prompt goes in.
 */
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import type { ClaudeCodeStatus } from "@strata/core/model";

export interface ClaudeCodeQuestion {
  model: string;
  system: string;
  prompt: string;
  schema: Record<string, unknown>;
  effort: "low" | "medium" | "high";
}

export interface ClaudeCodeAnswer {
  /** The structured output, parsed, not checked against the schema. */
  answer: unknown;
  model: string;
  usage: Partial<Anthropic.Usage>;
}

export type ClaudeCodeAsk = (
  question: ClaudeCodeQuestion,
  signal?: AbortSignal,
) => Promise<ClaudeCodeAnswer>;

/** Claude Code did not give an answer: not installed, not signed in, a plan limit, or a bad reply. */
export class ClaudeCodeError extends Error {}

export interface ClaudeCodeOptions {
  /** The `claude` command. Defaults to `claude` on the PATH. */
  path?: string;
  /** Most `claude` processes at once; each takes about 230 MB while it runs. */
  concurrency?: number;
  timeoutMs?: number;
}

/**
 * Variables that would make `claude` bill an API key or another endpoint in
 * place of the plan. Claude Code prefers ANTHROPIC_API_KEY to the plan login.
 */
const PLAN_OVERRIDES = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
];

export function createClaudeCodeAsk(options: ClaudeCodeOptions = {}): ClaudeCodeAsk {
  const command = options.path ?? "claude";
  const timeoutMs = options.timeoutMs ?? 5 * 60_000;
  const gate = semaphore(options.concurrency ?? 3);

  return (question, signal) =>
    gate(async () => {
      signal?.throwIfAborted();
      const cwd = await mkdtemp(join(tmpdir(), "strata-claude-"));
      try {
        const stdout = await run(command, claudeArgs(question), question.prompt, {
          cwd,
          env: planEnv(process.env),
          timeoutMs,
          ...(signal ? { signal } : {}),
        });
        return parseResult(stdout, question.model);
      } finally {
        await rm(cwd, { recursive: true, force: true });
      }
    });
}

export function claudeArgs(question: ClaudeCodeQuestion): string[] {
  return [
    "-p",
    "--output-format",
    "json",
    "--model",
    question.model,
    "--effort",
    question.effort,
    "--system-prompt",
    question.system,
    "--json-schema",
    JSON.stringify(question.schema),
    // No built-in tools, MCP servers, settings files, CLAUDE.md, plugins or hooks.
    "--tools",
    "",
    "--strict-mcp-config",
    "--setting-sources",
    "",
    "--safe-mode",
    "--no-session-persistence",
  ];
}

export function planEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out = { ...env };
  for (const name of PLAN_OVERRIDES) delete out[name];
  return out;
}

/** The `claude -p --output-format json` result line. Only the fields Strata reads. */
interface Result {
  type?: string;
  subtype?: string;
  is_error?: boolean;
  result?: string;
  structured_output?: unknown;
  usage?: Partial<Anthropic.Usage>;
  modelUsage?: Record<string, unknown>;
  api_error_status?: number | null;
}

export function parseResult(stdout: string, model: string): ClaudeCodeAnswer {
  let result: Result;
  try {
    result = JSON.parse(stdout) as Result;
  } catch {
    throw new ClaudeCodeError("Claude Code did not give a JSON result.");
  }
  if (result.type !== "result" || result.is_error || result.subtype !== "success") {
    const status = result.api_error_status ? ` (HTTP ${result.api_error_status})` : "";
    const why = (result.result ?? result.subtype ?? "no reason").slice(0, 300);
    throw new ClaudeCodeError(`Claude Code did not answer${status}: ${why}`);
  }
  if (result.structured_output === undefined) {
    throw new ClaudeCodeError("Claude Code did not give a structured answer.");
  }
  return {
    answer: result.structured_output,
    model: Object.keys(result.modelUsage ?? {})[0] ?? model,
    usage: result.usage ?? {},
  };
}

function run(
  command: string,
  args: string[],
  stdin: string,
  options: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number; signal?: AbortSignal },
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"],
      ...(options.signal ? { signal: options.signal } : {}),
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    const timer = setTimeout(() => child.kill("SIGTERM"), options.timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
    child.on("error", (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      if (error.name === "AbortError") return reject(error);
      reject(
        new ClaudeCodeError(
          error.code === "ENOENT"
            ? `Strata cannot find the ${command} command. Install Claude Code and sign in.`
            : `Strata cannot start ${command}: ${error.message}`,
        ),
      );
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      const stdout = Buffer.concat(out).toString("utf8");
      // A failed answer still prints its result line; parseResult says why.
      if (code === 0 || stdout.trim().startsWith("{")) return resolve(stdout);
      const stderr = Buffer.concat(err).toString("utf8").trim().slice(0, 300);
      reject(
        new ClaudeCodeError(
          signal === "SIGTERM"
            ? "Claude Code did not answer in time."
            : `Claude Code stopped with code ${code}: ${stderr || "no message"}`,
        ),
      );
    });
    child.stdin.on("error", () => {}); // The close handler reports a child that exits early.
    child.stdin.end(stdin);
  });
}

/**
 * Starts `claude` and yields each line it prints, for `--output-format
 * stream-json`. Throws ClaudeCodeError when it cannot start, stops with an
 * error, or takes longer than `timeoutMs`.
 */
export async function* claudeCodeLines(
  command: string,
  args: string[],
  stdin: string,
  options: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number; signal?: AbortSignal },
): AsyncIterable<string> {
  const child = spawn(command, args, {
    cwd: options.cwd,
    env: options.env,
    stdio: ["pipe", "pipe", "pipe"],
    ...(options.signal ? { signal: options.signal } : {}),
  });
  const err: Buffer[] = [];
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill("SIGTERM");
  }, options.timeoutMs);
  let failed: Error | null = null;
  const closed = new Promise<number | null>((resolve) => {
    child.on("error", (error: NodeJS.ErrnoException) => {
      failed =
        error.name === "AbortError"
          ? error
          : new ClaudeCodeError(
              error.code === "ENOENT"
                ? `Strata cannot find the ${command} command. Install Claude Code and sign in.`
                : `Strata cannot start ${command}: ${error.message}`,
            );
      resolve(null);
    });
    child.on("close", (code) => resolve(code));
  });
  child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
  child.stdin.on("error", () => {});
  child.stdin.end(stdin);
  try {
    let rest = "";
    for await (const chunk of child.stdout as AsyncIterable<Buffer>) {
      rest += chunk.toString("utf8");
      let end = rest.indexOf("\n");
      while (end >= 0) {
        const line = rest.slice(0, end).trim();
        rest = rest.slice(end + 1);
        if (line !== "") yield line;
        end = rest.indexOf("\n");
      }
    }
    if (rest.trim() !== "") yield rest.trim();
    const code = await closed;
    if (failed) throw failed;
    if (timedOut) throw new ClaudeCodeError("Claude Code did not answer in time.");
    if (code !== 0 && code !== null) {
      const stderr = Buffer.concat(err).toString("utf8").trim().slice(0, 300);
      throw new ClaudeCodeError(`Claude Code stopped with code ${code}: ${stderr || "no message"}`);
    }
  } finally {
    clearTimeout(timer);
    if (child.exitCode === null) child.kill("SIGTERM");
  }
}

/**
 * Asks `claude auth status --json`. Strata reads whether it is
 * signed in, the plan type and the email, so a person can see which account
 * pays. It never reads a token, and does not store or log the email.
 */
export async function readClaudeCodeStatus(
  options: { path?: string; timeoutMs?: number } = {},
): Promise<ClaudeCodeStatus> {
  const command = options.path ?? "claude";
  const cwd = await mkdtemp(join(tmpdir(), "strata-claude-"));
  try {
    const stdout = await run(command, ["auth", "status", "--json"], "", {
      cwd,
      env: planEnv(process.env),
      timeoutMs: options.timeoutMs ?? 15_000,
    });
    return { ...parseAuthStatus(stdout), configDir: process.env.CLAUDE_CONFIG_DIR || null };
  } catch {
    return { ...NOT_SIGNED_IN, installed: false };
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

const NOT_SIGNED_IN: ClaudeCodeStatus = {
  installed: true,
  signedIn: false,
  plan: false,
  planType: null,
  email: null,
  configDir: null,
};

export function parseAuthStatus(stdout: string): ClaudeCodeStatus {
  let raw: {
    loggedIn?: unknown;
    authMethod?: unknown;
    subscriptionType?: unknown;
    email?: unknown;
  };
  try {
    raw = JSON.parse(stdout) as typeof raw;
  } catch {
    return NOT_SIGNED_IN;
  }
  const signedIn = raw.loggedIn === true;
  const method = typeof raw.authMethod === "string" ? raw.authMethod : "";
  // With the API key overrides removed, a sign-in that is not an API key is the plan.
  const plan = signedIn && method !== "none" && !/api.?key/i.test(method);
  const text = (value: unknown) => (typeof value === "string" && value !== "" ? value : null);
  return {
    ...NOT_SIGNED_IN,
    signedIn,
    plan,
    planType: plan ? text(raw.subscriptionType) : null,
    email: signedIn ? text(raw.email) : null,
  };
}

/** Runs at most `limit` tasks at once; the rest wait in order. */
function semaphore(limit: number): <T>(task: () => Promise<T>) => Promise<T> {
  let active = 0;
  const waiting: Array<() => void> = [];
  return async (task) => {
    if (active >= limit) await new Promise<void>((resolve) => waiting.push(resolve));
    active += 1;
    try {
      return await task();
    } finally {
      active -= 1;
      waiting.shift()?.();
    }
  };
}
