import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { parseChangeInput } from "@strata/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { EngineConfig } from "../api.js";
import { createEngine } from "../engine.js";
import { NotImplementedError } from "../errors.js";
import { settingsPath } from "../settings.js";
import { type DemoRepo, demoRepo } from "../testing/demo-repo.js";
import { StackRepo } from "../testing/stack-repo.js";

let remote: StackRepo;
let dataDir: string;
let demo: DemoRepo;
beforeEach(async () => {
  remote = await StackRepo.create();
  dataDir = await mkdtemp(join(tmpdir(), "strata-data-"));
  demo = await demoRepo(remote);
});
afterEach(async () => {
  await remote.remove();
  await rm(dataDir, { recursive: true, force: true });
});

const engine = (config: Partial<EngineConfig> = {}) =>
  createEngine({
    dataDir,
    githubPort: demo.github,
    gitRemote: () => remote.dir,
    now: () => new Date(Date.UTC(2026, 9, 2)),
    ...config,
  });

describe("engine.resolveChange for stacks", () => {
  it("takes the stack around a PR, from its bottom PR to the newest tip", async () => {
    const resolved = await engine().resolveChange(parseChangeInput("acme/app#2"));

    expect(resolved.stack?.selectedPath).toEqual([1, 2, 3]);
    expect(resolved.title).toBe("Add the forecast model");
    expect(resolved.revisions).toEqual({ base: demo.m0, head: demo.heads[3] });
    expect(resolved.hints.map((hint) => [hint.label, hint.base, hint.head])).toEqual([
      ["#1 Add the forecast model", demo.m0, demo.heads[1]],
      ["#2 Add the forecast service", demo.heads[1], demo.heads[2]],
      ["#3 Add the forecast route", demo.heads[2], demo.heads[3]],
    ]);
  });

  it("opens from the cache, with no call to GitHub, once the index and heads are there", async () => {
    await engine().resolveChange(parseChangeInput("acme/app#2"));
    let calls = 0;
    const counted = {
      graphql: <T>(query: string, variables: Record<string, unknown>) => {
        calls++;
        return demo.github.graphql<T>(query, variables);
      },
    };
    const resolved = await engine({
      githubPort: counted,
      gitRemote: () => "/nowhere",
    }).resolveChange(parseChangeInput("acme/app#2"), { cached: true });
    expect(calls).toBe(0);
    expect(resolved.stack?.selectedPath).toEqual([1, 2, 3]);
    expect(resolved.revisions).toEqual({ base: demo.m0, head: demo.heads[3] });

    // An old index is read again, as without `cached`.
    const later = engine({
      githubPort: counted,
      now: () => new Date(Date.UTC(2026, 9, 2, 1)),
    });
    await later.resolveChange(parseChangeInput("acme/app#2"), { cached: true });
    expect(calls).toBeGreaterThan(0);
  });

  it("follows a branch, and picks a fork's path by its tip", async () => {
    const byBranch = await engine().resolveChange(parseChangeInput("acme/app:b5"));
    expect(byBranch.stack?.paths).toEqual([
      [5, 6],
      [5, 7],
    ]);
    // #7 is the newest tip.
    expect(byBranch.stack?.selectedPath).toEqual([5, 7]);

    const byLeaf = await engine().resolveChange({
      kind: "stack-of",
      repo: { kind: "github", owner: "acme", name: "app" },
      seed: { pr: 5, leaf: 6 },
    });
    expect(byLeaf.stack?.selectedPath).toEqual([5, 6]);
  });

  it("takes the stack below the tip when the saved bottom PR merged and left it", async () => {
    const github = { kind: "github" as const, owner: "acme", name: "app" };
    // #1 merged; nothing links it to #6 now, as when GitHub retargets with no record.
    const left = await engine().resolveChange({
      kind: "stack-of",
      repo: github,
      seed: { pr: 1, leaf: 6 },
    });
    expect(left.stack?.selectedPath).toEqual([5, 6]);
    expect(left.stack?.notes).toEqual([
      "GitHub no longer links #1 to #6. Thus Strata shows the stack below #6, from #5.",
    ]);
    // An open bottom PR has not left: the tip is just in another stack.
    await expect(
      engine().resolveChange({ kind: "stack-of", repo: github, seed: { pr: 2, leaf: 6 } }),
    ).rejects.toThrow("#6 is not at or above #2 in its stack.");
  });

  it("checks that an explicit list is a real chain", async () => {
    const chain = await engine().resolveChange(parseChangeInput("acme/app#1,2,3"));
    expect(chain.stack?.selectedPath).toEqual([1, 2, 3]);

    await expect(engine().resolveChange(parseChangeInput("acme/app#1,3"))).rejects.toThrow(
      "#1, #3 is not a chain of branch links. The stack through #1 is #1 → #2 → #3.",
    );
  });

  it("treats a PR outside any stack as a stack of one", async () => {
    const lone = await engine().resolveChange(parseChangeInput("acme/app#4"));
    expect(lone.stack?.selectedPath).toEqual([4]);
    expect(lone.hints).toHaveLength(1);
  });

  it("leaves ranges in a local checkout for later", async () => {
    await expect(
      engine().resolveChange(parseChangeInput("main...b4", { localRepoPath: remote.dir })),
    ).rejects.toBeInstanceOf(NotImplementedError);
  });
});

