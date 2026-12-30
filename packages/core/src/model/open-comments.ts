/**
 * Review comments that people left on your open PRs and that are still not
 * resolved, each with a level: high (must change before merge), medium
 * (should change, or needs an answer) or low (fine to skip). GitHub has no
 * level, so fixed rules set what they can and Claude sets the rest. A bot's
 * thread is never one of them.
 */

export type CommentLevel = "high" | "medium" | "low";

export const COMMENT_LEVELS: readonly CommentLevel[] = ["high", "medium", "low"];

export interface OpenComment {
  /** GitHub's id of the review thread. */
  id: string;
  pr: number;
  /** Null for a thread on the PR as a whole. */
  path: string | null;
  line: number | null;
  /** True when the lines it is on changed after it was written. */
  outdated: boolean;
  /** Who started the thread. */
  by: string;
  /** When it was started. */
  at: string;
  /** The first comment, as written (Markdown). */
  body: string;
  /** Replies after the first comment. */
  replies: number;
  /** Who wrote last: "you" when the PR's author did, so it waits on the reviewer. */
  lastBy: string;
  /** "you" when a reviewer wrote last; "them" when you did and it waits on them. */
  move: "you" | "them";
  /** The comment on GitHub. */
  url: string;
  /** Null when no rule matched and Claude could not set it. */
  level: CommentLevel | null;
  /** Why it has its level, in a short line; null with no level. */
  reason: string | null;
  /** Where the level came from. */
  levelBy: "rule" | "claude" | null;
}

/** GET /api/repos/:owner/:name/open-comments?prs=1,2 */
export interface OpenCommentsResponse {
  repo: string;
  comments: OpenComment[];
  /** Why some comments have no level, such as no Anthropic key. */
  notes: string[];
}

/** Words that open a comment the reviewer marks as optional. */
const LOW_START =
  /^\s*(?:\*\*|_)?\s*(?:nit|nitpick|optional|minor|typo|tiny|small thing|style|non-?blocking)\b/i;

/**
 * The level fixed rules can tell from the comment alone, and why; null when
 * Claude must read it. Rules only ever say low: "nit:", "optional", "typo".
 */
export function ruleLevel(body: string): { level: CommentLevel; reason: string } | null {
  const first = body.replace(/^>.*$/gm, "").trim();
  const match = LOW_START.exec(first);
  if (!match) return null;
  const word = (match[0].replace(/[*_\s]/g, "").toLowerCase() || "nit").replace("nitpick", "nit");
  return { level: "low", reason: `The reviewer marks it "${word}".` };
}

/** Counts by level; comments with no level count as `none`. */
export function levelCounts(
  comments: Pick<OpenComment, "level">[],
): Record<CommentLevel | "none", number> {
  const counts = { high: 0, medium: 0, low: 0, none: 0 };
  for (const c of comments) counts[c.level ?? "none"] += 1;
  return counts;
}

/** High first, then medium, low and no level; the oldest first in each. */
export function byLevel<T extends Pick<OpenComment, "level" | "at">>(comments: T[]): T[] {
  const rank = (c: T) => (c.level ? COMMENT_LEVELS.indexOf(c.level) : COMMENT_LEVELS.length);
  return [...comments].sort((a, b) => rank(a) - rank(b) || a.at.localeCompare(b.at));
}
