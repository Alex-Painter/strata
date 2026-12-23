/**
 * Which backend Strata's Claude calls use on this machine, chosen in Settings:
 * `<dataDir>/settings/claude.json`, such as `{ "backend": "subscription" }`.
 * With no file, the server's STRATA_CLAUDE_BACKEND decides.
 */
import { readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { SettingsError } from "./settings.js";

export type ClaudeBackend = "api" | "subscription";

export function claudeSettingsPath(dataDir: string): string {
  return join(dataDir, "settings", "claude.json");
}

/** Null when nobody chose a backend in Settings. Read once at start, so it is sync. */
export function loadClaudeBackend(dataDir: string): ClaudeBackend | null {
  const path = claudeSettingsPath(dataDir);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new SettingsError(`${path} is not valid JSON: ${(error as Error).message}`);
  }
  const backend = (raw as { backend?: unknown } | null)?.backend;
  if (backend !== "api" && backend !== "subscription") {
    throw new SettingsError(`${path}: backend must be "api" or "subscription".`);
  }
  return backend;
}

export async function saveClaudeBackend(dataDir: string, backend: ClaudeBackend): Promise<void> {
  const path = claudeSettingsPath(dataDir);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify({ backend }, null, 2)}\n`);
}
