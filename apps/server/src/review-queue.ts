/**
 * Review runs, one at a time, in this process, apart from the analysis runs
 * so that a review of some minutes does not hold them up. A run saves a round
 * of findings; nothing here writes to GitHub. Runs left going by a previous
 * process are marked failed at startup.
 */
import {
  type ChangeReport,
  commentBody,
  type FindingAnchor,
  type FindingLens,
  isLive,
  type LeftOut,
  type MethodUsed,
  methodUsed,
  type ReviewFinding,
  type ReviewMethod,
  type ReviewRound,
  type ReviewRunsResponse,
  type ReviewSummary,
  type SkippedPr,
  startsTicked,
} from "@strata/core/model";
import {
  DEFAULT_RULES,
  type Engine,
  type PreviousReview,
  type ReviewOutcome,
  type ReviewSeen,
} from "@strata/engine";
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import { newId } from "./auth/crypto.js";
import type { Db } from "./db/client.js";
import {
  type ChangeRow,
  type PrCommentRow,
  prComments,
  type ReviewFindingRow,
  type ReviewRoundRow,
  reviewFindings,
  reviewRounds,
} from "./db/schema.js";
import type { ReviewProcess } from "./review-process.js";

type Tx = Pick<Db, "select" | "insert" | "update" | "delete">;

export class ReviewQueue {
  private chain: Promise<void> = Promise.resolve();

  constructor(
    private readonly db: Db,
    /** The engine for the Change's owner, with their GitHub token. */
    private readonly engineFor: (ownerId: string) => Engine,
    private readonly now: () => Date = () => new Date(),
    /** The skills and rules to review with; Strata's built-in method when not given. */
    private readonly process?: ReviewProcess,
  ) {
    this.db
      .update(reviewRounds)
      .set({
        status: "failed",
        error: "Strata restarted before this review finished.",
        finishedAt: this.now(),
      })
      .where(eq(reviewRounds.status, "running"))
      .run();
  }

  /** True while a review of this Change runs, or waits for its analysis. */
  running(changeId: string): boolean {
    return newestRound(this.db, changeId)?.status === "running";
  }

  /**
   * Shows a review as running before it can start, such as while Strata
   * reads new commits first. `start` with the id it returns takes it over,
   * and `fail` ends it.
   */
  hold(change: ChangeRow, progress: string): string {
    // A failed run said why until now; only finished rounds count.
    this.db
      .delete(reviewRounds)
      .where(and(eq(reviewRounds.changeId, change.id), eq(reviewRounds.status, "failed")))
      .run();
    const id = newId("rvw");
    this.db
      .insert(reviewRounds)
      .values({
        id,
        changeId: change.id,
        number: (latestRound(this.db, change.id)?.number ?? 0) + 1,
        status: "running",
        progress,
        skipped: "[]",
        createdAt: this.now(),
      })
      .run();
    return id;
  }

  /** Ends a held review that could not start, with the reason. */
  fail(id: string, error: string): void {
    this.db
      .update(reviewRounds)
      .set({ status: "failed", progress: null, error, finishedAt: this.now() })
      .where(eq(reviewRounds.id, id))
      .run();
  }

  /**
   * Starts a review of the report. Does nothing while one of this Change is
   * going, unless `held` names that one.
   */
  start(change: ChangeRow, report: ChangeReport, skip: SkippedPr[], held?: string): void {
    const newest = newestRound(this.db, change.id);
    if (newest?.status === "running" && newest.id !== held) return;
    const id = held ?? this.hold(change, "Starting the review");
    const number = newestRound(this.db, change.id)?.number ?? 1;
    this.db
      .update(reviewRounds)
      .set({ progress: null, skipped: JSON.stringify(skip) })
      .where(eq(reviewRounds.id, id))
      .run();
    this.chain = this.chain.then(() => this.execute(id, number, change, report, skip));
  }

  /** Resolves once every review has finished. For tests and shutdown. */
  idle(): Promise<void> {
    return this.chain;
  }

