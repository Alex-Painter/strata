import type { PathPr, PrReviewer } from "@strata/core/model";
import { personApproved, type ReviewStageKind, reviewStage } from "@strata/core/model";
import { type CSSProperties, type MouseEvent, type ReactNode, useEffect, useState } from "react";
import { Link, useLocation } from "wouter";
import { Icon, type IconName } from "../components/Icon";
import { Spinner } from "../components/Spinner";
import { ago } from "../lib/format";
import { prUrl } from "../lib/github";
import { usePrefetchOnIntent } from "../lib/prefetch";
import type { ReviewStatusKind } from "../lib/status";
import { PrLink, type Row, type RowMerge, TONE } from "./ChangesPage";
import { CommentPanel, LevelCounts, withPeopleCount } from "./OpenComments";
import { PrReviewLine, ReviewButton, reviewError, useStartReview } from "./RowReview";

/**
 * The list pages as stack rows: one row for each stack (a lone PR is a stack
 * of one), with one box for each PR, from the PR on the trunk at the left to
 * the tip at the right. The table is the other layout. Both read the same
 * rows, so no new requests.
 */
export type HomeLayout = "rows" | "table";

export const LAYOUTS: { id: HomeLayout; label: string; title: string }[] = [
  { id: "rows", label: "Rows", title: "One row for each stack, one box for each PR" },
  { id: "table", label: "Table", title: "A table with one line for each stack" },
];

export function isLayout(value: string | null): value is HomeLayout {
  return LAYOUTS.some((l) => l.id === value);
}

export function ChangeGrid({ rows }: { rows: Row[] }) {
  return (
    <div className="list overflow-x-auto">
      {rows.map((row) => (
        <LaneRow key={row.key} row={row} />
      ))}
    </div>
  );
}

/* ---------- Shared bits ---------- */

/** The colour for a status, as a CSS value. */
const STATUS_COLOR: Record<ReviewStatusKind, string> = {
  "needs-you": "var(--accent)",
  ready: "var(--add)",
  "changes-requested": "var(--del)",
  "checks-failed": "var(--del)",
  draft: "var(--fg-3)",
  merged: "var(--accent-2)",
  closed: "var(--fg-3)",
  reviewed: "var(--fg-2)",
  "needs-review": "var(--fg-2)",
};

type PrKind =
  | "merged"
  | "closed"
  | "draft"
  | "changes"
  | "failing"
  | "running"
  | "approved"
  | "waiting";

/** One PR's own state, from GitHub's state, reviews and checks. */
function prKind(pr: PathPr): PrKind {
  if (pr.state === "merged") return "merged";
  if (pr.state === "closed") return "closed";
  if (pr.draft) return "draft";
  if (pr.review === "changes-requested") return "changes";
  if (pr.checks === "failure") return "failing";
  if (pr.review === "approved" || pr.latestReview === "approved") {
    return pr.checks === "pending" ? "running" : "approved";
  }
  return "waiting";
}

const PR_KIND: Record<PrKind, { label: string; color: string }> = {
  merged: { label: "Merged", color: "var(--accent-2)" },
  closed: { label: "Closed", color: "var(--fg-3)" },
  draft: { label: "Draft", color: "var(--fg-3)" },
  changes: { label: "Changes requested", color: "var(--del)" },
  failing: { label: "Checks fail", color: "var(--del)" },
  running: { label: "Checks running", color: "var(--chg)" },
  approved: { label: "Approved", color: "var(--add)" },
  waiting: { label: "Needs review", color: "var(--fg-3)" },
};

/** The review as an icon; its label is the hover and what screen readers say. */
type Review = { icon: IconName; label: string; short: string; color: string } | null;

/**
 * What the reviews say, for the box. An approval counts only from a person:
 * a PR that only bots approved still waits for a person's review. Null for a
 * PR that is not open, and for one read before Strata kept its reviewers
 * that nobody approved.
 */
