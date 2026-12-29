/** A Change's path as GitHub shows it now, beside the report the reviewer sees. */
import {
  type ApprovalsResponse,
  approvalState,
  type ChangeReport,
  REPORT_SCHEMA_VERSION,
} from "@strata/core/model";
import type { LivePrRead } from "@strata/engine";
import { and, desc, eq } from "drizzle-orm";
import type { Context } from "hono";
import type { Db } from "./db/client.js";
import { type ChangeRow, changes, reports } from "./db/schema.js";
import type { AppDeps, AppEnv } from "./types.js";

export interface PathState {
  row: ChangeRow;
  repo: string;
  report: ChangeReport;
  /** The path's PRs read from GitHub now, bottom first. */
  reads: LivePrRead[];
  approvals: ApprovalsResponse;
}

/** The latest report of a Change; null when there is none that this version can read. */
export function latestReport(db: Db, changeId: string): ChangeReport | null {
  const saved = db
    .select()
    .from(reports)
    .where(and(eq(reports.changeId, changeId), eq(reports.schemaVersion, REPORT_SCHEMA_VERSION)))
    .orderBy(desc(reports.createdAt), desc(reports.id))
    .get();
  return saved ? (JSON.parse(saved.body) as ChangeReport) : null;
}

export function ownedChange(db: Db, c: Context<AppEnv>): ChangeRow | undefined {
  return db
    .select()
    .from(changes)
    .where(and(eq(changes.id, c.req.param("id") as string), eq(changes.ownerId, c.get("user").id)))
    .get();
}

/** The Change in the request's path, its latest report, and each PR on it as GitHub shows it now. */
export async function readPath(
  deps: AppDeps,
  c: Context<AppEnv>,
): Promise<PathState | { error: string; status: 404 | 409 }> {
  const user = c.get("user");
  const row = ownedChange(deps.db, c);
  if (!row) return { error: "Not found.", status: 404 };
  return readPathOf(deps, row, user.login);
}

/** As `readPath`, for a Change already read and its owner's login. */
export async function readPathOf(
  deps: AppDeps,
  row: ChangeRow,
  login: string,
): Promise<PathState | { error: string; status: 404 | 409 }> {
  const report = latestReport(deps.db, row.id);
  const stack = report?.stack;
  if (!report || !stack) {
    return {
      error: "Strata has no report of this Change. Wait for the run to end.",
      status: 409,
    };
  }
  const heads = new Map(stack.nodes.map((node) => [node.pr.number, node.pr.headOid]));
  const engine = deps.engineFor(row.ownerId);
  const reads = await Promise.all(
    stack.selectedPath.map((number) => engine.readPr(row.repo, number)),
  );
  const viewer = reads[0]?.viewer ?? login;
  return {
    row,
    repo: row.repo,
    report,
    reads,
    approvals: {
      viewer,
      prs: reads.map(({ pr }) => {
        const analysedHead = heads.get(pr.number) ?? null;
        return {
          number: pr.number,
          url: pr.url,
          analysedHead,
          liveHead: pr.headOid,
          review: pr.review,
          state: approvalState(pr, analysedHead, viewer),
        };
      }),
    },
  };
}