describe("engine.analyzeChange for stacks", () => {
  it("reports the stack and its diffs, and says why there's no summary", async () => {
    const steps: string[] = [];
    const report = await engine().analyzeChange(parseChangeInput("acme/app#3"), {
      onProgress: (step) => steps.push(step),
    });

    expect(report.schemaVersion).toBe(8);
    expect(report.stack?.selectedPath).toEqual([1, 2, 3]);
    expect(report.change.title).toBe("Add the forecast model");
    expect(report.change.files).toHaveLength(3);
    expect(report.parts.map((part) => part.pr)).toEqual([1, 2, 3]);
    // The fake GitHub gives no checks or bodies: each PR has only "no checks".
    expect(
      report.verification?.prs.map((pr) => [pr.pr, pr.head, pr.flags.map((f) => f.kind)]),
    ).toEqual([
      [1, demo.heads[1], ["no-checks"]],
      [2, demo.heads[2], ["no-checks"]],
      [3, demo.heads[3], ["no-checks"]],
    ]);
    expect(report.verdict).toBeUndefined();
    expect(report.summary).toEqual([]);
    expect(report.guide.by).toBe("rule");
    expect(report.guide.sections.map((section) => [section.title, section.paths])).toEqual([
      ["Docs: top level", ["b1-2.txt", "b2-3.txt", "b3-4.txt"]],
    ]);
    expect(report.parts.map((part) => part.summary)).toEqual([[], [], []]);
    expect(report.notes).toEqual([
      "There is no summary, and the Guide shows Strata's own groups. To let Claude write them, " +
        "turn on sendCodeToAnthropic in settings/acme/app.json in Strata's data folder.",
    ]);
    expect(report.analysis.model).toBeUndefined();
    expect(steps).toEqual([
      "Finding the stack",
      "Cloning acme/app into the cache (first time only)",
      "Fetching branches and 3 PR heads from acme/app",
      "Building the diffs",
      "Reading checks, reviews and verification for each PR",
    ]);
  });

  it("lets callers share one repo's caches at the same time", async () => {
    const shared = engine();
    const results = await Promise.all([
      shared.discoverStacks("acme/app"),
      shared.analyzeChange(parseChangeInput("acme/app#2")),
      engine().resolveChange(parseChangeInput("acme/app#6")),
      shared.analyzeChange(parseChangeInput("acme/app:b7")),
    ]);
    expect(results).toHaveLength(4);
  });

  it("gives the same Change id from any PR on the path", async () => {
    const a = await engine().analyzeChange(parseChangeInput("acme/app#1"));
    const b = await engine().analyzeChange(parseChangeInput("acme/app#3"));
    expect(a.change.id).toBe(b.change.id);
  });
});

