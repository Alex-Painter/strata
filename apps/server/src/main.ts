import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { createApp } from "./app.js";
import { AssignedSearch, searchedUsers } from "./assigned.js";
import { createGitHubOAuth } from "./auth/github.js";
import { backfillPathPrs, backfillTitles } from "./change-store.js";
import { claudeChoice } from "./claude-backend.js";
import { ConfigError, loadConfig } from "./config.js";
import { openDatabase } from "./db/client.js";
import { engineFactory } from "./engines.js";
import { LiveHub, LiveWatcher } from "./live.js";
import { PrStatusRefresher } from "./pr-status.js";
import { ReviewProcess } from "./review-process.js";
import { ReviewQueue } from "./review-queue.js";
import { RunQueue } from "./runs.js";

// Both src/main.ts (tsx) and dist/main.js (bundle) sit one level below
// apps/server, so these resolve the same way in dev and production.
/** How often to search for PRs assigned to each user, while the server runs. */
const SEARCH_EVERY_MS = 10 * 60_000;

const fromHere = (relative: string) => fileURLToPath(new URL(relative, import.meta.url));

let config: ReturnType<typeof loadConfig>;
try {
  config = loadConfig(process.env, { webDist: fromHere("../../web/dist") });
} catch (error) {
  if (error instanceof ConfigError) {
    console.error(`[strata] ${error.message}`);
    process.exit(1);
  }
  throw error;
}
for (const warning of config.warnings) console.warn(`[strata] Warning: ${warning}`);

const { db, close } = openDatabase(
  path.join(config.dataDir, "strata.sqlite"),
  fromHere("../drizzle"),
);
backfillPathPrs(db);
backfillTitles(db);
const claude = claudeChoice(config);
const engineFor = engineFactory(config, db, {}, claude);
const runs = new RunQueue(db, engineFor);
const reviewProcess = new ReviewProcess(config.dataDir);
const reviews = new ReviewQueue(db, engineFor, undefined, reviewProcess);
const assigned = new AssignedSearch(db, engineFor, runs, config.assignedRepos);
// Live updates: while a tab is open, its Changes' GitHub status is read again
// every 20 s and the tab is told when something changed.
const live = new LiveHub();
const prStatus = new PrStatusRefresher(db, engineFor, {
  onError: (error) => console.warn(`[strata] Reading PR status failed: ${error}`),
  // Pages answer at once with the saved status; a newer one reaches the open
  // tab as a live update a moment later, so no click waits for GitHub.
  waitMs: 0,
  onChanged: (userId, ids) => live.emit(userId, { type: "changes", ids }),
});
new LiveWatcher(db, live, prStatus, assigned).start();
const app = createApp({
  config,
  db,
  oauth: createGitHubOAuth(config),
  engineFor,
  runs,
  reviews,
  reviewProcess,
  assigned,
  claude,
  live,
  prStatus,
});
if (config.assignedRepos.length > 0) {
  assigned.every(() => searchedUsers(db, Boolean(config.devBypass)), SEARCH_EVERY_MS);
}

const server = serve({ fetch: app.fetch, port: config.port }, (info) => {
  const signIn = config.devBypass ? `dev bypass as ${config.devBypass.login}` : "GitHub";
  const web =
    config.webDist && existsSync(config.webDist) ? config.webDist : "not built (API only)";
  console.log(
    `[strata] Listening on :${info.port} | public URL ${config.publicUrl.origin} | data ${config.dataDir} | ` +
      `sign-in ${signIn} | assigned PRs from ${config.assignedRepos.join(", ") || "nowhere"} | LLM ${claude.get() === "subscription" ? "Claude plan" : config.anthropicApiKey ? "API key" : "off"} | web ${web}`,
  );
});

function shutdown(signal: string) {
  console.log(`[strata] ${signal} received, shutting down.`);
  server.close(() => {
    close();
    process.exit(0);
  });
  // Don't hang a deploy on a stuck connection.
  setTimeout(() => process.exit(0), 10_000).unref();
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
