/**
 * Review runs: ask for one, follow it, and choose which findings become
 * comments. A tick only adds a comment to the PR's pending review in Strata;
 * approvals.ts sends it to GitHub when the reviewer presses a review button.
 *
 * GET   /changes/:id/review-runs  the last round with its findings, and the run going now
 * POST  /changes/:id/review-runs  starts a review of the latest report; asks Claude.
 *                                 With new commits, reads them first (no summaries), then reviews.
 * PATCH /findings/:id             { ticked }
 */
import {
  type ChangeReport,
  commentBody,
  type ReviewFinding,
  type ReviewRunsResponse,
  reviewSkip,
  type SkippedPr,
} from "@strata/core/model";
import { loadRepoSettings } from "@strata/engine";
import { and, eq } from "drizzle-orm";
import { Hono } from "hono";
import { type ChangeRow, changes, prComments, reviewFindings, reviewRounds } from "../db/schema.js";
import { latestReport, ownedChange, readPathOf } from "../path-state.js";
import { ReviewProcess } from "../review-process.js";
import { commentFrom, findingOf, latestRound, ReviewQueue, reviewRuns } from "../review-queue.js";
import { latestRun } from "../runs.js";
import type { AppDeps, AppEnv } from "../types.js";

export function reviewRunRoutes(deps: AppDeps) {
  const { db } = deps;
  const reviews =
    deps.reviews ??
    new ReviewQueue(
      db,
      deps.engineFor,
      undefined,
      deps.reviewProcess ?? new ReviewProcess(deps.config.dataDir),
    );
  const app = new Hono<AppEnv>();

  app.get("/changes/:id/review-runs", (c) => {
    const row = ownedChange(db, c);
    if (!row) return c.json({ error: "Not found." }, 404);
    return c.json<ReviewRunsResponse>(reviewRuns(db, row.id));
  });

  app.post("/changes/:id/review-runs", async (c) => {
    const change = ownedChange(db, c);
    if (!change) return c.json({ error: "Not found." }, 404);
    if (!deps.config.anthropicApiKey && deps.claude?.get() !== "subscription") {
      return c.json({ error: "Strata does not have an Anthropic API key." }, 403);
    }
    const settings = await loadRepoSettings(deps.config.dataDir, change.repo).catch(() => null);
    if (!settings?.sendCodeToAnthropic) {
      return c.json(
        {
          error: `Turn on "Send the code in ${change.repo} to Claude" in Settings to run a review.`,
        },
        403,
      );
    }
    if (reviews.running(change.id)) {
      return c.json<ReviewRunsResponse>(reviewRuns(db, change.id), 202);
    }
    const login = c.get("user").login;
    const ready = await prepare(change, login);
    if ("report" in ready) {
      reviews.start(change, ready.report, ready.skip);
      return c.json<ReviewRunsResponse>(reviewRuns(db, change.id), 202);
    }
    if (!ready.moved) return c.json({ error: ready.error }, ready.status);
    // New commits: read them first, without summaries, then review. The
    // review shows as running from now, so the lists can follow it.
    const held = reviews.hold(change, "Reading the new commits");
    const busy = latestRun(db, change.id)?.status;
    if (busy !== "queued" && busy !== "running") {
      deps.runs.enqueue(change, { deferSummaries: true });
    }
    void deps.runs
      .idle()
      .then(async () => {
        const again = await prepare(change, login);
        if ("report" in again) reviews.start(change, again.report, again.skip, held);
        else reviews.fail(held, again.error);
      })
      .catch((error: unknown) =>
        reviews.fail(held, error instanceof Error ? error.message : String(error)),
      );
    return c.json<ReviewRunsResponse>(reviewRuns(db, change.id), 202);
  });

  /**
   * What a review of the Change would read: its latest report, and the PRs
   * it leaves out. `moved` when a PR has commits that the report lacks.
   */
  async function prepare(
    change: ChangeRow,
    login: string,
  ): Promise<
    | { report: ChangeReport; skip: SkippedPr[] }
    | { error: string; status: 404 | 409; moved: boolean }
  > {
    const found = await readPathOf(deps, change, login);
    if ("error" in found) return { ...found, moved: false };
    const { prs } = found.approvals;
    const skip: SkippedPr[] = found.reads.flatMap(({ pr }) => {
      const reason = reviewSkip(pr);
      return reason ? [{ pr: pr.number, reason }] : [];
    });
    if (skip.length === prs.length) {
      return {
        error: "Every PR on this path is approved by you or closed.",
        status: 409,
        moved: false,
      };
    }
    const left = prs.filter((pr) => !skip.some((s) => s.pr === pr.number));
    const moved = left.filter((pr) => pr.state.kind === "head-moved");
    if (moved.length > 0) {
      const list = moved.map((pr) => `#${pr.number}`).join(", ");
      return {
        error: `${list} has new commits that Strata could not read. Try again.`,
        status: 409,
        moved: true,
      };
    }
    return { report: found.report, skip };
  }

  app.patch("/findings/:id", async (c) => {
    const body = (await c.req.json().catch(() => null)) as { ticked?: unknown } | null;
    if (typeof body?.ticked !== "boolean") {
      return c.json({ error: "Send { ticked: true or false }." }, 400);
    }
    const found = db
      .select({ finding: reviewFindings, round: reviewRounds, change: changes })
      .from(reviewFindings)
      .innerJoin(reviewRounds, eq(reviewRounds.id, reviewFindings.roundId))
      .innerJoin(changes, eq(changes.id, reviewRounds.changeId))
      .where(and(eq(reviewFindings.id, c.req.param("id")), eq(changes.ownerId, c.get("user").id)))
      .get();
    if (!found) return c.json({ error: "Not found." }, 404);
    const { finding, round, change } = found;
    const comment = db.select().from(prComments).where(eq(prComments.findingId, finding.id)).get();
    if (comment?.state === "posted") {
      return c.json({ error: "This finding is already on GitHub." }, 409);
    }
    if (!body.ticked) {
      if (comment) {
        db.delete(prComments).where(eq(prComments.id, comment.id)).run();
        // An edit is kept, so a second tick brings back the reviewer's own words.
        if (finding.how !== "pr") {
          db.update(reviewFindings)
            .set({ comment: comment.body })
            .where(eq(reviewFindings.id, finding.id))
            .run();
          finding.comment = comment.body;
        }
      }
      return c.json<ReviewFinding>(findingOf(finding));
    }
    if (comment) return c.json<ReviewFinding>(findingOf(finding, comment));
    const report = latestReport(db, change.id);
    const head = report?.stack?.nodes.find((n) => n.pr.number === finding.pr)?.pr.headOid;
    const reviewed = (JSON.parse(round.heads) as Record<string, string>)[finding.pr];
    if (!report || latestRound(db, change.id)?.id !== round.id || (reviewed && reviewed !== head)) {
      return c.json(
        { error: `#${finding.pr} changed since this review. Review the new commits first.` },
        409,
      );
    }
    const row = commentFrom(finding, change, commentBody(report, findingOf(finding)), new Date());
    db.insert(prComments).values(row).run();
    return c.json<ReviewFinding>(findingOf(finding, row));
  });

  return app;
}
