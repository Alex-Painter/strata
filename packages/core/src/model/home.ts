/**
 * Which list a Change belongs to, for the sidebar and the breadcrumb on its
 * page: "review" when one of its PRs waits on your review, else "yours" when
 * you opened one of its PRs, else "review".
 */
import type { ChangeSummary } from "./api.js";

export function changeHome(
  change: Pick<ChangeSummary, "waiting" | "prs">,
  login: string,
): "review" | "yours" {
  if (change.waiting) return "review";
  const me = login.toLowerCase();
  return change.prs.some((pr) => pr.author?.toLowerCase() === me) ? "yours" : "review";
}
