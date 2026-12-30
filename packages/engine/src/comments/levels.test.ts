import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readOpenThreads } from "../github/open-comments.js";
import type { AskJson, JsonQuestion } from "../llm.js";
import { fakeGitHub, prNode } from "../testing/fake-github.js";
import { levelComments, levelPrompt } from "./levels.js";

const github = () => {
  const fake = fakeGitHub("acme/app", [
    prNode(7, "h7", { author: { login: "alex" } }),
    prNode(8, "h8", { author: { login: "alex" } }),
  ]);
  fake.viewer = "alex";
  fake.openThreads[7] = [
    {
      id: "T1",
      path: "app/sync.py",
      line: 58,
      hunk: "@@ -1,3 +1,3 @@\n-for i in range(0, n, 50):\n+for i in range(0, n - 50, 50):",
      comments: [
        { by: "maya", body: "This drops the last batch.", at: "2026-12-29T10:00:00Z" },
        { by: "alex", body: "Fixed in the next commit.", at: "2026-12-29T11:00:00Z" },
      ],
    },
    {
      id: "T2",
      path: "app/sync.py",
      line: 3,
      comments: [{ by: "kim", body: "nit: amt → amount", at: "2026-12-29T09:00:00Z" }],
    },
    {
      id: "T3",
      path: "a.py",
      line: 1,
      resolved: true,
      comments: [{ by: "kim", body: "x", at: "1" }],
    },
    {
      id: "T4",
      path: "a.py",
      line: 2,
      comments: [{ by: "lint[bot]", body: "Unused import", at: "1", bot: true }],
    },
    { id: "T5", path: "a.py", line: 3, comments: [{ by: "alex", body: "Note to self", at: "1" }] },
  ];
  fake.openThreads[8] = [
    {
      id: "T6",
      path: "b.py",
      line: 9,
      outdated: true,
      comments: [{ by: "kim", body: "Could you add a test?", at: "2026-12-28T09:00:00Z" }],
    },
  ];
  return fake;
};

describe("readOpenThreads", () => {
  it("keeps open threads that a person started, and says whose move it is", async () => {
    const threads = await readOpenThreads(github(), "acme/app", [7, 8]);
    expect(threads.map((t) => t.comment.id)).toEqual(["T1", "T2", "T6"]);
    const [first, , outdated] = threads;
    expect(first?.comment).toMatchObject({
      pr: 7,
      by: "maya",
      replies: 1,
      lastBy: "you",
      move: "them",
      line: 58,
    });
    expect(first?.remarks).toEqual([
      { by: "reviewer", body: "This drops the last batch." },
      { by: "author", body: "Fixed in the next commit." },
    ]);
    expect(outdated?.comment).toMatchObject({ outdated: true, line: 9, move: "you" });
  });
});

describe("levelComments", () => {
  const answer = (level: string) => ({
    comments: [{ label: "t1", level, reason: "Says that rows are lost." }],
  });

  it("asks once per PR, only for threads no rule matched, and caches each thread", async () => {
    const cache = await mkdtemp(join(tmpdir(), "levels-"));
    const asked: JsonQuestion[] = [];
    const ask: AskJson = async (q) => {
      asked.push(q);
      return q.prompt.includes("drops the last batch") ? answer("high") : answer("medium");
    };
    const threads = await readOpenThreads(github(), "acme/app", [7, 8]);
    const first = await levelComments(threads, ask, cache);
    expect(first.map((c) => [c.id, c.level, c.levelBy])).toEqual([
      ["T1", "high", "claude"],
      ["T2", "low", "rule"],
      ["T6", "medium", "claude"],
    ]);
    expect(first[0]?.reason).toBe("Says that rows are lost.");
    expect(asked.map((q) => q.task)).toEqual(["comment-level", "comment-level"]);
    expect(asked[0]?.system).toContain("ASD-STE100");
    // Logins stay out of the prompt.
    expect(asked[0]?.prompt).not.toContain("maya");

    asked.length = 0;
    const again = await levelComments(threads, ask, cache);
    expect(again).toEqual(first);
    expect(asked).toEqual([]);
  });

  it("leaves no level when Claude may not be asked or fails", async () => {
    const cache = await mkdtemp(join(tmpdir(), "levels-"));
    const threads = await readOpenThreads(github(), "acme/app", [7]);
    const none = await levelComments(threads, null, cache);
    expect(none.map((c) => c.level)).toEqual([null, "low"]);
    const failed = await levelComments(
      threads,
      async () => {
        throw new Error("down");
      },
      cache,
    );
    expect(failed.map((c) => c.level)).toEqual([null, "low"]);
  });

  it("ignores labels and levels it did not ask for", async () => {
    const cache = await mkdtemp(join(tmpdir(), "levels-"));
    const threads = await readOpenThreads(github(), "acme/app", [8]);
    const out = await levelComments(
      threads,
      async () => ({
        comments: [
          { label: "t9", level: "high", reason: "x" },
          { label: "t1", level: "urgent", reason: "x" },
        ],
      }),
      cache,
    );
    expect(out[0]?.level).toBeNull();
  });

  it("writes each thread with its place, diff lines and comments", async () => {
    const threads = await readOpenThreads(github(), "acme/app", [7]);
    const prompt = levelPrompt(threads.slice(0, 1));
    expect(prompt).toContain("## t1 on app/sync.py:58");
    expect(prompt).toContain("+for i in range(0, n - 50, 50):");
    expect(prompt).toContain("reviewer: This drops the last batch.");
    expect(prompt).toContain("author: Fixed in the next commit.");
  });
});
