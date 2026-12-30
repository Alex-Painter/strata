import type { Engine } from "@strata/engine";
import type { AssignedSearch } from "./assigned.js";
import type { GitHubOAuth } from "./auth/github.js";
import type { Billing } from "./billing.js";
import type { ClaudeChoice } from "./claude-backend.js";
import type { ServerConfig } from "./config.js";
import type { Db } from "./db/client.js";
import type { Jobs } from "./jobs.js";
import type { LiveHub } from "./live.js";
import type { PrStatusRefresher } from "./pr-status.js";
import type { ReviewProcess } from "./review-process.js";
import type { ReviewQueue } from "./review-queue.js";
import type { RunQueue } from "./runs.js";
import type { StackCache } from "./stack-cache.js";

export interface SessionUser {
  id: string;
  login: string;
  name: string | null;
  avatarUrl: string | null;
}

export interface AppEnv {
  Variables: { user: SessionUser };
}

export interface AppDeps {
  config: ServerConfig;
  db: Db;
  /** Null when GitHub OAuth isn't configured (dev bypass only). */
  oauth: GitHubOAuth | null;
  /** The engine that reads GitHub as this user. */
  engineFor: (userId: string) => Engine;
  runs: RunQueue;
  /** Review runs; tests pass their own to wait for one. */
  reviews?: ReviewQueue;
  /** The skills and rules review runs use; tests without one get one on the data folder. */
  reviewProcess?: ReviewProcess;
  /** Finds the Changes GitHub lists for the user. */
  assigned: AssignedSearch;
  /** For slow requests (the first read of a repo); tests pass a short wait. */
  jobs?: Jobs;
  /** The last stack list per repo; tests pass one with their own clock. */
  stackCache?: StackCache;
  /** The open event streams, for live updates; tests without one get their own. */
  live?: LiveHub;
  /** Reads the PRs' GitHub status again; tests pass one with their own clock. */
  prStatus?: PrStatusRefresher;
  /** The Claude backend chosen in Settings; tests without one get the config's. */
  claude?: ClaudeChoice;
  /** The real spend from Anthropic's Admin API; tests pass their own. */
  billing?: Billing;
}
