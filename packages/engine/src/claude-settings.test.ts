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

it("reads only whether Claude Code is signed in, and how", () => {
  expect(parseAuthStatus('{"loggedIn":false,"authMethod":"none"}')).toEqual({
    installed: true,
    signedIn: false,
    plan: false,
  });
  expect(parseAuthStatus('{"loggedIn":true,"authMethod":"claude.ai","email":"a@b.c"}')).toEqual({
    installed: true,
    signedIn: true,
    plan: true,
  });
  expect(parseAuthStatus('{"loggedIn":true,"authMethod":"api_key"}')).toEqual({
    installed: true,
    signedIn: true,
    plan: false,
  });
  expect(parseAuthStatus("not json").signedIn).toBe(false);
});
