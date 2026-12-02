import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ClaudeCodeError,
  type ClaudeCodeQuestion,
  claudeArgs,
  createClaudeCodeAsk,
  parseResult,
  planEnv,
} from "./claude-code.js";

const QUESTION: ClaudeCodeQuestion = {
  model: "claude-haiku-5-5",
  system: "Answer in JSON.",
  prompt: "Name one colour.",
  schema: { type: "object", properties: { colour: { type: "string" } }, required: ["colour"] },
  effort: "low",
};

/** What a real `claude -p --output-format json --json-schema` printed, trimmed. */
const SUCCESS = {
  type: "result",
  subtype: "success",
  is_error: false,
  result: '{"colour":"Red"}',
  structured_output: { colour: "Red" },
  usage: { input_tokens: 2, output_tokens: 53, cache_creation_input_tokens: 2092 },
  modelUsage: { "claude-haiku-5-5": { inputTokens: 2 } },
  api_error_status: null,
};

describe("claudeArgs", () => {
  it("turns off tools, MCP servers, settings, CLAUDE.md and saved sessions", () => {
    const args = claudeArgs(QUESTION);
    expect(args.slice(0, 3)).toEqual(["-p", "--output-format", "json"]);
    expect(args).toContain("--safe-mode");
    expect(args).toContain("--strict-mcp-config");
    expect(args).toContain("--no-session-persistence");
    expect(args[args.indexOf("--tools") + 1]).toBe("");
    expect(args[args.indexOf("--setting-sources") + 1]).toBe("");
    expect(JSON.parse(args[args.indexOf("--json-schema") + 1] as string)).toEqual(QUESTION.schema);
    // Not --bare: it skips the keychain, where the Claude plan login lives on a Mac.
    expect(args).not.toContain("--bare");
  });
});

describe("planEnv", () => {
  it("drops the variables that would bill an API key in place of the plan", () => {
    const env = planEnv({
      PATH: "/bin",
      ANTHROPIC_API_KEY: "sk-ant-x",
      ANTHROPIC_AUTH_TOKEN: "t",
      ANTHROPIC_BASE_URL: "http://x",
    });
    expect(env).toEqual({ PATH: "/bin" });
  });
});

describe("parseResult", () => {
  it("returns the structured output, the model and the usage", () => {
    expect(parseResult(JSON.stringify(SUCCESS), "fallback")).toEqual({
      answer: { colour: "Red" },
      model: "claude-haiku-5-5",
      usage: SUCCESS.usage,
    });
  });

  it("throws on an error result, with the HTTP status", () => {
    const limit = {
      ...SUCCESS,
      is_error: true,
      subtype: "error_during_execution",
      api_error_status: 429,
      result: "Usage limit reached",
    };
    expect(() => parseResult(JSON.stringify(limit), "m")).toThrow(/HTTP 429.*Usage limit/);
  });

  it("throws when the output is not JSON or has no structured answer", () => {
    expect(() => parseResult("Please run /login", "m")).toThrow(ClaudeCodeError);
    const { structured_output: _, ...plain } = SUCCESS;
    expect(() => parseResult(JSON.stringify(plain), "m")).toThrow(/structured/);
  });
});

describe("createClaudeCodeAsk with a stand-in claude", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "strata-fake-claude-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  /** A `claude` that records its argv, stdin, cwd and env, then prints `output`. */
  async function fakeClaude(output: string, exitCode = 0): Promise<string> {
    const path = join(dir, "claude");
    const record = join(dir, "record.json");
    await writeFile(
      path,
      `#!/usr/bin/env node
let input = "";
process.stdin.on("data", (c) => (input += c));
process.stdin.on("end", () => {
  require("node:fs").writeFileSync(${JSON.stringify(record)}, JSON.stringify({
    argv: process.argv.slice(2), input, cwd: process.cwd(), key: process.env.ANTHROPIC_API_KEY ?? null,
  }));
  process.stdout.write(${JSON.stringify(output)});
  process.exit(${exitCode});
});
`,
    );
    await chmod(path, 0o755);
    return path;
  }

  it("sends the prompt on stdin from an empty temp folder, without the API key", async () => {
    const path = await fakeClaude(JSON.stringify(SUCCESS));
    process.env.ANTHROPIC_API_KEY = "sk-ant-should-not-pass";
    try {
      const answer = await createClaudeCodeAsk({ path })(QUESTION);
      expect(answer.answer).toEqual({ colour: "Red" });
    } finally {
      delete process.env.ANTHROPIC_API_KEY;
    }
    const seen = JSON.parse(await readFile(join(dir, "record.json"), "utf8"));
    expect(seen.input).toBe(QUESTION.prompt);
    expect(seen.key).toBeNull();
    expect(seen.cwd).toContain("strata-claude-");
    expect(seen.cwd).not.toBe(process.cwd());
  });

  it("reports a missing claude command", async () => {
    await expect(createClaudeCodeAsk({ path: join(dir, "nope") })(QUESTION)).rejects.toThrow(
      /cannot find .*nope/,
    );
  });

  it("reports a claude that exits with no result", async () => {
    const path = await fakeClaude("", 1);
    await expect(createClaudeCodeAsk({ path })(QUESTION)).rejects.toThrow(/code 1/);
  });
});
