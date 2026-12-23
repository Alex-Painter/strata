import type { PathPr } from "@strata/core/model";
import type { CSSProperties, MouseEvent, ReactNode } from "react";
import { Link, useLocation } from "wouter";
import { Icon } from "../components/Icon";
import { ago } from "../lib/format";
import { prUrl } from "../lib/github";
import type { ReviewStatusKind } from "../lib/status";
import { PrLink, type Row, TONE } from "./ChangesPage";

/**
 * Trial layouts for the list pages: one row for each stack (a lone PR is a
 * stack of one), with one box for each PR, from the PR on the trunk at the
 * left to the tip at the right. Four designs, picked with the layout switch
 * or `?layout=`. They read the same rows as the table, so no new requests.
 */
export type RowLayout = "lanes" | "compact" | "cards" | "status";
export type HomeLayout = "table" | RowLayout;

export const LAYOUTS: { id: HomeLayout; label: string; title: string }[] = [
  { id: "table", label: "Table", title: "The table" },
  { id: "lanes", label: "1", title: "1: Lanes, boxes in columns by place in the stack" },
  { id: "compact", label: "2", title: "2: Compact, one line for each stack" },
  { id: "cards", label: "3", title: "3: Cards, full detail in each box" },
  { id: "status", label: "4", title: "4: Grouped by status, boxes tinted by state" },
];

export function isLayout(value: string | null): value is HomeLayout {
  return LAYOUTS.some((l) => l.id === value);
}

