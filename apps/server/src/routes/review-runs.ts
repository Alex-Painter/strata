/**
 * Review runs: ask for one, follow it, and choose which findings become
 * comments. A tick only adds a comment to the PR's pending review in Strata;
 * approvals.ts sends it to GitHub when the reviewer presses a review button.
 *
 * GET   /changes/:id/review-runs  the last round with its findings, and the run going now
 * POST  /changes/:id/review-runs  starts a review of the latest report; asks Claude
 * PATCH /findings/:id             { ticked }
 */
import {
  commentBody,
  type ReviewFinding,
  type ReviewRunsResponse,
  reviewSkip,
  type SkippedPr,
} from "@strata/core/model";
import { loadRepoSettings } from "@strata/engine";
import { and, eq } from "drizzle-orm";
import { Hono } from "hono";
import { changes, prComments, reviewFindings, reviewRounds } from "../db/schema.js";
import { latestReport, ownedChange, readPath } from "../path-state.js";
import { commentFrom, findingOf, latestRound, ReviewQueue, reviewRuns } from "../review-queue.js";
import type { AppDeps, AppEnv } from "../types.js";

export function reviewRunRoutes(deps: AppDeps) {
  const { db } = deps;
  const reviews = deps.reviews ?? new ReviewQueue(db, deps.engineFor);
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
    const found = await readPath(deps, c);
    if ("error" in found) return c.json({ error: found.error }, found.status);
    const { prs } = found.approvals;
    const skip: SkippedPr[] = found.reads.flatMap(({ pr }) => {
      const reason = reviewSkip(pr);
      return reason ? [{ pr: pr.number, reason }] : [];
    });
    if (skip.length === prs.length) {
      return c.json({ error: "Every PR on this path is approved by you or closed." }, 409);
    }
    const left = prs.filter((pr) => !skip.some((s) => s.pr === pr.number));
    const moved = left.filter((pr) => pr.state.kind === "head-moved");
    if (moved.length > 0) {
      const list = moved.map((pr) => `#${pr.number}`).join(", ");
      return c.json(
        { error: `${list} has new commits. Run Strata again before you review them.` },
        409,
      );
    }
    reviews.start(change, found.report, skip);
    return c.json<ReviewRunsResponse>(reviewRuns(db, change.id), 202);
  });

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
