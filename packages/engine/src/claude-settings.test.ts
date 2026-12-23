import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { parseAuthStatus } from "./claude-code.js";
import { claudeSettingsPath, loadClaudeBackend, saveClaudeBackend } from "./claude-settings.js";
import { SettingsError } from "./settings.js";

let dataDir: string;
beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "strata-claude-settings-"));
});
afterEach(async () => {
  await rm(dataDir, { recursive: true, force: true });
});

it("has no backend until one is saved, then keeps it", async () => {
  expect(loadClaudeBackend(dataDir)).toBeNull();
  await saveClaudeBackend(dataDir, "subscription");
  expect(loadClaudeBackend(dataDir)).toBe("subscription");
  expect(JSON.parse(await readFile(claudeSettingsPath(dataDir), "utf8"))).toEqual({
    backend: "subscription",
  });
  await saveClaudeBackend(dataDir, "api");
  expect(loadClaudeBackend(dataDir)).toBe("api");
});

it("refuses a file with an unknown backend", async () => {
  const path = claudeSettingsPath(dataDir);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, '{ "backend": "plan" }');
  expect(() => loadClaudeBackend(dataDir)).toThrow(SettingsError);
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
