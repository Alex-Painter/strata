/**
 * One step of a review run: Claude reads the code with Ask's read tools, then
 * answers in JSON that fits a schema. It runs on the Claude plan when that
 * backend is on, and on the API key otherwise or when the plan fails.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import type { ChangeReport } from "@strata/core";
import { type ChatTools, chatToolbox, TOOLS, withCacheBreakpoint } from "../chat/chat.js";
import { startMcpServer } from "../chat/mcp-server.js";
import { claudeCodeLines, parseResult, planEnv } from "../claude-code.js";
import { ClaudeError, type LlmSettings, type ReviewTask, usageEntry } from "../llm.js";

/** Tool calls in one step. Past it, Claude answers with what it has. */
const MAX_REVIEW_CALLS = 40;
const MAX_TOKENS = 32_000;
/** One step on the Claude plan, tool calls included. */
const PLAN_TIMEOUT_MS = 20 * 60_000;

/** A review reads; it never drafts a comment. */
export const REVIEW_TOOLS = TOOLS.filter((tool) => tool.name !== "draft_comment");

export interface ReviewQuestion {
  task: ReviewTask;
  system: string;
  prompt: string;
  schema: Record<string, unknown>;
}

export interface ReviewAskContext {
  llm: LlmSettings;
  report: ChangeReport;
  tools: ChatTools;
  claudePath?: string;
  /** Called after each read, with the number of reads so far. */
  onRead?: (reads: number) => void;
  signal?: AbortSignal;
}

export async function askReview(
  question: ReviewQuestion,
  context: ReviewAskContext,
): Promise<unknown> {
  const { llm, signal } = context;
  if (llm.claudeCode) {
    try {
      return await askOnPlan(question, context);
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      if (signal?.aborted) throw error;
      if (!llm.client) throw new ClaudeError(why);
      llm.log?.(`Claude Code failed, using the API key for the review instead: ${why}`);
    }
  }
  if (!llm.client) throw new ClaudeError("Strata does not have an Anthropic API key.");
  return askOnApi(llm.client, question, context);
}

async function askOnApi(
  client: Anthropic,
  question: ReviewQuestion,
  { llm, report, tools, onRead, signal }: ReviewAskContext,
): Promise<unknown> {
  const model = llm.models[question.task];
  const toolbox = chatToolbox(report, tools, [], MAX_REVIEW_CALLS);
  const messages: Anthropic.MessageParam[] = [{ role: "user", content: question.prompt }];
  let retried = false;
  for (;;) {
    signal?.throwIfAborted();
    const message = await client.messages
      .stream(
        {
          model,
          max_tokens: MAX_TOKENS,
          system: [{ type: "text", text: question.system, cache_control: { type: "ephemeral" } }],
          tools: REVIEW_TOOLS,
          messages: withCacheBreakpoint(messages),
          // At the limit Claude must answer: it can call no more tools.
          ...(toolbox.calls() >= MAX_REVIEW_CALLS
            ? { tool_choice: { type: "none" as const } }
            : {}),
          output_config: {
            effort: "medium",
            format: { type: "json_schema", schema: question.schema },
          },
        },
        signal ? { signal } : undefined,
      )
      .finalMessage();
    // Claude bills a request whatever its answer, so it is logged before the checks.
    llm.recordUsage({
      ...usageEntry(question.task, message.model ?? model, message.usage),
      ...(llm.claudeCode ? { fallback: true as const } : {}),
    });
    // The SDK's type does not list every stop reason of the 5.6 models.
    const stop = message.stop_reason as string | null;
    if (stop === "refusal") throw new ClaudeError("Claude did not review this code.");
    if (stop === "max_tokens" || stop === "model_context_window_exceeded") {
      throw new ClaudeError("The review is too long to finish.");
    }
    if (stop !== "tool_use") {
      const text = message.content
        .flatMap((block) => (block.type === "text" ? [block.text] : []))
        .join("");
      try {
        if (stop === "schema_enforcement_failed") throw new Error(stop);
        return JSON.parse(text);
      } catch {
        // The same request can succeed the second time.
        if (retried) throw new ClaudeError("The review is not valid JSON.");
        retried = true;
        continue;
      }
    }
    messages.push({ role: "assistant", content: message.content });
    const results: Anthropic.ToolResultBlockParam[] = [];
    for (const block of message.content) {
      if (block.type !== "tool_use") continue;
      const done = await toolbox.call(block.name, (block.input ?? {}) as Record<string, unknown>);
      onRead?.(toolbox.calls());
      results.push({
        type: "tool_result",
        tool_use_id: block.id,
        content: done.content,
        ...(done.isError ? { is_error: true } : {}),
      });
    }
    messages.push({ role: "user", content: results });
  }
}

/** The same step through the local Claude Code, with the tools on a one-step MCP server. */
async function askOnPlan(
  question: ReviewQuestion,
  { llm, report, tools, claudePath, onRead, signal }: ReviewAskContext,
): Promise<unknown> {
  const toolbox = chatToolbox(report, tools, [], MAX_REVIEW_CALLS);
  const server = await startMcpServer(
    REVIEW_TOOLS.map((tool) => ({
      name: tool.name,
      description: tool.description ?? "",
      inputSchema: tool.input_schema as Record<string, unknown>,
    })),
    async (name, input) => {
      const done = await toolbox.call(name, input);
      onRead?.(toolbox.calls());
      return done;
    },
  );
  const cwd = await mkdtemp(join(tmpdir(), "strata-review-"));
  try {
    const systemFile = join(cwd, "system.md");
    await writeFile(systemFile, question.system);
    const mcpFile = join(cwd, "mcp.json");
    await writeFile(
      mcpFile,
      JSON.stringify({
        mcpServers: {
          strata: {
            type: "http",
            url: server.url,
            headers: { Authorization: `Bearer ${server.token}` },
          },
        },
      }),
    );
    const lines = claudeCodeLines(
      claudePath ?? "claude",
      planReviewArgs(llm.models[question.task], question.schema, systemFile, mcpFile),
      question.prompt,
      {
        cwd,
        env: planEnv(process.env),
        timeoutMs: PLAN_TIMEOUT_MS,
        ...(signal ? { signal } : {}),
      },
    );
    let stdout = "";
    for await (const line of lines) stdout = line;
    const { answer, model, usage } = parseResult(stdout, llm.models[question.task]);
    llm.recordUsage({
      ...usageEntry(question.task, model, usage),
      costUsd: 0,
      backend: "subscription",
    });
    return answer;
  } finally {
    await server.close();
    await rm(cwd, { recursive: true, force: true });
  }
}

export function planReviewArgs(
  model: string,
  schema: Record<string, unknown>,
  systemFile: string,
  mcpFile: string,
): string[] {
  return [
    "-p",
    "--output-format",
    "json",
    "--json-schema",
    JSON.stringify(schema),
    "--model",
    model,
    "--effort",
    "medium",
    "--system-prompt-file",
    systemFile,
    // As for Ask on the plan: only Strata's own tools, and no settings of the person's.
    "--tools",
    "",
    "--mcp-config",
    mcpFile,
    "--strict-mcp-config",
    "--allowedTools",
    REVIEW_TOOLS.map((tool) => `mcp__strata__${tool.name}`).join(","),
    "--setting-sources",
    "",
    "--disable-slash-commands",
    "--no-session-persistence",
  ];
}
