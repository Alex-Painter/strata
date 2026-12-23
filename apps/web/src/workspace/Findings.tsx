import {
  type ChangeReport,
  FINDING_STATUS,
  FINDING_VERDICT,
  isLive,
  PR_REVIEW_VERDICT,
  placeLabel,
  prReviewVerdict,
  type ReviewFinding,
  type ReviewRound,
  type ReviewRunsResponse,
  reanchor,
  reviewHunks,
  reviewMarkdown,
} from "@strata/core/model";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useContext, useEffect, useState } from "react";
import { EvidenceContext } from "../components/Claims";
import { HunkCard } from "../components/Diff";
import { Icon } from "../components/Icon";
import { Info } from "../components/Info";
import { Spinner } from "../components/Spinner";
import { api } from "../lib/api";
import { ago } from "../lib/format";
import { Markdown } from "../lib/markdown";
import type { ApprovalsView } from "./Approve";
import { plural } from "./model";
import { refreshReview } from "./Review";

const CHECKED =
  "Checked by reading the code. No tests were run. Tick a finding to add its comment to the PR's review. Nothing goes to GitHub until you send the review.";

/** The Change's last review and the run going now, followed while it runs. */
function useReviewRuns(changeId: string) {
  const queryClient = useQueryClient();
  const runs = useQuery({
    queryKey: ["review-runs", changeId],
    queryFn: () => api.reviewRuns(changeId),
    refetchInterval: (query) => (query.state.data?.run?.status === "running" ? 1000 : false),
  });
  // A finished run ticks findings, so the pending comments are different too.
  const latest = runs.data?.latest;
  const finished = latest ? `${latest.id} ${latest.checkedAt}` : null;
  useEffect(() => {
    if (finished) void queryClient.invalidateQueries({ queryKey: ["comments", changeId] });
  }, [finished, queryClient, changeId]);
  return runs;
}

/** The PRs whose head is not the one the review read. */
function movedPrs(round: ReviewRound, report: ChangeReport, approvals?: ApprovalsView): number[] {
  return (report.stack?.selectedPath ?? []).filter((n) => {
    const reviewed = round.heads[n];
    if (!reviewed) return false;
    const live = approvals?.data?.prs.find((p) => p.number === n);
    const node = report.stack?.nodes.find((x) => x.pr.number === n);
    return (live?.liveHead ?? node?.pr.headOid) !== reviewed;
  });
}

const approvedByYou = (approvals: ApprovalsView | undefined, pr: number) => {
  const kind = approvals?.data?.prs.find((p) => p.number === pr)?.state.kind;
  return kind === "approved" || kind === "approved-earlier";
};

/** Starts a review and says how it goes. Costs money, so it only starts on a click. */
function ReviewButton({
  changeId,
  data,
  moved,
}: {
  changeId: string;
  data: ReviewRunsResponse;
  moved: boolean;
}) {
  const queryClient = useQueryClient();
  const start = useMutation({
    mutationFn: () => api.startReview(changeId),
    onSuccess: (next) => queryClient.setQueryData(["review-runs", changeId], next),
  });
  const running = data.run?.status === "running";
  const label = !data.latest ? "Run review" : moved ? "Review new commits" : "Review again";
  const error = start.error?.message ?? (data.run?.status === "failed" ? data.run.error : null);
  return (
    <>
      {running ? (
        <p className="flex items-center gap-2 text-[13px] text-muted" role="status">
          <Spinner />
          {data.run?.progress ?? "Starting the review"}…
        </p>
      ) : (
        <button
          type="button"
          className="btn sm"
          disabled={start.isPending}
          aria-busy={start.isPending || undefined}
          title={
            data.latest
              ? "Reads the new commits and replies. Costs nothing when there are none."
              : "Reads the whole Change and lists what it finds. Costs about $1 for three PRs."
          }
          onClick={() => start.mutate()}
        >
          {start.isPending ? <Spinner /> : <Icon name="review" />}
          {label}
        </button>
      )}
      {error && !running && (
        <p role="alert" className="basis-full text-[13px] text-del">
          {start.error ? error : `The last review failed: ${error}`}
        </p>
      )}
    </>
  );
}

