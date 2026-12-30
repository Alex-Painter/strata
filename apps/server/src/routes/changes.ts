/**
 * Changes, their runs, and the stack list for a repo.
 *
 * Creating a Change resolves the stack first, because a Change is one path
 * through it (bottom PR to tip PR): asking for any PR on a path you already
 * have returns that Change, and a fork's other path is a separate Change.
 */

import { byRecentActivity, REPORT_SCHEMA_VERSION, StackError, summarizeStack } from "@strata/core";
import {
  type ChangeDetail,
  ChangeInputError,
  type ChangeReport,
  type ChangeSummary,
  type FileResponse,
  type PendingResponse,
  parseChangeInput,
  type StacksResponse,
} from "@strata/core/model";
import { GitHubError, NotImplementedError, StackInputError } from "@strata/engine";
import { and, desc, eq } from "drizzle-orm";
import type { Context } from "hono";
import { Hono } from "hono";
import { z } from "zod";
import { queueRun, saveChange, summarize } from "../change-store.js";
import { type ChangeRow, changes, reports } from "../db/schema.js";
import { Jobs } from "../jobs.js";
import { PrStatusRefresher } from "../pr-status.js";
import { latestRun, runInfo } from "../runs.js";
import { StackCache } from "../stack-cache.js";
import type { AppDeps, AppEnv } from "../types.js";
import { approvalRoutes } from "./approvals.js";
import { mergeRoutes } from "./merges.js";
import { reviewRunRoutes } from "./review-runs.js";
import { reviewRoutes } from "./reviews.js";

const CreateChange = z.object({
  input: z.string().min(1).max(500),
  leaf: z.number().int().positive().optional(),
  sources: z.array(z.unknown()).optional(),
});

/** Files bigger than this are not sent to the browser. */
const MAX_FILE_CHARS = 2_000_000;

/** The revisions a report's diffs start or end at. */
export function reportRevisions(report: ChangeReport): Set<string> {
  const revisions = new Set<string>();
  if (report.change.revisions) {
    revisions.add(report.change.revisions.base);
    revisions.add(report.change.revisions.head);
  }
  for (const part of report.parts) {
    if (part.from) revisions.add(part.from);
    if (part.to) revisions.add(part.to);
  }
  return revisions;
}

