/**
 * The Claude backend this server uses: the API key, or the person's own Claude
 * plan through the local Claude Code. Settings changes it while the server
 * runs; the choice is kept in `<dataDir>/settings/claude.json`. Production
 * always uses the API key.
 */
import {
  type ClaudeBackend,
  type ClaudeCodeStatus,
  loadClaudeBackend,
  readClaudeCodeStatus,
  saveClaudeBackend,
} from "@strata/engine";
import type { ServerConfig } from "./config.js";

export interface ClaudeChoice {
  get(): ClaudeBackend;
  set(backend: ClaudeBackend): Promise<void>;
  /** Whether this server may use a Claude plan at all: never in production. */
  readonly planAllowed: boolean;
  status(): Promise<ClaudeCodeStatus>;
}

export function claudeChoice(
  config: ServerConfig,
  /** Tests pass a fake. */
  readStatus: () => Promise<ClaudeCodeStatus> = () =>
    readClaudeCodeStatus(config.claudeCodePath ? { path: config.claudeCodePath } : {}),
): ClaudeChoice {
  const planAllowed = config.claudePlanAllowed;
  let backend: ClaudeBackend = planAllowed
    ? (loadClaudeBackend(config.dataDir) ?? config.claudeBackend)
    : "api";
  return {
    get: () => backend,
    async set(next) {
      if (next === "subscription" && !planAllowed) {
        throw new Error("A Claude plan is for a local Strata only.");
      }
      await saveClaudeBackend(config.dataDir, next);
      backend = next;
    },
    planAllowed,
    status: () =>
      planAllowed
        ? readStatus()
        : Promise.resolve({ installed: false, signedIn: false, plan: false }),
  };
}