describe("engine.analyzeChange verification", () => {
  it("keeps the report when GitHub cannot answer the verification query", async () => {
    const github = {
      ...demo.github,
      graphql: <T>(query: string, variables: Record<string, unknown>): Promise<T> =>
        query.startsWith("query StrataVerification")
          ? Promise.reject(new Error("GitHub returned 502: Bad gateway"))
          : demo.github.graphql<T>(query, variables),
    };
    const report = await engine({ githubPort: github }).analyzeChange(
      parseChangeInput("acme/app#3"),
    );
    expect(report.change.files).toHaveLength(3);
    expect(report.verification).toEqual({
      prs: [],
      notes: ["Strata cannot read the verification from GitHub. GitHub returned 502: Bad gateway"],
    });
  });
});

describe("engine.analyzeChange summaries", () => {
  async function allowClaude() {
    const path = settingsPath(dataDir, "acme/app");
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify({ sendCodeToAnthropic: true }));
  }

  /** A stand-in for the Anthropic client: one sentence about the first hunk of anything. */
  function fakeClaude() {
    const bodies: Array<{ system: string }> = [];
    const client = {
      messages: {
        create: async (body: { system: string }) => {
          bodies.push(body);
          const sentence = [{ text: "Adds a note.", hunks: ["h1"] }];
          const answer = body.system.includes("why a code change exists")
            ? {
                why: [
                  {
                    text: "Support needs notes on each account.",
                    sources: [{ label: "d2", quote: "support asked for notes" }],
                  },
                  {
                    text: "Quotes words that are not there.",
                    sources: [{ label: "d2", quote: "nope" }],
                  },
                  {
                    text: "Cites a label that is not there.",
                    sources: [{ label: "d9", quote: "x" }],
                  },
                ],
              }
            : body.system.includes("one pull request")
              ? { summary: sentence }
              : { summary: sentence, sections: [{ title: "Notes", groups: ["g1"], about: [] }] };
          return {
            stop_reason: "end_turn",
            content: [{ type: "text", text: JSON.stringify(answer), citations: null }],
          };
        },
      },
    } as unknown as Anthropic;
    return { client, bodies };
  }

  it("says the step was skipped when the repo allows Claude but there's no key", async () => {
    await allowClaude();
    const steps: string[] = [];
    const report = await engine().analyzeChange(parseChangeInput("acme/app#3"), {
      onProgress: (step) => steps.push(step),
    });
    expect(report.summary).toEqual([]);
    expect(report.guide.by).toBe("rule");
    expect(report.notes).toEqual([
      "There is no summary, and the Guide shows Strata's own groups. This repo lets Claude " +
        "write them, but Strata does not have an Anthropic API key.",
    ]);
    expect(steps).not.toContain("Writing summaries");
  });

  it("never asks Claude about a repo that doesn't allow it, even with a key", async () => {
    const { client, bodies } = fakeClaude();
    const report = await engine({ anthropicClient: client }).analyzeChange(
      parseChangeInput("acme/app#3"),
    );
    expect(bodies).toEqual([]);
    expect(report.summary).toEqual([]);
  });

  it("writes the summaries when the repo allows it, and answers again from the cache", async () => {
    await allowClaude();
    const { client, bodies } = fakeClaude();
    const steps: string[] = [];
    const report = await engine({ anthropicClient: client, model: "claude-test" }).analyzeChange(
      parseChangeInput("acme/app#3"),
      { onProgress: (step) => steps.push(step) },
    );
    expect(steps).toEqual([
      "Finding the stack",
      "Cloning acme/app into the cache (first time only)",
      "Fetching branches and 3 PR heads from acme/app",
      "Building the diffs",
      "Reading checks, reviews and verification for each PR",
      "Writing summaries",
    ]);
    // No PR says why, so Claude is not asked why.
    expect(bodies).toHaveLength(4);
    expect(report.why).toBeUndefined();
    expect(report.summary.map((claim) => claim.text)).toEqual(["Adds a note."]);
    expect(report.summary[0]?.evidence[0]?.anchor.source).toEqual({
      kind: "hunk",
      hunkId: report.change.hunks[0]?.id,
    });
    expect(report.guide).toMatchObject({ by: "llm", sections: [{ title: "Notes" }] });
    for (const part of report.parts) {
      expect(part.summary[0]?.evidence[0]?.anchor.source, `#${part.pr}`).toEqual({
        kind: "pr-hunk",
        pr: part.pr,
        hunkId: part.hunks[0]?.id,
      });
    }
    expect(report.notes).toEqual([]);
    expect(report.analysis.model).toBe("claude-test");
    expect(await readdir(join(dataDir, "llm-cache", "summaries"))).toHaveLength(4);

    const again = await engine({ anthropicClient: client, model: "claude-test" }).analyzeChange(
      parseChangeInput("acme/app#3"),
    );
    expect(bodies).toHaveLength(4);
    expect(again.summary).toEqual(report.summary);
  });

  it("writes the why from a PR description, and keeps only quotes that are in it", async () => {
    await allowClaude();
    demo.github.verification[2] = {
      body: "## Why\n\nSupport asked for notes on each account.\n\n## Testing\n\n- pytest passed\n",
    };
    const { client, bodies } = fakeClaude();
    const report = await engine({ anthropicClient: client }).analyzeChange(
      parseChangeInput("acme/app#3"),
    );
    const asked = bodies.find((body) =>
      body.system.includes("why a code change exists"),
    ) as unknown as {
      messages: Array<{ content: string }>;
    };
    const prompt = asked.messages[0]?.content ?? "";
    expect(prompt).toContain("d2 PR description: Add the forecast service");
    expect(prompt).toContain("Support asked for notes on each account.");
    // The proof section is for Verification, not the why.
    expect(prompt).not.toContain("pytest");
    expect(report.why?.map((claim) => claim.text)).toEqual([
      "Support needs notes on each account.",
    ]);
    const evidence = report.why?.[0]?.evidence[0];
    expect(evidence?.label).toBe("#2 description");
    expect(evidence?.anchor.quote?.exact).toBe("support asked for notes");
    const source = report.sources.find(
      (item) =>
        evidence?.anchor.source.kind === "context" && item.id === evidence.anchor.source.sourceId,
    );
    expect(source).toMatchObject({
      kind: "pr-description",
      title: "#2 Add the forecast service",
      fromPrs: true,
    });
  });

  it("leaves the summaries for later when asked, and says so", async () => {
    await allowClaude();
    const { client, bodies } = fakeClaude();
    const steps: string[] = [];
    const report = await engine({ anthropicClient: client }).analyzeChange(
      parseChangeInput("acme/app#3"),
      { deferSummaries: true, onProgress: (step) => steps.push(step) },
    );
    expect(bodies).toEqual([]);
    expect(steps).not.toContain("Writing summaries");
    expect(report.summary).toEqual([]);
    expect(report.guide.by).not.toBe("llm");
    expect(report.notes).toEqual([
      "Claude writes the summary and the Guide when you open this Change.",
    ]);
    expect(report.analysis.summariesDeferred).toBe(true);
    expect(report.analysis.model).toBeUndefined();

    // A repo that does not let Claude write them has nothing to defer.
    await writeFile(settingsPath(dataDir, "acme/app"), JSON.stringify({}));
    const off = await engine({ anthropicClient: client }).analyzeChange(
      parseChangeInput("acme/app#3"),
      { deferSummaries: true },
    );
    expect(off.analysis.summariesDeferred).toBeUndefined();
  });

  it("keeps a PR summary that failed out of the whole-stack notes", async () => {
    await allowClaude();
    const { client } = fakeClaude();
    const create = client.messages.create.bind(client.messages);
    const failing = {
      messages: {
        create: async (body: { system: string }) => {
          if (body.system.includes("one pull request")) throw new Error("Overloaded");
          return create(body as never);
        },
      },
    } as unknown as Anthropic;
    const report = await engine({ anthropicClient: failing, model: "claude-test" }).analyzeChange(
      parseChangeInput("acme/app#3"),
    );
    expect(report.summary.map((claim) => claim.text)).toEqual(["Adds a note."]);
    // How many PRs failed depends on the split, so a range of the same code never says it.
    expect(report.notes).toEqual([]);
    expect(report.stack?.notes).toEqual([
      expect.stringMatching(/^Strata cannot ask Claude to summarise 3 PRs\. Cause: /),
    ]);
  });
});