export function changeRoutes(deps: AppDeps) {
  const { db } = deps;
  const jobs = deps.jobs ?? new Jobs();
  const stackCache =
    deps.stackCache ??
    new StackCache(deps.config.dataDir, jobs, {
      onError: (error) => console.warn(`[strata] Reading stacks again failed: ${error}`),
    });
  const prStatus =
    deps.prStatus ??
    new PrStatusRefresher(db, deps.engineFor, {
      onError: (error) => console.warn(`[strata] Reading PR status failed: ${error}`),
      onChanged: (userId, ids) => deps.live?.emit(userId, { type: "changes", ids }),
    });
  const app = new Hono<AppEnv>();
  const pending = (c: Context<AppEnv>, progress: string | null) =>
    c.json<PendingResponse>({ pending: true, progress }, 202);

  // The first read of a big repo takes minutes, so it runs as a job the client
  // asks after until it's done; the job carries on if the client goes away.
  // After that the last list answers at once, read again behind it when old.
  // Only stacks with an open PR: a busy repo's are mostly merged, and skipping
  // them makes the read many times quicker.
  app.get("/repos/:owner/:name/stacks", async (c) => {
    const repo = `${c.req.param("owner")}/${c.req.param("name")}`;
    const user = c.get("user");
    const found = await stackCache.get(
      { userId: user.id, repo },
      async (onProgress) =>
        (await deps.engineFor(user.id).discoverStacks(repo, { onProgress, open: true }))
          .map(summarizeStack)
          .sort(byRecentActivity),
      c.req.raw.signal,
    );
    if (!found.done) return pending(c, found.progress);
    return c.json<StacksResponse>({
      repo,
      stacks: found.value.stacks,
      readAt: found.value.readAt,
      refreshing: found.refreshing,
    });
  });

  app.get("/changes", async (c) => {
    const userId = c.get("user").id;
    const read = () =>
      db
        .select()
        .from(changes)
        .where(eq(changes.ownerId, userId))
        .orderBy(desc(changes.updatedAt))
        .all();
    // GitHub's status is not inference: read it again before the list shows it.
    await prStatus.refresh(userId, read(), "repo");
    return c.json<ChangeSummary[]>(read().map((row) => summarize(db, row)));
  });

  app.post("/changes", async (c) => {
    const parsed = CreateChange.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "The body must be { input, leaf? }." }, 400);
    const { input: raw, leaf, sources } = parsed.data;
    if (sources?.length)
      return c.json({ error: "Strata cannot read context sources at this time." }, 501);

    let input = parseChangeInput(raw);
    if (input.kind === "range")
      return c.json({ error: "Strata cannot read commit ranges at this time." }, 501);
    if (leaf !== undefined) {
      if (input.kind !== "stack-of")
        return c.json({ error: "leaf only applies to one PR or branch." }, 400);
      input = { ...input, seed: { ...input.seed, leaf } };
    }

    const user = c.get("user");
    const found = await jobs.run(
      `resolve\0${user.id}\0${JSON.stringify(input)}`,
      (onProgress) => deps.engineFor(user.id).resolveChange(input, { onProgress, cached: true }),
      c.req.raw.signal,
    );
    if (!found.done) return pending(c, found.progress);
    // The client gave up while it waited, maybe to ask for something else, so
    // it neither gets nor runs this Change; the job keeps the result in case it
    // asks again. Nobody reads the answer.
    if (c.req.raw.signal.aborted) return new Response(null, { status: 499 });
    const resolved = found.value;
    const { row, created } = saveChange(db, {
      ownerId: user.id,
      input,
      resolved,
      origin: "added",
      now: new Date(),
    });
    queueRun(db, deps.runs, row, resolved);
    return c.json<ChangeDetail>(detail(row), created ? 201 : 200);
  });

  // Opening a Change whose latest run left out Claude's summaries runs it
  // again with them. Only after a run that finished: a failed one waits for
  // "Run again", so a broken run does not repeat on each poll.
  // `?prefetch=1` is the web app reading ahead of a click: it gets the saved
  // Change and starts nothing, neither a GitHub read nor a run.
  app.get("/changes/:id", async (c) => {
    const found = owned(c);
    if (!found) return c.json({ error: "Not found." }, 404);
    if (c.req.query("prefetch") === "1") return c.json<ChangeDetail>(detail(found));
    await prStatus.refresh(c.get("user").id, [found], "change");
    const row = owned(c) ?? found;
    const shown = detail(row);
    if (shown.report?.analysis.summariesDeferred && shown.run?.status === "done") {
      deps.runs.enqueue(row);
      return c.json<ChangeDetail>(detail(row));
    }
    return c.json<ChangeDetail>(shown);
  });

  app.post("/changes/:id/runs", (c) => {
    const row = owned(c);
    if (!row) return c.json({ error: "Not found." }, 404);
    return c.json(deps.runs.enqueue(row), 202);
  });

  // One file of the Change at a revision its report names: the whole-stack
  // base or head, or the start or end of a PR's own diff. Any other revision
  // is refused, so the route only reads code that the Change shows.
  app.get("/changes/:id/file", async (c) => {
    const row = owned(c);
    if (!row) return c.json({ error: "Not found." }, 404);
    const path = c.req.query("path");
    const revision = c.req.query("rev");
    if (!path || !revision) return c.json({ error: "The query must have path and rev." }, 400);
    const { report } = detail(row);
    if (!report) return c.json({ error: "Strata does not have a report for this Change." }, 404);
    if (!reportRevisions(report).has(revision))
      return c.json({ error: "The report of this Change does not name that revision." }, 400);
    const content = await deps
      .engineFor(c.get("user").id)
      .readFile(report.change.repo, revision, path);
    if (content === null)
      return c.json({ error: `Strata cannot find ${path} at that revision.` }, 404);
    if (content.length > MAX_FILE_CHARS)
      return c.json({ error: `${path} is too large. Strata does not show it.` }, 413);
    return c.json<FileResponse>({ path, revision, content });
  });

  app.route("/", approvalRoutes(deps, stackCache));
  app.route("/", mergeRoutes(deps, stackCache));
  app.route("/", reviewRoutes(deps));
  app.route("/", reviewRunRoutes(deps));

  app.onError((error, c) => {
    if (
      error instanceof ChangeInputError ||
      error instanceof StackError ||
      error instanceof StackInputError
    ) {
      return c.json({ error: error.message }, 400);
    }
    if (error instanceof NotImplementedError) return c.json({ error: error.message }, 501);
    if (error instanceof GitHubError) return c.json({ error: error.message }, 502);
    throw error;
  });

  function owned(c: Context<AppEnv>): ChangeRow | undefined {
    return db
      .select()
      .from(changes)
      .where(
        and(eq(changes.id, c.req.param("id") as string), eq(changes.ownerId, c.get("user").id)),
      )
      .get();
  }

  function detail(row: ChangeRow): ChangeDetail {
    const run = latestRun(db, row.id);
    // Reports from an older schema are left out; the next run replaces them.
    const report = db
      .select()
      .from(reports)
      .where(and(eq(reports.changeId, row.id), eq(reports.schemaVersion, REPORT_SCHEMA_VERSION)))
      .orderBy(desc(reports.createdAt), desc(reports.id))
      .get();
    return {
      change: summarize(db, row),
      run: run ? runInfo(run) : null,
      report: report ? (JSON.parse(report.body) as ChangeReport) : null,
      sources: [],
    };
  }

  return app;
}
