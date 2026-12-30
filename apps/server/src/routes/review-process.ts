/**
 * The review process: the skills a review runs with, read from the skills
 * repo as the signed-in user, and Strata's rules round them.
 *
 * GET    /review-process             the skills, the rules and the models
 * PUT    /review-process/skills/:id  { text, baseOid, message } commits the skill to the repo
 * PUT    /review-process/rules/:id   { text } saves a rule
 * DELETE /review-process/rules/:id   puts a rule back to Strata's default
 */
import {
  type ReviewProcessResponse,
  RULE_IDS,
  type SaveSkillResponse,
  SKILL_IDS,
  type SkillConflictResponse,
} from "@strata/core/model";
import {
  DEFAULT_MODELS,
  DEFAULT_RULES,
  RULE_TITLES,
  SkillConflictError,
  STE_RULE,
} from "@strata/engine";
import { Hono } from "hono";
import { z } from "zod";
import { isRuleId, isSkillId, ReviewProcess } from "../review-process.js";
import type { AppDeps, AppEnv } from "../types.js";

const saveSkillBody = z.object({
  text: z.string().min(1).max(200_000),
  baseOid: z.string().nullable(),
  message: z.string().max(200),
});

const ruleBody = z.object({ text: z.string().max(20_000) });

export function reviewProcessRoutes(deps: AppDeps) {
  const process = deps.reviewProcess ?? new ReviewProcess(deps.config.dataDir);
  const app = new Hono<AppEnv>();

  app.get("/review-process", async (c) => {
    const engine = deps.engineFor(c.get("user").id);
    const [{ method, note }, source] = await Promise.all([
      process.method(engine),
      process.source(),
    ]);
    const model = deps.claude?.reviewModel() ?? DEFAULT_MODELS["review-bugs"];
    return c.json<ReviewProcessResponse>({
      source,
      skills: SKILL_IDS.map((id) => method.skills[id]),
      rules: RULE_IDS.map((id) => ({
        id,
        title: RULE_TITLES[id],
        text: method.rules[id],
        defaultText: DEFAULT_RULES[id],
        edited: method.rules[id] !== DEFAULT_RULES[id],
      })),
      languageRule: STE_RULE,
      models: { bugs: model, quality: model, merge: model, again: model },
      note,
    });
  });

  app.put("/review-process/skills/:id", async (c) => {
    const id = c.req.param("id");
    if (!isSkillId(id)) return c.json({ error: "Not found." }, 404);
    const parsed = saveSkillBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "Send text, baseOid and message." }, 400);
    const source = await process.source();
    try {
      const saved = await deps.engineFor(c.get("user").id).saveReviewSkill({
        source,
        id,
        ...parsed.data,
      });
      await process.remember(saved.skill);
      return c.json<SaveSkillResponse>(saved);
    } catch (error) {
      if (error instanceof SkillConflictError) {
        return c.json<SkillConflictResponse>(
          {
            error: error.message,
            current: error.current ?? {
              id,
              path: source.paths[id],
              text: "",
              oid: null,
              commit: null,
              source: "repo",
            },
          },
          409,
        );
      }
      const why = error instanceof Error ? error.message : String(error);
      return c.json({ error: `Could not save to ${source.repo}: ${why}` }, 502);
    }
  });

  app.put("/review-process/rules/:id", async (c) => {
    const id = c.req.param("id");
    if (!isRuleId(id)) return c.json({ error: "Not found." }, 404);
    const parsed = ruleBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "Send the text." }, 400);
    const text = parsed.data.text.trim() === DEFAULT_RULES[id].trim() ? null : parsed.data.text;
    await process.setRule(id, text);
    return c.json({ ok: true });
  });

  app.delete("/review-process/rules/:id", async (c) => {
    const id = c.req.param("id");
    if (!isRuleId(id)) return c.json({ error: "Not found." }, 404);
    await process.setRule(id, null);
    return c.json({ ok: true });
  });

  return app;
}
