/**
 * Merging your own PRs on GitHub from the Your PRs page. Like approvals, a
 * merge needs a person's press on Strata's own page, and it names the head
 * commit that page showed, so a PR with new commits does not merge.
 *
 * POST /repos/:owner/:name/merge  { prs: [{ number, headOid }] }, bottom first:
 *                                 one PR, or a stack from its bottom PR up
 * POST /repos/:owner/:name/prs/:number/request-review  { logins }: re-request
 *                                 a review of your PR from people who reviewed it
 */
import type { MergeResponse } from "@strata/core/model";
import { GitHubError, MergeRefused, ReviewRequestRefused } from "@strata/engine";
import { Hono } from "hono";
import { z } from "zod";
import type { StackCache } from "../stack-cache.js";
import type { AppDeps, AppEnv } from "../types.js";

const Merge = z.object({
  prs: z
    .array(z.object({ number: z.number().int().positive(), headOid: z.string().min(1) }))
    .min(1)
    .max(50),
});

const ReRequest = z.object({
  logins: z.array(z.string().min(1).max(100)).min(1).max(10),
});

export function mergeRoutes(deps: AppDeps, stackCache: StackCache) {
  const app = new Hono<AppEnv>();

  app.post("/repos/:owner/:name/merge", async (c) => {
    // A person's click on Strata's own page, never a form or a page on another site.
    if (
      c.req.header("origin") !== deps.config.publicUrl.origin ||
      !c.req.header("content-type")?.startsWith("application/json")
    ) {
      return c.json({ error: "Strata accepts a merge only from its own page." }, 403);
    }
    const parsed = Merge.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: "The body must be { prs: [{ number, headOid }] }." }, 400);
    }
    const numbers = parsed.data.prs.map((pr) => pr.number);
    if (new Set(numbers).size !== numbers.length) {
      return c.json({ error: "Each PR can be in the list once." }, 400);
    }
    const repo = `${c.req.param("owner")}/${c.req.param("name")}`;
    const userId = c.get("user").id;
    let results: MergeResponse["results"];
    try {
      results = await deps.engineFor(userId).mergePrs(repo, parsed.data.prs);
    } catch (error) {
      if (error instanceof MergeRefused) return c.json({ error: error.message }, 409);
      if (error instanceof GitHubError) return c.json({ error: error.message }, 502);
      throw error;
    }
    if (results.some((r) => r.ok)) {
      // GitHub changed under the stack list; read it again.
      stackCache.expire({ userId, repo });
      void deps.assigned.search(userId).catch(() => {});
    }
    return c.json<MergeResponse>({ results });
  });

  app.post("/repos/:owner/:name/prs/:number/request-review", async (c) => {
    // It notifies the reviewers: only a person's press on Strata's own page.
    if (
      c.req.header("origin") !== deps.config.publicUrl.origin ||
      !c.req.header("content-type")?.startsWith("application/json")
    ) {
      return c.json({ error: "Strata accepts this only from its own page." }, 403);
    }
    const number = Number(c.req.param("number"));
    const parsed = ReRequest.safeParse(await c.req.json().catch(() => null));
    if (!Number.isInteger(number) || number <= 0 || !parsed.success) {
      return c.json({ error: "The body must be { logins: [login] }." }, 400);
    }
    const repo = `${c.req.param("owner")}/${c.req.param("name")}`;
    const userId = c.get("user").id;
    try {
      await deps.engineFor(userId).requestReview(repo, number, parsed.data.logins);
    } catch (error) {
      if (error instanceof ReviewRequestRefused) return c.json({ error: error.message }, 409);
      if (error instanceof GitHubError) return c.json({ error: error.message }, 502);
      throw error;
    }
    stackCache.expire({ userId, repo });
    return c.json({ ok: true });
  });

  return app;
}
