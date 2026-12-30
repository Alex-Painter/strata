/**
 * The review process: where the reviewer's skills live, the last copy of each
 * that Strata read, and the edits to Strata's rules. Kept in
 * `<dataDir>/settings/review-process.json` and read on every call, so every
 * part of the server sees the same thing.
 *
 * A review reads the skills from GitHub just before it starts. When GitHub
 * does not answer, it uses the last copy, then Strata's built-in method.
 */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  DEFAULT_SKILLS_REPO,
  type ReviewMethod,
  RULE_IDS,
  type RuleId,
  SKILL_IDS,
  type SkillId,
  type SkillsRepo,
  type SkillText,
} from "@strata/core/model";
import { builtInMethod, type Engine, withDefaultRules } from "@strata/engine";

interface Saved {
  source?: Partial<SkillsRepo>;
  rules?: Partial<Record<RuleId, string>>;
  /** The last copy of each skill that Strata read from the repo. */
  skills?: Partial<Record<SkillId, SkillText>>;
}

/** Gives up on GitHub after this long and uses the last copy. */
const READ_TIMEOUT_MS = 15_000;

export class ReviewProcess {
  private readonly file: string;
  private writing: Promise<void> = Promise.resolve();

  constructor(dataDir: string) {
    this.file = join(dataDir, "settings", "review-process.json");
  }

  async source(): Promise<SkillsRepo> {
    const saved = (await this.load()).source ?? {};
    return {
      ...DEFAULT_SKILLS_REPO,
      ...saved,
      paths: { ...DEFAULT_SKILLS_REPO.paths, ...(saved.paths ?? {}) },
    };
  }

  async rules(): Promise<Record<RuleId, string>> {
    return withDefaultRules((await this.load()).rules ?? {});
  }

  /** Saves a rule's new text; null or the default text goes back to the default. */
  async setRule(id: RuleId, text: string | null): Promise<void> {
    await this.update((saved) => {
      const rules = { ...(saved.rules ?? {}) };
      if (text === null || text.trim() === "") delete rules[id];
      else rules[id] = text;
      return { ...saved, rules };
    });
  }

  /** Keeps a skill as Strata last read or saved it. */
  async remember(skill: SkillText): Promise<void> {
    await this.update((saved) => ({
      ...saved,
      skills: { ...(saved.skills ?? {}), [skill.id]: skill },
    }));
  }

  /**
   * The method a review runs with now: the skills as the repo has them, and
   * the rules with their edits. `note` says why a skill is not from the repo.
   */
  async method(engine: Engine): Promise<{ method: ReviewMethod; note: string | null }> {
    const source = await this.source();
    const saved = await this.load();
    const method = builtInMethod(source.paths);
    method.rules = withDefaultRules(saved.rules ?? {});
    let note: string | null = null;
    try {
      const read = await withTimeout(engine.readReviewSkills(source), READ_TIMEOUT_MS);
      const missing: string[] = [];
      for (const id of SKILL_IDS) {
        const skill = read[id];
        if (skill) {
          method.skills[id] = skill;
          if (saved.skills?.[id]?.oid !== skill.oid) await this.remember(skill);
        } else {
          missing.push(source.paths[id]);
        }
      }
      if (missing.length > 0) {
        note = `${source.repo} has no ${missing.join(" or ")}, so Strata uses its own text for ${missing.length === 1 ? "it" : "them"}.`;
      }
    } catch (error) {
      const why = (error instanceof Error ? error.message : String(error)).replace(/\.?\s*$/, ".");
      const copies = SKILL_IDS.filter((id) => saved.skills?.[id]);
      for (const id of copies) {
        const copy = saved.skills?.[id];
        if (copy && copy.path === source.paths[id])
          method.skills[id] = { ...copy, source: "saved" };
      }
      note =
        copies.length > 0
          ? `Cannot read ${source.repo}: ${why} Using the last copy Strata read.`
          : `Cannot read ${source.repo}: ${why} Using Strata's built-in method.`;
    }
    return { method, note };
  }

  private async load(): Promise<Saved> {
    try {
      return JSON.parse(await readFile(this.file, "utf8")) as Saved;
    } catch {
      return {};
    }
  }

  private update(change: (saved: Saved) => Saved): Promise<void> {
    const next = this.writing.then(async () => {
      const value = change(await this.load());
      await mkdir(dirname(this.file), { recursive: true });
      const temp = `${this.file}.${process.pid}.tmp`;
      await writeFile(temp, `${JSON.stringify(value, null, 2)}\n`);
      await rename(temp, this.file);
    });
    this.writing = next.catch(() => {});
    return next;
  }
}

export function isRuleId(value: string): value is RuleId {
  return (RULE_IDS as readonly string[]).includes(value);
}

export function isSkillId(value: string): value is SkillId {
  return (SKILL_IDS as readonly string[]).includes(value);
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`GitHub did not answer within ${ms / 1000} s.`)),
      ms,
    );
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}
