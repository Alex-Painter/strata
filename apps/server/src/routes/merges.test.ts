import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { MergeResponse } from "@strata/core/model";
import { type FakeGitHub, fakeGitHub, prNode } from "@strata/engine/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../app.js";
import { AssignedSearch } from "../assigned.js";
import { loadConfig } from "../config.js";
import { openDatabase } from "../db/client.js";
import { engineFactory } from "../engines.js";
import { Jobs } from "../jobs.js";
import { RunQueue } from "../runs.js";

const migrations = fileURLToPath(new URL("../../drizzle", import.meta.url));
const ORIGIN = "http://localhost:5173";
const oid = (n: number) => String(n).repeat(40).slice(0, 40);

let dataDir: string;
const closers: Array<() => Promise<void> | void> = [];
beforeEach(async () => {
  dataDir = await mkdtemp(path.join(os.tmpdir(), "strata-merge-"));
});
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
  await rm(dataDir, { recursive: true, force: true });
});

/** #1 on main and #2 on it, both the token user's. */
function setup() {
  const github: FakeGitHub = fakeGitHub(
    "acme/app",
    [
      prNode(1, oid(1), {
        author: { login: "alex" },
        reviewers: {
          nodes: [
            { state: "COMMENTED", author: { __typename: "User", login: "maya", avatarUrl: null } },
          ],
        },
      }),
      prNode(2, oid(2), { author: { login: "alex" }, baseRefName: "b1" }),
    ],
    { viewer: "alex" },
  );
  const config = loadConfig({ NODE_ENV: "test", DEV_AUTH_BYPASS: "1", DATA_DIR: dataDir });
  const { db, close } = openDatabase(":memory:", migrations);
  const engineFor = engineFactory(config, db, {
    githubPort: github,
    gitRemote: () => dataDir,
    log: () => {},
  });
  const runs = new RunQueue(db, engineFor);
  const assigned = new AssignedSearch(db, engineFor, runs, []);
  closers.push(async () => {
    await runs.idle();
    close();
  });
  const app = createApp({ config, db, oauth: null, engineFor, runs, assigned, jobs: new Jobs() });
  const merge = (body: unknown, headers: Record<string, string> = {}) =>
    app.request("/api/repos/acme/app/merge", {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN, ...headers },
      body: JSON.stringify(body),
    });
  const writes = () => github.calls.filter((c) => c.query === "merge" || c.query === "retarget");
  const reRequest = (body: unknown, headers: Record<string, string> = {}) =>
    app.request("/api/repos/acme/app/prs/1/request-review", {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN, ...headers },
      body: JSON.stringify(body),
    });
  return { github, merge, writes, reRequest };
}

describe("POST /api/repos/:owner/:name/merge", () => {
  it("merges a stack of your PRs from the bottom up", async () => {
    const { github, merge } = setup();
    const response = await merge({
      prs: [
        { number: 1, headOid: oid(1) },
        { number: 2, headOid: oid(2) },
      ],
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as MergeResponse;
    expect(body.results.map((r) => [r.number, r.ok])).toEqual([
      [1, true],
      [2, true],
    ]);
    expect(github.prs.map((pr) => pr.state)).toEqual(["MERGED", "MERGED"]);
  });

  it("refuses, sending nothing, when a PR has new commits", async () => {
    const { merge, writes } = setup();
    const response = await merge({ prs: [{ number: 1, headOid: oid(7) }] });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: "#1 has new commits. Look at it again before you merge.",
    });
    expect(writes()).toEqual([]);
  });

  it("takes a merge only from Strata's own page, as JSON, in a known shape", async () => {
    const { merge, writes } = setup();
    const prs = [{ number: 1, headOid: oid(1) }];
    expect((await merge({ prs }, { origin: "https://evil.example" })).status).toBe(403);
    expect((await merge({ prs }, { "content-type": "text/plain" })).status).toBe(403);
    expect((await merge({ prs: [] })).status).toBe(400);
    expect((await merge({ prs: [...prs, ...prs] })).status).toBe(400);
    expect(writes()).toEqual([]);
  });
});

describe("POST /api/repos/:owner/:name/prs/:number/request-review", () => {
  it("re-requests a review from someone who reviewed, only from Strata's page", async () => {
    const { github, reRequest } = setup();
    expect((await reRequest({ logins: ["maya"] }, { origin: "https://evil.example" })).status).toBe(
      403,
    );
    expect((await reRequest({ logins: ["sam"] })).status).toBe(409);
    expect(github.calls.some((c) => c.query === "request-reviews")).toBe(false);
    expect((await reRequest({ logins: ["maya"] })).status).toBe(200);
    expect(github.requests[1]?.reviewers).toEqual(["maya"]);
  });
});
