/**
 * The JSON shapes of a review run's answers. The prompts' text is in
 * method.ts: Strata's rules round the reviewer's skills.
 */

/** Increase when a schema or the way prompts are put together changes, so saved answers are not used again. */
export const REVIEW_PROMPT_VERSION = 2;

const string = { type: "string" };
const where = {
  hunk: { type: "string", description: "The hunk id, such as hunk_0123456789abcdef." },
  path: string,
  line: { type: "integer" },
  side: { type: "string", enum: ["RIGHT", "LEFT"] },
};
const object = (properties: Record<string, unknown>) => ({
  type: "object",
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
});
const list = (items: Record<string, unknown>) => ({ type: "array", items });

const FULL = {
  ...where,
  title: string,
  explanation: string,
  example: string,
  solution: string,
  impact: string,
  verdict: { type: "string", enum: ["fix-now", "follow-up", "skip"] },
  nature: { type: "string", enum: ["technical", "product"] },
  comment: string,
};

export const PASS_SCHEMA = object({
  findings: list(
    object({ ...where, title: string, problem: string, example: string, fix: string }),
  ),
});

export const MERGE_SCHEMA = object({
  findings: list(object({ from: list(string), ...FULL })),
  left_out: list(object({ label: string, reason: string })),
});

export const AGAIN_SCHEMA = object({
  earlier: list(
    object({
      label: string,
      status: { type: "string", enum: ["open", "fixed", "answered", "disputed"] },
      note: string,
      ...where,
    }),
  ),
  changed: string,
  findings: list(object({ lens: { type: "string", enum: ["bugs", "quality"] }, ...FULL })),
});
