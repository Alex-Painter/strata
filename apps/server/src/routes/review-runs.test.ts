import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  type ApproveResponse,
  anchorFinding,
  type ChangeDetail,
  type ChangeReport,
  type ChangeSummary,
  placeFinding,
  type ReviewComment,
  type ReviewFinding,
  type ReviewRunsResponse,
} from "@strata/core/model";
import type { Engine, OutcomeFinding, ReviewChangeRequest, ReviewOutcome } from "@strata/engine";
import { settingsPath } from "@strata/engine";
import { type DemoRepo, demoRepo, StackRepo } from "@strata/engine/testing";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../app.js";
import { AssignedSearch } from "../assigned.js";
import { loadConfig } from "../config.js";
import { openDatabase } from "../db/client.js";
import { changes, reviewRounds } from "../db/schema.js";
import { engineFactory } from "../engines.js";
import { Jobs } from "../jobs.js";
import { ReviewProcess } from "../review-process.js";
import { ReviewQueue } from "../review-queue.js";
import { RunQueue } from "../runs.js";

const migrations = fileURLToPath(new URL("../../drizzle", import.meta.url));
const ORIGIN = "http://localhost:5173";

let remote: StackRepo;
let demo: DemoRepo;
let dataDir: string;
const closers: Array<() => Promise<void> | void> = [];
beforeEach(async () => {
  remote = await StackRepo.create();
  demo = await demoRepo(remote);
  dataDir = await mkdtemp(path.join(os.tmpdir(), "strata-review-runs-"));
});
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
  await remote.remove();
  await rm(dataDir, { recursive: true, force: true });
});

type Reviewer = (request: ReviewChangeRequest) => ReviewOutcome | Promise<ReviewOutcome>;

