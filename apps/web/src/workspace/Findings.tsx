import {
  type ChangeReport,
  FINDING_STATUS,
  FINDING_VERDICT,
  isLive,
  type MethodUsed,
  PR_REVIEW_VERDICT,
  placeLabel,
  prReviewVerdict,
  type ReviewComment,
  type ReviewFinding,
  type ReviewRound,
  type ReviewRunsResponse,
  reanchor,
  reviewActions,
  reviewHunks,
  reviewMarkdown,
  type SubmitReviewResponse,
  stackApproval,
} from "@strata/core/model";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useContext, useEffect, useState } from "react";
import { Link } from "wouter";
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
import { refreshReview, useComments } from "./Review";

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

type Group = "fix-now" | "call" | "follow-up" | "skip";

const GROUPS: Array<{ id: Group; name: string; hint: string }> = [
  { id: "fix-now", name: "Fix now", hint: "Ticked for you" },
  { id: "call", name: "Your call", hint: "A product question" },
  { id: "follow-up", name: "Follow-up", hint: "Can wait" },
  { id: "skip", name: "Skip", hint: "Not worth a comment" },
];

/** A product finding is the reviewer's call, whatever its verdict. */
export function groupOf(finding: Pick<ReviewFinding, "nature" | "verdict">): Group {
  return finding.nature === "product" ? "call" : finding.verdict;
}

/**
 * The review of the whole stack on its main page: run it, then every finding
 * in one list, grouped and coloured by what to do about it, then the send bar.
 * Which PR a finding is on is a detail; the reviewer decides only whether its
 * comment is posted, and then whether the review comments or approves.
 */
