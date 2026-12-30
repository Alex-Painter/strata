/**
 * The JSON API. Types come from @strata/core's model/api.ts and model/chat.ts
 * so the web app and the server can't drift apart.
 *
 * /api/me, the assignment search, the stack list, the Changes routes
 * (routes/changes.ts), chat (routes/chat.ts) and usage (routes/usage.ts) are live.
 * The rest are declared with their final paths and answer 501, so the web app
 * can be wired against them and later slices fill them in.
 */
import type {
  AssignedStatus,
  AuthoredResponse,
  ClaudeSettingsResponse,
  MeResponse,
  OpenCommentsResponse,
  RepoSettingsResponse,
} from "@strata/core/model";
import {
  DEFAULT_MODELS,
  GitHubError,
  loadRepoSettings,
  REVIEW_MODELS,
  SettingsError,
  saveSendCodeToAnthropic,
} from "@strata/engine";
import type { Context } from "hono";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { streamSSE } from "hono/streaming";
import { requireUser } from "../auth/routes.js";
import { LiveHub } from "../live.js";
import type { AppDeps, AppEnv } from "../types.js";
import { changeRoutes } from "./changes.js";
import { chatRoutes } from "./chat.js";
import { reviewProcessRoutes } from "./review-process.js";
import { usageRoutes } from "./usage.js";

/** A comment line this often keeps proxies from closing a quiet stream. */
const PING_MS = 25_000;