export function ChangeGrid({ rows, layout }: { rows: Row[]; layout: RowLayout }) {
  if (layout === "status") return <StatusGroups rows={rows} />;
  if (layout === "cards") {
    return (
      <div className="grid gap-3">
        {rows.map((row) => (
          <CardRow key={row.key} row={row} />
        ))}
      </div>
    );
  }
  const Line = layout === "lanes" ? LaneRow : CompactRow;
  return (
    <div className="list overflow-x-auto">
      {rows.map((row) => (
        <Line key={row.key} row={row} />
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

type Review = { mark: string; label: string; color: string };

function reviewOf(pr: PathPr): Review {
  if (pr.review === "changes-requested" || pr.latestReview === "changes-requested") {
    return { mark: "✕", label: "Changes requested", color: "var(--del)" };
  }
  if (pr.review === "approved" || pr.latestReview === "approved") {
    return { mark: "✓", label: "Approved", color: "var(--add)" };
  }
  return { mark: "○", label: "No review", color: "var(--fg-3)" };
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

/** A short hover text with every fact the box shows. */
function boxTitle(row: Row, pr: PathPr): string {
  const checks = checksOf(pr);
  return [
    `#${pr.number}${pr.title ? ` ${pr.title}` : ""}`,
    PR_KIND[prKind(pr)].label,
    reviewOf(pr).label,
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
  const open = (event: MouseEvent) => {
    if ((event.target as Element).closest("a, button")) return;
    if (row.href) navigate(row.href);
    else row.onOpen?.();
  };
  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: the title inside is the keyboard target.
    <article className={`cursor-pointer ${className}`} style={style} onClick={open}>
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

/* ---------- 1: Lanes ---------- */

/** Fixed width so the boxes line up in columns: the trunk PR of every stack in one column. */
const LANE_BOX = 208;

/**
 * A row for each stack: the title on the left, then one fixed-width box for
 * each PR, joined by arrows, so position 1, 2, 3 line up down the page.
 */
function LaneRow({ row }: { row: Row }) {
  return (
    <RowShell row={row} className="flex min-w-max items-stretch gap-4 px-3 py-2.5 hover:bg-hover">
      <div className="flex w-72 shrink-0 flex-col justify-center gap-1">
        <RowTitle row={row} className="truncate font-medium" />
        <div className="flex items-center gap-2 text-[12px] text-faint">
          <StatusLabel row={row} className="font-medium" />
          <span className="truncate">
            · <When row={row} />
          </span>
        </div>
        <div className="truncate text-[12px] text-faint">
          {authorsOf(row).join(", ")}
          {row.strata && <span> · {row.strata}</span>}
        </div>
      </div>
      <div className="flex items-stretch">
        {boxesOf(row).map((pr, i) => (
          <div key={pr.number} className="flex items-stretch">
            {i > 0 && <Joint />}
            <LaneBox row={row} pr={pr} />
          </div>
        ))}
      </div>
    </RowShell>
  );
}

function LaneBox({ row, pr }: { row: Row; pr: PathPr }) {
  const kind = PR_KIND[prKind(pr)];
  const review = reviewOf(pr);
  const checks = checksOf(pr);
  const mine = isMine(row, pr);
  const done = pr.state !== "open";
  return (
    <div
      title={boxTitle(row, pr)}
      className={`flex flex-col justify-between gap-1 rounded-md border bg-raised px-2.5 py-1.5 text-[12px] ${
        mine ? "border-accent-line" : "border-line"
      } ${pr.draft ? "border-dashed" : ""} ${done ? "opacity-60" : ""}`}
      style={{ width: LANE_BOX, boxShadow: `inset 0 2px 0 ${kind.color}` }}
    >
      <div className="flex items-center gap-1.5">
        <span className="font-mono text-muted">
          <PrLink repo={row.repo} number={pr.number} />
        </span>
        <span className={`min-w-0 flex-1 truncate ${done ? "line-through" : ""}`}>
          {pr.title ?? ""}
        </span>
      </div>
      <div className="flex items-center gap-2 text-[11px] text-muted">
        <span style={{ color: review.color }}>
          {review.mark} {review.label === "No review" ? "Review" : review.label.split(" ")[0]}
        </span>
        {checks && (
          <span className="flex items-center gap-1">
            <Dot color={checks.color} size={6} />
            CI
          </span>
        )}
        <span className="flex-1" />
        {mine && <span className="font-medium text-accent">{mineWords(row).short}</span>}
        {done && <span>{kind.label}</span>}
      </div>
    </div>
  );
}

/* ---------- 2: Compact ---------- */

/**
 * One 36 px line for each stack: status, title, then small boxes with the
 * PR number, a review mark and a CI dot, coloured along the top by state.
 */
function CompactRow({ row }: { row: Row }) {
  return (
    <RowShell row={row} className="flex min-w-max items-center gap-3 px-3 py-1.5 hover:bg-hover">
      <span className="flex w-5 shrink-0 justify-center" title={row.status?.detail}>
        {row.status && <Dot color={STATUS_COLOR[row.status.kind]} size={8} />}
      </span>
      <div className="w-80 min-w-0 shrink-0">
        <RowTitle row={row} className="truncate font-medium text-[13px]" />
        <div className="truncate text-[11px] text-faint">
          {row.status?.label} · {authorsOf(row).join(", ")} · <When row={row} />
        </div>
      </div>
      <div className="flex items-center gap-1">
        {boxesOf(row).map((pr) => (
          <CompactBox key={pr.number} row={row} pr={pr} />
        ))}
      </div>
      <span className="flex-1" />
      {row.strata && <span className="pill h-[18px] px-1.5 text-[11px]">{row.strata}</span>}
      <GitHubButton row={row} />
    </RowShell>
  );
}

function CompactBox({ row, pr }: { row: Row; pr: PathPr }) {
  const kind = PR_KIND[prKind(pr)];
  const review = reviewOf(pr);
  const checks = checksOf(pr);
  const mine = isMine(row, pr);
  const done = pr.state !== "open";
  return (
    <a
      href={prUrl(row.repo, pr.number)}
      target="_blank"
      rel="noreferrer"
      title={boxTitle(row, pr)}
      className={`inline-flex h-7 w-[76px] items-center gap-1 rounded border bg-raised px-1.5 font-mono text-[11px] hover:text-text ${
        mine ? "border-accent-line text-text" : "border-line text-muted"
      } ${pr.draft ? "border-dashed" : ""} ${done ? "line-through opacity-55" : ""}`}
      style={{ boxShadow: `inset 0 2px 0 ${kind.color}` }}
    >
      #{pr.number}
      <span className="flex-1" />
      <span style={{ color: review.color }}>{review.mark}</span>
      <Dot color={checks?.color ?? "var(--line-2)"} size={6} />
    </a>
  );
}

/* ---------- 3: Cards ---------- */

/**
 * A card for each stack: a header line, then the PRs as equal boxes across
 * the full width, each with its title, review, CI, author and age.
 */
function CardRow({ row }: { row: Row }) {
  const boxes = boxesOf(row);
  return (
    <RowShell
      row={row}
      className="rounded-lg border border-line bg-raised p-3 transition-colors hover:border-line-2"
    >
      <div className="mb-2.5 flex items-center gap-3">
        <RowTitle row={row} className="min-w-0 truncate font-medium" />
        <StatusLabel row={row} className="shrink-0 text-[12px]" />
        <span className="flex-1" />
        <span className="shrink-0 text-[12px] text-muted">
          <When row={row} />
        </span>
        {row.strata && <span className="pill h-[18px] px-1.5 text-[11px]">{row.strata}</span>}
        <GitHubButton row={row} />
      </div>
      <div className="flex items-stretch overflow-x-auto">
        {boxes.map((pr, i) => (
          <div key={pr.number} className="flex min-w-[200px] max-w-[440px] flex-1 items-stretch">
            {i > 0 && <Joint width={18} />}
            <CardBox row={row} pr={pr} position={i + 1} total={boxes.length} />
          </div>
        ))}
      </div>
    </RowShell>
  );
}

function CardBox({
  row,
  pr,
  position,
  total,
}: {
  row: Row;
  pr: PathPr;
  position: number;
  total: number;
}) {
  const kind = PR_KIND[prKind(pr)];
  const review = reviewOf(pr);
  const checks = checksOf(pr);
  const mine = isMine(row, pr);
  const done = pr.state !== "open";
  return (
    <div
      title={boxTitle(row, pr)}
      className={`flex min-w-0 flex-1 flex-col gap-1.5 rounded-md border p-2.5 text-[12px] ${
        mine ? "border-accent-line bg-accent-soft" : "border-line bg-surface"
      } ${pr.draft ? "border-dashed" : ""}`}
    >
      <div className="flex items-center gap-1.5 text-[11px] text-faint">
        <span className="font-mono text-muted">
          <PrLink repo={row.repo} number={pr.number} />
        </span>
        {total > 1 && (
          <span>
            {position}/{total}
          </span>
        )}
        <span className="flex-1" />
        {mine && <span className="font-medium text-accent">{mineWords(row).long}</span>}
        <span style={{ color: kind.color }}>{kind.label}</span>
      </div>
      <p className={`line-clamp-2 leading-snug ${done ? "text-faint line-through" : "text-text"}`}>
        {pr.title ?? `#${pr.number}`}
      </p>
      <div className="mt-auto flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-muted">
        <span style={{ color: review.color }}>
          {review.mark} {review.label}
        </span>
        {checks && (
          <span className="flex items-center gap-1">
            <Dot color={checks.color} size={6} />
            {checks.label}
          </span>
        )}
        <span className="flex-1" />
        <span className="text-faint">
          {pr.author}
          {pr.createdAt && ` · ${ago(pr.createdAt)}`}
        </span>
      </div>
    </div>
  );
}

/* ---------- 4: Status groups ---------- */

const GROUP_ORDER: ReviewStatusKind[] = [
  "needs-you",
  "changes-requested",
  "checks-failed",
  "needs-review",
  "reviewed",
  "ready",
  "draft",
  "merged",
  "closed",
];

/**
 * Rows grouped under their status, in the order you act on them. Each box is
 * tinted by its own PR's state, so the PR that holds a stack up stands out.
 */
function StatusGroups({ rows }: { rows: Row[] }) {
  const groups = GROUP_ORDER.map((kind) => ({
    kind,
    label: rows.find((row) => row.status?.kind === kind)?.status?.label ?? "",
    rows: rows.filter((row) => row.status?.kind === kind),
  })).filter((g) => g.rows.length > 0);
  const none = rows.filter((row) => !row.status);
  if (none.length > 0) groups.push({ kind: "needs-review", label: "No status", rows: none });
  return (
    <div className="grid gap-4">
      {groups.map((group) => (
        <div key={group.label} className="grid gap-1.5">
          <h3 className={`flex items-center gap-2 font-medium text-[12px] ${TONE[group.kind]}`}>
            <Dot color={STATUS_COLOR[group.kind]} size={8} />
            {group.label}
            <span className="text-faint">{group.rows.length}</span>
          </h3>
          <div className="list overflow-x-auto">
            {group.rows.map((row) => (
              <TintRow key={row.key} row={row} />
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

function TintRow({ row }: { row: Row }) {
  return (
    <RowShell row={row} className="flex min-w-max items-center gap-3 px-3 py-2 hover:bg-hover">
      <div className="w-64 min-w-0 shrink-0">
        <RowTitle row={row} className="truncate font-medium text-[13px]" />
        <div className="truncate text-[11px] text-faint">
          {authorsOf(row).join(", ")} · <When row={row} />
          {row.strata && ` · ${row.strata}`}
        </div>
      </div>
      <div className="flex items-center">
        {boxesOf(row).map((pr, i) => (
          <div key={pr.number} className="flex items-center">
            {i > 0 && <Joint width={10} />}
            <TintBox row={row} pr={pr} />
          </div>
        ))}
      </div>
      <span className="flex-1" />
      <GitHubButton row={row} />
    </RowShell>
  );
}

function TintBox({ row, pr }: { row: Row; pr: PathPr }) {
  const kind = PR_KIND[prKind(pr)];
  const review = reviewOf(pr);
  const checks = checksOf(pr);
  const mine = isMine(row, pr);
  return (
    <a
      href={prUrl(row.repo, pr.number)}
      target="_blank"
      rel="noreferrer"
      title={boxTitle(row, pr)}
      className={`flex h-[42px] w-[132px] flex-col justify-center rounded-md border px-2 text-[11px] hover:brightness-95 ${
        pr.draft ? "border-dashed" : ""
      }`}
      style={{
        background: `color-mix(in srgb, ${kind.color} 12%, var(--raised))`,
        borderColor: mine ? "var(--accent)" : `color-mix(in srgb, ${kind.color} 35%, var(--line))`,
      }}
    >
      <span className="flex items-center gap-1 font-mono text-text">
        #{pr.number}
        <span className="flex-1" />
        {mine && <span className="font-sans font-medium text-accent">{mineWords(row).short}</span>}
        <span style={{ color: review.color }}>{review.mark}</span>
        <Dot color={checks?.color ?? "var(--line-2)"} size={6} />
      </span>
      <span className="truncate" style={{ color: kind.color }}>
        {kind.label}
      </span>
    </a>
  );
}

/* ---------- Switch ---------- */

/** The table or one of the four row designs; a dev toggle while they're on trial. */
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
