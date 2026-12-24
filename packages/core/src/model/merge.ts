/**
 * Which of your PRs GitHub can merge now, and how the Your PRs page groups a
 * stack: Ready to merge, Open, or Draft. Only GitHub's own status counts:
 * its state, draft flag, reviews, checks and `mergeable`. No Claude.
 */
import type { AuthoredPr, PathPr } from "./api.js";
import { personApproved } from "./assigned.js";

export type MergeGroup = "ready" | "open" | "draft";

/** Why a PR cannot merge now. */
export interface MergeBlock {
  kind:
    | "closed"
    | "draft"
    | "no-status"
    | "changes-requested"
    | "needs-review"
    | "checks-failed"
    | "checks-running"
    | "conflicts"
    | "checking"
    | "not-yours"
    | "not-on-trunk"
    | "checks-missing"
    | "behind"
    | "blocked";
  message: string;
}

/** Why a PR cannot merge now; null when it can. */
export function mergeBlock(pr: PathPr & { merge?: AuthoredPr["merge"] }): MergeBlock | null {
  const n = `#${pr.number}`;
  const block = (kind: MergeBlock["kind"], message: string) => ({ kind, message });
  if (pr.state !== "open") return block("closed", `${n} is ${pr.state}.`);
  if (pr.draft) return block("draft", `${n} is a draft.`);
  if (!pr.merge) return block("no-status", `Strata has no merge status for ${n} yet.`);
  if (pr.review === "changes-requested") {
    return block("changes-requested", `${n} has changes requested.`);
  }
  if (pr.review === "review-required" || !personApproved(pr)) {
    return block("needs-review", `${n} waits for a person's approval.`);
  }
  if (pr.checks === "failure") return block("checks-failed", `${n} has failing checks.`);
  if (pr.checks === "pending") return block("checks-running", `${n} has checks still running.`);
  if (pr.merge.mergeable === "conflicting") return block("conflicts", `${n} has merge conflicts.`);
  if (pr.merge.mergeable === "unknown") {
    return block("checking", `GitHub is still checking ${n} for conflicts.`);
  }
  // GitHub's own verdict, branch rules included: only clean ones merge.
  const { state, missingChecks } = pr.merge;
  if (state === "behind") {
    return block(
      "behind",
      `${n} is behind ${pr.merge.baseRef}, and a branch rule wants it up to date. Update the branch on GitHub.`,
    );
  }
  if (state === "blocked" || state === "unknown") {
    if (missingChecks && missingChecks.length > 0) {
      const names = missingChecks.map((c) => `"${c}"`).join(", ");
      const one = missingChecks.length === 1;
      return block(
        "checks-missing",
        `${n} needs the required ${one ? "check" : "checks"} ${names} to pass on its latest commit. ${one ? "It has" : "They have"} not passed yet.`,
      );
    }
    if (state === "blocked") {
      return block("blocked", `A branch rule blocks ${n}. Open it on GitHub to see which.`);
    }
  }
  return null;
}

export interface MergePlan {
  group: MergeGroup;
  /** The PR the Merge button on its box merges alone: the lowest open PR, on the trunk. */
  single: number | null;
  /** Every open PR on the path, bottom first, when all of them can merge and there are two or more. */
  stack: number[] | null;
  /** Why the stack cannot merge, for the hover; null when it can or it is one PR. */
  stackBlock: string | null;
  /** Why the lowest open PR cannot merge; null when it can, or nothing is open. */
  block: MergeBlock | null;
}

/**
 * The plan for one row of Your PRs. `path` is its PRs bottom first; `yours`
 * holds your open PRs with their merge status, by number. GitHub merges a
 * stack from the bottom up, so only the lowest open PR merges alone, and the
 * stack merges only when every open PR on it can.
 */
export function mergePlan(path: PathPr[], yours: Map<number, AuthoredPr>): MergePlan {
  const open = path.filter((pr) => pr.state === "open");
  const withInfo: AuthoredPr[] = open.map(
    (pr) => yours.get(pr.number) ?? { ...pr, title: "", url: "", updatedAt: "" },
  );
  const mine = withInfo.filter((pr) => yours.has(pr.number));
  const blockOf = (pr: AuthoredPr): MergeBlock | null =>
    yours.has(pr.number)
      ? mergeBlock(pr)
      : { kind: "not-yours", message: `#${pr.number} is not yours.` };
  const lowest = withInfo[0];
  const startsOnTrunk = lowest?.merge?.onTrunk === true;
  const lowestBlock: MergeBlock | null = !lowest
    ? null
    : (blockOf(lowest) ??
      (startsOnTrunk
        ? null
        : {
            kind: "not-on-trunk",
            message: `#${lowest.number} does not target the default branch.`,
          }));
  const single = lowest && lowestBlock === null ? lowest.number : null;
  const group: MergeGroup =
    single !== null ? "ready" : mine.length > 0 && mine.every((pr) => pr.draft) ? "draft" : "open";
  if (open.length < 2) return { group, single, stack: null, stackBlock: null, block: lowestBlock };
  const stackBlock =
    lowestBlock?.message ??
    withInfo
      .slice(1)
      .map(blockOf)
      .find((b) => b !== null)?.message ??
    null;
  return {
    group,
    single,
    stack: stackBlock === null ? open.map((pr) => pr.number) : null,
    stackBlock,
    block: lowestBlock,
  };
}