function reviewOf(pr: PathPr): Review {
  if (pr.state !== "open") return null;
  if (
    pr.review === "changes-requested" ||
    pr.latestReview === "changes-requested" ||
    pr.reviewers?.some((r) => r.state === "changes-requested")
  ) {
    return {
      icon: "x",
      label: "Changes requested",
      short: "Changes requested",
      color: "var(--del)",
    };
  }
  if (personApproved(pr)) {
    return { icon: "check", label: "Approved by a person", short: "Approved", color: "var(--add)" };
  }
  if (!pr.reviewers || pr.draft) return null;
  return {
    icon: "person-wait",
    label: "Waits for a person's review",
    short: "Waits for a person's review",
    color: "var(--chg)",
  };
}

type Checks = { label: string; color: string } | null;

function checksOf(pr: PathPr): Checks {
  if (pr.checks === "success") return { label: "CI passed", color: "var(--add)" };
  if (pr.checks === "failure") return { label: "CI failed", color: "var(--del)" };
  if (pr.checks === "pending") return { label: "CI running", color: "var(--chg)" };
  return null;
}

/** The row's PRs bottom first: the one on the trunk on the left, the tip on the right. */
function boxesOf(row: Row): PathPr[] {
  if (!row.path) return row.prs;
  return row.path.flatMap((n) => row.prs.find((pr) => pr.number === n) ?? []);
}

function authorsOf(row: Row): string[] {
  return [...new Set(row.prs.flatMap((pr) => pr.author ?? []))];
}

/** The short and long words for a marked PR. */
function mineWords(row: Row): { short: string; long: string } {
  return row.mineKind === "yours"
    ? { short: "Yours", long: "Yours" }
    : { short: "You", long: "Asks for you" };
}

function isMine(row: Row, pr: PathPr): boolean {
  return row.place?.numbers.includes(pr.number) ?? false;
}

/** Required checks that GitHub still waits for on an open PR of yours. */
function missingOf(row: Row, pr: PathPr): string[] {
  if (pr.state !== "open") return [];
  return row.merge?.prs.get(pr.number)?.merge?.missingChecks ?? [];
}

/** A short hover text with every fact the box shows. */
function boxTitle(row: Row, pr: PathPr): string {
  const missing = missingOf(row, pr);
  const checks = missing.length
    ? { label: `required ${missing.map((c) => `"${c}"`).join(", ")} not passed` }
    : checksOf(pr);
  return [
    `#${pr.number}${pr.title ? ` ${pr.title}` : ""}`,
    PR_KIND[prKind(pr)].label,
    reviewOf(pr)?.label,
    checks?.label,
    pr.author ? `by ${pr.author}` : null,
    pr.createdAt ? `opened ${ago(pr.createdAt)}` : null,
    isMine(row, pr) ? mineWords(row).long.toLowerCase() : null,
  ]
    .filter(Boolean)
    .join(" · ");
}

/** A row that opens its Change or stack; links and buttons inside keep their own clicks. */
function RowShell({
  row,
  className,
  style,
  children,
}: {
  row: Row;
  className: string;
  style?: CSSProperties;
  children: ReactNode;
}) {
  const [, navigate] = useLocation();
  const readAhead = usePrefetchOnIntent(row.href);
  const open = (event: MouseEvent) => {
    if ((event.target as Element).closest("a, button")) return;
    if (row.href) navigate(row.href);
    else row.onOpen?.();
  };
  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: the title inside is the keyboard target.
    <article className={`cursor-pointer ${className}`} style={style} onClick={open} {...readAhead}>
      {children}
    </article>
  );
}

/** The row's title, as the link or button that opens it. */
function RowTitle({ row, className }: { row: Row; className: string }) {
  return row.href ? (
    <Link href={row.href} className={`block text-text ${className}`}>
      {row.title}
    </Link>
  ) : (
    <button type="button" onClick={row.onOpen} className={`block text-left text-text ${className}`}>
      {row.title}
    </button>
  );
}

