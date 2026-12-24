import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { parseAuthStatus } from "./claude-code.js";
import { claudeSettingsPath, loadClaudeSettings, saveClaudeSettings } from "./claude-settings.js";
import { SettingsError } from "./settings.js";

let dataDir: string;
beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "strata-claude-settings-"));
});
afterEach(async () => {
  await rm(dataDir, { recursive: true, force: true });
});

it("has no choice until one is saved, then keeps each apart", async () => {
  expect(loadClaudeSettings(dataDir)).toEqual({ backend: null, reviewModel: null });
  await saveClaudeSettings(dataDir, { backend: null, reviewModel: "claude-opus-5-6" });
  expect(JSON.parse(await readFile(claudeSettingsPath(dataDir), "utf8"))).toEqual({
    reviewModel: "claude-opus-5-6",
  });
  expect(loadClaudeSettings(dataDir)).toEqual({ backend: null, reviewModel: "claude-opus-5-6" });
  await saveClaudeSettings(dataDir, { backend: "subscription", reviewModel: null });
  expect(loadClaudeSettings(dataDir)).toEqual({ backend: "subscription", reviewModel: null });
});

it.each(['{ "backend": "plan" }', '{ "reviewModel": "gpt" }'])("refuses %s", async (text) => {
  const path = claudeSettingsPath(dataDir);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text);
  expect(() => loadClaudeSettings(dataDir)).toThrow(SettingsError);
});

it("reads whether Claude Code is signed in, and to which account", () => {
  const status = (json: object) => parseAuthStatus(JSON.stringify(json));
  expect(status({ loggedIn: false, authMethod: "none" })).toMatchObject({
    installed: true,
    signedIn: false,
    plan: false,
    planType: null,
    email: null,
  });
  expect(
    status({
      loggedIn: true,
      authMethod: "claude.ai",
      subscriptionType: "team",
      email: "dev@example.com",
    }),
  ).toMatchObject({ signedIn: true, plan: true, planType: "team", email: "dev@example.com" });
  expect(status({ loggedIn: true, authMethod: "api_key" })).toMatchObject({
    signedIn: true,
    plan: false,
    planType: null,
  });
  expect(parseAuthStatus("not json").signedIn).toBe(false);
});
