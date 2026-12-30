import { DEFAULT_SKILLS_REPO } from "@strata/core";
import { describe, expect, it } from "vitest";
import { type FakeSkillRepo, fakeGitHub } from "../testing/fake-github.js";
import { bumpVersion, gitBlobOid, readSkills, SkillConflictError, saveSkill } from "./skills.js";

const source = DEFAULT_SKILLS_REPO;

function setup() {
  const github = fakeGitHub("acme/app", []);
  const repo: FakeSkillRepo = {
    branch: "main",
    head: "h0",
    files: {
      "al-pr-review/SKILL.md": "---\nname: al-pr-review\n---\nReview.",
      "al-thermo-nuclear-review/SKILL.md": "Bugs.",
      ".claude-plugin/plugin.json": '{\n  "name": "personal-skills",\n  "version": "1.1.0"\n}\n',
    },
    commits: [],
  };
  github.skillRepos[source.repo] = repo;
  return { github, repo };
}

describe("readSkills", () => {
  it("reads every skill in one request, and null for a file that is not there", async () => {
    const { github } = setup();
    const skills = await readSkills(github, source);
    expect(github.calls).toHaveLength(1);
    expect(skills.review).toMatchObject({
      text: "---\nname: al-pr-review\n---\nReview.",
      oid: gitBlobOid("---\nname: al-pr-review\n---\nReview."),
      source: "repo",
    });
    expect(skills.bugs?.text).toBe("Bugs.");
    expect(skills.quality).toBeNull();
  });

  it("says when the token cannot read the repo", async () => {
    const github = fakeGitHub("acme/app", []);
    await expect(readSkills(github, source)).rejects.toThrow(/no repo Alex-Painter\/skills/);
  });
});

describe("saveSkill", () => {
  it("makes one commit with the skill and the plugin version bumped", async () => {
    const { github, repo } = setup();
    const before = repo.files["al-pr-review/SKILL.md"] ?? "";
    const saved = await saveSkill(github, {
      source,
      id: "review",
      text: "New method.",
      baseOid: gitBlobOid(before),
      message: "al-pr-review: tighten scope",
    });
    expect(repo.commits).toEqual([
      {
        oid: saved.skill.commit,
        headline: "al-pr-review: tighten scope",
        paths: ["al-pr-review/SKILL.md", ".claude-plugin/plugin.json"],
      },
    ]);
    expect(repo.files["al-pr-review/SKILL.md"]).toBe("New method.");
    expect(repo.files[".claude-plugin/plugin.json"]).toContain('"version": "1.1.1"');
    expect(saved.skill.oid).toBe(gitBlobOid("New method."));
    expect(saved.commitUrl).toContain("Alex-Painter/skills/commit/");
  });

  it("adds a skill that is not in the repo yet", async () => {
    const { github, repo } = setup();
    await saveSkill(github, {
      source,
      id: "quality",
      text: "Quality.",
      baseOid: null,
      message: "",
    });
    expect(repo.files["al-thermo-nuclear-code-quality-review/SKILL.md"]).toBe("Quality.");
    expect(repo.commits[0]?.headline).toBe(
      "al-thermo-nuclear-code-quality-review/SKILL.md: edit from Strata",
    );
  });

  it("stops when the file changed on GitHub since the edit started, and commits nothing", async () => {
    const { github, repo } = setup();
    await expect(
      saveSkill(github, {
        source,
        id: "bugs",
        text: "Mine.",
        baseOid: gitBlobOid("Old."),
        message: "",
      }),
    ).rejects.toBeInstanceOf(SkillConflictError);
    expect(repo.commits).toEqual([]);
    expect(repo.files["al-thermo-nuclear-review/SKILL.md"]).toBe("Bugs.");
  });

  it("goes ahead when only another file moved on", async () => {
    const { github, repo } = setup();
    const real = github.graphql.bind(github);
    let moved = false;
    // Someone pushes another file between Strata's read and its commit.
    github.graphql = async (query, variables) => {
      if (!moved && query.startsWith("mutation")) {
        moved = true;
        repo.head = "h1";
      }
      return real(query, variables);
    };
    await saveSkill(github, {
      source,
      id: "bugs",
      text: "Mine.",
      baseOid: gitBlobOid("Bugs."),
      message: "",
    });
    expect(repo.files["al-thermo-nuclear-review/SKILL.md"]).toBe("Mine.");
    expect(repo.commits).toHaveLength(1);
  });
});

describe("bumpVersion", () => {
  it("adds one to the patch number", () => {
    expect(bumpVersion('{"version": "1.9.9"}')).toBe('{"version": "1.9.10"}');
    expect(bumpVersion('{"name": "x"}')).toBeNull();
  });

  it("gives git's blob id", () => {
    // `printf 'hello\n' | git hash-object --stdin`
    expect(gitBlobOid("hello\n")).toBe("ce013625030ba8dba906f756967f9e9ca394464a");
  });
});