export function StackReview({
  changeId,
  report,
  approvals,
  onCite,
  onScope,
}: {
  changeId: string;
  report: ChangeReport;
  approvals?: ApprovalsView | undefined;
  onCite: (hunkId: string) => void;
  onScope: (pr: number | null) => void;
}) {
  const { data, error } = useReviewRuns(changeId);
  const round = data?.latest ?? null;
  const moved = round ? movedPrs(round, report, approvals) : [];
  const path = report.stack?.selectedPath ?? [];
  // Findings on a PR that is no longer on the path stay out.
  const findings = round?.findings.filter((f) => path.includes(f.pr)) ?? [];
  // Live findings first in each group; fixed and answered ones after them.
  const byGroup = GROUPS.map((group) => ({
    ...group,
    items: findings
      .filter((f) => groupOf(f) === group.id)
      .sort((a, b) => Number(isLive(b)) - Number(isLive(a))),
  })).filter((group) => group.items.length > 0);
  const running = data?.run?.status === "running";
  return (
    <section aria-labelledby="review-heading" className="grid gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <h2 id="review-heading" className="h2">
          Review
          <Info text={CHECKED} />
        </h2>
        {round && (
          <span className="text-[13px] text-muted">
            {plural(findings.filter(isLive).length, "open finding")} · round {round.number}{" "}
            {ago(round.checkedAt ?? round.createdAt)}
            {round.method && (
              <>
                {" · "}
                <Link
                  href="/review-process"
                  className="lnk"
                  title="The skills and rules this round was reviewed with"
                >
                  {methodLabel(round.method)}
                </Link>
              </>
            )}
          </span>
        )}
        <span className="flex-1" />
        {round && <CopyReview report={report} round={round} />}
        {data && <ReviewButton changeId={changeId} data={data} moved={moved.length > 0} />}
      </div>
      {error && <p className="text-[13px] text-faint">{error.message}</p>}
      {data && !round && !running && (
        <p className="text-[13px] text-muted">
          No review yet. A review reads the whole stack and lists what to comment on.
        </p>
      )}
      {moved.length > 0 && (
        <p className="text-[13px] text-muted">
          New commits since review on {moved.map((n) => `#${n}`).join(", ")}.
        </p>
      )}
      {round?.skipped
        .filter((s) => path.includes(s.pr))
        .map((s) => (
          <p key={s.pr} className="text-[13px] text-muted">
            Not reviewed: <span className="font-mono">#{s.pr}</span>. {s.reason}
          </p>
        ))}
      {round && findings.length === 0 && (
        <p className="text-[13px] text-muted">No findings. Nothing to comment on.</p>
      )}
      {round &&
        byGroup.map((group) => (
          <section
            key={group.id}
            className="finding-group"
            data-kind={group.id}
            aria-label={group.name}
          >
            <h3 className="gh">
              <span className="gname">{group.name}</span>
              <span className="font-normal text-muted">{group.items.length}</span>
              <span className="font-normal text-muted">· {group.hint}</span>
            </h3>
            <ol className="findings">
              {group.items.map((finding) => (
                <FindingCard
                  key={finding.id}
                  changeId={changeId}
                  report={report}
                  finding={finding}
                  later={round.number > 1}
                  readOnly={approvedByYou(approvals, finding.pr)}
                  onCite={onCite}
                  onPr={path.length > 1 ? onScope : undefined}
                />
              ))}
            </ol>
          </section>
        ))}
      {round && approvals && (
        <SendBar changeId={changeId} report={report} round={round} approvals={approvals} />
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

/**
 * Whether to suggest Comment or Approve: Comment while a ticked comment comes
 * from a Fix now finding that is still open, else Approve. Strata's rule, not
 * Claude's: it reads only the ticks.
 */
export function suggestVerdict(
  findings: ReviewFinding[],
  pending: Array<Pick<ReviewComment, "findingId">>,
): "comment" | "approve" {
  const ticked = new Set(pending.map((c) => c.findingId).filter(Boolean));
  const blocking = findings.some((f) => ticked.has(f.id) && f.verdict === "fix-now" && isLive(f));
  return blocking ? "comment" : "approve";
}

/**
 * The stack's send bar: the comments waiting to go, the suggested verdict, and
 * Comment and Approve for every PR on the path at once. Comment sends each PR
 * with waiting comments its own review. Approve approves each PR you can
 * approve, with its waiting comments, as Approve stack does.
 */
function SendBar({
  changeId,
  report,
  round,
  approvals,
}: {
  changeId: string;
  report: ChangeReport;
  round: ReviewRound;
  approvals: ApprovalsView;
}) {
  const queryClient = useQueryClient();
  const comments = useComments(changeId);
  const path = report.stack?.selectedPath ?? [];
  const pending = (comments.data ?? []).filter((c) => c.state === "pending" && path.includes(c.pr));
  const prsWithComments = [...new Set(pending.map((c) => c.pr))];
  const [sent, setSent] = useState<string | null>(null);
  const comment = useMutation({
    mutationFn: async () => {
      let last: SubmitReviewResponse | null = null;
      for (const n of prsWithComments) {
        const pr = approvals.data?.prs.find((p) => p.number === n);
        last = await api.submitReview(changeId, {
          pr: n,
          headOid: pr?.analysedHead ?? "",
          event: "COMMENT",
          body: "",
          commentIds: pending.filter((c) => c.pr === n).map((c) => c.id),
        });
      }
      return last;
    },
    onMutate: () => setSent(null),
    onSuccess: (last) => {
      if (last) approvals.update?.(last.approvals);
      setSent(`Comments sent to ${prsWithComments.map((n) => `#${n}`).join(", ")} on GitHub`);
    },
    onSettled: () => refreshReview(queryClient, changeId),
  });
  if (!approvals.data) {
    return approvals.error ? <p className="text-[13px] text-faint">{approvals.error}</p> : null;
  }
  const { approve, skip, blocked } = stackApproval(approvals.data.prs);
  const toApprove = approvals.data.prs.filter((pr) => approve.includes(pr.number));
  const suggested = suggestVerdict(round.findings, pending);
  const approving = approvals.sending.length > 0;
  const busy = approving || comment.isPending;
  const commentBlock =
    pending.length === 0
      ? "Tick a finding to add its comment first."
      : prsWithComments.some((n) => {
            const state = approvals.data?.prs.find((p) => p.number === n)?.state;
            return state ? !reviewActions(state).comment : false;
          })
        ? "A PR with comments has new commits. Run Strata again first."
        : null;
  const approveBlock =
    blocked.length > 0
      ? `${blocked.map((n) => `#${n}`).join(", ")} has new commits. Run Strata again first.`
      : toApprove.length === 0
        ? "No PR on this path needs your approval."
        : null;
  const failures = approvals.results.filter((r) => !r.ok);
  const refused = approvals.sendError?.from === "stack" ? approvals.sendError.message : null;
  const button = (kind: "comment" | "approve") => `btn${suggested === kind ? " primary" : ""}`;
  return (
    <section aria-label="Send the review" className="send-bar">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="font-medium">
          {pending.length === 0
            ? "No comments to post"
            : `${plural(pending.length, "comment")} to post`}
        </span>
        {prsWithComments.length > 0 && (
          <span className="text-[13px] text-muted">
            on {prsWithComments.map((n) => `#${n}`).join(", ")}
          </span>
        )}
        <span className="flex-1" />
        <span className="text-[13px] text-muted">
          Suggested:{" "}
          <span className="font-medium text-text">
            {suggested === "comment" ? "Comment" : "Approve"}
          </span>
          .{" "}
          {suggested === "comment"
            ? "A Fix now finding is still open."
            : "Nothing you ticked blocks the stack."}
        </span>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          className={button("comment")}
          disabled={commentBlock !== null || busy}
          aria-busy={comment.isPending || undefined}
          title={
            commentBlock ??
            `Send the comments to ${prsWithComments.map((n) => `#${n}`).join(", ")} without approving`
          }
          onClick={() => comment.mutate()}
        >
          {comment.isPending ? <Spinner /> : <Icon name="comment" />}
          Comment
        </button>
        <button
          type="button"
          className={button("approve")}
          disabled={approveBlock !== null || busy}
          aria-busy={approving || undefined}
          title={
            approveBlock ??
            [
              `Approve ${toApprove.map((pr) => `#${pr.number}`).join(", ")} on GitHub, each with its comments`,
              ...skip.map((s) => `Skips #${s.number}: ${s.reason}`),
            ].join("\n")
          }
          onClick={() => approvals.approve(toApprove, "stack")}
        >
          {approving ? <Spinner /> : <Icon name="check" />}
          {pending.length > 0 ? "Approve with comments" : "Approve"}
        </button>
        {sent && !comment.isPending && <span className="text-[13px] text-muted">{sent}</span>}
        {comment.error && (
          <span role="alert" className="text-[13px] text-del">
            {comment.error.message}
          </span>
        )}
        {refused && (
          <span role="alert" className="text-[13px] text-del">
            {refused}
          </span>
        )}
        {failures.map(
          (r) =>
            !r.ok && (
              <span key={r.number} role="alert" className="text-[13px] text-del">
                {r.error}
              </span>
            ),
        )}
      </div>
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
  onPr,
}: {
  changeId: string;
  report: ChangeReport;
  finding: ReviewFinding;
  /** Its number in a PR's list; none in the stack's grouped list. */
  position?: number;
  /** A later round, where each finding's status says something. */
  later: boolean;
  /** You approved the PR, so its review is over. */
  readOnly: boolean;
  onCite: (hunkId: string) => void;
  /** Opens the finding's PR; shown only where the PR is not already the scope. */
  onPr?: ((pr: number) => void) | undefined;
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
    <li
      className="finding"
      data-live={isLive(finding)}
      data-ticked={ticked && !posted}
      aria-label={finding.title}
    >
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
            <h3 className="min-w-0 flex-1 font-medium">
              {position !== undefined && `${position}. `}
              {finding.title}
            </h3>
            {position !== undefined && (
              <span className={`pill ${finding.verdict}`}>{FINDING_VERDICT[finding.verdict]}</span>
            )}
            {position !== undefined && finding.nature === "product" && (
              <span className="pill call" title="A product decision, so it is yours to tick">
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
            {onPr && (
              <button
                type="button"
                className="font-mono text-[13px] text-faint hover:text-text"
                title={`Open #${finding.pr}`}
                onClick={() => onPr(finding.pr)}
              >
                #{finding.pr}
              </button>
            )}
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

/** Names the method skill and its commit, such as "al-pr-review 7e353fd". */
export function methodLabel(method: MethodUsed): string {
  const review = method.skills.review;
  const name = review.path.split("/").slice(-2, -1)[0] || review.path;
  const at =
    review.source === "built-in"
      ? "Strata's own method"
      : `${name}${review.commit ? ` ${review.commit.slice(0, 7)}` : ""}`;
  return method.editedRules.length > 0 ? `${at}, edited rules` : at;
}