function GitHubButton({ row }: { row: Row }) {
  return (
    <a
      href={prUrl(row.repo, row.githubPr)}
      target="_blank"
      rel="noreferrer"
      aria-label={`Open #${row.githubPr} on GitHub`}
      title={`Open #${row.githubPr} on GitHub`}
      className="inline-flex size-7 shrink-0 items-center justify-center rounded-md text-faint hover:bg-active hover:text-text"
    >
      <Icon name="external" />
    </a>
  );
}

function StatusLabel({ row, className = "" }: { row: Row; className?: string }) {
  if (!row.status) return null;
  return (
    <span
      className={`flex min-w-0 items-center gap-1.5 ${TONE[row.status.kind]} ${className}`}
      title={row.status.detail}
    >
      <Dot color={STATUS_COLOR[row.status.kind]} />
      <span className="truncate">{row.status.label}</span>
    </span>
  );
}

function Dot({ color, size = 7 }: { color: string; size?: number }) {
  return (
    <span
      aria-hidden="true"
      className="inline-block shrink-0 rounded-full"
      style={{ width: size, height: size, background: color }}
    />
  );
}

/** When your review was asked for, else when the stack was opened. */
function When({ row }: { row: Row }) {
  if (row.requested) {
    return <span title={row.requested.detail}>asked {ago(row.requested.at)}</span>;
  }
  const opened = row.prs
    .map((pr) => pr.createdAt)
    .filter(Boolean)
    .sort()[0];
  return opened ? <span title={opened}>{ago(opened)}</span> : null;
}

/** A thin arrow between two boxes: the right PR sits on the left one. */
function Joint({ width = 14 }: { width?: number }) {
  return (
    <span aria-hidden="true" className="flex shrink-0 items-center text-faint" style={{ width }}>
      <span className="h-px flex-1 bg-line-2" />
      <span className="-ml-px text-[9px] leading-none">▶</span>
    </span>
  );
}

/* ---------- Rows ---------- */

/** Fixed width so the boxes line up in columns: the trunk PR of every stack in one column. */
const LANE_BOX = 336;

/**
 * A row for each stack: the title, its status and who across the top, then
 * one fixed-width box for each PR, joined by arrows, so position 1, 2, 3
 * line up down the page.
 */
function LaneRow({ row }: { row: Row }) {
  const start = useStartReview(row.review?.changeId);
  const error = row.review ? reviewError(row.review, start) : null;
  const boxes = boxesOf(row);
  const single = boxes.length === 1;
  return (
    <RowShell row={row} className="flex min-w-max flex-col gap-3 px-4 pt-3.5 pb-4 hover:bg-hover">
      <div className="flex min-w-0 items-center gap-3">
        <RowTitle row={row} className="max-w-[640px] truncate font-medium text-[15px]" />
        <StatusLabel row={row} className="shrink-0 font-medium text-[13px]" />
        <span className="min-w-0 truncate text-[13px] text-faint">
          <When row={row} />
          {row.strata && <span> · {row.strata}</span>}
          {authorsOf(row).length > 0 && <span> · {authorsOf(row).join(", ")}</span>}
        </span>
        <span className="flex-1" />
        {row.review && <ReviewButton review={row.review} prs={boxesOf(row)} start={start} />}
        {row.merge && <MergeStack merge={row.merge} />}
        <GitHubButton row={row} />
      </div>
      {/* One box: its open comments beside it. A stack: under its boxes. */}
      <div className={single ? "flex items-start gap-4" : "flex flex-col gap-3"}>
        <div className="flex items-stretch">
          {boxes.map((pr, i) => (
            <div key={pr.number} className="flex items-stretch">
              {i > 0 && <Joint width={18} />}
              <LaneBox row={row} pr={pr} />
            </div>
          ))}
        </div>
        {row.comments && (
          <CommentPanel
            comments={row.comments}
            showPr={!single}
            className="shrink-0"
            width={single ? 640 : Math.max(700, boxes.length * LANE_BOX + (boxes.length - 1) * 18)}
          />
        )}
      </div>
      {row.merge?.error && (
        <p role="alert" className="text-[13px] text-del">
          {row.merge.error}
        </p>
      )}
      {error && (
        <p role="alert" className="text-[13px] text-del">
          {error}
        </p>
      )}
    </RowShell>
  );
}

