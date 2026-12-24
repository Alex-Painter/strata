/**
 * Which backend Strata's Claude calls use on this machine, chosen in Settings:
 * `<dataDir>/settings/claude.json`, such as `{ "backend": "subscription" }`.
 * With no file, the server's STRATA_CLAUDE_BACKEND decides. `reviewModel` in
 * the same file is the model for review runs.
 */
import { readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { REVIEW_MODELS, type ReviewModel } from "./api.js";
import { SettingsError } from "./settings.js";

export type ClaudeBackend = "api" | "subscription";

export interface ClaudeSettings {
  /** Null when nobody chose one in Settings. */
  backend: ClaudeBackend | null;
  reviewModel: ReviewModel | null;
}

export function claudeSettingsPath(dataDir: string): string {
  return join(dataDir, "settings", "claude.json");
}

/** Read once at start, so it is sync. */
export function loadClaudeSettings(dataDir: string): ClaudeSettings {
  const path = claudeSettingsPath(dataDir);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { backend: null, reviewModel: null };
    }
    throw error;
  }
  let raw: { backend?: unknown; reviewModel?: unknown } | null;
  try {
    raw = JSON.parse(text) as typeof raw;
  } catch (error) {
    throw new SettingsError(`${path} is not valid JSON: ${(error as Error).message}`);
  }
  const backend = raw?.backend ?? null;
  if (backend !== null && backend !== "api" && backend !== "subscription") {
    throw new SettingsError(`${path}: backend must be "api" or "subscription".`);
  }
  const reviewModel = REVIEW_MODELS.find((model) => model === raw?.reviewModel) ?? null;
  if (raw?.reviewModel !== undefined && reviewModel === null) {
    throw new SettingsError(`${path}: reviewModel must be one of ${REVIEW_MODELS.join(", ")}.`);
  }
  return { backend, reviewModel };
}

export async function saveClaudeSettings(dataDir: string, settings: ClaudeSettings): Promise<void> {
  const path = claudeSettingsPath(dataDir);
  await mkdir(dirname(path), { recursive: true });
  // What nobody chose stays out of the file, so the server's defaults still decide it.
  const chosen = Object.fromEntries(Object.entries(settings).filter(([, value]) => value !== null));
  await writeFile(path, `${JSON.stringify(chosen, null, 2)}\n`);
}
