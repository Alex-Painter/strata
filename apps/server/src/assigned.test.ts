import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path, { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  AssignedStatus,
  AuthoredResponse,
  ChangeDetail,
  ChangeSummary,
  OpenCommentsResponse,
} from "@strata/core/model";
import { type Engine, type EngineConfig, settingsPath } from "@strata/engine";
import { type DemoRepo, demoRepo, StackRepo } from "@strata/engine/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "./app.js";
import { AssignedSearch } from "./assigned.js";
import { backfillTitles } from "./change-store.js";
import { loadConfig } from "./config.js";
import { openDatabase } from "./db/client.js";
import {
  changes as changesTable,
  reports as reportsTable,
  runs as runsTable,
} from "./db/schema.js";
import { engineFactory } from "./engines.js";
import { Jobs } from "./jobs.js";
import { RunQueue } from "./runs.js";

type Claude = NonNullable<EngineConfig["anthropicClient"]>;

const migrations = fileURLToPath(new URL("../drizzle", import.meta.url));
const USER = "usr_dev";

let remote: StackRepo;
let demo: DemoRepo;
let dataDir: string;
const closers: Array<() => Promise<void> | void> = [];
beforeEach(async () => {
  remote = await StackRepo.create();
  demo = await demoRepo(remote);
  demo.github.viewer = "alex";
  dataDir = await mkdtemp(path.join(os.tmpdir(), "strata-assigned-"));
});
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
  await remote.remove();
  await rm(dataDir, { recursive: true, force: true });
});

function setup(
  options: { wrap?: (engine: Engine) => Engine; engine?: Partial<EngineConfig> } = {},
) {
  const config = loadConfig({ NODE_ENV: "test", DEV_AUTH_BYPASS: "1", DATA_DIR: dataDir });
  const { db, close } = openDatabase(":memory:", migrations);
  const real = engineFactory(config, db, {
    githubPort: demo.github,
    gitRemote: () => remote.dir,
    now: () => new Date(Date.UTC(2026, 9, 2)),
    log: () => {},
    ...options.engine,
  });
  const { wrap } = options;
  const engineFor = wrap ? (userId: string) => wrap(real(userId)) : real;
  const runs = new RunQueue(db, engineFor);
  const assigned = new AssignedSearch(db, engineFor, runs, ["acme/app"]);
  closers.push(async () => {
    await runs.idle();
    close();
  });
  const app = createApp({
    config,
    db,
    oauth: null,
    engineFor,
    runs,
    assigned,
    jobs: new Jobs(60_000),
  });
  const list = async () => {
    const res = await app.request("/api/changes");
    return ((await res.json()) as ChangeSummary[]).sort((a, b) => a.input.localeCompare(b.input));
  };
  const runCount = () => db.select().from(runsTable).all().length;
  return { app, db, runs, assigned, list, runCount };
}

/** Each Change as its input, your PRs and whether it waits on you. */
const shape = (list: ChangeSummary[]) =>
  list.map((c) => [c.input, c.origin, c.yours.map((pr) => [pr.number, pr.active]), c.waiting]);

