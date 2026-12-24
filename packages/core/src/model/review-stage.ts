/**
 * Where a PR of yours is in review, and whose move is next, from GitHub's
 * reviews, its pending review requests and its review threads. A bot's
 * review never counts as a person's. No Claude.
 */
import type { AuthoredPr } from "./api.js";

export type ReviewStageKind =
  | "approved"
  | "changes"
  | "comments"
  | "addressed"
  | "re-requested"
  | "waiting"
  | "no-reviewer";

export interface ReviewStage {
  kind: ReviewStageKind;
  /** The people (or teams) the stage is about. */
  who: string[];
  /** Short, for the card and the row: "Re-request DiogoNeves". */
  label: string;
  /** The next step, in a sentence, for the hover. */
  next: string;
  /** Who to re-request now: people who reviewed before. Empty when it is not time to. */
  rerequest: string[];
}

/** "maya", "maya and kim", "maya, kim and 2 more". */
export function names(who: string[]): string {
  if (who.length <= 2) return who.join(" and ");
  return `${who.slice(0, 2).join(", ")} and ${who.length - 2} more`;
}

const possessive = (who: string[]) => (who.length === 1 ? `${who[0]}'s review` : "their reviews");

/**
 * The review stage of an open PR of yours. Null for a draft or a closed PR,
 * and for one read before Strata asked GitHub who it still waits on.
 */
export function reviewStage(
  pr: Pick<AuthoredPr, "state" | "draft" | "reviewers" | "comments" | "requested">,
): ReviewStage | null {
  if (pr.state !== "open" || pr.draft || !pr.requested) return null;
  const people = (pr.reviewers ?? []).filter((r) => !r.bot);
  const requested = new Set(pr.requested.map((r) => r.toLowerCase()));
  const waitedOn = (login: string) => requested.has(login.toLowerCase());
  const open = pr.comments ? pr.comments.threads - pr.comments.resolved : null;
  const stage = (
    kind: ReviewStageKind,
    who: string[],
    label: string,
    next: string,
    rerequest: string[] = [],
  ): ReviewStage => ({ kind, who, label, next, rerequest });
  const threads = (n: number) => `${n} open thread${n === 1 ? "" : "s"}`;

  // Changes asked for, and not asked to look again yet.
  const changers = people
    .filter((r) => r.state === "changes-requested" && !waitedOn(r.login))
    .map((r) => r.login);
  if (changers.length > 0) {
    if (open === 0) {
      return stage(
        "addressed",
        changers,
        `Addressed · re-request ${names(changers)}`,
        `${names(changers)} asked for changes, and every thread is resolved. Re-request ${possessive(changers)}.`,
        changers,
      );
    }
    return stage(
      "changes",
      changers,
      `${names(changers)} asked for changes`,
      `Address ${open ? `the ${threads(open)}` : "the comments"}, then re-request ${possessive(changers)}.`,
    );
  }

  const approvers = people.filter((r) => r.state === "approved").map((r) => r.login);
  if (approvers.length > 0) {
    return stage("approved", approvers, `Approved by ${names(approvers)}`, "A person approved it.");
  }

  const pending = pr.requested;
  if (pending.length > 0) {
    const again = pending.filter((w) =>
      people.some((r) => r.login.toLowerCase() === w.toLowerCase()),
    );
    if (again.length > 0) {
      return stage(
        "re-requested",
        again,
        `Re-requested ${names(again)}`,
        `Waits for ${names(again)} to review again.`,
      );
    }
    return stage(
      "waiting",
      pending,
      `Waits for ${names(pending)}`,
      `Waits for ${possessive(pending)}.`,
    );
  }

  const commenters = people.filter((r) => !waitedOn(r.login)).map((r) => r.login);
  if (commenters.length > 0) {
    if (open === null) {
      return stage(
        "comments",
        commenters,
        `Reviewed by ${names(commenters)}`,
        `Address the comments, then re-request ${possessive(commenters)}.`,
        commenters,
      );
    }
    if (open > 0) {
      return stage(
        "comments",
        commenters,
        `${threads(open)} from ${names(commenters)}`,
        `Resolve the ${threads(open)}, then re-request ${possessive(commenters)}.`,
      );
    }
    return stage(
      "addressed",
      commenters,
      `Addressed · re-request ${names(commenters)}`,
      `${names(commenters)} reviewed, and every thread is resolved. Re-request ${possessive(commenters)} so they look again.`,
      commenters,
    );
  }

  return stage("no-reviewer", [], "No reviewer asked", "Ask someone to review it on GitHub.");
}