  private async execute(
    id: string,
    number: number,
    change: ChangeRow,
    report: ChangeReport,
    skip: SkippedPr[],
  ): Promise<void> {
    const update = (fields: Partial<ReviewRoundRow>) =>
      this.db.update(reviewRounds).set(fields).where(eq(reviewRounds.id, id)).run();
    try {
      const last = latestRound(this.db, change.id);
      const engine = this.engineFor(change.ownerId);
      let method: ReviewMethod | undefined;
      if (this.process) {
        update({ progress: "Reading the review skills" });
        ({ method } = await this.process.method(engine));
      }
      const outcome = await engine.reviewChange({
        ...(method ? { method } : {}),
        report,
        skip,
        round: number,
        previous: last ? this.previous(last) : null,
        changeId: change.id,
        onProgress: (step) => update({ progress: step }),
      });
      this.db.transaction((tx) => {
        const at = this.now();
        if (!outcome.reviewed && last) {
          // Nothing new: the last round stays, on the lines where its findings are now.
          tx.delete(reviewRounds).where(eq(reviewRounds.id, id)).run();
          tx.update(reviewRounds)
            .set({
              heads: JSON.stringify(outcome.heads),
              seen: JSON.stringify(outcome.seen),
              skipped: JSON.stringify(skip),
              checkedAt: at,
            })
            .where(eq(reviewRounds.id, last.id))
            .run();
          tx.delete(reviewFindings).where(eq(reviewFindings.roundId, last.id)).run();
          this.saveFindings(tx, last.id, change, report, outcome, at);
          return;
        }
        tx.update(reviewRounds)
          .set({
            status: "done",
            progress: null,
            model: outcome.model,
            heads: JSON.stringify(outcome.heads),
            seen: JSON.stringify(outcome.seen),
            leftOut: JSON.stringify(outcome.leftOut),
            notes: JSON.stringify(outcome.notes),
            changed: outcome.changed,
            method: method ? JSON.stringify(methodUsed(method, DEFAULT_RULES)) : null,
            finishedAt: at,
          })
          .where(eq(reviewRounds.id, id))
          .run();
        this.saveFindings(tx, id, change, report, outcome, at);
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[strata] Review ${id} failed:`, message);
      update({ status: "failed", progress: null, error: message, finishedAt: this.now() });
    }
  }

  /** Saves the findings, moves the comments of earlier ones to them, and ticks the new ones that start ticked. */
  private saveFindings(
    tx: Tx,
    roundId: string,
    change: ChangeRow,
    report: ChangeReport,
    outcome: ReviewOutcome,
    at: Date,
  ): void {
    for (const [position, finding] of outcome.findings.entries()) {
      const { previousId, lenses, anchor, ...rest } = finding;
      const row: ReviewFindingRow = {
        ...rest,
        id: newId("fnd"),
        roundId,
        position,
        lenses: JSON.stringify(lenses),
        anchor: JSON.stringify(anchor),
      };
      tx.insert(reviewFindings).values(row).run();
      const place = {
        pr: row.pr,
        path: row.path,
        line: row.line,
        side: row.side,
        commitOid: row.commitOid,
      };
      const before = previousId
        ? tx.select().from(prComments).where(eq(prComments.findingId, previousId)).get()
        : undefined;
      if (before?.state === "posted") {
        tx.update(prComments).set({ findingId: row.id }).where(eq(prComments.id, before.id)).run();
      } else if (before && (!outcome.reviewed || (isLive(row) && row.status !== "disputed"))) {
        // A comment that lost its line names it in its text, as a new one does.
        const body =
          row.path === null && before.path !== null
            ? commentBody(report, { ...finding, comment: before.body })
            : before.body;
        tx.update(prComments)
          .set({ findingId: row.id, body, ...place })
          .where(eq(prComments.id, before.id))
          .run();
      } else if (before) {
        // Fixed, answered or disputed: nothing goes out unless the reviewer ticks it again.
        tx.delete(prComments).where(eq(prComments.id, before.id)).run();
      } else if (!previousId && startsTicked(row)) {
        tx.insert(prComments)
          .values(commentFrom(row, change, commentBody(report, finding), at))
          .run();
      }
    }
  }

  private previous(round: ReviewRoundRow): PreviousReview {
    const comments = commentsByFinding(this.db, round);
    return {
      heads: JSON.parse(round.heads) as Record<string, string>,
      seen: JSON.parse(round.seen) as ReviewSeen,
      findings: findingRows(this.db, round.id).map((row) => {
        const comment = comments.get(row.id);
        return {
          ...findingOf(row, comment),
          posted: comment?.state === "posted" ? comment.body : null,
        };
      }),
    };
  }
}

/** The pending comment a ticked finding becomes. */
export function commentFrom(
  finding: ReviewFindingRow,
  change: ChangeRow,
  body: string,
  at: Date,
): PrCommentRow {
  return {
    id: newId("cmt"),
    ownerId: change.ownerId,
    changeId: change.id,
    pr: finding.pr,
    path: finding.path,
    line: finding.line,
    side: finding.side,
    body,
    messageId: null,
    commitOid: finding.commitOid,
    state: "pending",
    url: null,
    createdAt: at,
    findingId: finding.id,
  };
}

/** The last review that finished. */
export function latestRound(db: Db, changeId: string): ReviewRoundRow | undefined {
  return db
    .select()
    .from(reviewRounds)
    .where(and(eq(reviewRounds.changeId, changeId), eq(reviewRounds.status, "done")))
    .orderBy(desc(reviewRounds.number))
    .get();
}

/** The last review started, whatever became of it. */
function newestRound(db: Db, changeId: string): ReviewRoundRow | undefined {
  return db
    .select()
    .from(reviewRounds)
    .where(eq(reviewRounds.changeId, changeId))
    .orderBy(desc(reviewRounds.number), desc(reviewRounds.createdAt))
    .get();
}

function findingRows(db: Db, roundId: string): ReviewFindingRow[] {
  return db
    .select()
    .from(reviewFindings)
    .where(eq(reviewFindings.roundId, roundId))
    .orderBy(asc(reviewFindings.position))
    .all();
}

function commentsByFinding(db: Db, round: ReviewRoundRow): Map<string, PrCommentRow> {
  const ids = findingRows(db, round.id).map((row) => row.id);
  if (ids.length === 0) return new Map();
  const rows = db.select().from(prComments).where(inArray(prComments.findingId, ids)).all();
  return new Map(rows.map((row) => [row.findingId as string, row]));
}

export function reviewRuns(db: Db, changeId: string): ReviewRunsResponse {
  const newest = newestRound(db, changeId);
  const latest = latestRound(db, changeId);
  return {
    latest: latest ? roundOf(db, latest) : null,
    run:
      newest && newest.status !== "done"
        ? { status: newest.status, progress: newest.progress, error: newest.error }
        : null,
  };
}

/**
 * The Change's review for the lists: the run going now, and for each PR of
 * the last round the head it read and how many findings are open. Reads only
 * Strata's own tables; null before the first review.
 */
export function reviewSummary(db: Db, changeId: string): ReviewSummary | null {
  const newest = newestRound(db, changeId);
  if (!newest) return null;
  const latest = newest.status === "done" ? newest : latestRound(db, changeId);
  const run =
    newest.status !== "done"
      ? { status: newest.status, progress: newest.progress, error: newest.error }
      : null;
  if (!latest) return { run, round: null };
  const heads = JSON.parse(latest.heads) as Record<string, string>;
  const skipped = JSON.parse(latest.skipped) as SkippedPr[];
  const comments = commentsByFinding(db, latest);
  const findings = findingRows(db, latest.id);
  const numbers = [
    ...new Set([
      ...Object.keys(heads).map(Number),
      ...skipped.map((s) => s.pr),
      ...findings.map((f) => f.pr),
    ]),
  ].sort((a, b) => a - b);
  return {
    run,
    round: {
      number: latest.number,
      at: (latest.checkedAt ?? latest.finishedAt ?? latest.createdAt).toISOString(),
      prs: numbers.map((pr) => {
        const mine = findings.filter((f) => f.pr === pr);
        const open = mine.filter(isLive);
        const states = mine.map((f) => comments.get(f.id)?.state);
        return {
          pr,
          head: heads[pr] ?? null,
          skipped: skipped.find((s) => s.pr === pr)?.reason ?? null,
          open: open.length,
          // A product finding is the reviewer's call, whatever its verdict, as on the Change page.
          fixNow: open.filter((f) => f.verdict === "fix-now" && f.nature === "technical").length,
          ticked: states.filter((s) => s === "pending").length,
          posted: states.filter((s) => s === "posted").length,
        };
      }),
    },
  };
}

function roundOf(db: Db, row: ReviewRoundRow): ReviewRound {
  const comments = commentsByFinding(db, row);
  return {
    id: row.id,
    changeId: row.changeId,
    number: row.number,
    model: row.model,
    heads: JSON.parse(row.heads) as Record<string, string>,
    skipped: JSON.parse(row.skipped) as SkippedPr[],
    leftOut: JSON.parse(row.leftOut) as LeftOut[],
    notes: JSON.parse(row.notes) as string[],
    changed: row.changed,
    findings: findingRows(db, row.id).map((f) => findingOf(f, comments.get(f.id))),
    createdAt: row.createdAt.toISOString(),
    checkedAt: row.checkedAt?.toISOString() ?? null,
    method: row.method ? (JSON.parse(row.method) as MethodUsed) : null,
  };
}

export function findingOf(row: ReviewFindingRow, comment?: PrCommentRow): ReviewFinding {
  const { roundId: _round, position: _position, lenses, anchor, ...rest } = row;
  return {
    ...rest,
    lenses: JSON.parse(lenses) as FindingLens[],
    anchor: JSON.parse(anchor) as FindingAnchor,
    commentState: comment?.state ?? null,
    commentUrl: comment?.url ?? null,
  };
}
