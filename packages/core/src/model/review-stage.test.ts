import { describe, expect, it } from "vitest";
import type { AuthoredPr, PrReviewer } from "./index.js";
import { reviewStage } from "./review-stage.js";

const person = (login: string, state: PrReviewer["state"]): PrReviewer => ({
  login,
  avatarUrl: null,
  bot: false,
  state,
});
const bot = (login: string, state: PrReviewer["state"]): PrReviewer => ({
  ...person(login, state),
  bot: true,
});
const pr = (fields: Partial<AuthoredPr>) => ({
  state: "open" as const,
  draft: false,
  reviewers: [],
  requested: [],
  comments: { total: 0, threads: 0, resolved: 0 },
  ...fields,
});

describe("reviewStage", () => {
  it("says to re-request a person whose threads are all resolved", () => {
    const stage = reviewStage(
      pr({
        reviewers: [person("DiogoNeves", "commented"), bot("entire", "commented")],
        comments: { total: 45, threads: 12, resolved: 12 },
      }),
    );
    expect(stage).toMatchObject({
      kind: "addressed",
      label: "Addressed · re-request DiogoNeves",
      rerequest: ["DiogoNeves"],
    });
  });

  it("follows each stage of a review", () => {
    expect(reviewStage(pr({}))?.label).toBe("No reviewer asked");
    // A bot's review alone is no reviewer.
    expect(reviewStage(pr({ reviewers: [bot("ci", "approved")] }))?.kind).toBe("no-reviewer");
    expect(reviewStage(pr({ requested: ["maya"] }))?.label).toBe("Waits for maya");
    expect(
      reviewStage(pr({ requested: ["maya"], reviewers: [person("maya", "commented")] }))?.label,
    ).toBe("Re-requested maya");
    expect(
      reviewStage(
        pr({
          reviewers: [person("maya", "commented")],
          comments: { total: 5, threads: 3, resolved: 1 },
        }),
      ),
    ).toMatchObject({ kind: "comments", label: "2 open threads from maya", rerequest: [] });
    expect(
      reviewStage(
        pr({
          reviewers: [person("kim", "changes-requested")],
          comments: { total: 2, threads: 1, resolved: 0 },
        }),
      ),
    ).toMatchObject({ kind: "changes", label: "kim asked for changes" });
    expect(
      reviewStage(
        pr({
          reviewers: [person("kim", "changes-requested")],
          comments: { total: 2, threads: 1, resolved: 1 },
        }),
      ),
    ).toMatchObject({ kind: "addressed", rerequest: ["kim"] });
    expect(reviewStage(pr({ reviewers: [person("maya", "approved")] }))?.label).toBe(
      "Approved by maya",
    );
  });

  it("has no stage for a draft, or a PR read before Strata asked who it waits on", () => {
    expect(reviewStage(pr({ draft: true }))).toBeNull();
    expect(reviewStage(pr({ requested: undefined }))).toBeNull();
  });
});