function LaneBox({ row, pr }: { row: Row; pr: PathPr }) {
  const kind = PR_KIND[prKind(pr)];
  const review = reviewOf(pr);
  const checks = checksOf(pr);
  const mine = isMine(row, pr);
  const done = pr.state !== "open";
  const missing = missingOf(row, pr);
  // On Your PRs: where your PR is in review, and whose move is next.
  const yours = row.merge?.prs.get(pr.number);
  const stage = yours && !done ? reviewStage(yours) : null;
  // "Yours" only where it tells you something: in a stack with other authors.
  const marked = mine && !done && (row.mineKind !== "yours" || authorsOf(row).length > 1);
  const author = pr.author && !(row.mineKind === "yours" && mine) ? pr.author : null;
  // Once read, this PR's open comments from people, by level.
  const open =
    row.comments && !row.comments.error && !row.comments.loading.includes(pr.number)
      ? row.comments.list.filter((c) => c.pr === pr.number)
      : null;
  const hasOpen = open && open.length > 0 ? open : null;
  return (
    <div
      title={boxTitle(row, pr)}
      className={`flex flex-col gap-[11px] rounded-lg border bg-raised px-[15px] pt-[13px] pb-[13px] text-[12.5px] ${
        mine ? "border-accent-line" : "border-line"
      } ${pr.draft ? "border-dashed" : ""} ${done ? "opacity-60" : ""}`}
      style={{
        width: LANE_BOX,
        boxShadow: `inset 3px 0 0 ${missing.length ? "var(--chg)" : kind.color}`,
      }}
    >
      <div className="flex items-start gap-2">
        <span className="pt-px font-mono text-muted">
          <PrLink repo={row.repo} number={pr.number} />
        </span>
        <span
          className={`line-clamp-2 min-w-0 flex-1 font-medium text-[13.5px] leading-snug ${
            done ? "line-through" : ""
          }`}
        >
          {pr.title ?? ""}
        </span>
        <a
          href={prUrl(row.repo, pr.number)}
          target="_blank"
          rel="noreferrer"
          aria-label={`Open #${pr.number} on GitHub`}
          title={`Open #${pr.number} on GitHub`}
          className="-mt-0.5 -mr-1.5 inline-flex size-5 shrink-0 items-center justify-center rounded text-faint hover:bg-active hover:text-text"
        >
          <Icon name="external" />
        </a>
      </div>
      {/* What stands before a merge: one line each for review, CI and comments. */}
      <ul className="flex flex-col gap-[7px] text-muted empty:hidden">
        {done ? (
          <Check icon={<Dot color={kind.color} />}>{kind.label}</Check>
        ) : stage ? (
          <Check
            icon={
              <span
                role="img"
                aria-label={STAGE_ICON[stage.kind].name}
                className="flex"
                style={{ color: STAGE_ICON[stage.kind].color }}
              >
                <Icon name={STAGE_ICON[stage.kind].icon} />
              </span>
            }
          >
            <span className="truncate" title={stage.next}>
              {withPeopleCount(stage.label, open ? open.length : null)}
            </span>
            <Reviewers reviewers={pr.reviewers ?? []} />
          </Check>
        ) : review ? (
          <Check
            icon={
              <span
                role="img"
                aria-label={review.label}
                className="flex"
                style={{ color: review.color }}
              >
                <Icon name={review.icon} />
              </span>
            }
          >
            <span className="truncate">{review.short}</span>
            <Reviewers reviewers={pr.reviewers ?? []} />
          </Check>
        ) : pr.reviewers?.length ? (
          <Check icon={null}>
            <Reviewers reviewers={pr.reviewers} />
          </Check>
        ) : null}
        {/* A required check that has not passed outranks the checks that did. */}
        {checks && missing.length === 0 && (
          <Check icon={<Dot color={checks.color} />}>
            <span className="truncate">{checks.label}</span>
          </Check>
        )}
        {missing.map((name) => (
          <Check key={name} icon={<Dot color="var(--chg)" />}>
            <span
              className="truncate"
              title={`GitHub requires "${name}" to pass on the latest commit`}
            >
              Required “{name}” has not passed
            </span>
          </Check>
        ))}
        {hasOpen ? (
          <Check
            icon={
              <span className="flex text-chg">
                <Icon name="comment" />
              </span>
            }
          >
            <LevelCounts comments={hasOpen} />
          </Check>
        ) : (
          <Comments comments={pr.comments} />
        )}
        {row.review && <PrReviewLine review={row.review} pr={pr} />}
      </ul>
      <div className="flex min-h-[30px] min-w-0 items-center gap-2.5 border-line border-t pt-[11px] text-muted">
        <Size pr={pr} />
        {author && <span className="min-w-0 truncate">{author}</span>}
        <span className="flex-1" />
        {marked && (
          <span className="shrink-0 rounded bg-accent-soft px-1.5 py-0.5 font-medium text-[11.5px] text-accent">
            {mineWords(row).long}
          </span>
        )}
        {row.merge && stage && stage.rerequest.length > 0 && (
          <ReRequest merge={row.merge} pr={pr.number} logins={stage.rerequest} />
        )}
        {row.merge?.plan.single === pr.number && <MergeOne merge={row.merge} pr={pr.number} />}
      </div>
    </div>
  );
}

