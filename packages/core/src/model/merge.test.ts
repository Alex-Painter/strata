import { describe, expect, it } from "vitest";
import type { AuthoredPr, PathPr } from "./api.js";
import { mergeBlock, mergePlan } from "./merge.js";

const pr = (number: number, fields: Partial<AuthoredPr> = {}): AuthoredPr => ({
  number,
  title: `PR ${number}`,
  url: `https://github.com/acme/app/pull/${number}`,
  updatedAt: "2026-12-01T00:00:00Z",
  createdAt: "2026-12-01T00:00:00Z",
  author: "alex",
  state: "open",
  draft: false,
  review: "approved",
  checks: "success",
  reviewers: [{ login: "maya", avatarUrl: null, bot: false, state: "approved" }],
  merge: {
    headOid: `h${number}`,
    headRef: `b${number}`,
    baseRef: number === 1 ? "main" : `b${number - 1}`,
    onTrunk: number === 1,
    mergeable: "mergeable",
  },
  ...fields,
});
const yours = (...prs: AuthoredPr[]) => new Map(prs.map((p) => [p.number, p]));

describe("mergeBlock", () => {
  it("lets an approved PR with passing checks and no conflicts merge", () => {
    expect(mergeBlock(pr(1))).toBeNull();
    expect(mergeBlock(pr(1, { checks: null }))).toBeNull();
  });

  it("says why GitHub's status stops a merge", () => {
    expect(mergeBlock(pr(1, { draft: true }))?.message).toBe("#1 is a draft.");
    expect(mergeBlock(pr(1, { review: "review-required" }))?.message).toBe(
      "#1 waits for a person's approval.",
    );
    expect(mergeBlock(pr(1, { review: "changes-requested" }))?.message).toBe(
      "#1 has changes requested.",
    );
    expect(mergeBlock(pr(1, { checks: "failure" }))?.message).toBe("#1 has failing checks.");
    expect(mergeBlock(pr(1, { checks: "pending" }))?.message).toBe("#1 has checks still running.");
    const conflicting = pr(1);
    if (conflicting.merge) conflicting.merge.mergeable = "conflicting";
    expect(mergeBlock(conflicting)?.message).toBe("#1 has merge conflicts.");
    expect(mergeBlock(pr(1, { merge: undefined }))?.message).toBe(
      "Strata has no merge status for #1 yet.",
    );
  });

  it("follows GitHub's merge state, branch rules included", () => {
    const withState = (fields: Partial<NonNullable<AuthoredPr["merge"]>>) => {
      const p = pr(1);
      if (p.merge) Object.assign(p.merge, fields);
      return p;
    };
    expect(mergeBlock(withState({ state: "clean" }))).toBeNull();
    expect(mergeBlock(withState({ state: "unstable" }))).toBeNull();
    expect(mergeBlock(withState({ state: "blocked", missingChecks: ["CI success"] }))).toEqual({
      kind: "checks-missing",
      message:
        '#1 needs the required check "CI success" to pass on its latest commit. It has not passed yet.',
    });
    expect(mergeBlock(withState({ state: "blocked" }))?.kind).toBe("blocked");
    expect(mergeBlock(withState({ state: "behind" }))?.message).toBe(
      "#1 is behind main, and a branch rule wants it up to date. Update the branch on GitHub.",
    );
    // A blocked PR is Open, not Ready to merge.
    const blocked = withState({ state: "blocked", missingChecks: ["CI success"] });
    expect(mergePlan([blocked], yours(blocked)).group).toBe("open");
    // A stack with a blocked PR above cannot merge as a whole.
    const top = pr(2);
    if (top.merge) Object.assign(top.merge, { state: "blocked", missingChecks: ["CI success"] });
    const plan = mergePlan([pr(1), top], yours(pr(1), top));
    expect(plan.stack).toBeNull();
    expect(plan.stackBlock).toContain('"CI success"');
  });

  it("does not count a bot's approval", () => {
    expect(
      mergeBlock(
        pr(1, {
          review: null,
          reviewers: [{ login: "ci-bot", avatarUrl: null, bot: true, state: "approved" }],
        }),
      )?.message,
    ).toBe("#1 waits for a person's approval.");
  });
});

describe("mergePlan", () => {
  it("merges a lone ready PR alone, and puts it under Ready to merge", () => {
    expect(mergePlan([pr(1)], yours(pr(1)))).toEqual({
      group: "ready",
      single: 1,
      stack: null,
      stackBlock: null,
      block: null,
    });
  });

  it("merges a whole stack when every open PR on it can merge", () => {
    const path = [pr(1), pr(2), pr(3)];
    expect(mergePlan(path, yours(...path))).toEqual({
      group: "ready",
      single: 1,
      stack: [1, 2, 3],
      stackBlock: null,
      block: null,
    });
  });

  it("offers only the lowest PR when a PR above it cannot merge yet", () => {
    const path = [pr(1), pr(2, { checks: "pending" })];
    expect(mergePlan(path, yours(...path))).toEqual({
      group: "ready",
      single: 1,
      stack: null,
      stackBlock: "#2 has checks still running.",
      block: null,
    });
  });

  it("skips merged PRs at the bottom, and needs the lowest open PR on the trunk", () => {
    const merged: PathPr = { ...pr(1), state: "merged" };
    // #2 still targets #1's branch: GitHub has not moved it yet.
    const path = [merged, pr(2)];
    expect(mergePlan(path, yours(pr(2)))).toMatchObject({ group: "open", single: null });
    const moved = pr(2);
    if (moved.merge) Object.assign(moved.merge, { baseRef: "main", onTrunk: true });
    expect(mergePlan([merged, moved], yours(moved))).toMatchObject({ group: "ready", single: 2 });
  });

  it("puts a stack under Open when its lowest PR cannot merge", () => {
    const path = [pr(1, { review: "review-required" }), pr(2)];
    expect(mergePlan(path, yours(...path))).toEqual({
      group: "open",
      single: null,
      stack: null,
      stackBlock: "#1 waits for a person's approval.",
      block: { kind: "needs-review", message: "#1 waits for a person's approval." },
    });
  });

  it("puts a stack under Draft only when all your open PRs on it are drafts", () => {
    const drafts = [pr(1, { draft: true }), pr(2, { draft: true })];
    expect(mergePlan(drafts, yours(...drafts)).group).toBe("draft");
    const mixed = [pr(1), pr(2, { draft: true })];
    expect(mergePlan(mixed, yours(...mixed)).group).toBe("ready");
    const mixedOpen = [pr(1, { review: null, reviewers: [] }), pr(2, { draft: true })];
    expect(mergePlan(mixedOpen, yours(...mixedOpen)).group).toBe("open");
  });

  it("does not merge someone else's PR in your stack", () => {
    const theirs: PathPr = { ...pr(2), author: "kim" };
    const plan = mergePlan([pr(1), theirs], yours(pr(1)));
    expect(plan).toMatchObject({ single: 1, stack: null, stackBlock: "#2 is not yours." });
  });
});
