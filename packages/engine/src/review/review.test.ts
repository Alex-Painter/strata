import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import {
  type ChangeReport,
  commentTarget,
  DEFAULT_SKILLS_REPO,
  parseChangeInput,
  type ReviewFinding,
} from "@strata/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Engine, EngineConfig, PreviousReview, ReviewOutcome } from "../api.js";
import { ChatUnavailableError, createEngine } from "../engine.js";
import type { UsageEntry } from "../llm.js";
import { settingsPath } from "../settings.js";
import { type FeatureShape, featureShape, type ShapeRepo } from "../testing/feature-shapes.js";
import { builtInMethod } from "./method.js";
import { plainComment } from "./review.js";

let dataDir: string;
const shapes: ShapeRepo[] = [];
beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "strata-review-test-"));
});
afterEach(async () => {
  for (const shape of shapes.splice(0)) await shape.remote.remove();
  await rm(dataDir, { recursive: true, force: true });
});

interface Sent {
  model: string;
  system: string;
  prompt: string;
  params: Anthropic.MessageStreamParams;
}
type Step = "bugs" | "quality" | "merge" | "again";
type Answer = (sent: Sent) => unknown;

/** Answers each step of a review from a function, after one tool call when `reads` names a tool. */
function fakeClaude(
  answers: Partial<Record<Step, Answer>>,
  reads?: { name: string; input: object },
) {
  const sent: Array<Sent & { step: Step }> = [];
  const client = {
    messages: {
      stream: (params: Anthropic.MessageStreamParams) => ({
        finalMessage: async () => {
          const system = (params.system as Anthropic.TextBlockParam[])[0]?.text ?? "";
          const step: Step = system.startsWith("You are a security expert")
            ? "bugs"
            : system.startsWith("You are a strict senior")
              ? "quality"
              : system.startsWith("You finish")
                ? "merge"
                : "again";
          const first = params.messages[0]?.content;
          const prompt =
            typeof first === "string"
              ? first
              : ((first as Anthropic.TextBlockParam[])[0]?.text ?? "");
          if (reads && params.messages.length === 1) {
            return {
              stop_reason: "tool_use",
              content: [{ type: "tool_use", id: "t1", name: reads.name, input: reads.input }],
            };
          }
          const one = { model: params.model, system, prompt, params: structuredClone(params) };
          sent.push({ ...one, step });
          const answer = answers[step]?.(one) ?? { findings: [] };
          return {
            stop_reason: "end_turn",
            content: [{ type: "text", text: JSON.stringify(answer), citations: null }],
          };
        },
      }),
    },
  } as unknown as Anthropic;
  return { client, sent };
}

async function setup(name: FeatureShape, client: Anthropic, config: Partial<EngineConfig> = {}) {
  const shape = await featureShape(name);
  shapes.push(shape);
  const dir = join(dataDir, `${name}-${shapes.length}`);
  const settings = settingsPath(dir, "acme/app");
  await mkdir(dirname(settings), { recursive: true });
  await writeFile(settings, JSON.stringify({ sendCodeToAnthropic: true }));
  const usage: UsageEntry[] = [];
  const make = (extra: Partial<EngineConfig> = {}) =>
    createEngine({
      dataDir: dir,
      githubPort: shape.github,
      gitRemote: () => shape.remote.dir,
      now: () => new Date(Date.UTC(2026, 9, 2)),
      recordUsage: (entry) => usage.push(entry),
      ...extra,
    });
  // The analysis runs with no Claude, so only the review's requests are recorded.
  const analyse = () => make().analyzeChange(parseChangeInput(`acme/app#${shape.tip}`));
  const engine = make({ anthropicClient: client, ...config });
  return { shape, engine, analyse, report: await analyse(), usage };
}

/** Where a piece of code is in the whole-stack diff, as Claude would name it. */
function at(report: ChangeReport, text: string) {
  for (const hunk of report.change.hunks) {
    const line = hunk.lines.find((l) => l.kind !== "context" && l.content.includes(text));
    if (line) {
      return {
        hunk: hunk.id,
        path: hunk.path,
        line: line.newLine ?? line.oldLine ?? 0,
        side: line.kind === "del" ? "LEFT" : "RIGHT",
      };
    }
  }
  throw new Error(`No changed line has ${text}`);
}

