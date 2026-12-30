/**
 * Sets the level of each open review comment: fixed rules first (@strata/core
 * ruleLevel), then one Claude request per PR for the threads that no rule
 * matched. Each thread's answer is cached by its id, its comments and the
 * prompt version, so a rebase or a restack asks nothing again; only a new
 * reply or an edit sends that thread again.
 */
import { createHash } from "node:crypto";
import { join } from "node:path";
import { COMMENT_LEVELS, type CommentLevel, type OpenComment, ruleLevel } from "@strata/core";
import type { OpenThread } from "../github/open-comments.js";
import { type AskJson, readCached, STE_RULE, writeCached } from "../llm.js";

/** Bump when the prompt or schema changes, so cached answers aren't reused. */
export const COMMENT_LEVEL_PROMPT_VERSION = 1;
/** Threads in one request; a PR with more sends the rest with no level. */
const THREADS = 40;
const REMARKS = 6;
const REMARK_CHARS = 1200;
const REASON_CHARS = 140;

const SYSTEM = [
  "You sort the open review comments on one pull request by how much they block it.",
  "Each thread has a label, the file and line, the diff lines it is on, and its comments in order.",
  'A comment by "reviewer" is from a person who reviews the code. A comment by "author" is from the person who wrote the pull request.',
  "Give each thread one level:",
  "- high: the change must not merge before this is fixed. For example, a bug, wrong behaviour, data loss, a security or permission problem, or a reviewer who says it must change or blocks the merge.",
  "- medium: the author should change this or answer it. For example, a design or duplication problem, a missing test, or a real question.",
  "- low: the author can skip this. For example, naming, style, a typo, or an idea that the reviewer marks as optional.",
  "Read the whole thread: a later reviewer comment can make a thread more or less important.",
  "Give one reason for each level, in 15 words or fewer. Do not name people.",
  STE_RULE,
].join("\n");

const SCHEMA = {
  type: "object",
  properties: {
    comments: {
      type: "array",
      items: {
        type: "object",
        properties: {
          label: { type: "string" },
          level: { type: "string", enum: [...COMMENT_LEVELS] },
          reason: { type: "string" },
        },
        required: ["label", "level", "reason"],
        additionalProperties: false,
      },
    },
  },
  required: ["comments"],
  additionalProperties: false,
} as const;

interface Answer {
  level: CommentLevel;
  reason: string;
}

function threadKey(thread: OpenThread): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        version: COMMENT_LEVEL_PROMPT_VERSION,
        id: thread.comment.id,
        remarks: thread.remarks,
        hunk: thread.hunk,
      }),
    )
    .digest("hex");
}

export function levelPrompt(threads: OpenThread[]): string {
  const clip = (text: string) =>
    text.length > REMARK_CHARS ? `${text.slice(0, REMARK_CHARS)}…` : text;
  const parts = threads.map((thread, i) => {
    const { path, line, outdated } = thread.comment;
    const where = path ? `${path}${line ? `:${line}` : ""}` : "the pull request as a whole";
    const remarks = thread.remarks
      .slice(0, REMARKS)
      .map((r) => `${r.by}: ${clip(r.body.trim())}`)
      .join("\n\n");
    return [
      `## t${i + 1} on ${where}${outdated ? " (the code changed after the comment)" : ""}`,
      thread.hunk ? `\`\`\`diff\n${thread.hunk}\n\`\`\`` : "",
      remarks,
    ]
      .filter(Boolean)
      .join("\n");
  });
  return `The open threads:\n\n${parts.join("\n\n")}`;
}

/**
 * The comments with their levels. `ask` is null when Claude may not be asked
 * (no key, or the repo does not send code to Anthropic): then only the rules
 * set levels. A failed request leaves its PR's threads with no level.
 */
export async function levelComments(
  threads: OpenThread[],
  ask: AskJson | null,
  cacheDir: string,
  log?: (message: string) => void,
): Promise<OpenComment[]> {
  const result = new Map<string, OpenComment>();
  const toAsk = new Map<number, { thread: OpenThread; path: string }[]>();
  for (const thread of threads) {
    const rule = ruleLevel(thread.comment.body);
    if (rule) {
      result.set(thread.comment.id, { ...thread.comment, ...rule, levelBy: "rule" });
      continue;
    }
    result.set(thread.comment.id, thread.comment);
    if (!ask) continue;
    const path = join(cacheDir, `${threadKey(thread)}.json`);
    const cached = (await readCached(path)) as Answer | null;
    if (cached?.level) {
      result.set(thread.comment.id, { ...thread.comment, ...cached, levelBy: "claude" });
      continue;
    }
    const list = toAsk.get(thread.comment.pr) ?? [];
    list.push({ thread, path });
    toAsk.set(thread.comment.pr, list);
  }

  await Promise.all(
    [...toAsk.entries()].map(async ([pr, list]) => {
      const sent = list.slice(0, THREADS);
      try {
        const answer = (await ask?.({
          task: "comment-level",
          version: COMMENT_LEVEL_PROMPT_VERSION,
          system: SYSTEM,
          prompt: levelPrompt(sent.map((s) => s.thread)),
          schema: SCHEMA as unknown as Record<string, unknown>,
          effort: "low",
          maxTokens: 200 + 80 * sent.length,
        })) as { comments?: { label: string; level: string; reason: string }[] } | undefined;
        for (const item of answer?.comments ?? []) {
          const i = Number(/^t(\d+)$/.exec(item.label)?.[1]) - 1;
          const entry = sent[i];
          if (!entry || !COMMENT_LEVELS.includes(item.level as CommentLevel)) continue;
          const level: Answer = {
            level: item.level as CommentLevel,
            reason: item.reason.trim().slice(0, REASON_CHARS),
          };
          await writeCached(cacheDir, entry.path, level);
          result.set(entry.thread.comment.id, {
            ...entry.thread.comment,
            ...level,
            levelBy: "claude",
          });
        }
      } catch (error) {
        log?.(`Sorting the open comments on #${pr} failed: ${String(error)}`);
      }
    }),
  );
  return threads.map((t) => result.get(t.comment.id) ?? t.comment);
}
