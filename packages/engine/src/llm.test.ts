import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { describe, expect, it } from "vitest";
import { DEFAULT_MODELS } from "./api.js";
import type { ClaudeCodeAsk } from "./claude-code.js";
import { cachedAsk, type LlmSettings, modelsOf, type UsageEntry, usageEntry } from "./llm.js";

describe("the model for each task", () => {
  it("uses Haiku for the small jobs and Sonnet for the summary and chat by default", () => {
    expect(modelsOf({})).toEqual({
      layers: "claude-haiku-5-5",
      "pr-summary": "claude-haiku-5-5",
      "whole-summary": "claude-sonnet-5-5",
      "change-why": "claude-haiku-5-5",
      chat: "claude-sonnet-5-5",
      "chat-read-check": "claude-sonnet-5-5",
      "comment-level": "claude-haiku-5-5",
      "review-bugs": "claude-sonnet-5-6",
      "review-quality": "claude-sonnet-5-6",
      "review-merge": "claude-sonnet-5-6",
      "review-again": "claude-sonnet-5-6",
    });
    expect(modelsOf({})).toEqual(DEFAULT_MODELS);
  });

  it("puts every task on one model, and lets one task have its own", () => {
    expect(modelsOf({ model: "claude-opus-5-5", models: { chat: "claude-haiku-5-5" } })).toEqual({
      layers: "claude-opus-5-5",
      "pr-summary": "claude-opus-5-5",
      "whole-summary": "claude-opus-5-5",
      "change-why": "claude-opus-5-5",
      chat: "claude-haiku-5-5",
      "chat-read-check": "claude-opus-5-5",
      "comment-level": "claude-opus-5-5",
      "review-bugs": "claude-opus-5-5",
      "review-quality": "claude-opus-5-5",
      "review-merge": "claude-opus-5-5",
      "review-again": "claude-opus-5-5",
    });
  });
});

describe("usageEntry", () => {
  it("prices cache reads at a tenth and cache writes at 1.25 times the input price", () => {
    const entry = usageEntry("chat", "claude-opus-5-5", {
      input_tokens: 1_000_000,
      output_tokens: 100_000,
      cache_read_input_tokens: 1_000_000,
      cache_creation_input_tokens: 1_000_000,
    });
    expect(entry.costUsd).toBeCloseTo(4 + 2 + 0.4 + 5);
    expect(usageEntry("chat", "claude-unknown", { input_tokens: 5 }).costUsd).toBeNull();
    expect(usageEntry("chat", "claude-opus-5-5", null).costUsd).toBe(0);
  });
});

describe("cachedAsk on the Claude plan", () => {
  const question = {
    task: "pr-summary" as const,
    version: 1,
    system: "s",
    prompt: "p",
    schema: { type: "object" },
    effort: "low" as const,
    maxTokens: 100,
  };
  const apiAnswer = {
    model: "claude-haiku-5-5",
    stop_reason: "end_turn",
    content: [{ type: "text", text: '{"from":"api"}' }],
    usage: { input_tokens: 10, output_tokens: 5 },
  };

  async function settings(claudeCode: ClaudeCodeAsk | null, withClient: boolean) {
    const usage: UsageEntry[] = [];
    const apiCalls: unknown[] = [];
    const client = withClient
      ? ({
          messages: {
            create: async (body: unknown) => {
              apiCalls.push(body);
              return apiAnswer;
            },
          },
        } as unknown as Anthropic)
      : null;
    const llm: LlmSettings = {
      client,
      claudeCode,
      models: modelsOf({}),
      recordUsage: (entry) => usage.push(entry),
      log: () => {},
    };
    const dir = await mkdtemp(join(tmpdir(), "strata-ask-"));
    return { ask: cachedAsk(llm, dir), usage, apiCalls };
  }

  it("asks Claude Code, logs the tokens at no cost, and caches the answer", async () => {
    let calls = 0;
    const plan: ClaudeCodeAsk = async (q) => {
      calls += 1;
      expect(q.model).toBe("claude-haiku-5-5");
      return {
        answer: { from: "plan" },
        model: q.model,
        usage: { input_tokens: 7, output_tokens: 3 },
      };
    };
    const { ask, usage, apiCalls } = await settings(plan, true);
    expect(await ask(question)).toEqual({ from: "plan" });
    expect(await ask(question)).toEqual({ from: "plan" });
    expect(calls).toBe(1);
    expect(apiCalls).toHaveLength(0);
    expect(usage[0]).toMatchObject({ backend: "subscription", costUsd: 0, inputTokens: 7 });
    expect(usage[1]).toMatchObject({ cached: true });
  });

  it("falls back to the API key when Claude Code fails", async () => {
    const plan: ClaudeCodeAsk = async () => {
      throw new Error("Usage limit reached");
    };
    const { ask, usage, apiCalls } = await settings(plan, true);
    expect(await ask(question)).toEqual({ from: "api" });
    expect(apiCalls).toHaveLength(1);
    expect(usage[0]?.backend).toBeUndefined();
  });

  it("throws the Claude Code error when there is no API key", async () => {
    const plan: ClaudeCodeAsk = async () => {
      throw new Error("Usage limit reached");
    };
    const { ask } = await settings(plan, false);
    await expect(ask(question)).rejects.toThrow("Usage limit reached");
  });
});