const full = (title: string, extra: object = {}) => ({
  title,
  explanation: `${title} explained.`,
  example: "An example.",
  solution: "A fix.",
  impact: "Users see it.",
  verdict: "fix-now",
  nature: "technical",
  comment: `${title}. Fix it.`,
  ...extra,
});
const pass = (title: string, where: object) => ({
  title,
  problem: "p",
  example: "e",
  fix: "f",
  ...where,
});

/** Claude finds the same three problems, whatever the split. */
function threeFindings(report: () => ChangeReport) {
  const code = {
    leak: "account.email == user_email",
    route: "return forecast_for(account)",
    service: "return [0.0] * 12 if account.forecast_enabled",
  };
  return fakeClaude({
    bugs: () => ({
      findings: [
        pass("Permission leak", at(report(), code.leak)),
        pass("Route skips the check", at(report(), code.route)),
      ],
    }),
    quality: () => ({ findings: [pass("Magic number", at(report(), code.service))] }),
    merge: () => ({
      findings: [
        {
          from: ["q1"],
          ...full("Magic number", { verdict: "follow-up" }),
          ...at(report(), code.service),
        },
        { from: ["b2"], ...full("Route skips the check"), ...at(report(), code.route) },
        { from: ["b1"], ...full("Permission leak"), ...at(report(), code.leak) },
      ],
      left_out: [],
    }),
  });
}

const review = (engine: Engine, report: ChangeReport, extra = {}) =>
  engine.reviewChange({ report, skip: [], previous: null, round: 1, ...extra });

const summary = (outcome: ReviewOutcome) =>
  outcome.findings.map((f) => [f.label, f.pr, f.title, f.path, f.line, f.how]);

/** The outcome as the server would hand it to the next round. */
function previousOf(outcome: ReviewOutcome, posted: Record<string, string> = {}): PreviousReview {
  return {
    heads: outcome.heads,
    seen: outcome.seen,
    findings: outcome.findings.map((f): ReviewFinding & { posted: string | null } => ({
      ...f,
      id: `id-${f.label}`,
      commentState: posted[f.label] ? "posted" : null,
      commentUrl: null,
      posted: posted[f.label] ?? null,
    })),
  };
}

