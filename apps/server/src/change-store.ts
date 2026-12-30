/**
 * Saving and describing Changes, shared by the routes (a Change you type in)
 * and the assignment search (a Change GitHub lists for you), so both make the
 * same Change for the same path.
 */
import type { AssignedReason, ChangeSummary, PathPr, Stack, YourPr } from "@strata/core/model";
import {
  allApproved,
  type ChangeInput,
  describeInput,
  describeRepo,
  waitsOnYou,
} from "@strata/core/model";
import type { ResolvedChange } from "@strata/engine";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { newId } from "./auth/crypto.js";
import type { Db } from "./db/client.js";
import { assignments, type ChangeRow, changes, reports } from "./db/schema.js";
import { reviewSummary } from "./review-queue.js";
import { latestRun, type RunQueue } from "./runs.js";

/** The PRs a resolved Change covers, bottom first. */
export function pathOf(resolved: ResolvedChange): number[] {
  const path = resolved.stack?.selectedPath ?? [];
  if (path.length === 0) throw new Error("Strata received a stack with no PRs.");
  return path;
}

/** The heads of a resolved Change's PRs, bottom first, as stored in `queuedHeads`. */
export function headsOf(resolved: ResolvedChange): string {
  const byNumber = new Map(resolved.stack?.nodes.map((node) => [node.pr.number, node.pr]) ?? []);
  return JSON.stringify(pathOf(resolved).map((n) => byNumber.get(n)?.headOid ?? null));
}

/** The path's PRs as stored in `pathPrs`; null without a stack. */
export function pathPrsOf(stack: Stack | null | undefined): string | null {
  if (!stack) return null;
  const byNumber = new Map(stack.nodes.map((node) => [node.pr.number, node.pr]));
  const prs: PathPr[] = stack.selectedPath.flatMap((n) => {
    const pr = byNumber.get(n);
    if (!pr) return [];
    const { number, author, createdAt, state, draft, review, checks } = pr;
    const { title, url, baseRef, headRef } = pr;
    const latestReview = pr.latestReview ?? null;
    const { additions, deletions, reviewers, comments, headOid } = pr;
    return [
      {
        number,
        headOid,
        author,
        createdAt,
        state,
        draft,
        review,
        latestReview,
        checks,
        title,
        url,
        baseRef,
        headRef,
        additions,
        deletions,
        reviewers,
        comments,
      },
    ];
  });
  return JSON.stringify(prs);
}

/**
 * Fills in the path's PRs for Changes saved before Strata kept them, from
 * each Change's latest report.
 */
export function backfillPathPrs(db: Db) {
  const missing = db.select().from(changes).where(isNull(changes.pathPrs)).all();
  for (const row of missing) {
    const report = db
      .select({ body: reports.body })
      .from(reports)
      .where(eq(reports.changeId, row.id))
      .orderBy(desc(reports.createdAt))
      .get();
    if (!report) continue;
    const pathPrs = pathPrsOf((JSON.parse(report.body) as { stack?: Stack | null }).stack);
    if (pathPrs) db.update(changes).set({ pathPrs }).where(eq(changes.id, row.id)).run();
  }
}

/**
 * Gives each Change the title of its latest report with Claude's summary:
 * the name Claude gave the stack. An older search set titles back to the
 * bottom PR's title. A run without a summary (such as the assignment
 * search's, which leaves it for later) has only that title, thus it does not
 * count, and a Change with no such report keeps its title.
 */
export function backfillTitles(db: Db) {
  for (const row of db.select().from(changes).all()) {
    const report = db
      .select({ title: sql<string | null>`json_extract(${reports.body}, '$.change.title')` })
      .from(reports)
      .where(
        and(eq(reports.changeId, row.id), sql`json_array_length(${reports.body}, '$.summary') > 0`),
      )
      .orderBy(desc(reports.createdAt))
      .get();
    if (report?.title && report.title !== row.title) {
      db.update(changes).set({ title: report.title }).where(eq(changes.id, row.id)).run();
    }
  }
}

/**
 * Finds the user's Change for the resolved path, or makes it. A Change the
 * user asks for by hand becomes theirs ("added") even if the assignment
 * search made it first.
 */
export function saveChange(
  db: Db,
  args: {
    ownerId: string;
    input: ChangeInput;
    resolved: ResolvedChange;
    origin: "added" | "assigned";
    now: Date;
  },
): { row: ChangeRow; created: boolean } {
  const { ownerId, input, resolved, origin, now } = args;
  const path = pathOf(resolved);
  const rootPr = path[0] as number;
  const tipPr = path[path.length - 1] as number;
  const repo = describeRepo(input.repo);
  const existing = db
    .select()
    .from(changes)
    .where(
      and(
        eq(changes.ownerId, ownerId),
        eq(changes.repo, repo),
        eq(changes.rootPr, rootPr),
        eq(changes.tipPr, tipPr),
      ),
    )
    .get();
  if (existing) {
    // The title stays: each finished run sets it, with the name Claude gave the stack.
    const fields = {
      pathPrs: pathPrsOf(resolved.stack),
      updatedAt: now,
      ...(origin === "added" ? { origin } : {}),
    };
    db.update(changes).set(fields).where(eq(changes.id, existing.id)).run();
    return { row: { ...existing, ...fields }, created: false };
  }
  const row: ChangeRow = {
    id: newId("chg"),
    ownerId,
    repo,
    rootPr,
    tipPr,
    input: describeInput(input),
    title: resolved.title,
    origin,
    queuedHeads: null,
    pathPrs: pathPrsOf(resolved.stack),
    createdAt: now,
    updatedAt: now,
  };
  db.insert(changes).values(row).run();
  return { row, created: true };
}

export function summarize(db: Db, row: ChangeRow): ChangeSummary {
  const yours: YourPr[] = db
    .select()
    .from(assignments)
    .where(eq(assignments.changeId, row.id))
    .all()
    .map((a) => ({
      number: a.pr,
      reasons: JSON.parse(a.reasons) as AssignedReason[],
      active: a.active,
      seenAt: a.lastSeenAt.toISOString(),
    }))
    .sort((a, b) => Number(b.active) - Number(a.active) || a.number - b.number);
  const prs = row.pathPrs ? (JSON.parse(row.pathPrs) as PathPr[]) : [];
  return {
    id: row.id,
    title: row.title,
    repo: row.repo,
    input: row.input,
    status: latestRun(db, row.id)?.status ?? null,
    origin: row.origin,
    yours,
    // Once every open PR is approved, by anyone, nothing is left for you to do.
    // A PR that closed or merged waits on nobody, even before the next search notices.
    waiting:
      yours.some(
        (pr) =>
          pr.active &&
          waitsOnYou(pr.reasons) &&
          (prs.find((p) => p.number === pr.number)?.state ?? "open") === "open",
      ) && !allApproved(prs),
    rootPr: row.rootPr,
    tipPr: row.tipPr,
    prs,
    review: reviewSummary(db, row.id),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/**
 * Queues a run of the Change and notes the heads it will read, so the
 * assignment search re-runs it only once one of them moves.
 */
export function queueRun(
  db: Db,
  runs: RunQueue,
  row: ChangeRow,
  resolved: ResolvedChange,
  options: { deferSummaries?: boolean } = {},
) {
  const queuedHeads = headsOf(resolved);
  db.update(changes).set({ queuedHeads }).where(eq(changes.id, row.id)).run();
  return runs.enqueue({ ...row, queuedHeads }, options);
}
