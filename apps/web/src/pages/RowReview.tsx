import {
  type PathPr,
  type PrReviewStateKind,
  prReviewState,
  type ReviewSummary,
} from "@strata/core/model";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Icon, type IconName } from "../components/Icon";
import { Spinner } from "../components/Spinner";
import { api } from "../lib/api";

/**
 * Strata's review on the list pages: where each PR's review stands, and a
 * button that starts one without opening the Change. A review asks Claude,
 * so it only starts on a click.
 */
export interface RowReview {
  changeId: string;
  summary: ReviewSummary | null;
  /** True while Strata analyses the Change; a review needs the analysis first. */
  analysing: boolean;
}

/** The look of each state: an icon and a colour. */
const LOOK: Record<PrReviewStateKind, { icon: IconName | null; color: string }> = {
  none: { icon: "review", color: "var(--fg-3)" },
  running: { icon: null, color: "var(--fg-2)" },
  skipped: { icon: "review", color: "var(--fg-3)" },
  moved: { icon: "review", color: "var(--chg)" },
  clean: { icon: "check", color: "var(--add)" },
  findings: { icon: "review", color: "var(--fg-2)" },
  "fix-now": { icon: "review", color: "var(--del)" },
};

/** True for a PR that a review would read: open, and neither left out nor up to date. */
function wantsReview(review: RowReview, pr: PathPr): boolean {
  if (pr.state !== "open") return false;
  const kind = prReviewState(review.summary, pr.number, pr.headOid).kind;
  return kind === "none" || kind === "moved";
}

/** What the button says, or null when every open PR's review is up to date. */
export function reviewAction(review: RowReview, prs: PathPr[]): string | null {
  if (review.summary?.run?.status === "running") return null;
  if (!prs.some((pr) => wantsReview(review, pr))) {
    return review.summary?.run?.status === "failed" ? "Review again" : null;
  }
  return review.summary?.round ? "Review new commits" : "Run review";
}

/** Starts a review of one Change; the lists poll while it runs. */
export function useStartReview(changeId: string | undefined) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => api.startReview(changeId as string),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ["changes"] }),
  });
}

export type StartReview = ReturnType<typeof useStartReview>;

/** The error to show under the row: the press that failed, else the last run that failed. */
export function reviewError(review: RowReview, start: StartReview): string | null {
  if (start.error) return start.error.message;
  const run = review.summary?.run;
  return run?.status === "failed" && run.error ? `The last review failed: ${run.error}` : null;
}

/** Run review, or how far the running one has got. */
export function ReviewButton({
  review,
  prs,
  start,
  small = false,
}: {
  review: RowReview;
  prs: PathPr[];
  start: StartReview;
  small?: boolean;
}) {
  const run = review.summary?.run;
  if (run?.status === "running") {
    return (
      <span
        role="status"
        className="flex min-w-0 items-center gap-1.5 text-[12.5px] text-muted"
        title={run.progress ?? "Starting the review"}
      >
        <Spinner />
        <span className="truncate">Reviewing…</span>
      </span>
    );
  }
  const label = reviewAction(review, prs);
  if (!label) return null;
  const sending = start.isPending;
  return (
    <button
      type="button"
      className={`btn sm shrink-0 ${small ? "h-[26px] px-2 text-[12.5px]" : ""}`}
      disabled={sending || review.analysing}
      aria-busy={sending || undefined}
      title={
        review.analysing
          ? "Strata is analysing this Change. A review can start when it finishes."
          : review.summary?.round
            ? "Reads the new commits and replies. Costs nothing when there are none."
            : "Reads the whole Change and lists what it finds. Costs about $1 for three PRs."
      }
      onClick={() => start.mutate()}
    >
      {sending ? <Spinner /> : <Icon name="review" />}
      {label}
    </button>
  );
}

/** One line in a PR's box: where Strata's review of this PR stands. */
export function PrReviewLine({ review, pr }: { review: RowReview; pr: PathPr }) {
  if (pr.state !== "open" && !review.summary?.round?.prs.some((p) => p.pr === pr.number)) {
    return null;
  }
  const state = prReviewState(review.summary, pr.number, pr.headOid);
  const look = LOOK[state.kind];
  const quiet = state.kind === "none" || state.kind === "skipped";
  return (
    <li
      className="flex min-h-[19px] min-w-0 items-center gap-2.5 whitespace-nowrap"
      title={`Strata review: ${state.label}. ${state.detail}`}
    >
      <span className="flex w-4 shrink-0 justify-center" style={{ color: look.color }}>
        {look.icon ? <Icon name={look.icon} /> : <Spinner />}
      </span>
      <span className={`truncate ${quiet ? "text-faint" : ""}`}>
        {state.kind === "running" ? `${state.label}: ${state.detail}…` : state.label}
      </span>
    </li>
  );
}

/** The whole row's review in a few words, for the table. */
export function rowReviewLabel(review: RowReview, prs: PathPr[]): { text: string; color: string } {
  const summary = review.summary;
  if (summary?.run?.status === "running") return { text: "Reviewing", color: "var(--fg-2)" };
  const open = prs.filter((pr) => pr.state === "open");
  const states = open.map((pr) => prReviewState(summary, pr.number, pr.headOid));
  if (!summary?.round || states.every((s) => s.kind === "none" || s.kind === "skipped")) {
    return { text: "Not reviewed", color: "var(--fg-3)" };
  }
  if (states.some((s) => s.kind === "moved")) {
    return { text: "New commits", color: "var(--chg)" };
  }
  const seen = summary.round.prs.filter((p) => !p.skipped && open.some((pr) => pr.number === p.pr));
  const findings = seen.reduce((n, p) => n + p.open, 0);
  const fixNow = seen.reduce((n, p) => n + p.fixNow, 0);
  if (findings === 0) return { text: "No findings", color: "var(--add)" };
  const text = `${findings} finding${findings === 1 ? "" : "s"}`;
  return fixNow > 0
    ? { text: `${text}, ${fixNow} fix now`, color: "var(--del)" }
    : { text, color: "var(--fg-2)" };
}

/** The table's review cell: the state, and the button when a review would read something. */
export function TableReview({ review, prs }: { review: RowReview; prs: PathPr[] }) {
  const start = useStartReview(review.changeId);
  const label = rowReviewLabel(review, prs);
  const error = reviewError(review, start);
  const running = review.summary?.run?.status === "running";
  return (
    <span className="flex min-w-0 flex-col items-start gap-1">
      {!running && (
        <span className="flex min-w-0 items-center gap-1.5 text-[13px] text-muted">
          <span
            aria-hidden="true"
            className="inline-block size-[7px] shrink-0 rounded-full"
            style={{ background: label.color }}
          />
          <span className="truncate">{label.text}</span>
        </span>
      )}
      <ReviewButton review={review} prs={prs} start={start} small />
      {error && (
        <span role="alert" className="max-w-full truncate text-[12px] text-del" title={error}>
          {error}
        </span>
      )}
    </span>
  );
}