export function apiRoutes(given: AppDeps) {
  const deps: AppDeps = { ...given, live: given.live ?? new LiveHub() };
  const live = deps.live as LiveHub;
  const app = new Hono<AppEnv>();
  app.use("*", requireUser(deps));

  // Live updates: an open tab listens here, and the server's watcher reads its
  // Changes' GitHub status again while it does (live.ts).
  app.get("/events", (c) => {
    const userId = c.get("user").id;
    return streamSSE(c, async (stream) => {
      const closed = new Promise<void>((resolve) => stream.onAbort(resolve));
      const unsubscribe = live.subscribe(userId, (event) => {
        void stream.writeSSE({ event: event.type, data: JSON.stringify(event) });
      });
      try {
        await stream.writeSSE({ event: "ready", data: "{}" });
        while (!stream.aborted) {
          await Promise.race([stream.sleep(PING_MS), closed]);
          if (stream.aborted) break;
          await stream.write(": ping\n\n");
        }
      } finally {
        unsubscribe();
      }
    });
  });

  app.get("/me", (c) => {
    const user = c.get("user");
    return c.json<MeResponse>({ login: user.login, name: user.name, avatarUrl: user.avatarUrl });
  });

  // The assignment search runs on a timer; this asks for one now.
  app.get("/assigned", (c) => c.json<AssignedStatus>(deps.assigned.status(c.get("user").id)));
  app.post("/assigned/search", (c) => {
    const userId = c.get("user").id;
    void deps.assigned.search(userId);
    return c.json<AssignedStatus>(deps.assigned.status(userId), 202);
  });

  // Your own open PRs in a repo, from one GitHub search. The web app groups
  // them into stacks with the repo's stack list.
  app.get("/repos/:owner/:name/authored", async (c) => {
    const repo = `${c.req.param("owner")}/${c.req.param("name")}`;
    try {
      const found = await deps.engineFor(c.get("user").id).findAuthored(repo);
      return c.json<AuthoredResponse>({ repo, viewer: found.viewer, prs: found.prs });
    } catch (error) {
      if (error instanceof GitHubError) return c.json({ error: error.message }, 502);
      throw error;
    }
  });

  // Open review threads that people started on some of your PRs, each with a
  // level. Only the page that shows them asks, for PRs with open threads.
  app.get("/repos/:owner/:name/open-comments", async (c) => {
    const repo = `${c.req.param("owner")}/${c.req.param("name")}`;
    const numbers = (c.req.query("prs") ?? "")
      .split(",")
      .map(Number)
      .filter((n) => Number.isInteger(n) && n > 0);
    if (numbers.length === 0 || numbers.length > 25) {
      return c.json({ error: "Give between 1 and 25 PR numbers in prs." }, 400);
    }
    try {
      const found = await deps.engineFor(c.get("user").id).readOpenComments(repo, numbers);
      return c.json<OpenCommentsResponse>({ repo, ...found });
    } catch (error) {
      if (error instanceof GitHubError) return c.json({ error: error.message }, 502);
      throw error;
    }
  });

  // The Claude backend for this server: the API key, or your own Claude plan.
  const claude = () => deps.claude ?? null;
  const backend = () => claude()?.get() ?? deps.config.claudeBackend;
  const claudeBody = async (): Promise<ClaudeSettingsResponse> => {
    const choice = claude();
    const planAllowed = choice?.planAllowed ?? false;
    return {
      backend: backend(),
      planAllowed,
      apiKey: Boolean(deps.config.anthropicApiKey),
      claudeCode: choice && planAllowed ? await choice.status() : null,
      reviewModel: choice?.reviewModel() ?? DEFAULT_MODELS["review-bugs"],
      reviewModels: [...REVIEW_MODELS],
    };
  };
  app.get("/claude", async (c) => c.json<ClaudeSettingsResponse>(await claudeBody()));
  app.post("/claude", async (c) => {
    const body = (await c.req.json().catch(() => null)) as {
      backend?: unknown;
      reviewModel?: unknown;
    } | null;
    if (body?.reviewModel !== undefined) {
      const model = REVIEW_MODELS.find((m) => m === body.reviewModel);
      if (!model) {
        return c.json({ error: `reviewModel must be one of ${REVIEW_MODELS.join(", ")}.` }, 400);
      }
      await claude()?.setReviewModel(model);
      return c.json<ClaudeSettingsResponse>(await claudeBody());
    }
    if (body?.backend !== "api" && body?.backend !== "subscription") {
      return c.json({ error: 'Send { backend: "api" or "subscription" }.' }, 400);
    }
    const choice = claude();
    if (body.backend === "subscription" && !choice?.planAllowed) {
      return c.json({ error: "A Claude plan works only in a local Strata." }, 403);
    }
    if (choice) await choice.set(body.backend);
    return c.json<ClaudeSettingsResponse>(await claudeBody());
  });

  // Per-repo settings live in <dataDir>/settings/<owner>/<name>.json.
  app.get("/repos/:owner/:name/settings", async (c) => {
    const repo = `${c.req.param("owner")}/${c.req.param("name")}`;
    const settings = await loadRepoSettings(deps.config.dataDir, repo).catch(badFile);
    return c.json<RepoSettingsResponse>(settingsBody(repo, settings.sendCodeToAnthropic));
  });
  app.post("/repos/:owner/:name/settings", async (c) => {
    const repo = `${c.req.param("owner")}/${c.req.param("name")}`;
    const body = (await c.req.json().catch(() => null)) as { sendCodeToAnthropic?: unknown } | null;
    if (typeof body?.sendCodeToAnthropic !== "boolean") {
      return c.json({ error: "Send { sendCodeToAnthropic: true or false }." }, 400);
    }
    const settings = await saveSendCodeToAnthropic(
      deps.config.dataDir,
      repo,
      body.sendCodeToAnthropic,
    ).catch(badFile);
    return c.json<RepoSettingsResponse>(settingsBody(repo, settings.sendCodeToAnthropic));
  });
  // A settings file a person broke by hand: say what is wrong with it.
  const badFile = (error: unknown): never => {
    if (error instanceof SettingsError) {
      throw new HTTPException(422, {
        res: Response.json({ error: error.message }, { status: 422 }),
      });
    }
    throw error;
  };
  const settingsBody = (repo: string, send: boolean): RepoSettingsResponse => ({
    repo,
    sendCodeToAnthropic: send,
    claudeAvailable: Boolean(deps.config.anthropicApiKey) || backend() === "subscription",
  });

  app.route("/", changeRoutes(deps));
  app.route("/", chatRoutes(deps));
  app.route("/", usageRoutes(deps));
  app.route("/", reviewProcessRoutes(deps));

  const notYet = (c: Context) =>
    c.json({ error: "Not available at this time (milestone 1)." }, 501);
  // Context sources: spec, ticket, design, notes.
  app.post("/changes/:id/sources", notYet);
  app.delete("/changes/:id/sources/:sourceId", notYet);
  // Whole files at the Change's base or head, for the workspace's file panes.
  app.get("/changes/:id/files", notYet);

  // A mounted sub-app's notFound never fires, so without this route the
  // parent's app-shell fallback would answer unknown API paths with HTML.
  app.all("*", (c) => c.json({ error: "Not found." }, 404));
  return app;
}
