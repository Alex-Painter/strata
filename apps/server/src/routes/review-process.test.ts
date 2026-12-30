import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type {
  ReviewProcessResponse,
  SaveSkillResponse,
  SkillConflictResponse,
} from "@strata/core/model";
import { DEFAULT_RULES, gitBlobOid } from "@strata/engine";
import { type FakeGitHub, type FakeSkillRepo, fakeGitHub } from "@strata/engine/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../app.js";
import { AssignedSearch } from "../assigned.js";
import { loadConfig } from "../config.js";
import { openDatabase } from "../db/client.js";
import { engineFactory } from "../engines.js";
import { ReviewProcess } from "../review-process.js";
import { RunQueue } from "../runs.js";

const migrations = fileURLToPath(new URL("../../drizzle", import.meta.url));
const ORIGIN = "http://localhost:5173";
const REVIEW = "---\nname: al-pr-review\n---\n# PR review\n";

let dataDir: string;
const closers: Array<() => void> = [];
beforeEach(async () => {
  dataDir = await mkdtemp(path.join(os.tmpdir(), "strata-review-process-"));
});
afterEach(async () => {
  for (const close of closers.splice(0)) close();
  await rm(dataDir, { recursive: true, force: true });
});

function setup(github: FakeGitHub = fakeGitHub("acme/app", [])) {
  const config = loadConfig({ NODE_ENV: "test", DEV_AUTH_BYPASS: "1", DATA_DIR: dataDir });
  const { db, close } = openDatabase(":memory:", migrations);
  closers.push(close);
  const engineFor = engineFactory(config, db, { githubPort: github, log: () => {} });
  const runs = new RunQueue(db, engineFor);
  const app = createApp({
    config,
    db,
    oauth: null,
    engineFor,
    runs,
    assigned: new AssignedSearch(db, engineFor, runs, []),
    reviewProcess: new ReviewProcess(dataDir),
  });
  const send = (method: string, url: string, body?: unknown) =>
    app.request(`/api${url}`, {
      method,
      headers: { "content-type": "application/json", origin: ORIGIN },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const read = async () =>
    (await (await send("GET", "/review-process")).json()) as ReviewProcessResponse;
  return { github, send, read };
}

function withSkills(): { github: FakeGitHub; repo: FakeSkillRepo } {
  const github = fakeGitHub("acme/app", []);
  const repo: FakeSkillRepo = {
    branch: "main",
    head: "h0",
    files: {
      "al-pr-review/SKILL.md": REVIEW,
      "al-thermo-nuclear-review/SKILL.md": "Bugs.",
      ".claude-plugin/plugin.json": '{ "version": "1.1.0" }\n',
    },
    commits: [],
  };
  github.skillRepos["Alex-Painter/skills"] = repo;
  return { github, repo };
}

describe("review process", () => {
  it("shows the skills from the repo, the rules, and what is missing", async () => {
    const { read } = setup(withSkills().github);
    const body = await read();
    expect(body.source.repo).toBe("Alex-Painter/skills");
    expect(body.skills.map((s) => [s.id, s.source])).toEqual([
      ["review", "repo"],
      ["bugs", "repo"],
      ["quality", "built-in"],
    ]);
    expect(body.skills[0]?.text).toBe(REVIEW);
    expect(body.note).toBe(
      "Alex-Painter/skills has no al-thermo-nuclear-code-quality-review/SKILL.md, so Strata uses its own text for it.",
    );
    expect(body.rules.find((r) => r.id === "scope")).toMatchObject({
      text: DEFAULT_RULES.scope,
      edited: false,
    });
    expect(body.languageRule).toContain("ASD-STE100");
  });

  it("uses the last copy it read when GitHub cannot be read, then its own text", async () => {
    const { github } = withSkills();
    const first = setup(github);
    await first.read();
    // Same data folder, a GitHub with no skills repo.
    const later = setup(fakeGitHub("acme/app", []));
    const body = await later.read();
    expect(body.skills.map((s) => s.source)).toEqual(["saved", "saved", "built-in"]);
    expect(body.skills[0]?.text).toBe(REVIEW);
    expect(body.note).toMatch(
      /^Cannot read Alex-Painter\/skills: .*Using the last copy Strata read\.$/,
    );
  });

  it("commits an edit to the repo, and uses it at once", async () => {
    const { github, repo } = withSkills();
    const { send, read } = setup(github);
    const response = await send("PUT", "/review-process/skills/review", {
      text: `${REVIEW}\nMore.\n`,
      baseOid: gitBlobOid(REVIEW),
      message: "al-pr-review: more",
    });
    expect(response.status).toBe(200);
    const saved = (await response.json()) as SaveSkillResponse;
    expect(saved.commitUrl).toContain("github.com/Alex-Painter/skills/commit/");
    expect(repo.commits.map((c) => c.headline)).toEqual(["al-pr-review: more"]);
    expect(repo.files[".claude-plugin/plugin.json"]).toContain('"1.1.1"');
    expect((await read()).skills[0]?.text).toBe(`${REVIEW}\nMore.\n`);
  });

  it("refuses an edit to a file that changed since, and gives the new text", async () => {
    const { github, repo } = withSkills();
    const { send } = setup(github);
    repo.files["al-pr-review/SKILL.md"] = "Someone else's.";
    const response = await send("PUT", "/review-process/skills/review", {
      text: "Mine.",
      baseOid: gitBlobOid(REVIEW),
      message: "",
    });
    expect(response.status).toBe(409);
    const body = (await response.json()) as SkillConflictResponse;
    expect(body.error).toBe("Changed on GitHub since you opened it.");
    expect(body.current.text).toBe("Someone else's.");
    expect(repo.commits).toEqual([]);
  });

  it("saves a rule, and puts it back to the default", async () => {
    const { send, read } = setup();
    expect((await send("PUT", "/review-process/rules/names", { text: "No names." })).status).toBe(
      200,
    );
    expect((await read()).rules.find((r) => r.id === "names")).toMatchObject({
      text: "No names.",
      edited: true,
    });
    await send("DELETE", "/review-process/rules/names");
    expect((await read()).rules.find((r) => r.id === "names")).toMatchObject({
      text: DEFAULT_RULES.names,
      edited: false,
    });
    expect((await send("PUT", "/review-process/rules/nope", { text: "x" })).status).toBe(404);
  });
});
