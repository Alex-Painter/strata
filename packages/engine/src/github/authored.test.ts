import { describe, expect, it } from "vitest";
import { fakeGitHub, prNode } from "../testing/fake-github.js";
import { findAuthored } from "./authored.js";

const oid = (n: number) => String(n).repeat(40).slice(0, 40);

describe("findAuthored", () => {
  it("finds your open PRs, newest update first, with their review and checks", async () => {
    const github = fakeGitHub(
      "acme/app",
      [
        prNode(1, oid(1), { author: { login: "Alex" }, updatedAt: "2026-10-03T00:00:00Z" }),
        prNode(2, oid(2), {
          author: { login: "alex" },
          isDraft: true,
          reviewDecision: "CHANGES_REQUESTED",
          commits: { nodes: [{ commit: { statusCheckRollup: { state: "ERROR" } } }] },
          updatedAt: "2026-10-05T00:00:00Z",
        }),
        prNode(3, oid(3), { author: { login: "alex" }, state: "MERGED" }),
        prNode(4, oid(4), { author: { login: "sam" } }),
        prNode(5, oid(5), { author: { login: "alex" }, updatedAt: "2026-10-04T00:00:00Z" }),
      ],
      { viewer: "alex", pageSize: 2 },
    );
    github.mergeable[1] = "CONFLICTING";

    const found = await findAuthored(github, "acme/app");

    expect(found.viewer).toBe("alex");
    expect(found.prs.map((pr) => pr.number)).toEqual([2, 5, 1]);
    expect(found.prs[0]).toMatchObject({
      title: "PR 2",
      author: "alex",
      state: "open",
      draft: true,
      review: "changes-requested",
      checks: "failure",
      merge: {
        headOid: oid(2),
        headRef: "b2",
        baseRef: "main",
        onTrunk: true,
        mergeable: "mergeable",
      },
    });
    expect(found.prs[2]?.merge?.mergeable).toBe("conflicting");
    expect(new Set(github.calls.map((call) => call.variables.q))).toEqual(
      new Set(["repo:acme/app is:pr is:open author:alex"]),
    );
  });

  it("names the required checks that GitHub still waits for on a blocked PR", async () => {
    const github = fakeGitHub("acme/app", [
      prNode(7, "h7", {
        author: { login: "alex" },
        reviewDecision: "APPROVED",
        commits: { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS" } } }] },
      }),
      prNode(8, "h8", { author: { login: "alex" }, reviewDecision: "APPROVED" }),
    ]);
    github.viewer = "alex";
    github.mergeState[7] = "BLOCKED";
    github.requiredChecks = ["CI success", "build"];
    github.checkRuns[7] = [{ name: "build", conclusion: "SUCCESS" }];
    const { prs } = await findAuthored(github, "acme/app");
    const seven = prs.find((p) => p.number === 7);
    expect(seven?.merge?.state).toBe("blocked");
    expect(seven?.merge?.missingChecks).toEqual(["CI success"]);
    // Only the blocked PR costs a second request.
    expect(github.calls.filter((c) => c.query === "required-checks")).toHaveLength(1);
    expect(prs.find((p) => p.number === 8)?.merge?.state).toBe("clean");
  });

  it("leaves out a PR that search still lists as open after it closed or merged", async () => {
    const github = fakeGitHub(
      "acme/app",
      [
        prNode(1, oid(1), { author: { login: "alex" } }),
        prNode(2, oid(2), { author: { login: "alex" }, state: "CLOSED" }),
        prNode(3, oid(3), { author: { login: "alex" }, state: "MERGED" }),
      ],
      { viewer: "alex" },
    );
    github.staleSearch = new Set([2, 3]);

    const found = await findAuthored(github, "acme/app");

    expect(found.prs.map((pr) => pr.number)).toEqual([1]);
  });

  it("returns no PRs when you opened none", async () => {
    const github = fakeGitHub("acme/app", [prNode(1, oid(1))], { viewer: "alex" });
    expect((await findAuthored(github, "acme/app")).prs).toEqual([]);
  });
});
