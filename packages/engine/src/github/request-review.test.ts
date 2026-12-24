import { describe, expect, it } from "vitest";
import { fakeGitHub, prNode } from "../testing/fake-github.js";
import { ReviewRequestRefused, requestReview } from "./request-review.js";

const reviewed = (login: string, typename = "User") => ({
  state: "COMMENTED",
  author: { __typename: typename, login, avatarUrl: null },
});

const github = () => {
  const fake = fakeGitHub("acme/app", [
    prNode(7, "h7", {
      author: { login: "alex" },
      reviewers: { nodes: [reviewed("maya"), reviewed("ci-bot", "Bot")] },
    }),
    prNode(8, "h8", { author: { login: "kim" }, reviewers: { nodes: [reviewed("maya")] } }),
  ]);
  fake.viewer = "alex";
  return fake;
};

describe("requestReview", () => {
  it("re-requests a review from a person who reviewed your PR", async () => {
    const fake = github();
    await requestReview(fake, "acme/app", 7, ["maya"]);
    expect(fake.calls.find((c) => c.query === "request-reviews")?.variables).toEqual({
      id: "PR_7",
      users: ["U_maya"],
    });
    expect(fake.requests[7]?.reviewers).toEqual(["maya"]);
  });

  it("sends nothing for someone else's PR, or someone who never reviewed it", async () => {
    const fake = github();
    await expect(requestReview(fake, "acme/app", 8, ["maya"])).rejects.toThrow(
      new ReviewRequestRefused("#8 is not yours."),
    );
    await expect(requestReview(fake, "acme/app", 7, ["sam"])).rejects.toThrow(
      "sam has not reviewed #7.",
    );
    // A bot is not a person to re-request.
    await expect(requestReview(fake, "acme/app", 7, ["ci-bot"])).rejects.toThrow(
      "ci-bot has not reviewed #7.",
    );
    expect(fake.calls.some((c) => c.query === "request-reviews")).toBe(false);
  });
});
