import { describe, expect, it } from "vitest";
import {
  byVerdict,
  type FindingStatus,
  type FindingVerdict,
  prReviewVerdict,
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