/** The review of the whole Change: run it, then each PR's verdict. */
export function RunReview({
  changeId,
  report,
  approvals,
  onScope,
}: {
  changeId: string;
  report: ChangeReport;
  approvals?: ApprovalsView | undefined;
  onScope: (pr: number) => void;
}) {
  const { data, error } = useReviewRuns(changeId);
  const round = data?.latest ?? null;
  const moved = round ? movedPrs(round, report, approvals) : [];
  // The tip is at the top, as in the PR list.
  const path = [...(report.stack?.selectedPath ?? [])].reverse();
  return (
    <section aria-labelledby="review-heading" className="grid gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <h2 id="review-heading" className="h2">
          Review
          <Info text={CHECKED} />
        </h2>
        {round && (
          <span className="text-[13px] text-muted">
            {plural(round.findings.filter(isLive).length, "open finding")} · round {round.number}{" "}
            {ago(round.checkedAt ?? round.createdAt)}
          </span>
        )}
        <span className="flex-1" />
        {round && <CopyReview report={report} round={round} />}
        {data && <ReviewButton changeId={changeId} data={data} moved={moved.length > 0} />}
      </div>
      {error && <p className="text-[13px] text-faint">{error.message}</p>}
      {moved.length > 0 && (
        <p className="text-[13px] text-muted">
          New commits since review on {moved.map((n) => `#${n}`).join(", ")}.
        </p>
      )}
      {round && (
        <ul className="list">
          {path.map((n) => {
            const pr = report.stack?.nodes.find((x) => x.pr.number === n)?.pr;
            const skipped = round.skipped.find((s) => s.pr === n);
            const open = round.findings.filter((f) => f.pr === n && isLive(f));
            const fixNow = open.filter((f) => f.verdict === "fix-now").length;
            return (
              <li key={n}>
                <button type="button" className="lrow w-full" onClick={() => onScope(n)}>
                  <span className="font-mono text-faint">#{n}</span>
                  <span className="min-w-0 flex-1 truncate">{pr?.title}</span>
                  <span className="text-[13px] text-muted">
                    {skipped
                      ? `Not reviewed. ${skipped.reason}`
                      : PR_REVIEW_VERDICT[prReviewVerdict(round.findings, n, pr?.checks ?? null)]}
                  </span>
                  {fixNow > 0 && <span className="pill fix-now">{fixNow} Fix now</span>}
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {round?.changed && (
        <div className="grid gap-1">
          <h3 className="text-[13px] font-medium">What changed since the last review</h3>
          <Markdown text={round.changed} />
        </div>
      )}
      {round?.notes.map((note) => (
        <p key={note} className="text-[13px] text-muted">
          {note}
        </p>
      ))}
      {round && round.leftOut.length > 0 && (
        <details className="text-[13px]">
          <summary className="cursor-pointer text-muted hover:text-text">
            {plural(round.leftOut.length, "finding")} left out by the checks
          </summary>
          <ul className="mt-1 grid gap-1 text-muted">
            {round.leftOut.map((item) => (
              <li key={`${item.title} ${item.reason}`}>
                {item.title}: {item.reason}
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}

function CopyReview({ report, round }: { report: ChangeReport; round: ReviewRound }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className="btn ghost sm"
      onClick={async () => {
        await navigator.clipboard.writeText(reviewMarkdown(report, round));
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      }}
    >
      <Icon name={copied ? "check" : "copy"} />
      {copied ? "Copied" : "Copy as Markdown"}
    </button>
  );
}

/** One PR's findings, under its review box: tick the ones to send. */
export function FindingList({
  changeId,
  report,
  pr: number,
  approvals,
  onCite,
  onScope,
}: {
  changeId: string;
  report: ChangeReport;
  pr: number;
  approvals?: ApprovalsView | undefined;
  onCite: (hunkId: string) => void;
  onScope: (pr: number | null) => void;
}) {
  const { data } = useReviewRuns(changeId);
  if (!data) return null;
  const round = data.latest;
  const skipped = round?.skipped.find((s) => s.pr === number);
  const findings = round?.findings.filter((f) => f.pr === number) ?? [];
  const checks = report.stack?.nodes.find((n) => n.pr.number === number)?.pr.checks ?? null;
  const moved = round ? movedPrs(round, report, approvals) : [];
  const several = (report.stack?.selectedPath.length ?? 0) > 1;
  return (
    <section aria-labelledby="findings-heading" className="grid gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <h2 id="findings-heading" className="h2">
          Findings
          <Info text={CHECKED} />
        </h2>
        {round && !skipped && (
          <span className="text-[13px] text-muted">
            {PR_REVIEW_VERDICT[prReviewVerdict(round.findings, number, checks)]}
          </span>
        )}
        <span className="flex-1" />
        {several && round && (
          <button type="button" className="btn ghost sm" onClick={() => onScope(null)}>
            Whole review
          </button>
        )}
        <ReviewButton changeId={changeId} data={data} moved={moved.length > 0} />
      </div>
      {moved.includes(number) && (
        <p className="text-[13px] text-muted">New commits since review.</p>
      )}
      {!round && data.run?.status !== "running" && (
        <p className="text-[13px] text-muted">No review yet.</p>
      )}
      {skipped && (
        <p className="text-[13px] text-muted">Not reviewed in this round. {skipped.reason}</p>
      )}
      {round && !skipped && findings.length === 0 && (
        <p className="text-[13px] text-muted">No findings on this PR.</p>
      )}
      {round && findings.length > 0 && (
        <ol className="findings">
          {findings.map((finding, index) => (
            <FindingCard
              key={finding.id}
              changeId={changeId}
              report={report}
              finding={finding}
              position={index + 1}
              later={round.number > 1}
              readOnly={approvedByYou(approvals, number)}
              onCite={onCite}
            />
          ))}
        </ol>
      )}
    </section>
  );
}

function FindingCard({
  changeId,
  report,
  finding,
  position,
  later,
  readOnly,
  onCite,
}: {
  changeId: string;
  report: ChangeReport;
  finding: ReviewFinding;
  position: number;
  /** A later round, where each finding's status says something. */
  later: boolean;
  /** You approved the PR, so its review is over. */
  readOnly: boolean;
  onCite: (hunkId: string) => void;
}) {
  const queryClient = useQueryClient();
  const evidence = useContext(EvidenceContext);
  const [open, setOpen] = useState(false);
  const tick = useMutation({
    mutationFn: (ticked: boolean) => api.tickFinding(finding.id, ticked),
    onSuccess: (next) => {
      queryClient.setQueryData<ReviewRunsResponse>(["review-runs", changeId], (now) =>
        now?.latest
          ? {
              ...now,
              latest: {
                ...now.latest,
                findings: now.latest.findings.map((f) => (f.id === next.id ? next : f)),
              },
            }
          : now,
      );
      refreshReview(queryClient, changeId);
    },
  });
  const posted = finding.commentState === "posted";
  const ticked = tick.isPending ? tick.variables : finding.commentState !== null;
  const place = placeLabel(finding);
  // The Change can have a newer report than the review.
  const anchor = reanchor(report, finding.anchor);
  const hunk = anchor && reviewHunks(report).find((h) => h.id === anchor.hunkId);
  return (
    <li className="finding" data-live={isLive(finding)} aria-label={finding.title}>
      <div className="flex items-start gap-2">
        <input
          type="checkbox"
          className="mt-1"
          aria-label={`Add the comment for: ${finding.title}`}
          title={
            posted
              ? "Already on GitHub"
              : readOnly
                ? "You approved this PR"
                : "Add this comment to the review"
          }
          checked={ticked}
          disabled={posted || readOnly || tick.isPending}
          onChange={(event) => tick.mutate(event.target.checked)}
        />
        <div className="grid min-w-0 flex-1 gap-1.5">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <h3 className="font-medium">
              {position}. {finding.title}
            </h3>
            <span className={`pill ${finding.verdict}`}>{FINDING_VERDICT[finding.verdict]}</span>
            {finding.nature === "product" && (
              <span className="pill" title="A product decision, so it is yours to tick">
                Product
              </span>
            )}
            {later && <span className="pill">{FINDING_STATUS[finding.status]}</span>}
            {posted &&
              (finding.commentUrl ? (
                <a
                  href={finding.commentUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="lnk text-[13px]"
                >
                  Posted
                </a>
              ) : (
                <span className="text-[13px] text-muted">Posted</span>
              ))}
          </div>
          {hunk ? (
            <button
              type="button"
              className="chip justify-self-start"
              aria-expanded={open}
              title={open ? "Hide the code" : "Show the code"}
              onClick={() => setOpen(!open)}
            >
              {place}
            </button>
          ) : (
            <span className="text-[13px] text-muted">
              <span className="font-mono">{place}</span> is no longer in this Change.
            </span>
          )}
          {open && hunk && (
            <HunkCard
              hunk={hunk}
              showPath
              chips={evidence?.chips.get(hunk.id) ?? []}
              onSelect={() => onCite(hunk.id)}
              onPr={evidence?.onPr}
            />
          )}
          {finding.statusNote && <p className="text-[13px] text-muted">{finding.statusNote}</p>}
          <Markdown text={finding.comment} />
          <details className="text-[13px]">
            <summary className="cursor-pointer text-muted hover:text-text">Details</summary>
            <dl className="finding-why">
              <dt>Explanation</dt>
              <dd>
                <Markdown text={finding.explanation} />
              </dd>
              <dt>Example of the issue</dt>
              <dd>
                <Markdown text={finding.example} />
              </dd>
              <dt>Proposed solution</dt>
              <dd>
                <Markdown text={finding.solution} />
              </dd>
              <dt>Impact if we don't do now</dt>
              <dd>
                <Markdown text={finding.impact} />
              </dd>
            </dl>
          </details>
          {tick.error && (
            <p role="alert" className="text-[13px] text-del">
              {tick.error.message}
            </p>
          )}
        </div>
      </div>
    </li>
  );
}