/** One line of the box's checklist: an icon in a fixed column, then the fact. */
function Check({ icon, children }: { icon: ReactNode; children: ReactNode }) {
  return (
    <li className="flex min-h-[19px] min-w-0 items-center gap-2.5 whitespace-nowrap">
      <span className="flex w-4 shrink-0 justify-center">{icon}</span>
      {children}
    </li>
  );
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/**
 * Comments and review threads. Open threads read as a step still to do;
 * nothing shows for a PR read before Strata counted comments.
 */
function Comments({ comments }: { comments: PathPr["comments"] }) {
  if (!comments) return null;
  const { total, threads, resolved } = comments;
  const label = `${plural(total, "comment")}; ${resolved} of ${plural(threads, "review thread")} resolved`;
  if (total === 0) {
    return (
      <Check icon={<Icon name="comment" />}>
        <span className="text-faint">No comments yet</span>
      </Check>
    );
  }
  if (threads > 0 && resolved >= threads) {
    return (
      <Check
        icon={
          <span className="flex text-add">
            <Icon name="check" />
          </span>
        }
      >
        <span className="truncate" title={label}>
          {plural(total, "comment")}, all resolved
        </span>
      </Check>
    );
  }
  if (threads > 0) {
    return (
      <Check
        icon={
          <span className="flex text-chg">
            <Icon name="comment" />
          </span>
        }
      >
        <span className="truncate" title={label}>
          <span className="text-text">
            {resolved} of {plural(threads, "thread")} resolved
          </span>{" "}
          · {plural(total, "comment")}
        </span>
      </Check>
    );
  }
  return (
    <Check icon={<Icon name="comment" />}>
      <span className="truncate" title={label}>
        {plural(total, "comment")}
      </span>
    </Check>
  );
}

/** "+42 −7": lines added and removed, tests left out. */
function Size({ pr }: { pr: PathPr }) {
  if (pr.additions === undefined || pr.deletions === undefined) return null;
  return (
    <span
      className="font-mono tabular-nums"
      title={`${pr.additions} lines added, ${pr.deletions} removed, not counting tests`}
    >
      <span className="text-add">+{lines(pr.additions)}</span>{" "}
      <span className="text-del">−{lines(pr.deletions)}</span>
    </span>
  );
}

/** A line count that fits the box: 1234 is "1.2k", 12345 is "12k". */
export function lines(n: number): string {
  if (n < 1000) return String(n);
  if (n < 10_000) return `${(Math.floor(n / 100) / 10).toString()}k`;
  return `${Math.floor(n / 1000)}k`;
}

const REVIEW_RING: Record<PrReviewer["state"], string> = {
  approved: "var(--add)",
  "changes-requested": "var(--del)",
  commented: "var(--line-2)",
  dismissed: "var(--line-2)",
};

const REVIEW_WORD: Record<PrReviewer["state"], string> = {
  approved: "approved",
  "changes-requested": "requested changes",
  commented: "commented",
  dismissed: "review dismissed",
};

/**
 * Each reviewer's avatar, stacked and a little offset. A bot's is square,
 * as on GitHub, and a ring gives what they said.
 */
function Reviewers({ reviewers, max = 3 }: { reviewers: PrReviewer[]; max?: number }) {
  if (reviewers.length === 0) return null;
  const shown = reviewers.slice(0, max);
  return (
    <span
      className="ml-0.5 flex shrink-0 items-center"
      title={reviewers
        .map((r) => `${r.login}${r.bot ? " (bot)" : ""} ${REVIEW_WORD[r.state]}`)
        .join("\n")}
    >
      {shown.map((r, i) => (
        <span
          key={r.login}
          data-bot={r.bot || undefined}
          className={`relative inline-flex size-[19px] shrink-0 items-center justify-center overflow-hidden font-medium text-[10px] text-muted uppercase ${
            r.bot ? "rounded-[3px]" : "rounded-full"
          }`}
          style={{
            marginLeft: i === 0 ? 0 : -6,
            // Solid, so the face below does not show through.
            background: "color-mix(in srgb, var(--fg-3) 28%, var(--raised))",
            zIndex: shown.length - i,
            boxShadow: `0 0 0 1.5px var(--raised), 0 0 0 2.5px ${REVIEW_RING[r.state]}`,
          }}
        >
          {r.avatarUrl ? (
            <img src={r.avatarUrl} alt="" className="size-full object-cover" loading="lazy" />
          ) : (
            r.login.slice(0, 1)
          )}
        </span>
      ))}
      {reviewers.length > max && <span className="ml-1 text-faint">+{reviewers.length - max}</span>}
    </span>
  );
}

/* ---------- Merge ---------- */

/**
 * Merge on GitHub, in two presses as on GitHub itself: the first asks
 * "Confirm merge", the second sends it. It goes back after a few seconds, on
 * Escape, or when focus leaves it.
 */
export function MergeButton({
  label,
  confirm,
  title,
  sending,
  disabled,
  onMerge,
  small = false,
}: {
  label: string;
  confirm: string;
  title: string;
  sending: boolean;
  disabled: boolean;
  onMerge: () => void;
  small?: boolean;
}) {
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    if (!armed) return;
    const timer = setTimeout(() => setArmed(false), 5000);
    return () => clearTimeout(timer);
  }, [armed]);
  return (
    <button
      type="button"
      className={`btn sm merge ${armed ? "armed" : ""} ${small ? "h-[26px] px-2 text-[12.5px]" : ""}`}
      title={armed ? "Press again to merge. This cannot be undone." : title}
      aria-busy={sending || undefined}
      disabled={disabled || sending}
      onBlur={() => setArmed(false)}
      onKeyDown={(event) => {
        if (event.key === "Escape") setArmed(false);
      }}
      onClick={() => {
        if (!armed) return setArmed(true);
        setArmed(false);
        onMerge();
      }}
    >
      {sending ? <Spinner /> : <Icon name="merge" />}
      {sending ? "Merging…" : armed ? confirm : label}
    </button>
  );
}

