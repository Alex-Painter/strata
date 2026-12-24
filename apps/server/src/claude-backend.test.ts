import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ClaudeSettingsResponse } from "@strata/core/model";
import { type Engine, loadClaudeSettings } from "@strata/engine";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "./app.js";
import { AssignedSearch } from "./assigned.js";
import { claudeChoice } from "./claude-backend.js";
import { loadConfig } from "./config.js";
import { openDatabase } from "./db/client.js";
import { engineFactory } from "./engines.js";
import { RunQueue } from "./runs.js";

const migrations = fileURLToPath(new URL("../drizzle", import.meta.url));
const SIGNED_IN = {
  installed: true,
  signedIn: true,
  plan: true,
  planType: "team",
  email: "dev@example.com",
  configDir: null,
};

let dataDir: string;
const closers: Array<() => void> = [];
beforeEach(async () => {
  dataDir = await mkdtemp(path.join(os.tmpdir(), "strata-claude-"));
});
afterEach(async () => {
  for (const close of closers.splice(0)) close();
  await rm(dataDir, { recursive: true, force: true });
});

function setup(env: Record<string, string> = {}) {
  const config = loadConfig({
    NODE_ENV: "test",
    DEV_AUTH_BYPASS: "1",
    DATA_DIR: dataDir,
    ANTHROPIC_API_KEY: "sk-test",
    ...env,
  });
  const { db, close } = openDatabase(":memory:", migrations);
  closers.push(close);
  const claude = claudeChoice(config, async () => SIGNED_IN);
  const engineFor = () => ({}) as Engine;
  const runs = new RunQueue(db, engineFor);
  const app = createApp({
    config,
    db,
    oauth: null,
    engineFor,
    runs,
    assigned: new AssignedSearch(db, engineFor, runs, []),
    claude,
  });
  const post = (backend: string) =>
    app.request("/api/claude", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ backend }),
    });
  return { app, claude, config, db, post };
}

describe("/api/claude", () => {
  it("starts on the config's backend and switches to the plan when you choose it", async () => {
    const { app, post } = setup();
    const first = (await (await app.request("/api/claude")).json()) as ClaudeSettingsResponse;
    expect(first).toEqual({
      backend: "api",
      planAllowed: true,
      apiKey: true,
      claudeCode: SIGNED_IN,
      reviewModel: "claude-sonnet-5-6",
      reviewModels: ["claude-sonnet-5-6", "claude-opus-5-6"],
    });
    const response = await post("subscription");
    expect(response.status).toBe(200);
    expect(((await response.json()) as ClaudeSettingsResponse).backend).toBe("subscription");
    expect(loadClaudeSettings(dataDir).backend).toBe("subscription");
    // A restart keeps the choice.
    expect(setup().claude.get()).toBe("subscription");
  });

  it("switches the review model, keeps the backend, and uses it from the next call", async () => {
    const { app, post, claude, config, db } = setup();
    await post("subscription");
    const engineFor = engineFactory(config, db, { log: () => {} }, claude);
    const before = engineFor("dev");
    const send = (reviewModel: string) =>
      app.request("/api/claude", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ reviewModel }),
      });
    const body = (await (await send("claude-opus-5-6")).json()) as ClaudeSettingsResponse;
    expect(body).toMatchObject({ backend: "subscription", reviewModel: "claude-opus-5-6" });
    expect(engineFor("dev")).not.toBe(before);
    expect(setup().claude.reviewModel()).toBe("claude-opus-5-6");
    expect((await send("gpt")).status).toBe(400);
  });

  it("refuses an unknown backend", async () => {
    expect((await setup().post("plan")).status).toBe(400);
  });
});

it("never uses a plan in production, whatever the settings file says", async () => {
  const config = loadConfig({
    NODE_ENV: "production",
    PUBLIC_URL: "https://strata.example.com",
    SESSION_SECRET: "x".repeat(32),
    GITHUB_CLIENT_ID: "id",
    GITHUB_CLIENT_SECRET: "secret",
    ALLOWED_GITHUB_LOGINS: "someone",
    DATA_DIR: dataDir,
  });
  await claudeChoice({ ...config, claudePlanAllowed: true }).set("subscription");
  const claude = claudeChoice(config, async () => SIGNED_IN);
  expect(claude.planAllowed).toBe(false);
  expect(claude.get()).toBe("api");
  await expect(claude.set("subscription")).rejects.toThrow("local Strata only");
  expect((await claude.status()).installed).toBe(false);
});

it("gives each backend its own engine, so a switch applies to the next call", () => {
  const { config, db, claude } = setup();
  const engineFor = engineFactory(config, db, { log: () => {} }, claude);
  const before = engineFor("dev");
  expect(engineFor("dev")).toBe(before);
  return claude.set("subscription").then(() => {
    expect(engineFor("dev")).not.toBe(before);
  });
});
