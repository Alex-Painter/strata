/**
 * Ask on the person's own Claude plan: the same question, prompt and tools as
 * runChat, but the tool loop runs inside the local Claude Code (`claude -p`).
 * Ask's tools reach it from a one-question MCP server on 127.0.0.1
 * (mcp-server.ts), so the limits, the evidence checks and the reads and
 * drafts the UI shows stay the same as on the API key.
 *
 * Claude Code runs with no built-in tools, settings, slash commands or saved
 * session, in an empty temp folder, and with the API key variables removed so
 * it uses the plan. Strata never reads the plan's credentials.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import type { ChatChunk } from "../api.js";
import { ClaudeCodeError, claudeCodeLines, planEnv } from "../claude-code.js";
import { ClaudeError, type LlmTask, usageEntry } from "../llm.js";
import {
  type ChatRun,
  chatToolbox,
  claimsRead,
  descriptionsText,
  digestText,
  MAX_TOOL_CALLS,
  READ_CHECK,
  readsNote,
  SYSTEM,
  statusOf,
  TOOLS,
  userTurn,
} from "./chat.js";
import { startMcpServer } from "./mcp-server.js";

export interface PlanChatRun extends Omit<ChatRun, "client"> {
  /** The `claude` command. Defaults to `claude` on the PATH. */
  claudePath?: string;
  timeoutMs?: number;
}

/** The plan's names for Ask's tools: Claude Code adds the server's name. */
const toolName = (name: string) => `mcp__strata__${name}`;

const PLAN_NOTE =
  "The tools are on the Strata MCP server: read_hunk is mcp__strata__read_hunk, and so on. The thread so far is in <earlier_messages> at the start of the question.";

export async function* runChatOnPlan(run: PlanChatRun): AsyncIterable<ChatChunk> {
  const { report, tools, signal } = run;
  const toolbox = chatToolbox(report, tools, run.history);
  const queue = chunkQueue();

  const server = await startMcpServer(
    TOOLS.map((tool) => ({
      name: tool.name,
      description: tool.description ?? "",
      inputSchema: tool.input_schema as Record<string, unknown>,
    })),
    async (name, input) => {
      if (toolbox.calls() < MAX_TOOL_CALLS)
        queue.push({ type: "status", text: statusOf(name, input) });
      const done = await toolbox.call(name, input);
      for (const chunk of done.chunks) queue.push(chunk);
      return done;
    },
  );
  const cwd = await mkdtemp(join(tmpdir(), "strata-ask-"));
  try {
    const systemFile = join(cwd, "system.md");
    await writeFile(
      systemFile,
      [SYSTEM, digestText(report), descriptionsText(run.descriptions), PLAN_NOTE].join("\n\n"),
    );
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
    const args = planChatArgs(run.model, systemFile, mcpFile);
    const question = transcript(run);

    let answer = "";
    let wrote = false;
    const ask = async function* (prompt: string, task: LlmTask) {
      const lines = claudeCodeLines(run.claudePath ?? "claude", args, prompt, {
        cwd,
        env: planEnv(process.env),
        timeoutMs: run.timeoutMs ?? 5 * 60_000,
        ...(signal ? { signal } : {}),
      });
      // The stream's lines and the tool chunks from the MCP server, in the order they come.
      const reader = (async () => {
        let first = true;
        try {
          for await (const line of lines) {
            const event = parseLine(line);
            if (!event) continue;
            if (event.type === "stream_event") {
              const inner = event.event;
              if (inner?.type === "message_start") first = true;
              if (inner?.type === "content_block_delta" && inner.delta?.type === "text_delta") {
                const text = inner.delta.text ?? "";
                // Text from an earlier round ends without a break; start a new paragraph.
                if (first && wrote) queue.push({ type: "text", text: "\n\n" });
                first = false;
                wrote = true;
                answer += text;
                queue.push({ type: "text", text });
              }
            } else if (event.type === "result") {
              run.recordUsage?.({
                ...usageEntry(
                  task,
                  Object.keys(event.modelUsage ?? {})[0] ?? run.model,
                  event.usage,
                ),
                costUsd: 0,
                backend: "subscription",
              });
              if (event.is_error || event.subtype !== "success") {
                const why = (event.result ?? event.subtype ?? "no reason").slice(0, 300);
                throw new ClaudeCodeError(`Claude Code did not answer: ${why}`);
              }
            }
          }
          queue.end();
        } catch (error) {
          queue.fail(error);
        }
      })();
      yield* queue.drain();
      await reader;
    };

    yield* ask(question, "chat");
    // An answer that says it read code, with no read behind it: one more round to read it.
    if (toolbox.calls() === 0 && claimsRead(answer)) {
      yield { type: "status", text: "Checking the code" };
      queue.reset();
      yield* ask(
        `${question}\n\n<your_answer>\n${answer}\n</your_answer>\n\n${READ_CHECK}`,
        "chat-read-check",
      );
    }
  } finally {
    await server.close();
    await rm(cwd, { recursive: true, force: true });
  }
}

