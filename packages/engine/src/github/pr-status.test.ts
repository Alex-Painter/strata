import { expect, it } from "vitest";
import type { GitHubPort } from "./port.js";
import { readPrStatus, STATUS_BATCH } from "./pr-status.js";

it("reads the PRs in batches, and leaves out a PR GitHub cannot find", async () => {
  const asked: number[] = [];
  const port = {
    async graphql(_query: string, variables: Record<string, unknown>) {
      const repository: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(variables)) {
        if (!/^n\d+$/.test(key)) continue;
        asked.push(value as number);
        repository[`p${key.slice(1)}`] =
          value === 7
            ? null
            : {
                number: value,
                title: `PR ${value}`,
                state: value === 1 ? "MERGED" : "OPEN",
                isDraft: false,
                reviewDecision: value === 2 ? "CHANGES_REQUESTED" : null,
                commits: { nodes: [{ commit: { statusCheckRollup: { state: "FAILURE" } } }] },
              };
      }
      return { repository };
    },
  } as unknown as GitHubPort;
  const numbers = [1, 2, 7, ...Array.from({ length: STATUS_BATCH }, (_, i) => 100 + i), 2];
  const status = await readPrStatus(port, "acme/app", numbers);
  expect(asked).toHaveLength(STATUS_BATCH + 3);
  expect(status.has(7)).toBe(false);
  expect(status.get(1)).toMatchObject({ state: "merged", checks: "failure" });
  expect(status.get(2)).toMatchObject({ state: "open", review: "changes-requested" });
});

it("reads each PR's lines and reviewers, telling bots from people", async () => {
  const port = {
    async graphql(query: string) {
      expect(query).toContain("additions deletions");
      expect(query).toContain("avatarUrl(size: 48)");
      return {
        repository: {
          p0: {
            number: 5,
            title: "PR 5",
            state: "OPEN",
            isDraft: false,
            reviewDecision: null,
            additions: 30,
            deletions: 4,
            // Tests are left out of the lines; other files stay in.
            files: {
              nodes: [
                { path: "src/cache.ts", additions: 20, deletions: 2 },
                { path: "src/cache.test.ts", additions: 8, deletions: 1 },
                { path: "tests/test_cache.py", additions: 1, deletions: 0 },
              ],
            },
            reviewers: {
              nodes: [
                {
                  state: "APPROVED",
                  author: { __typename: "User", login: "maya", avatarUrl: "a" },
                },
                { state: "COMMENTED", author: { __typename: "Bot", login: "ci", avatarUrl: null } },
                // A deleted account, and a review state Strata does not know: left out.
                { state: "APPROVED", author: null },
                { state: "PENDING", author: { __typename: "User", login: "kim" } },
              ],
            },
            commits: { nodes: [] },
          },
        },
      };
    },
  } as unknown as GitHubPort;
  const status = await readPrStatus(port, "acme/app", [5]);
  expect(status.get(5)).toMatchObject({
    additions: 21,
    deletions: 3,
    reviewers: [
      { login: "maya", avatarUrl: "a", bot: false, state: "approved" },
      { login: "ci", avatarUrl: null, bot: true, state: "commented" },
    ],
  });
});
