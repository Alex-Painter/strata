import { describe, expect, it } from "vitest";
import { fakeGitHub, prNode } from "../testing/fake-github.js";
import { MergeRefused, mergePrs, mergeRefusal } from "./merge.js";

const oid = (n: number) => String(n).repeat(40).slice(0, 40);
const mine = { author: { login: "alex" } };
const sleep = async () => {};

/** #1 on main, #2 on #1's branch, #3 on #2's: all yours. */
function stack() {
  return fakeGitHub(
    "acme/app",
    [
      prNode(1, oid(1), mine),
      prNode(2, oid(2), { ...mine, baseRefName: "b1" }),
      prNode(3, oid(3), { ...mine, baseRefName: "b2" }),
    ],
    { viewer: "alex" },
  );
}
const asked = (...numbers: number[]) => numbers.map((number) => ({ number, headOid: oid(number) }));

describe("mergePrs", () => {
  it("merges one PR on the default branch with squash, naming the head the page saw", async () => {
    const github = stack();
    expect(await mergePrs(github, "acme/app", asked(1), { sleep })).toEqual([
      { number: 1, ok: true, url: "https://github.com/acme/app/pull/1" },
    ]);
    const merge = github.calls.find((c) => c.query === "merge");
    expect(merge?.variables).toEqual({ id: "PR_1", head: oid(1), method: "SQUASH" });
    expect(github.prs[0]?.state).toBe("MERGED");
    expect(github.calls.some((c) => c.query === "retarget")).toBe(false);
  });

  it("merges a stack from the bottom, moving each next PR onto the default branch first", async () => {
    const github = stack();
    const results = await mergePrs(github, "acme/app", asked(1, 2, 3), { sleep });
    expect(results.map((r) => r.ok)).toEqual([true, true, true]);
    const writes = github.calls
      .filter((c) => c.query === "merge" || c.query === "retarget")
      .map((c) => `${c.query} ${c.variables.id}`);
    expect(writes).toEqual([
      "merge PR_1",
      "retarget PR_2",
      "merge PR_2",
      "retarget PR_3",
      "merge PR_3",
    ]);
    expect(github.prs.map((pr) => [pr.state, pr.baseRefName])).toEqual([
      ["MERGED", "main"],
      ["MERGED", "main"],
      ["MERGED", "main"],
    ]);
  });

  it("stops at the first PR that GitHub refuses, after a few tries", async () => {
    const github = stack();
    github.refuseMerge[2] = 'Required status check "ci" is expected.';
    const results = await mergePrs(github, "acme/app", asked(1, 2, 3), { sleep });
    expect(results).toEqual([
      { number: 1, ok: true, url: "https://github.com/acme/app/pull/1" },
      {
        number: 2,
        ok: false,
        error:
          'GitHub did not merge #2: the required check "ci" has not reported on its latest commit.',
      },
    ]);
    expect(github.calls.filter((c) => c.query === "merge")).toHaveLength(5);
    expect(github.prs[2]?.state).toBe("OPEN");
  });

  it("sends nothing when a PR moved, is not yours, is a draft or skips a PR below", async () => {
    const cases: [ReturnType<typeof stack>, { number: number; headOid: string }[], string][] = [];
    const moved = stack();
    cases.push([moved, [{ number: 1, headOid: oid(9) }], "#1 has new commits."]);
    const theirs = stack();
    (theirs.prs[1] as { author: { login: string } }).author = { login: "kim" };
    cases.push([theirs, asked(1, 2), "#2 is not yours."]);
    const draft = stack();
    (draft.prs[0] as { isDraft: boolean }).isDraft = true;
    cases.push([draft, asked(1), "#1 is a draft."]);
    cases.push([stack(), asked(2), "#2 targets b1, not main."]);
    cases.push([stack(), asked(1, 3), "#3 does not sit on #1."]);
    for (const [github, prs, message] of cases) {
      const error = await mergePrs(github, "acme/app", prs, { sleep }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(MergeRefused);
      expect((error as Error).message).toContain(message);
      expect(github.calls.some((c) => c.query === "merge" || c.query === "retarget")).toBe(false);
    }
  });
});

describe("mergeRefusal", () => {
  const node = { number: 7, baseRefName: "main" };
  it("turns GitHub's branch-rule refusals into a plain sentence", () => {
    expect(
      mergeRefusal(
        node,
        'GitHub GraphQL: Repository rule violations found Required status check "CI success" is expected.',
      ),
    ).toBe(
      'GitHub did not merge #7: the required check "CI success" has not reported on its latest commit.',
    );
    expect(mergeRefusal(node, 'Required status check "test" is failing.')).toBe(
      'GitHub did not merge #7: the required check "test" is failing.',
    );
    expect(mergeRefusal(node, "GitHub GraphQL: Head branch is out of date")).toBe(
      "GitHub did not merge #7: it is behind main. Update the branch on GitHub, then merge again.",
    );
    expect(mergeRefusal(node, "GitHub GraphQL: Base branch was modified.")).toBe(
      "GitHub did not merge #7. Base branch was modified.",
    );
  });
});