export function planChatArgs(model: string, systemFile: string, mcpFile: string): string[] {
  return [
    "-p",
    "--output-format",
    "stream-json",
    "--verbose",
    "--include-partial-messages",
    "--model",
    model,
    "--effort",
    "medium",
    "--system-prompt-file",
    systemFile,
    // No built-in tools; only Ask's own, from Strata's MCP server.
    // Not --safe-mode, as the one-shot calls use: it turns off --mcp-config too.
    // With no setting sources, Claude Code does not load the person's CLAUDE.md.
    "--tools",
    "",
    "--mcp-config",
    mcpFile,
    "--strict-mcp-config",
    "--allowedTools",
    TOOLS.map((tool) => toolName(tool.name)).join(","),
    "--setting-sources",
    "",
    "--disable-slash-commands",
    "--no-session-persistence",
  ];
}

/** The thread so far and the new question, as one prompt: `claude -p` takes one message. */
export function transcript(run: Pick<ChatRun, "history" | "text" | "anchors">): string {
  const question = userTurn(run.text, run.anchors);
  if (run.history.length === 0) return question;
  const earlier = run.history.map(({ message, anchors }) => {
    const text =
      message.role === "user"
        ? userTurn(message.text, anchors)
        : `${readsNote(message.reads ?? [])}\n\n${message.text}`;
    return `<message role="${message.role}">\n${text}\n</message>`;
  });
  return `<earlier_messages>\n${earlier.join("\n")}\n</earlier_messages>\n\n${question}`;
}

interface StreamLine {
  type?: string;
  subtype?: string;
  is_error?: boolean;
  result?: string;
  usage?: Partial<Anthropic.Usage>;
  modelUsage?: Record<string, unknown>;
  event?: { type?: string; delta?: { type?: string; text?: string } };
}

function parseLine(line: string): StreamLine | null {
  try {
    return JSON.parse(line) as StreamLine;
  } catch {
    return null;
  }
}

/** Chunks from two sources (the stream and the MCP server), read in order by one generator. */
function chunkQueue() {
  let items: ChatChunk[] = [];
  let done = false;
  let error: unknown = null;
  let wake: (() => void) | null = null;
  const notify = () => {
    wake?.();
    wake = null;
  };
  return {
    push(chunk: ChatChunk) {
      items.push(chunk);
      notify();
    },
    end() {
      done = true;
      notify();
    },
    fail(reason: unknown) {
      error = reason ?? new ClaudeError("Claude Code failed.");
      done = true;
      notify();
    },
    reset() {
      items = [];
      done = false;
      error = null;
    },
    async *drain(): AsyncIterable<ChatChunk> {
      for (;;) {
        if (items.length > 0) {
          yield items.shift() as ChatChunk;
          continue;
        }
        if (error) throw error;
        if (done) return;
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
    },
  };
}