describe("reviewChange", () => {
  it("places each finding on the PR that changed the line, and sorts Fix now first", async () => {
    let report: ChangeReport | null = null;
    const claude = threeFindings(() => report as ChangeReport);
    const setupDone = await setup("stack", claude.client);
    report = setupDone.report;
    const steps: string[] = [];
    const outcome = await review(setupDone.engine, report, {
      onProgress: (step: string) => steps.push(step),
    });
    expect(summary(outcome)).toEqual([
      ["r1-1", 3, "Route skips the check", "app/routers/forecasts.py", 8, "line"],
      ["r1-2", 3, "Permission leak", "app/routers/permissions.py", 5, "line"],
      ["r1-3", 4, "Magic number", "app/services/forecasts.py", 5, "line"],
    ]);
    // GitHub takes each comment where Strata put it.
    for (const f of outcome.findings) {
      expect(commentTarget(report, f.pr, f.path ?? "", f.line ?? 0, f.side).ok).toBe(true);
    }
    expect(outcome.findings.map((f) => f.lenses)).toEqual([["bugs"], ["bugs"], ["quality"]]);
    expect(steps).toEqual(["Reading the PRs", "Reviewing 4 PRs", "Checking 3 findings"]);
    expect(claude.sent.map((s) => s.step)).toEqual(["bugs", "quality", "merge"]);
    expect(claude.sent.every((s) => s.model === "claude-sonnet-5-6")).toBe(true);
    expect(claude.sent[0]?.system).toContain("ASD-STE100");
  });

  it("gives the same findings however the feature was split", async () => {
    const found: Record<string, unknown[]> = {};
    const prompts: Record<string, string> = {};
    for (const name of ["one-pr", "stack", "restacked", "landed"] as const) {
      let report: ChangeReport | null = null;
      const claude = threeFindings(() => report as ChangeReport);
      const done = await setup(name, claude.client);
      report = done.report;
      const outcome = await review(done.engine, report);
      found[name] = outcome.findings.map((f) => [f.label, f.title, f.anchor]);
      const prompt = claude.sent[0]?.prompt ?? "";
      prompts[name] = prompt.slice(prompt.indexOf("## The diff of the whole stack"));
    }
    for (const name of ["stack", "restacked", "landed"]) {
      expect(found[name]).toEqual(found["one-pr"]);
      expect(prompts[name]).toBe(prompts["one-pr"]);
    }
  }, 20_000);

  it("leaves out a finding with no evidence, and says so", async () => {
    let report: ChangeReport | null = null;
    const claude = fakeClaude({
      bugs: () => ({
        findings: [
          pass("Made up", { hunk: "hunk_0", path: "app/none.py", line: 4, side: "RIGHT" }),
          pass("Real", at(report as ChangeReport, "account.email")),
          pass("Wrong", at(report as ChangeReport, "account.email")),
        ],
      }),
      merge: () => ({
        findings: [
          { from: ["b1"], ...full("Real"), ...at(report as ChangeReport, "account.email") },
        ],
        left_out: [{ label: "b2", reason: "The caller checks it." }],
      }),
    });
    const done = await setup("stack", claude.client);
    report = done.report;
    const outcome = await review(done.engine, report);
    expect(outcome.findings.map((f) => f.title)).toEqual(["Real"]);
    expect(outcome.leftOut).toEqual([
      { title: "Made up", reason: "It names no code that this Change touches." },
      { title: "Wrong", reason: "The caller checks it." },
    ]);
  });

  it("asks nothing more when neither pass finds a problem", async () => {
    const claude = fakeClaude({});
    const done = await setup("stack", claude.client);
    const outcome = await review(done.engine, done.report);
    expect(outcome.findings).toEqual([]);
    expect(claude.sent.map((s) => s.step)).toEqual(["bugs", "quality"]);
  });

  it("runs the read tools, but offers no way to draft a comment", async () => {
    const claude = fakeClaude({}, { name: "read_file", input: { path: "uv.lock", side: "head" } });
    const done = await setup("stack", claude.client);
    const steps: string[] = [];
    await review(done.engine, done.report, { onProgress: (s: string) => steps.push(s) });
    const params = claude.sent[0]?.params;
    expect(params?.tools?.map((t) => ("name" in t ? t.name : ""))).toEqual([
      "read_hunk",
      "read_file",
      "read_pr",
      "search",
    ]);
    expect(JSON.stringify(params?.messages.at(-1))).toContain("beanie");
    expect(steps).toContain("Reviewing 4 PRs, 2 reads so far");
  });

  it("does not ask Claude twice for the same code", async () => {
    let report: ChangeReport | null = null;
    const claude = threeFindings(() => report as ChangeReport);
    const done = await setup("stack", claude.client);
    report = done.report;
    const first = await review(done.engine, report);
    const second = await review(done.engine, report);
    expect(claude.sent).toHaveLength(3);
    expect(second.findings).toEqual(first.findings);
    expect(done.usage.filter((u) => u.cached).map((u) => u.task)).toEqual([
      "review-bugs",
      "review-quality",
      "review-merge",
    ]);
  });

  it("asks again after an edit to the skills, and sends the skill to the step", async () => {
    let report: ChangeReport | null = null;
    const claude = threeFindings(() => report as ChangeReport);
    const done = await setup("stack", claude.client);
    report = done.report;
    await review(done.engine, report);
    const method = builtInMethod(DEFAULT_SKILLS_REPO.paths);
    method.skills.bugs.text = "# Thermo\n\nLook at every IAM permission.";
    await review(done.engine, report, { method });
    expect(claude.sent.map((s) => s.step)).toEqual(["bugs", "quality", "merge", "bugs"]);
    expect(claude.sent.at(-1)?.system).toContain("Look at every IAM permission.");
    expect(done.usage.filter((u) => u.cached).map((u) => u.task)).toEqual([
      "review-quality",
      "review-merge",
    ]);
  });

  it("keeps an approved PR out: its code is context, and a finding on it is left out", async () => {
    let report: ChangeReport | null = null;
    const claude = threeFindings(() => report as ChangeReport);
    const done = await setup("stack", claude.client);
    report = done.report;
    const outcome = await review(done.engine, report, {
      skip: [{ pr: 3, reason: "You approved it." }],
    });
    expect(outcome.findings.map((f) => f.pr)).toEqual([4]);
    expect(outcome.leftOut.map((l) => l.reason)).toEqual([
      "It is on #3. You approved it.",
      "It is on #3. You approved it.",
    ]);
    expect(Object.keys(outcome.heads)).toEqual(["1", "2", "4"]);
    const prompt = claude.sent[0]?.prompt ?? "";
    const diff = prompt.slice(prompt.indexOf("## The diff"), prompt.indexOf("## Other hunks"));
    expect(diff).not.toContain("app/routers/permissions.py");
    expect(prompt).toMatch(/## Other hunks[\s\S]*app\/routers\/permissions\.py/);
  });

  it("reads what people said on the PRs, without their logins", async () => {
    const claude = fakeClaude({});
    const done = await setup("stack", claude.client);
    done.shape.github.comments[2] = [{ by: "someone", body: "The number 12 is a constant." }];
    await review(done.engine, done.report);
    expect(claude.sent[0]?.prompt).toContain(
      '<remark by="another person">\nThe number 12 is a constant.',
    );
    expect(claude.sent[0]?.prompt).not.toContain("someone");
  });

  it("refuses a repo whose settings keep its code from Claude", async () => {
    const done = await setup("one-pr", fakeClaude({}).client);
    await rm(join(dataDir, "one-pr-1", "settings"), { recursive: true });
    await expect(review(done.engine, done.report)).rejects.toThrow(ChatUnavailableError);
  });

  it("tries once more after a broken answer, then says so", async () => {
    let calls = 0;
    const client = {
      messages: {
        stream: () => ({
          finalMessage: async () => {
            calls += 1;
            return { stop_reason: "schema_enforcement_failed", content: [] };
          },
        }),
      },
    } as unknown as Anthropic;
    const done = await setup("one-pr", client);
    await expect(review(done.engine, done.report)).rejects.toThrow("The review is not valid JSON.");
    expect(calls).toBeGreaterThanOrEqual(2);
  });
});

describe("a later round", () => {
  const FIXED = [
    "from app.models.account import Account",
    "",
    "",
    "def can_see_forecast(account: Account, user_email: str) -> bool:",
    "    return account.email.lower() == user_email.lower()",
    "",
  ].join("\n");

  async function firstRound(again: Answer = () => ({ earlier: [], changed: "", findings: [] })) {
    let report: ChangeReport | null = null;
    const base = threeFindings(() => report as ChangeReport);
    const later = fakeClaude({ again });
    const client = {
      messages: {
        stream: (params: Anthropic.MessageStreamParams) => {
          const system = (params.system as Anthropic.TextBlockParam[])[0]?.text ?? "";
          return (
            system.startsWith("You review a code change again") ? later : base
          ).client.messages.stream(params);
        },
      },
    } as unknown as Anthropic;
    const done = await setup("stack", client);
    report = done.report;
    return { ...done, outcome: await review(done.engine, report), base, later };
  }

  async function push(shape: ShapeRepo, pr: number, files: Record<string, string>) {
    const head = await shape.remote.write(`b${pr}`, files);
    await shape.remote.holdPr(pr, head);
    const node = shape.github.prs.find((p) => p.number === pr);
    if (!node) throw new Error("No PR");
    node.headRefOid = head;
    // Newer than the PR list that Strata saved, so the next analysis reads it again.
    node.updatedAt = "2026-10-02T09:00:00Z";
  }

  it("asks nothing when there is no new code and no reply", async () => {
    const { engine, report, outcome, base, later } = await firstRound();
    const next = await review(engine, report, { previous: previousOf(outcome), round: 2 });
    expect(next.reviewed).toBe(false);
    expect(summary(next)).toEqual(summary(outcome));
    expect(next.findings.map((f) => f.previousId)).toEqual(["id-r1-1", "id-r1-2", "id-r1-3"]);
    expect(base.sent).toHaveLength(3);
    expect(later.sent).toHaveLength(0);
  });

  it("reads only the new code, and gives each earlier finding a status", async () => {
    const { shape, engine, analyse, outcome, later } = await firstRound((sent) => {
      const hunk = /### (hunk_\w+) app\/routers\/permissions\.py/.exec(sent.prompt)?.[1] ?? "";
      const where = { hunk, path: "app/routers/permissions.py", line: 5, side: "RIGHT" };
      return {
        earlier: [
          {
            label: "r1-1",
            status: "disputed",
            note: "No.",
            hunk: "",
            path: "",
            line: 0,
            side: "RIGHT",
          },
          { label: "r1-2", status: "fixed", note: "It compares lower case now.", ...where },
        ],
        changed: "The permission check ignores case.",
        findings: [{ lens: "bugs", ...full("Empty email fails"), ...where }],
      };
    });
    await push(shape, 3, { "app/routers/permissions.py": FIXED });
    const report = await analyse();
    const next = await review(engine, report, { previous: previousOf(outcome), round: 2 });
    expect(next.reviewed).toBe(true);
    expect(next.changed).toBe("The permission check ignores case.");
    // Nobody replied, so r1-1 is open, not disputed. r1-3 got no status, so it is open too.
    expect(next.findings.map((f) => [f.label, f.status, f.pr])).toEqual([
      ["r2-1", "new", 3],
      ["r1-1", "open", 3],
      ["r1-3", "open", 4],
      ["r1-2", "fixed", 3],
    ]);
    const prompt = later.sent[0]?.prompt ?? "";
    const fresh = prompt.slice(prompt.indexOf("## New since"), prompt.indexOf("## The difference"));
    expect(fresh).toContain("app/routers/permissions.py");
    expect(fresh).not.toContain("app/services/forecasts.py");
    expect(prompt).toContain("+    return account.email.lower() == user_email.lower()");
  });

  it("reads a reply to a comment that was sent, and can call the finding answered", async () => {
    const note = "The caller lowers both.";
    const { shape, engine, report, outcome, later } = await firstRound(() => ({
      earlier: [
        { label: "r1-2", status: "answered", note, hunk: "", path: "", line: 0, side: "RIGHT" },
        { label: "r1-1", status: "answered", note, hunk: "", path: "", line: 0, side: "RIGHT" },
      ],
      changed: "Nothing changed.",
      findings: [],
    }));
    const sent = { path: "app/routers/permissions.py", line: 5, side: "RIGHT", body: "My words." };
    const route = { path: "app/routers/forecasts.py", line: 8, side: "RIGHT", body: "Route." };
    shape.github.reviews[3] = [
      {
        by: "reviewer",
        state: "COMMENTED",
        commit: "x",
        submittedAt: "2026-10-01T10:00:00Z",
        threads: [sent, route],
      },
    ];
    shape.github.replies[3] = [{ to: "My words.", by: "alex", body: "We lower both before." }];
    const next = await review(engine, report, {
      previous: previousOf(outcome, { "r1-2": "My words.", "r1-1": "Route." }),
      round: 2,
    });
    // The reply is on r1-2's thread only.
    expect(next.findings.map((f) => [f.label, f.status])).toEqual([
      ["r1-1", "open"],
      ["r1-3", "open"],
      ["r1-2", "answered"],
    ]);
    expect(later.sent[0]?.prompt).toContain("We lower both before.");
  });
});

describe("plainComment", () => {
  it("removes an emoji in front and a line that says what wrote it", () => {
    expect(plainComment("🤖 This fails.\n\nGenerated by Claude Code")).toBe("This fails.");
    expect(plainComment("The label is written by Claude in the UI, so keep it.")).toContain("keep");
    expect(plainComment("`a` is 1.")).toBe("`a` is 1.");
  });
});
