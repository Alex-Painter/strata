/**
 * Approving a Change's PRs on GitHub. This is the one place Strata writes to
 * GitHub, so each approval needs a person's explicit request from Strata's
 * own page, and it names the head commit in the report the person saw.
 *
 * GET  /changes/:id/approvals  what the Approve action can do for each PR on the path
 * POST /changes/:id/approve    { prs: [{ number, headOid, commentIds? }], stack? }: one
 *                              approving review per PR, with that PR's own comments
 * POST /changes/:id/review     { pr, headOid, event, body, commentIds }: one review
 *                              with a summary, an event and the pending comments
 */
import {
  type ApprovalsResponse,
  type ApproveResponse,
  type ApproveResult,
  approvalBlock,
  type PathPr,
  type PrApproval,
  type ReviewComment,
  reviewActions,
  type SubmitReviewResponse,
} from "@strata/core/model";
import { GitHubError, type LivePrRead } from "@strata/engine";
import { and, eq, inArray } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import { newId } from "../auth/crypto.js";
import { changes, type PrCommentRow, prComments, prReviews } from "../db/schema.js";
import { readPath } from "../path-state.js";
import type { StackCache } from "../stack-cache.js";
import type { AppDeps, AppEnv } from "../types.js";
import { COMMENT_CHARS, commentOf } from "./reviews.js";

const Approve = z.object({
  prs: z
    .array(
      z.object({
        number: z.number().int().positive(),
        headOid: z.string().min(1),
        commentIds: z.array(z.string()).max(100).default([]),
      }),
    )
    .min(1)
    .max(100),
  stack: z.boolean().optional(),
});

const Review = z.object({
  pr: z.number().int().positive(),
  headOid: z.string().min(1),
  event: z.enum(["COMMENT", "REQUEST_CHANGES", "APPROVE"]),
  body: z.string().max(COMMENT_CHARS),
  commentIds: z.array(z.string()).max(100),
});

const ACTION = {
  COMMENT: "comment",
  REQUEST_CHANGES: "requestChanges",
  APPROVE: "approve",
} as const;