/** The icon for each review stage; its name is what screen readers say. */
const STAGE_ICON: Record<ReviewStageKind, { icon: IconName; color: string; name: string }> = {
  approved: { icon: "check", color: "var(--add)", name: "Approved by a person" },
  changes: { icon: "x", color: "var(--del)", name: "Changes requested" },
  comments: { icon: "comment", color: "var(--chg)", name: "Open review threads" },
  addressed: { icon: "comment", color: "var(--accent)", name: "Comments addressed" },
  "re-requested": { icon: "person-wait", color: "var(--chg)", name: "Waits for a person's review" },
  waiting: { icon: "person-wait", color: "var(--chg)", name: "Waits for a person's review" },
  "no-reviewer": { icon: "person-wait", color: "var(--fg-3)", name: "No reviewer asked" },
};

/**
 * Re-request a review from the people who reviewed it. One press sends it,
 * as on GitHub; it notifies them.
 */
function ReRequest({ merge, pr, logins }: { merge: RowMerge; pr: number; logins: string[] }) {
  const sending = merge.reRequesting === pr;
  return (
    <button
      type="button"
      className="btn sm h-[26px] shrink-0 px-2 text-[12.5px]"
      title={`Ask ${logins.join(", ")} to review #${pr} again. GitHub notifies them.`}
      disabled={merge.reRequesting !== null}
      aria-busy={sending || undefined}
      style={sending ? { cursor: "progress" } : undefined}
      onClick={() => merge.onReRequest(pr, logins)}
    >
      {sending ? <Spinner /> : null}
      {sending ? "Re-requesting…" : "Re-request review"}
    </button>
  );
}

