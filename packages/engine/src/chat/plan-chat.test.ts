import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { type ChangeReport, type ChatMessage, parseChangeInput } from "@strata/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ChatChunk, EngineConfig } from "../api.js";
import { createEngine } from "../engine.js";
import type { UsageEntry } from "../llm.js";
import { settingsPath } from "../settings.js";
import { type DemoRepo, demoRepo } from "../testing/demo-repo.js";
import { StackRepo } from "../testing/stack-repo.js";
import { startMcpServer } from "./mcp-server.js";

let remote: StackRepo;
let dataDir: string;
let fakeDir: string;
let demo: DemoRepo;
beforeEach(async () => {
  remote = await StackRepo.create();
  dataDir = await mkdtemp(join(tmpdir(), "strata-data-"));
  fakeDir = await mkdtemp(join(tmpdir(), "strata-fake-claude-"));
  demo = await demoRepo(remote);
  const path = settingsPath(dataDir, "acme/app");
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify({ sendCodeToAnthropic: true }));
});
afterEach(async () => {
  await remote.remove();
  await rm(dataDir, { recursive: true, force: true });
  await rm(fakeDir, { recursive: true, force: true });
});

/** One `claude -p` run: text and tool calls in order, or a failure. */
interface FakeRun {
  steps: Array<{ text?: string; tool?: string; input?: Record<string, unknown> }>;
  fail?: string;
}

/**
 * A stand-in `claude` that talks to Strata's MCP server as Claude Code does,
 * prints stream-json, and records what it was given.
 */
async function fakeClaude(runs: FakeRun[]): Promise<string> {
  const script = join(fakeDir, "script.json");
  const record = join(fakeDir, "record.json");
  await writeFile(script, JSON.stringify(runs));
  const path = join(fakeDir, "claude");
  await writeFile(
    path,
    `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
let input = "";
process.stdin.on("data", (c) => (input += c));
process.stdin.on("end", async () => {
  const done = fs.existsSync(${JSON.stringify(record)}) ? JSON.parse(fs.readFileSync(${JSON.stringify(record)}, "utf8")) : [];
  const run = JSON.parse(fs.readFileSync(${JSON.stringify(script)}, "utf8"))[done.length];
  const out = (line) => process.stdout.write(JSON.stringify(line) + "\\n");
  if (run.fail && run.steps.length === 0) {
    done.push({ args, input });
    fs.writeFileSync(${JSON.stringify(record)}, JSON.stringify(done));
    out({ type: "result", subtype: "error_during_execution", is_error: true, result: run.fail });
    process.exit(1);
  }
  const server = JSON.parse(fs.readFileSync(args[args.indexOf("--mcp-config") + 1], "utf8")).mcpServers.strata;
  const system = fs.readFileSync(args[args.indexOf("--system-prompt-file") + 1], "utf8");
  let id = 0;
  const rpc = async (method, params) => {
    const response = await fetch(server.url, {
      method: "POST",
      headers: { ...server.headers, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
    });
    return (await response.json()).result;
  };
  await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake", version: "0" } });
  const tools = (await rpc("tools/list", {})).tools.map((t) => t.name);
  const results = [];
  for (const step of run.steps) {
    if (step.text) {
      out({ type: "stream_event", event: { type: "message_start" } });
      out({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: step.text } } });
    }
    if (step.tool) results.push(await rpc("tools/call", { name: step.tool, arguments: step.input ?? {} }));
  }
  done.push({ args, input, system, cwd: process.cwd(), key: process.env.ANTHROPIC_API_KEY ?? null, tools, results });
  fs.writeFileSync(${JSON.stringify(record)}, JSON.stringify(done));
  out({ type: "result", subtype: "success", is_error: false, usage: { input_tokens: 10, output_tokens: 5, cache_creation_input_tokens: 2000 }, modelUsage: { "claude-sonnet-5-5": {} } });
});
`,
  );
  await chmod(path, 0o755);
  return path;
}

interface Recorded {
  args: string[];
  input: string;
  system: string;
  cwd: string;
  key: string | null;
  tools: string[];
  results: Array<{ content: Array<{ text: string }>; isError: boolean }>;
}
const recorded = async (): Promise<Recorded[]> =>
  JSON.parse(await readFile(join(fakeDir, "record.json"), "utf8"));

