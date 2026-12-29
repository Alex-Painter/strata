import { describe, expect, it } from "vitest";
import {
  byVerdict,
  type FindingStatus,
  type FindingVerdict,
  prReviewState,
  prReviewVerdict,
  type ReviewSummary,
  reviewSkip,
  startsTicked,
} from "./review-run.js";

const f = (verdict: FindingVerdict, status: FindingStatus = "new", pr = 1) => ({
  verdict,
  status,
  pr,
});

describe("review verdicts", () => {
  it("needs fixes only for a live Fix now finding on that PR", () => {
    expect(prReviewVerdict([f("fix-now")], 1, "success")).toBe("needs-fixes");
    expect(prReviewVerdict([f("fix-now")], 2, "success")).toBe("ready");
    expect(prReviewVerdict([f("fix-now", "fixed"), f("follow-up")], 1, "success")).toBe("ready");
    expect(prReviewVerdict([f("fix-now", "disputed")], 1, "success")).toBe("needs-fixes");
    expect(prReviewVerdict([], 1, "pending")).toBe("ready-when-green");
  });

  it("ticks only a new technical Fix now finding", () => {
    expect(startsTicked({ ...f("fix-now"), nature: "technical" })).toBe(true);
    expect(startsTicked({ ...f("fix-now"), nature: "product" })).toBe(false);
    expect(startsTicked({ ...f("follow-up"), nature: "technical" })).toBe(false);
    expect(startsTicked({ ...f("fix-now", "open"), nature: "technical" })).toBe(false);
  });

  it("puts Fix now first and keeps the order inside each verdict", () => {
    const list = [f("skip"), f("fix-now", "new", 1), f("follow-up"), f("fix-now", "new", 2)];
    expect(byVerdict(list).map((x) => `${x.verdict} ${x.pr}`)).toEqual([
      "fix-now 1",
      "fix-now 2",
      "follow-up 1",
      "skip 1",
    ]);
  });

  it("leaves out closed PRs and the ones you approved", () => {
    expect(reviewSkip({ state: "merged", viewerReview: null })).toBe("It is merged.");
    expect(reviewSkip({ state: "open", viewerReview: null })).toBeNull();
  });
});

describe("a PR's review in the lists", () => {
  const pr = (n: number) => ({
    pr: n,
    head: `head${n}`,
    skipped: null,
    open: 0,
    fixNow: 0,
    ticked: 0,
    posted: 0,
  });
  const summary: ReviewSummary = {
    run: null,
    round: {
      number: 2,
      at: "2026-12-29T10:00:00Z",
      prs: [
        pr(1),
        { ...pr(2), open: 3, fixNow: 1, ticked: 1, posted: 2 },
        { ...pr(3), open: 2 },
        { ...pr(4), head: null, skipped: "You approved it." },
      ],
    },
  };

  it("says not reviewed before the first review, and for a PR the review did not read", () => {
    expect(prReviewState(null, 1, "head1").kind).toBe("none");
    expect(prReviewState(summary, 9, "head9").kind).toBe("none");
    expect(prReviewState(summary, 4, "head4")).toMatchObject({
      kind: "skipped",
      detail: "You approved it.",
    });
  });

  it("counts open findings, and says which ask to fix now", () => {
    expect(prReviewState(summary, 1, "head1")).toMatchObject({
      kind: "clean",
      label: "No findings",
    });
    expect(prReviewState(summary, 2, "head2")).toEqual({
      kind: "fix-now",
      label: "3 findings, 1 fix now",
      detail: "Round 2, 1 ticked, 2 on GitHub",
    });
    expect(prReviewState(summary, 3, "head3")).toMatchObject({
      kind: "findings",
      label: "2 findings",
    });
  });

  it("says a review is out of date once the PR has new commits", () => {
    expect(prReviewState(summary, 2, "newer").kind).toBe("moved");
    // A PR read before Strata kept heads is taken as unchanged.
    expect(prReviewState(summary, 2, undefined).kind).toBe("fix-now");
  });

  it("says a review is running, with its step", () => {
    const running: ReviewSummary = {
      ...summary,
      run: { status: "running", progress: "Looking for bugs", error: null },
    };
    expect(prReviewState(running, 2, "head2")).toEqual({
      kind: "running",
      label: "Reviewing",
      detail: "Looking for bugs",
    });
  });
});
