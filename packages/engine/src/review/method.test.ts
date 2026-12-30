import { DEFAULT_SKILLS_REPO, type ReviewMethod, skillBody } from "@strata/core";
import { describe, expect, it } from "vitest";
import { STE_RULE } from "../llm.js";
import {
  BUILT_IN_SKILLS,
  builtInMethod,
  DEFAULT_RULES,
  qualitySkillFile,
  reviewPrompts,
  skillName,
  withDefaultRules,
} from "./method.js";

const fromRepo = (): ReviewMethod => {
  const method = builtInMethod(DEFAULT_SKILLS_REPO.paths);
  method.skills.review = {
    ...method.skills.review,
    text: "---\nname: al-pr-review\ndescription: x\n---\n\n# PR review\n\nCheck the IAM role of every new resource.",
    oid: "a1",
    source: "repo",
  };
  method.skills.bugs = {
    ...method.skills.bugs,
    text: "---\nname: al-thermo-nuclear-review\n---\n# Thermo\n\nNOTHING can slip through.",
    oid: "b1",
    source: "repo",
  };
  return method;
};

describe("reviewPrompts", () => {
  it("puts the method skill in every step and each pass skill only in its pass", () => {
    const prompts = reviewPrompts(fromRepo());
    for (const text of Object.values(prompts)) {
      expect(text).toContain("## The review method: al-pr-review");
      expect(text).toContain("Check the IAM role of every new resource.");
      expect(text).not.toContain("name: al-pr-review");
      expect(text.endsWith(STE_RULE)).toBe(true);
    }
    expect(prompts.bugs).toContain("## This pass: al-thermo-nuclear-review");
    expect(prompts.bugs).toContain("NOTHING can slip through.");
    expect(prompts.quality).not.toContain("NOTHING can slip through.");
    expect(prompts.merge).not.toContain("NOTHING can slip through.");
    expect(prompts.quality).toContain(skillBody(BUILT_IN_SKILLS.quality));
  });

  it("starts each step with its role, so the step can be told apart", () => {
    const prompts = reviewPrompts(fromRepo());
    expect(prompts.bugs.startsWith("You are a security expert")).toBe(true);
    expect(prompts.quality.startsWith("You are a strict senior")).toBe(true);
    expect(prompts.merge.startsWith("You finish a code review")).toBe(true);
    expect(prompts.again.startsWith("You review a code change again")).toBe(true);
  });

  it("uses an edited rule in place of the default", () => {
    const method = fromRepo();
    method.rules = withDefaultRules({ names: "Write no names at all." });
    const prompts = reviewPrompts(method);
    expect(prompts.bugs).toContain("Write no names at all.");
    expect(prompts.bugs).not.toContain(DEFAULT_RULES.names);
  });

  it("tells the model which parts of the skills Strata does itself", () => {
    expect(reviewPrompts(fromRepo()).merge).toContain("Do not start a comment with an emoji");
  });

  it("leaves out an empty skill", () => {
    const method = fromRepo();
    method.skills.review.text = "---\nname: x\n---\n";
    expect(reviewPrompts(method).merge).not.toContain("The review method");
  });
});

describe("withDefaultRules", () => {
  it("keeps the default for a rule that is blank or not saved", () => {
    const rules = withDefaultRules({ scope: "  ", where: "Evidence." });
    expect(rules.scope).toBe(DEFAULT_RULES.scope);
    expect(rules.where).toBe("Evidence.");
  });
});

describe("skillName", () => {
  it("reads the name from the front matter, else the folder", () => {
    expect(skillName({ text: "---\nname: al-pr-review\n---\nx", path: "a/SKILL.md" })).toBe(
      "al-pr-review",
    );
    expect(skillName({ text: "# no front matter", path: "al-x/SKILL.md" })).toBe("al-x");
  });

  it("names the quality skill as the skills repo expects", () => {
    expect(skillName({ text: qualitySkillFile(), path: "" })).toBe(
      "al-thermo-nuclear-code-quality-review",
    );
  });
});