export function approvalRoutes(deps: AppDeps, stackCache: StackCache) {
  const { db } = deps;
  const app = new Hono<AppEnv>();

  app.get("/changes/:id/approvals", async (c) => {
    const found = await readPath(deps, c);
    if ("error" in found) return c.json({ error: found.error }, found.status);
    return c.json<ApprovalsResponse>(found.approvals);
  });

  app.post("/changes/:id/approve", async (c) => {
    // A person's click on Strata's own page, never a form or a page on another site.
    if (
      c.req.header("origin") !== deps.config.publicUrl.origin ||
      !c.req.header("content-type")?.startsWith("application/json")
    ) {
      return c.json({ error: "Strata accepts an approval only from its own page." }, 403);
    }
    const parsed = Approve.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json(
        { error: "The body must be { prs: [{ number, headOid, commentIds? }], stack? }." },
        400,
      );
    }
    const asked = parsed.data;
    const found = await readPath(deps, c);
    if ("error" in found) return c.json({ error: found.error }, found.status);
    const { row, repo, reads, approvals } = found;
    const byNumber = new Map(approvals.prs.map((pr) => [pr.number, pr]));

    // Check every PR first: Strata sends nothing unless it can send all of them.
    if (asked.stack) {
      const moved = approvals.prs.filter((pr) => pr.state.kind === "head-moved");
      if (moved.length > 0) {
        const list = moved.map((pr) => `#${pr.number}`).join(", ");
        return c.json(
          { error: `${list} has new commits. Run Strata again before you approve the stack.` },
          409,
        );
      }
    }
    const comments = new Map<number, PrCommentRow[]>();
    for (const { number, headOid, commentIds } of asked.prs) {
      const pr = byNumber.get(number);
      if (!pr) return c.json({ error: `#${number} is not in this Change.` }, 400);
      if (headOid !== pr.analysedHead) {
        return c.json(
          { error: `The page shows an earlier run of #${number}. Open the page again.` },
          409,
        );
      }
      const block = approvalBlock(pr.state, number);
      if (block) return c.json({ error: block }, 409);
      const pending = pendingComments(c.get("user").id, row.id, number, commentIds, headOid);
      if ("error" in pending) return c.json({ error: pending.error }, 409);
      comments.set(number, pending.rows);
    }

    const engine = deps.engineFor(c.get("user").id);
    const results: ApproveResult[] = [];
    for (const { number } of asked.prs) {
      const pr = byNumber.get(number) as PrApproval;
      const read = reads.find((r) => r.pr.number === number) as LivePrRead;
      const commit = pr.analysedHead as string;
      try {
        const rows = comments.get(number) ?? [];
        // With no comments the review has no body, as a plain approval on GitHub.
        const review =
          rows.length === 0
            ? await engine.approvePr(read, commit)
            : {
                ...(await engine.submitReview(read, {
                  event: "APPROVE",
                  commitOid: commit,
                  ...reviewParts("", rows),
                })),
                commitOid: commit,
              };
        markPosted(rows, review.url);
        db.insert(prReviews)
          .values({
            id: newId("rev"),
            ownerId: c.get("user").id,
            changeId: row.id,
            repo,
            pr: number,
            login: read.viewer,
            commitOid: review.commitOid,
            url: review.url,
            submittedAt: new Date(),
          })
          .run();
        results.push({ number, ok: true, url: review.url, commitOid: review.commitOid });
      } catch (error) {
        if (!(error instanceof GitHubError)) throw error;
        results.push({
          number,
          ok: false,
          error: `GitHub did not accept the approval of #${number}. ${error.message}`,
        });
      }
    }

    const after = await readPath(deps, c);
    const fresh = "error" in after ? approvals : after.approvals;
    if (results.some((r) => r.ok)) {
      const userId = c.get("user").id;
      keepReviews(userId, repo, fresh);
      // GitHub changed under these lists; read them again, and move the
      // Change out of "Waiting on you" without a wait for the next search.
      stackCache.expire({ userId, repo });
      void deps.assigned.search(userId).catch(() => {});
    }
    return c.json<ApproveResponse>({ results, approvals: fresh });
  });

  app.post("/changes/:id/review", async (c) => {
    if (
      c.req.header("origin") !== deps.config.publicUrl.origin ||
      !c.req.header("content-type")?.startsWith("application/json")
    ) {
      return c.json({ error: "Strata accepts a review only from its own page." }, 403);
    }
    const parsed = Review.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: "The body must be { pr, headOid, event, body, commentIds }." }, 400);
    }
    const asked = parsed.data;
    const user = c.get("user");
    const found = await readPath(deps, c);
    if ("error" in found) return c.json({ error: found.error }, found.status);
    const { row, repo, reads } = found;
    const pr = found.approvals.prs.find((p) => p.number === asked.pr);
    const read = reads.find((r) => r.pr.number === asked.pr);
    if (!pr || !read) return c.json({ error: `#${asked.pr} is not in this Change.` }, 400);
    if (asked.headOid !== pr.analysedHead || !pr.analysedHead) {
      return c.json(
        { error: `The page shows an earlier run of #${asked.pr}. Open the page again.` },
        409,
      );
    }
    const actions = reviewActions(pr.state);
    if (!actions[ACTION[asked.event]]) {
      return c.json({ error: actions.note ?? "GitHub does not take this review now." }, 409);
    }

    const pending = pendingComments(user.id, row.id, asked.pr, asked.commentIds, pr.analysedHead);
    if ("error" in pending) return c.json({ error: pending.error }, 409);
    const comments = pending.rows;
    const { body, threads } = reviewParts(asked.body, comments);
    if (asked.event !== "APPROVE" && body === "" && threads.length === 0) {
      return c.json({ error: "Write a summary or add a comment first." }, 400);
    }

    let url: string;
    try {
      ({ url } = await deps.engineFor(user.id).submitReview(read, {
        event: asked.event,
        body,
        commitOid: pr.analysedHead,
        threads,
      }));
    } catch (error) {
      if (!(error instanceof GitHubError)) throw error;
      return c.json(
        { error: `GitHub did not accept the review of #${asked.pr}. ${error.message}` },
        502,
      );
    }
    const now = new Date();
    db.insert(prReviews)
      .values({
        id: newId("rev"),
        ownerId: user.id,
        changeId: row.id,
        repo,
        pr: asked.pr,
        login: read.viewer,
        commitOid: pr.analysedHead,
        url,
        submittedAt: now,
        event: asked.event,
      })
      .run();
    markPosted(comments, url);
    const posted: ReviewComment[] = comments.map((cm) =>
      commentOf({ ...cm, state: "posted", url }),
    );

    const after = await readPath(deps, c);
    const fresh = "error" in after ? found.approvals : after.approvals;
    keepReviews(user.id, repo, fresh);
    stackCache.expire({ userId: user.id, repo });
    void deps.assigned.search(user.id).catch(() => {});
    return c.json<SubmitReviewResponse>({ url, event: asked.event, posted, approvals: fresh });
  });

  app.onError((error, c) => {
    if (error instanceof GitHubError) return c.json({ error: error.message }, 502);
    throw error;
  });

  /** The pending comments asked for, oldest first, or why they cannot go in a review of this head. */
  function pendingComments(
    ownerId: string,
    changeId: string,
    pr: number,
    ids: string[],
    head: string,
  ): { rows: PrCommentRow[] } | { error: string } {
    if (ids.length === 0) return { rows: [] };
    const rows = db
      .select()
      .from(prComments)
      .where(
        and(
          inArray(prComments.id, ids),
          eq(prComments.ownerId, ownerId),
          eq(prComments.changeId, changeId),
          eq(prComments.pr, pr),
          eq(prComments.state, "pending"),
        ),
      )
      .all();
    if (rows.length !== new Set(ids).size) {
      return { error: "A comment is gone or already on GitHub. Open the page again." };
    }
    const stale = rows.find((cm) => cm.path !== null && cm.commitOid !== head);
    if (stale) {
      return {
        error: `The comment on ${stale.path} line ${stale.line} is about an earlier run of #${pr}. ${stale.findingId ? "Review the new commits to move it, or remove it." : "Remove it, or ask for it again."}`,
      };
    }
    return { rows: rows.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime()) };
  }

  function markPosted(rows: PrCommentRow[], url: string) {
    if (rows.length === 0) return;
    db.update(prComments)
      .set({ state: "posted", url })
      .where(
        inArray(
          prComments.id,
          rows.map((row) => row.id),
        ),
      )
      .run();
  }

  /** Puts GitHub's new review status on the user's Changes in the repo, for the Changes list. */
  function keepReviews(userId: string, repo: string, approvals: ApprovalsResponse) {
    const review = new Map(approvals.prs.map((pr) => [pr.number, pr.review]));
    const rows = db
      .select()
      .from(changes)
      .where(and(eq(changes.ownerId, userId), eq(changes.repo, repo)))
      .all();
    for (const row of rows) {
      if (!row.pathPrs) continue;
      const prs = JSON.parse(row.pathPrs) as PathPr[];
      let changed = false;
      const next = prs.map((pr) => {
        if (!review.has(pr.number) || review.get(pr.number) === pr.review) return pr;
        changed = true;
        return { ...pr, review: review.get(pr.number) ?? null };
      });
      if (changed) {
        db.update(changes)
          .set({ pathPrs: JSON.stringify(next) })
          .where(eq(changes.id, row.id))
          .run();
      }
    }
  }

  return app;
}

/** GitHub's line comments need a path; comments on the PR as a whole go after the summary. */
function reviewParts(summary: string, comments: PrCommentRow[]) {
  return {
    body: [summary.trim(), ...comments.filter((cm) => cm.path === null).map((cm) => cm.body)]
      .filter((part) => part !== "")
      .join("\n\n"),
    threads: comments.flatMap((cm) =>
      cm.path !== null && cm.line !== null
        ? [{ path: cm.path, line: cm.line, side: cm.side, body: cm.body }]
        : [],
    ),
  };
}
