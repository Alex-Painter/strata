/**
 * The review process: how a review run works, and the text that drives it.
 * The method comes from the reviewer's own skills, kept in a GitHub repo;
 * Strata's rules wrap it with what Strata needs back (evidence, the JSON
 * shape, the language). Both can be edited from the Review process page.
 */

/** The skills a review run reads. */
export type SkillId = "review" | "bugs" | "quality";

export const SKILL_IDS: readonly SkillId[] = ["review", "bugs", "quality"];

/** Where a skill's text came from on this run. */
export type SkillSource = "repo" | "saved" | "built-in";

export interface SkillText {
  id: SkillId;
  /** The path in the skills repo, such as `al-pr-review/SKILL.md`. */
  path: string;
  /** The whole file, front matter included. */
  text: string;
  /** The git blob id of the text; null for the built-in text. */
  oid: string | null;
  /** The last commit that changed the file; null when not known. */
  commit: string | null;
  /** repo: read now. saved: the last copy Strata read, because GitHub did not answer. built-in: Strata's own text. */
  source: SkillSource;
}

/** The parts of Strata's rules, each one editable. */
export type RuleId =
  | "bugs"
  | "quality"
  | "merge"
  | "again"
  | "material"
  | "scope"
  | "skills"
  | "fields"
  | "where"
  | "names";

export const RULE_IDS: readonly RuleId[] = [
  "bugs",
  "quality",
  "merge",
  "again",
  "material",
  "scope",
  "skills",
  "fields",
  "where",
  "names",
];

export interface ReviewMethod {
  rules: Record<RuleId, string>;
  skills: Record<SkillId, SkillText>;
}

/** What a round was reviewed with, kept on the round. */
export interface MethodUsed {
  skills: Record<
    SkillId,
    { path: string; oid: string | null; commit: string | null; source: SkillSource }
  >;
  /** The rules that differ from Strata's defaults. */
  editedRules: RuleId[];
}

export function methodUsed(method: ReviewMethod, defaults: Record<RuleId, string>): MethodUsed {
  const skills = {} as MethodUsed["skills"];
  for (const id of SKILL_IDS) {
    const { path, oid, commit, source } = method.skills[id];
    skills[id] = { path, oid, commit, source };
  }
  return {
    skills,
    editedRules: RULE_IDS.filter((id) => method.rules[id] !== defaults[id]),
  };
}

/** The skills repo and the files in it. */
export interface SkillsRepo {
  /** `owner/name`. */
  repo: string;
  branch: string;
  paths: Record<SkillId, string>;
  /** The plugin manifest whose version a save bumps; null to bump nothing. */
  pluginPath: string | null;
}

export const DEFAULT_SKILLS_REPO: SkillsRepo = {
  repo: "Alex-Painter/skills",
  branch: "main",
  paths: {
    review: "al-pr-review/SKILL.md",
    bugs: "al-thermo-nuclear-review/SKILL.md",
    quality: "al-thermo-nuclear-code-quality-review/SKILL.md",
  },
  pluginPath: ".claude-plugin/plugin.json",
};

/** GET /api/review-process */
export interface ReviewProcessResponse {
  source: SkillsRepo;
  skills: SkillText[];
  rules: { id: RuleId; title: string; text: string; defaultText: string; edited: boolean }[];
  /** The language rule every step ends with; AGENTS.md requires it, so it is not editable. */
  languageRule: string;
  /** The models of the steps, from Settings. */
  models: { bugs: string; quality: string; merge: string; again: string };
  /** Why the skills are not from the repo, when they are not. */
  note: string | null;
}

/** PUT /api/review-process/skills/:id */
export interface SaveSkillRequest {
  text: string;
  /** The blob the edit started from; null for a file that is not in the repo yet. */
  baseOid: string | null;
  message: string;
}

export interface SaveSkillResponse {
  skill: SkillText;
  commitUrl: string;
}

/** 409 from a save: the file changed on GitHub since the edit started. */
export interface SkillConflictResponse {
  error: string;
  current: SkillText;
}

/** The skill text without its YAML front matter. */
export function skillBody(text: string): string {
  const match = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/.exec(text);
  return (match ? text.slice(match[0].length) : text).trim();
}