const engine = (config: Partial<EngineConfig> = {}) =>
  createEngine({
    dataDir,
    githubPort: demo.github,
    gitRemote: () => remote.dir,
    now: () => new Date(Date.UTC(2026, 9, 2)),
    ...config,
  });

async function collect(chunks: AsyncIterable<ChatChunk>): Promise<ChatChunk[]> {
  const out: ChatChunk[] = [];
  for await (const chunk of chunks) out.push(chunk);
  return out;
}
const answerOf = (chunks: ChatChunk[]) =>
  chunks
    .filter((c) => c.type === "text")
    .map((c) => c.text)
    .join("");

const HISTORY: ChatMessage[] = [
  {
    id: "m1",
    threadId: "t",
    role: "user",
    text: "What is this?",
    anchors: [],
    analysedAt: null,
    createdAt: "2026-10-02T00:00:00Z",
    reads: [],
  },
  {
    id: "m2",
    threadId: "t",
    role: "assistant",
    text: "A stack.",
    anchors: [],
    analysedAt: null,
    createdAt: "2026-10-02T00:00:00Z",
    reads: [],
  },
];

describe("Ask on the Claude plan", () => {
  let report: ChangeReport;
  beforeEach(async () => {
    report = await engine().analyzeChange(parseChangeInput("acme/app#3"));
  });

  it("runs Ask's own tools through the local Claude Code, with no API key", async () => {
    const hunk = report.change.hunks[0];
    if (!hunk) throw new Error("The demo stack has no hunks.");
    const claudeCodePath = await fakeClaude([
      {
        steps: [
          { text: "Reading the hunk first." },
          { tool: "read_hunk", input: { id: hunk.id } },
          { tool: "read_hunk", input: { id: "hunk_0000000000000000" } },
          { text: `It adds a line [${hunk.id}].` },
        ],
      },
    ]);
    const usage: UsageEntry[] = [];
    process.env.ANTHROPIC_API_KEY = "sk-ant-should-not-pass";
    let chunks: ChatChunk[];
    try {
      chunks = await collect(
        engine({
          claudeBackend: "subscription",
          claudeCodePath,
          recordUsage: (entry) => usage.push(entry),
        }).chat({ report, history: HISTORY, text: "Why this line?", anchors: [] }),
      );
    } finally {
      delete process.env.ANTHROPIC_API_KEY;
    }

    expect(chunks.filter((c) => c.type === "status").map((c) => c.text)).toEqual([
      `Reading ${hunk.id}`,
      "Reading hunk_0000000000000000",
    ]);
    expect(chunks.filter((c) => c.type === "read")).toHaveLength(1);
    expect(answerOf(chunks)).toBe(`Reading the hunk first.\n\nIt adds a line [${hunk.id}].`);

    const [run] = await recorded();
    expect(run?.key).toBeNull();
    expect(run?.cwd).toContain("strata-ask-");
    expect(run?.tools).toEqual(["read_hunk", "read_file", "read_pr", "draft_comment", "search"]);
    expect(run?.results[0]?.isError).toBe(false);
    expect(run?.results[0]?.content[0]?.text).toContain(hunk.path);
    expect(run?.results[1]?.isError).toBe(true);
    expect(run?.system).toContain("The Change, as Strata analysed it");
    expect(run?.input).toMatch(/^<earlier_messages>\n<message role="user">\nWhat is this\?/);
    expect(run?.input).toContain("(Tool reads for this answer: none.)\n\nA stack.");
    expect(run?.input.endsWith("Why this line?")).toBe(true);
    const args = run?.args ?? [];
    expect(args[args.indexOf("--tools") + 1]).toBe("");
    expect(args).toContain("--strict-mcp-config");
    expect(args[args.indexOf("--allowedTools") + 1]).toBe(
      "mcp__strata__read_hunk,mcp__strata__read_file,mcp__strata__read_pr,mcp__strata__draft_comment,mcp__strata__search",
    );

    expect(usage).toHaveLength(1);
    expect(usage[0]).toMatchObject({ task: "chat", backend: "subscription", costUsd: 0 });
  });

  it("checks the code once more when the answer says it read code it did not", async () => {
    const claudeCodePath = await fakeClaude([
      { steps: [{ text: "I read the file and it is fine." }] },
      { steps: [{ text: "Now I have read it." }] },
    ]);
    const usage: UsageEntry[] = [];
    const chunks = await collect(
      engine({
        claudeBackend: "subscription",
        claudeCodePath,
        recordUsage: (entry) => usage.push(entry),
      }).chat({ report, history: [], text: "Is it fine?", anchors: [] }),
    );
    expect(chunks.filter((c) => c.type === "status").map((c) => c.text)).toEqual([
      "Checking the code",
    ]);
    expect(answerOf(chunks)).toBe("I read the file and it is fine.\n\nNow I have read it.");
    const runs = await recorded();
    expect(runs[1]?.input).toContain(
      "<your_answer>\nI read the file and it is fine.\n</your_answer>",
    );
    expect(usage.map((u) => u.task)).toEqual(["chat", "chat-read-check"]);
  });

  it("uses the API key when Claude Code fails before its first word", async () => {
    const claudeCodePath = await fakeClaude([{ steps: [], fail: "Usage limit reached" }]);
    const client = {
      messages: {
        stream: () => ({
          async *[Symbol.asyncIterator]() {
            yield {
              type: "content_block_delta",
              index: 0,
              delta: { type: "text_delta", text: "From the API." },
            };
          },
          finalMessage: async () =>
            ({
              content: [{ type: "text", text: "From the API.", citations: null }],
              stop_reason: "end_turn",
            }) as Pick<Anthropic.Message, "content" | "stop_reason">,
        }),
      },
    } as unknown as Anthropic;
    const usage: UsageEntry[] = [];
    const chunks = await collect(
      engine({
        claudeBackend: "subscription",
        claudeCodePath,
        anthropicClient: client,
        recordUsage: (entry) => usage.push(entry),
      }).chat({ report, history: [], text: "Hi", anchors: [] }),
    );
    expect(chunks[0]).toEqual({
      type: "status",
      text: "Claude plan unavailable, using the API key",
    });
    expect(answerOf(chunks)).toBe("From the API.");
    // The failed plan call is not a request; the API one is a fallback.
    expect(usage).toHaveLength(1);
    expect(usage[0]).toMatchObject({ task: "chat", fallback: true });
  });

  it("fails with Claude Code's reason when there is no API key to fall back to", async () => {
    const claudeCodePath = await fakeClaude([{ steps: [], fail: "Usage limit reached" }]);
    await expect(
      collect(
        engine({ claudeBackend: "subscription", claudeCodePath, recordUsage: () => {} }).chat({
          report,
          history: [],
          text: "Hi",
          anchors: [],
        }),
      ),
    ).rejects.toThrow(/Usage limit reached/);
  });
});

describe("startMcpServer", () => {
  it("answers only requests with its own token, on 127.0.0.1", async () => {
    const server = await startMcpServer(
      [{ name: "echo", description: "Echo", inputSchema: { type: "object" } }],
      async (name, input) => ({ content: `${name} ${JSON.stringify(input)}`, isError: false }),
    );
    try {
      expect(server.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
      const body = JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "echo", arguments: { a: 1 } },
      });
      const denied = await fetch(server.url, { method: "POST", body });
      expect(denied.status).toBe(401);
      const wrong = await fetch(server.url, {
        method: "POST",
        body,
        headers: { authorization: "Bearer nope" },
      });
      expect(wrong.status).toBe(401);
      const ok = await fetch(server.url, {
        method: "POST",
        body,
        headers: { authorization: `Bearer ${server.token}` },
      });
      expect(await ok.json()).toEqual({
        jsonrpc: "2.0",
        id: 1,
        result: { content: [{ type: "text", text: 'echo {"a":1}' }], isError: false },
      });
      const note = await fetch(server.url, {
        method: "POST",
        body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
        headers: { authorization: `Bearer ${server.token}` },
      });
      expect(note.status).toBe(202);
    } finally {
      await server.close();
    }
  });
});