/** The Merge button on the lowest open PR's box, when GitHub can merge it now. */
function MergeOne({ merge, pr }: { merge: RowMerge; pr: number }) {
  const mine = merge.prs.get(pr);
  if (!mine) return null;
  return (
    <MergeButton
      small
      label="Merge"
      confirm="Confirm"
      title={`Merge #${pr} on GitHub`}
      sending={merge.sending.length === 1 && merge.sending[0] === pr}
      disabled={merge.busy}
      onMerge={() => merge.onMerge([mine])}
    />
  );
}

/** The table's Merge cell: the whole stack when it can merge, else its lowest PR. */
export function TableMerge({ merge }: { merge: RowMerge }) {
  return (
    <span className="flex min-w-0 flex-col items-start gap-0.5">
      {merge.plan.stack ? (
        <MergeStack merge={merge} />
      ) : merge.plan.single !== null ? (
        <MergeOne merge={merge} pr={merge.plan.single} />
      ) : null}
      {merge.error && (
        <span role="alert" className="max-w-full truncate text-[12px] text-del" title={merge.error}>
          {merge.error}
        </span>
      )}
    </span>
  );
}

/** Merge stack: every open PR on the path, bottom first, when all of them can merge. */
function MergeStack({ merge }: { merge: RowMerge }) {
  const { stack } = merge.plan;
  if (!stack) return null;
  const prs = stack.flatMap((n) => merge.prs.get(n) ?? []);
  const list = stack.map((n) => `#${n}`).join(", ");
  return (
    <MergeButton
      label={`Merge stack (${stack.length})`}
      confirm={`Confirm merge of ${stack.length} PRs`}
      title={`Merge ${list} on GitHub, from the bottom up`}
      sending={merge.sending.length > 1}
      disabled={merge.busy}
      onMerge={() => merge.onMerge(prs)}
    />
  );
}

/* ---------- Switch ---------- */

/** Rows or the table, for the list on this page. */
export function LayoutSwitch({
  layout,
  onChange,
}: {
  layout: HomeLayout;
  onChange: (layout: HomeLayout) => void;
}) {
  return (
    <fieldset
      aria-label="Layout"
      className="inline-flex h-8 items-center rounded-md border border-line p-0.5"
    >
      {LAYOUTS.map((l) => (
        <button
          key={l.id}
          type="button"
          aria-pressed={layout === l.id}
          title={l.title}
          onClick={() => onChange(l.id)}
          className={`h-full cursor-pointer rounded px-2.5 text-[12px] ${
            layout === l.id ? "bg-active font-medium text-text" : "text-muted hover:text-text"
          }`}
        >
          {l.label}
        </button>
      ))}
    </fieldset>
  );
}