describe("the assignment search", () => {
  it("makes the same Change for a lone PR, one PR in a stack, or every PR in it", async () => {
    demo.github.requests = {
      4: { assignees: ["alex"] },
      // #2 and #3 are on one path, so they share its Change.
      2: { reviewers: ["alex"] },
      3: { teams: [{ slug: "acme/backend", members: ["alex"] }] },
      // #6 is one side of a fork.
      6: { assignees: ["alex"] },
    };
    const { assigned, list, runs, runCount } = setup();

    await assigned.search(USER);

    expect(shape(await list())).toEqual([
      [
        "acme/app#2",
        "assigned",
        [
          [2, true],
          [3, true],
        ],
        true,
      ],
      ["acme/app#4", "assigned", [[4, true]], true],
      ["acme/app#6", "assigned", [[6, true]], true],
    ]);
    const changes = await list();
    expect(changes[0]?.yours[1]?.reasons).toEqual([
      {
        kind: "review-requested",
        direct: false,
        teams: ["acme/backend"],
        // When the team was asked, kept for the Requested column.
        requestedAt: expect.stringMatching(/^2026-10-01T00:\d\d:00Z$/),
      },
    ]);
    // One run per Change, not per PR.
    expect(runCount()).toBe(3);
    await runs.idle();
    expect(assigned.status(USER)).toMatchObject({ running: false, errors: [] });
  });

  it("covers the whole stack when you're on one PR in it", async () => {
    // #3 is the top of #1-#2-#3; #5 is the bottom of a fork whose newest tip is #7.
    demo.github.requests = { 3: { assignees: ["alex"] }, 5: { assignees: ["alex"] } };
    const { assigned, db } = setup();
    await assigned.search(USER);
    const paths = db
      .select()
      .from(changesTable)
      .all()
      .map((row) => [row.rootPr, row.tipPr])
      .sort();
    expect(paths).toEqual([
      [1, 3],
      [5, 7],
    ]);
  });

  it("runs again only once a head moves", async () => {
    demo.github.requests = { 4: { assignees: ["alex"] } };
    const { assigned, runs, runCount } = setup();
    await assigned.search(USER);
    await runs.idle();
    await assigned.search(USER);
    expect(runCount()).toBe(1);

    const moved = await remote.commit("b4");
    await remote.holdPr(4, moved);
    const pr4 = demo.github.prs.find((pr) => pr.number === 4);
    Object.assign(pr4 ?? {}, { headRefOid: moved, updatedAt: "2026-10-01T23:59:00Z" });
    await assigned.search(USER);
    expect(runCount()).toBe(2);
  });

  it("leaves Claude's summaries until you open the Change, then runs it again with them", async () => {
    const path = settingsPath(dataDir, "acme/app");
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify({ sendCodeToAnthropic: true }));
    const systems: string[] = [];
    const client = {
      messages: {
        create: async (body: { system: string }) => {
          systems.push(body.system);
          const answer = { name: "Cache forecasts", summary: [], sections: [], files: [] };
          return {
            stop_reason: "end_turn",
            content: [{ type: "text", text: JSON.stringify(answer), citations: null }],
          };
        },
      },
    } as unknown as Claude;
    demo.github.requests = { 4: { assignees: ["alex"] } };
    const { app, assigned, runs, runCount, list } = setup({
      engine: { anthropicClient: client, recordUsage: () => {} },
    });
    const open = async () => {
      const res = await app.request(`/api/changes/${(await list())[0]?.id}`);
      return (await res.json()) as ChangeDetail;
    };

    await assigned.search(USER);
    await runs.idle();
    expect(systems).toEqual([]);
    const bottomTitle = (await list())[0]?.title;

    // Reading ahead of a click starts nothing: no run, so no Claude call.
    const ahead = await app.request(`/api/changes/${(await list())[0]?.id}?prefetch=1`);
    expect(((await ahead.json()) as ChangeDetail).report?.analysis.summariesDeferred).toBe(true);
    await runs.idle();
    expect(systems).toEqual([]);
    expect(runCount()).toBe(1);

    const opened = await open();
    expect(opened.report?.analysis.summariesDeferred).toBe(true);
    expect(opened.run?.status).toBe("queued");
    await runs.idle();
    expect(systems.length).toBeGreaterThan(0);
    const full = await open();
    expect(full.report?.analysis.summariesDeferred).toBeUndefined();
    expect(full.change.title).toBe("Cache forecasts");
    expect(runCount()).toBe(2);

    // A head moves: the new run leaves the summaries out again, and keeps Claude's name.
    const moved = await remote.commit("b4");
    await remote.holdPr(4, moved);
    const pr4 = demo.github.prs.find((pr) => pr.number === 4);
    Object.assign(pr4 ?? {}, { headRefOid: moved, updatedAt: "2026-10-01T23:59:00Z" });
    const asked = systems.length;
    await assigned.search(USER);
    await runs.idle();
    expect(systems.length).toBe(asked);
    expect((await list())[0]?.title).toBe("Cache forecasts");
    expect(bottomTitle).not.toBe("Cache forecasts");
    expect(runCount()).toBe(3);
  });

  it("does not run again on each poll after a run with Claude fails", async () => {
    const path = settingsPath(dataDir, "acme/app");
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify({ sendCodeToAnthropic: true }));
    demo.github.requests = { 4: { assignees: ["alex"] } };
    let fail = false;
    const { app, assigned, runs, runCount, list } = setup({
      engine: { anthropicClient: {} as Claude, recordUsage: () => {} },
      wrap: (engine) => ({
        ...engine,
        analyzeChange: (input, options) => {
          if (fail) return Promise.reject(new Error("Claude is down"));
          return engine.analyzeChange(input, options);
        },
      }),
    });
    await assigned.search(USER);
    await runs.idle();
    fail = true;
    const id = (await list())[0]?.id;
    await app.request(`/api/changes/${id}`);
    await runs.idle();
    await app.request(`/api/changes/${id}`);
    await app.request(`/api/changes/${id}`);
    expect(runCount()).toBe(2);
  });

  it("makes and runs a Change for a PR you've reviewed, which doesn't wait on you even if assigned", async () => {
    demo.github.requests = {
      4: { reviewedBy: ["alex"] },
      6: { reviewedBy: ["alex"], assignees: ["alex"] },
    };
    const { assigned, list, runCount } = setup();
    await assigned.search(USER);
    expect(shape(await list())).toEqual([
      ["acme/app#4", "assigned", [[4, true]], false],
      ["acme/app#6", "assigned", [[6, true]], false],
    ]);
    expect((await list())[0]?.yours[0]?.reasons).toEqual([{ kind: "reviewed" }]);
    expect(runCount()).toBe(2);
  });

  it("keeps the stack's name when it searches again", async () => {
    demo.github.requests = { 4: { assignees: ["alex"] } };
    const { db, runs, assigned, list } = setup();
    await assigned.search(USER);
    await runs.idle();
    // A finished run gave the Change the name Claude wrote for the stack.
    db.update(changesTable).set({ title: "A name for the stack" }).run();
    await assigned.search(USER);
    expect((await list()).map((change) => change.title)).toEqual(["A name for the stack"]);
  });

  it("gives a Change the name from its latest report with summaries again at start", async () => {
    demo.github.requests = { 4: { assignees: ["alex"] } };
    const { db, runs, assigned, list } = setup();
    await assigned.search(USER);
    await runs.idle();
    const titles = async () => (await list()).map((change) => change.title);
    // The search's run has no summaries, thus only the bottom PR's title: it keeps Claude's name.
    db.update(changesTable).set({ title: "A name for the stack" }).run();
    backfillTitles(db);
    expect(await titles()).toEqual(["A name for the stack"]);

    // A run with summaries carries Claude's name, which comes back over an old search's title.
    const [report] = db.select().from(reportsTable).all();
    if (!report) throw new Error("The run saved no report.");
    const body = JSON.parse(report.body);
    body.change.title = "Claude's name";
    body.summary = [{ text: "It adds a cache.", confidence: "high", evidence: [] }];
    db.update(reportsTable)
      .set({ body: JSON.stringify(body) })
      .run();
    db.update(changesTable).set({ title: "A title that an old search wrote" }).run();
    backfillTitles(db);
    expect(await titles()).toEqual(["Claude's name"]);
  });

  it("stops waiting on you once every open PR on the path is approved, but not by a bot alone", async () => {
    // #2 asks for your review; its path is #1-#2-#3.
    demo.github.requests = { 2: { reviewers: ["alex"] } };
    const { assigned, list } = setup();
    await assigned.search(USER);

    const pr = (n: number) => {
      const found = demo.github.prs.find((p) => p.number === n);
      if (!found) throw new Error(`The demo repo has no #${n}.`);
      return found;
    };
    // #1 is merged. GitHub approves #2. Only a bot approved #3, which GitHub does not count.
    pr(2).reviewDecision = "APPROVED";
    pr(3).reviewDecision = "REVIEW_REQUIRED";
    pr(3).latestOpinionatedReviews = { nodes: [{ state: "APPROVED" }] };
    // The list reads the PRs' status from GitHub again; your review request stays.
    const [change] = await list();
    expect(change?.waiting).toBe(false);
    expect(change?.yours.map((y) => y.active)).toEqual([true]);
    expect(change?.prs.map((p) => [p.number, p.state, p.review, p.latestReview])).toEqual([
      [1, "merged", null, null],
      [2, "open", "approved", null],
      [3, "open", "review-required", "approved"],
    ]);
  });

  it("keeps waiting on you while only a bot approved an open PR", async () => {
    demo.github.requests = { 2: { reviewers: ["alex"] } };
    const { assigned, list } = setup();
    await assigned.search(USER);
    const pr = (n: number) => {
      const found = demo.github.prs.find((p) => p.number === n);
      if (!found) throw new Error(`The demo repo has no #${n}.`);
      return found;
    };
    const face = (login: string, bot: boolean) => ({
      __typename: bot ? "Bot" : "User",
      login,
      avatarUrl: null,
    });
    // GitHub's decision approves both, but on #3 only a bot did.
    pr(2).reviewDecision = "APPROVED";
    pr(3).reviewDecision = "APPROVED";
    pr(2).reviewers = { nodes: [{ state: "APPROVED", author: face("maya", false) }] };
    pr(3).reviewers = { nodes: [{ state: "APPROVED", author: face("review-bot", true) }] };
    const [change] = await list();
    expect(change?.waiting).toBe(true);
  });

  it("keeps waiting on you while one open PR is not approved", async () => {
    demo.github.requests = { 2: { reviewers: ["alex"] } };
    for (const p of demo.github.prs) {
      if (p.number <= 3) p.reviewDecision = "APPROVED";
    }
    const third = demo.github.prs.find((p) => p.number === 3);
    if (!third) throw new Error("The demo repo has no #3.");
    // Someone asks for changes on #3 after GitHub approved it.
    third.latestOpinionatedReviews = {
      nodes: [{ state: "APPROVED" }, { state: "CHANGES_REQUESTED" }],
    };
    const { assigned, list } = setup();
    await assigned.search(USER);
    expect((await list()).map((c) => c.waiting)).toEqual([true]);
  });

  it("keeps a Change once GitHub stops listing its PR, no longer waiting", async () => {
    demo.github.requests = { 4: { assignees: ["alex"] } };
    const { assigned, list } = setup();
    await assigned.search(USER);
    demo.github.requests = {};
    await assigned.search(USER);
    expect(shape(await list())).toEqual([["acme/app#4", "assigned", [[4, false]], false]]);
  });

  it("stops waiting on you once the PR closes, even while search still lists it", async () => {
    demo.github.requests = { 4: { assignees: ["alex"] } };
    const { assigned, list } = setup();
    await assigned.search(USER);
    const pr4 = demo.github.prs.find((p) => p.number === 4);
    if (!pr4) throw new Error("The demo repo has no #4.");
    pr4.state = "CLOSED";
    demo.github.staleSearch = new Set([4]);
    // The list reads #4's status again before the next search runs.
    expect(shape(await list())).toEqual([["acme/app#4", "assigned", [[4, true]], false]]);
    // The search reads #4's state too, so it no longer counts it.
    await assigned.search(USER);
    expect(shape(await list())).toEqual([["acme/app#4", "assigned", [[4, false]], false]]);
  });

  it("joins a Change typed in by hand, which stays yours", async () => {
    demo.github.requests = { 3: { assignees: ["alex"] } };
    const { app, assigned, list, runs, runCount } = setup();
    const res = await app.request("/api/changes", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ input: "acme/app#2" }),
    });
    expect(res.status).toBe(201);
    await runs.idle();
    await assigned.search(USER);
    expect(shape(await list())).toEqual([["acme/app#2", "added", [[3, true]], true]]);
    // Nothing moved since the run it already had.
    expect(runCount()).toBe(1);
  });

  it("reports a PR it couldn't make a Change for, and carries on", async () => {
    demo.github.requests = { 4: { assignees: ["alex"] }, 6: { assignees: ["alex"] } };
    const { assigned, list } = setup({
      wrap: (engine) => ({
        ...engine,
        resolveChange: (input, options) =>
          input.kind === "stack-of" && "pr" in input.seed && input.seed.pr === 4
            ? Promise.reject(new Error("no luck"))
            : engine.resolveChange(input, options),
      }),
    });
    await assigned.search(USER);
    expect(shape(await list())).toEqual([["acme/app#6", "assigned", [[6, true]], true]]);
    expect(assigned.status(USER).errors).toEqual(["acme/app#4: no luck"]);
  });

  it("answers its status and starts a search on request", async () => {
    demo.github.requests = { 4: { assignees: ["alex"] } };
    const { app, assigned, list } = setup();
    const res = await app.request("/api/assigned/search", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(res.status).toBe(202);
    expect(((await res.json()) as AssignedStatus).repos).toEqual(["acme/app"]);
    await assigned.search(USER);
    const status = (await (await app.request("/api/assigned")).json()) as AssignedStatus;
    expect(status).toMatchObject({ running: false, errors: [] });
    expect(status.lastFinishedAt).not.toBeNull();
    expect((await list()).map((c) => c.input)).toEqual(["acme/app#4"]);
  });

  it("lists the open PRs that you opened, and makes no Change for them", async () => {
    const mine = demo.github.prs.filter((pr) => pr.number === 4 || pr.number === 5);
    for (const pr of mine) pr.author = { login: "alex" };
    const { app, list } = setup();
    const res = await app.request("/api/repos/acme/app/authored");
    expect(res.status).toBe(200);
    const body = (await res.json()) as AuthoredResponse;
    expect(body).toMatchObject({ repo: "acme/app", viewer: "alex" });
    expect(body.prs.map((pr) => pr.number).sort()).toEqual(
      mine
        .filter((pr) => pr.state === "OPEN")
        .map((pr) => pr.number)
        .sort(),
    );
    expect(await list()).toEqual([]);
  });

  it("lists the open comments that people left on your PRs, with rule levels and no key", async () => {
    demo.github.openThreads[4] = [
      {
        id: "T1",
        path: "a.py",
        line: 1,
        comments: [{ by: "maya", body: "nit: rename", at: "2026-12-29T10:00:00Z" }],
      },
      {
        id: "T2",
        path: "a.py",
        line: 2,
        comments: [{ by: "maya", body: "This loses rows.", at: "2026-12-29T10:00:00Z" }],
      },
    ];
    const { app } = setup();
    const res = await app.request("/api/repos/acme/app/open-comments?prs=4");
    expect(res.status).toBe(200);
    const body = (await res.json()) as OpenCommentsResponse;
    expect(body.comments.map((c) => [c.id, c.level])).toEqual([
      ["T1", "low"],
      ["T2", null],
    ]);
    expect((await app.request("/api/repos/acme/app/open-comments")).status).toBe(400);
  });
});