/** The demo chain #1 (merged) → #2 → #3, analysed, with a stand-in for the engine's review. */
async function setup(
  reviewer: Reviewer,
  options: { allowed?: boolean; process?: ReviewProcess } = {},
) {
  const config = loadConfig({
    NODE_ENV: "test",
    DEV_AUTH_BYPASS: "1",
    DATA_DIR: dataDir,
    ANTHROPIC_API_KEY: "key",
    // Nothing answers here, so a real request to Claude would fail the test.
    DEV_ANTHROPIC_BASE_URL: "http://127.0.0.1:9",
  });
  const { db, close } = openDatabase(":memory:", migrations);
  const real = engineFactory(config, db, {
    githubPort: demo.github,
    gitRemote: () => remote.dir,
    now: () => new Date(Date.UTC(2026, 9, 2)),
    log: () => {},
  });
  const asked: ReviewChangeRequest[] = [];
  const engineFor = (userId: string): Engine => ({
    ...real(userId),
    async reviewChange(request) {
      asked.push(request);
      return reviewer(request);
    },
  });
  const runs = new RunQueue(db, engineFor);
  const reviews = new ReviewQueue(db, engineFor, undefined, options.process);
  const assigned = new AssignedSearch(db, engineFor, runs, []);
  closers.push(async () => {
    await runs.idle();
    await reviews.idle();
    close();
  });
  const app = createApp({
    config,
    db,
    oauth: null,
    engineFor,
    runs,
    reviews,
    assigned,
    jobs: new Jobs(),
  });
  const send = (method: string, url: string, body?: unknown) =>
    app.request(url, {
      method,
      headers: { "content-type": "application/json", origin: ORIGIN },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const { change } = (await (
    await send("POST", "/api/changes", { input: "acme/app#3" })
  ).json()) as ChangeDetail;
  await runs.idle();
  // Allowed only now, so the analysis did not try to ask Claude.
  if (options.allowed !== false) {
    const file = settingsPath(dataDir, "acme/app");
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify({ sendCodeToAnthropic: true }));
  }
  const base = `/api/changes/${change.id}`;
  const state = async () =>
    (await (await send("GET", `${base}/review-runs`)).json()) as ReviewRunsResponse;
  return {
    db,
    change,
    asked,
    reviews,
    send,
    start: () => send("POST", `${base}/review-runs`),
    async run() {
      const response = await send("POST", `${base}/review-runs`);
      expect(response.status).toBe(202);
      await reviews.idle();
      return state();
    },
    state,
    comments: async () => (await (await send("GET", `${base}/comments`)).json()) as ReviewComment[],
    tick: (finding: ReviewFinding, ticked: boolean) =>
      send("PATCH", `/api/findings/${finding.id}`, { ticked }),
    approve: (prs: unknown[]) => send("POST", `${base}/approve`, { prs, stack: true }),
    async analyse() {
      await send("POST", `${base}/runs`);
      await runs.idle();
    },
  };
}

/** A finding on the only line of the file that a PR adds. */
function finding(
  report: ChangeReport,
  pr: number,
  label: string,
  extra: Partial<OutcomeFinding> = {},
): OutcomeFinding {
  const hunk = report.parts.find((p) => p.pr === pr)?.hunks[0];
  if (!hunk) throw new Error(`#${pr} has no hunk`);
  const anchor = anchorFinding(report, { hunk: null, path: hunk.path, line: 1, side: "RIGHT" });
  const place = anchor && placeFinding(report, anchor);
  if (!anchor || !place) throw new Error("No place");
  return {
    title: `Problem ${label}`,
    verdict: "fix-now",
    nature: "technical",
    explanation: "x",
    example: "x",
    solution: "x",
    impact: "x",
    comment: `Comment ${label}`,
    lenses: ["bugs"],
    label,
    status: "new",
    statusNote: null,
    previousId: null,
    anchor,
    ...place,
    ...extra,
  };
}

const outcome = (
  { report }: ReviewChangeRequest,
  findings: OutcomeFinding[],
  extra: Partial<ReviewOutcome> = {},
): ReviewOutcome => ({
  reviewed: true,
  model: "claude-sonnet-5-6",
  heads: Object.fromEntries(
    [2, 3].map((n) => [n, report.stack?.nodes.find((x) => x.pr.number === n)?.pr.headOid ?? ""]),
  ),
  seen: { hunks: ["hunk_1"], comments: [] },
  findings,
  leftOut: [],
  notes: [],
  changed: null,
  ...extra,
});

/** One on each PR to tick, and two that wait for the reviewer. */
const firstRound: Reviewer = (request) =>
  outcome(request, [
    finding(request.report, 2, "r1-1"),
    finding(request.report, 3, "r1-2"),
    finding(request.report, 3, "r1-3", { nature: "product" }),
    finding(request.report, 3, "r1-4", { verdict: "follow-up" }),
  ]);

/** Carries every finding on, with these statuses. */
const carried = (
  request: ReviewChangeRequest,
  statuses: Record<string, OutcomeFinding["status"]>,
) =>
  (request.previous?.findings ?? []).map((f) => {
    const { id, posted: _p, commentState: _s, commentUrl: _u, ...rest } = f;
    return {
      ...rest,
      ...finding(request.report, f.pr, f.label),
      nature: f.nature,
      verdict: f.verdict,
      status: statuses[f.label] ?? ("open" as const),
      previousId: id,
    };
  });

async function pushTo(pr: 2 | 3, branch: string) {
  const head = await remote.commit(branch);
  await remote.holdPr(pr, head);
  const node = demo.github.prs.find((p) => p.number === pr);
  if (node) Object.assign(node, { headRefOid: head, updatedAt: "2026-10-02T09:00:00Z" });
}

describe("review runs", () => {
  it("lists each PR's review on the Changes list, and the run going now", async () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { change, start, send, reviews } = await setup(async (request) => {
      await held;
      return firstRound(request);
    });
    const list = async () => {
      const all = (await (await send("GET", "/api/changes")).json()) as ChangeSummary[];
      return all.find((c) => c.id === change.id);
    };
    expect((await list())?.review).toBeNull();
    expect((await start()).status).toBe(202);
    expect((await list())?.review).toMatchObject({ run: { status: "running" }, round: null });
    release();
    await reviews.idle();
    const listed = await list();
    expect(listed?.review?.run).toBeNull();
    expect(listed?.review?.round?.number).toBe(1);
    expect(listed?.review?.round?.prs).toEqual([
      { pr: 1, head: null, skipped: "It is merged.", open: 0, fixNow: 0, ticked: 0, posted: 0 },
      { pr: 2, head: demo.heads[2], skipped: null, open: 1, fixNow: 1, ticked: 1, posted: 0 },
      { pr: 3, head: demo.heads[3], skipped: null, open: 3, fixNow: 1, ticked: 1, posted: 0 },
    ]);
    // The list also keeps each PR's head, to tell when a review is out of date.
    expect(listed?.prs.find((pr) => pr.number === 3)?.headOid).toBe(demo.heads[3]);
  });

  it("reviews with the skills from the skills repo, and keeps which ones on the round", async () => {
    demo.github.skillRepos["Alex-Painter/skills"] = {
      branch: "main",
      head: "h0",
      files: { "al-pr-review/SKILL.md": "---\nname: al-pr-review\n---\nMethod." },
      commits: [{ oid: "c1", headline: "add", paths: ["al-pr-review/SKILL.md"] }],
    };
    const process = new ReviewProcess(dataDir);
    await process.setRule("names", "No names.");
    const { run, asked } = await setup(firstRound, { process });
    const { latest } = await run();
    expect(asked[0]?.method?.skills.review).toMatchObject({
      text: "---\nname: al-pr-review\n---\nMethod.",
      source: "repo",
    });
    expect(asked[0]?.method?.skills.bugs.source).toBe("built-in");
    expect(asked[0]?.method?.rules.names).toBe("No names.");
    expect(latest?.method).toMatchObject({
      skills: { review: { path: "al-pr-review/SKILL.md", commit: "c1", source: "repo" } },
      editedRules: ["names"],
    });
  });

  it("saves a round, and ticks only the technical Fix now findings", async () => {
    const { run, comments, asked } = await setup(firstRound);
    const { latest, run: going } = await run();
    expect(going).toBeNull();
    expect(asked[0]).toMatchObject({
      round: 1,
      previous: null,
      skip: [{ pr: 1, reason: "It is merged." }],
    });
    expect(latest?.number).toBe(1);
    expect(latest?.findings.map((f) => [f.label, f.pr, f.commentState])).toEqual([
      ["r1-1", 2, "pending"],
      ["r1-2", 3, "pending"],
      ["r1-3", 3, null],
      ["r1-4", 3, null],
    ]);
    const pending = await comments();
    expect(pending.map((c) => [c.pr, c.body, c.findingId, c.commitOid])).toEqual([
      [2, "Comment r1-1", latest?.findings[0]?.id, demo.heads[2]],
      [3, "Comment r1-2", latest?.findings[1]?.id, demo.heads[3]],
    ]);
    // A review writes nothing on GitHub.
    expect(demo.github.calls.filter((c) => /approve|submit/.test(c.query))).toEqual([]);
  });

  it("ticks and unticks a finding, and keeps an edit", async () => {
    const { run, state, tick, comments, send } = await setup(firstRound);
    const { latest } = await run();
    const [first, , product] = latest?.findings ?? [];
    if (!first || !product) throw new Error("No findings");
    expect((await tick(product, true)).status).toBe(200);
    expect((await comments()).map((c) => c.findingId)).toContain(product.id);
    const comment = (await comments()).find((c) => c.findingId === first.id);
    await send("PATCH", `/api/comments/${comment?.id}`, { body: "My own words." });
    await tick(first, false);
    expect((await comments()).some((c) => c.findingId === first.id)).toBe(false);
    await tick(first, true);
    expect((await comments()).find((c) => c.findingId === first.id)?.body).toBe("My own words.");
    // Removing the comment in the review box unticks the finding.
    const again = (await comments()).find((c) => c.findingId === first.id);
    await send("DELETE", `/api/comments/${again?.id}`);
    expect((await state()).latest?.findings[0]?.commentState).toBeNull();
    expect((await send("PATCH", "/api/findings/nope", { ticked: true })).status).toBe(404);
    expect((await send("PATCH", `/api/findings/${first.id}`, {})).status).toBe(400);
  });

  it("approves the stack with each PR's own comments, one review per PR", async () => {
    const { run, comments, approve, state, tick } = await setup(firstRound);
    await run();
    const pending = await comments();
    const response = await approve(
      ([2, 3] as const).map((n) => ({
        number: n,
        headOid: demo.heads[n],
        commentIds: pending.filter((c) => c.pr === n).map((c) => c.id),
      })),
    );
    const body = (await response.json()) as ApproveResponse;
    expect(body.results.map((r) => [r.number, r.ok])).toEqual([
      [2, true],
      [3, true],
    ]);
    const sent = demo.github.calls.filter((c) => c.query === "submit-review");
    expect(sent.map((c) => c.variables)).toMatchObject([
      { id: "PR_2", event: "APPROVE", body: "", threads: [{ line: 1, body: "Comment r1-1" }] },
      { id: "PR_3", event: "APPROVE", body: "", threads: [{ line: 1, body: "Comment r1-2" }] },
    ]);
    const { latest } = await state();
    const posted = latest?.findings.find((f) => f.label === "r1-1");
    expect(posted?.commentState).toBe("posted");
    expect(posted?.commentUrl).toContain("/pull/2#pullrequestreview-1");
    expect((await tick(posted as ReviewFinding, false)).status).toBe(409);
  });

  it("sends nothing on any PR when one has new commits, or a comment is not that PR's", async () => {
    const { run, comments, approve } = await setup(firstRound);
    await run();
    const [two, three] = await comments();
    const pr = (n: 2 | 3, id?: string) => ({
      number: n,
      headOid: demo.heads[n],
      commentIds: id ? [id] : [],
    });
    expect((await approve([pr(2, two?.id), pr(3, two?.id)])).status).toBe(409);
    await pushTo(3, "b3");
    const moved = await approve([pr(2, two?.id), pr(3, three?.id)]);
    expect(moved.status).toBe(409);
    expect(((await moved.json()) as { error: string }).error).toContain("#3 has new commits");
    expect(demo.github.calls.filter((c) => /approve|submit/.test(c.query))).toEqual([]);
    expect((await comments()).every((c) => c.state === "pending")).toBe(true);
  });

  it("starts a later round from the last one, and moves the comments with it", async () => {
    let round = 0;
    const { run, comments, asked, start, send, state } = await setup((request) => {
      round += 1;
      if (round === 1) return firstRound(request);
      return outcome(
        request,
        [
          finding(request.report, 3, "r2-1"),
          ...carried(request, { "r1-1": "open", "r1-2": "fixed" }),
        ],
        { changed: "New code.", seen: { hunks: ["hunk_2"], comments: ["c"] } },
      );
    });
    const first = (await run()).latest;
    await pushTo(3, "b3");
    // One press reads the new commits first, then reviews them.
    const early = await start();
    expect(early.status).toBe(202);
    expect(((await early.json()) as ReviewRunsResponse).run).toEqual({
      status: "running",
      progress: "Reading the new commits",
      error: null,
    });
    let after = await state();
    for (let i = 0; i < 200 && after.run; i++) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      after = await state();
    }
    expect(after.run).toBeNull();
    const { latest } = after;
    expect(asked[1]?.previous).toMatchObject({
      heads: first?.heads,
      seen: { hunks: ["hunk_1"] },
    });
    expect(latest).toMatchObject({ number: 2, changed: "New code." });
    expect(latest?.findings.map((f) => [f.label, f.status, f.commentState])).toEqual([
      ["r2-1", "new", "pending"],
      ["r1-1", "open", "pending"],
      ["r1-2", "fixed", null],
      ["r1-3", "open", null],
      ["r1-4", "open", null],
    ]);
    const now = await comments();
    expect(now.map((c) => c.body).sort()).toEqual(["Comment r1-1", "Comment r2-1"]);
    expect(now.find((c) => c.pr === 3)?.commitOid).not.toBe(demo.heads[3]);
    // A finding of the old round cannot be ticked on the new one.
    const old = first?.findings[2];
    expect((await send("PATCH", `/api/findings/${old?.id}`, { ticked: true })).status).toBe(409);
  }, 20_000);

  it("keeps the round when nothing is new, and says when it looked", async () => {
    let round = 0;
    const { run, comments } = await setup((request) => {
      round += 1;
      if (round === 1) return firstRound(request);
      return outcome(
        request,
        carried(request, { "r1-1": "new", "r1-2": "new", "r1-3": "new", "r1-4": "new" }),
        { reviewed: false },
      );
    });
    const first = (await run()).latest;
    const again = (await run()).latest;
    expect(again?.id).toBe(first?.id);
    expect(again?.number).toBe(1);
    expect(again?.checkedAt).not.toBeNull();
    expect(again?.findings.map((f) => f.commentState)).toEqual(["pending", "pending", null, null]);
    expect(await comments()).toHaveLength(2);
  });

  it("leaves out a PR you approved, and says so when none is left", async () => {
    const approved = (n: 2 | 3, commit: string) => {
      demo.github.reviews[n] = [
        { by: "reviewer", state: "APPROVED", commit, submittedAt: "2026-10-01T10:00:00Z" },
      ];
    };
    const { run, start, asked } = await setup((request) => outcome(request, []));
    // An approval of an older commit counts too: it is never reviewed again.
    approved(2, "0000000");
    await run();
    expect(asked[0]?.skip).toEqual([
      { pr: 1, reason: "It is merged." },
      { pr: 2, reason: "You approved it." },
    ]);
    approved(3, demo.heads[3]);
    expect((await start()).status).toBe(409);
    expect(asked).toHaveLength(1);
  });

  it("says why a run failed, and starts clean the next time", async () => {
    let fail = true;
    const { run, state } = await setup((request) => {
      if (fail) throw new Error("The review is too long to finish.");
      return firstRound(request);
    });
    expect((await run()).run).toEqual({
      status: "failed",
      progress: null,
      error: "The review is too long to finish.",
    });
    fail = false;
    await run();
    expect(await state()).toMatchObject({ run: null, latest: { number: 1 } });
  });

  it("refuses a repo whose settings keep its code from Claude", async () => {
    const { start, asked } = await setup(firstRound, { allowed: false });
    expect((await start()).status).toBe(403);
    expect(asked).toEqual([]);
  });

  it("marks a review that a restart cut off as failed", async () => {
    const { db, change, state } = await setup(firstRound);
    const row = db.select().from(changes).where(eq(changes.id, change.id)).get();
    db.insert(reviewRounds)
      .values({
        id: "rvw_x",
        changeId: row?.id ?? "",
        number: 1,
        status: "running",
        createdAt: new Date(),
      })
      .run();
    new ReviewQueue(db, () => {
      throw new Error("Not used.");
    });
    expect((await state()).run?.error).toBe("Strata restarted before this review finished.");
  });
});
