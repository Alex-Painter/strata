import type { PathPr } from "@strata/core/model";
import type { CSSProperties, MouseEvent, ReactNode } from "react";
import { Link, useLocation } from "wouter";
import { Icon } from "../components/Icon";
import { ago } from "../lib/format";
import { prUrl } from "../lib/github";
import type { ReviewStatusKind } from "../lib/status";
import { PrLink, type Row, StackGlyph, TONE } from "./ChangesPage";

/**
 * Trial layouts for the home page: each section's rows as a grid of tiles,
 * one tile for each PR or stack. Four designs, picked with the layout switch
 * or `?layout=`. They read the same rows as the table, so no new requests.
 */
export type GridLayout = "cards" | "dense" | "board" | "strata";
export type HomeLayout = "table" | GridLayout;

export const LAYOUTS: { id: HomeLayout; label: string; title: string }[] = [
  { id: "table", label: "Table", title: "The current table" },
  { id: "cards", label: "A", title: "A: Cards, one summary for each stack" },
  { id: "dense", label: "B", title: "B: Dense tiles with a bar for each stack" },
  { id: "board", label: "C", title: "C: Grouped by status" },
  { id: "strata", label: "D", title: "D: Stacks drawn as layers" },
];

export function isLayout(value: string | null): value is HomeLayout {
  return LAYOUTS.some((l) => l.id === value);
}

export function ChangeGrid({ rows, layout }: { rows: Row[]; layout: GridLayout }) {
  if (layout === "board") return <Board rows={rows} />;
  const Tile = { cards: CardTile, dense: DenseTile, strata: StrataTile }[layout];
  const min = { cards: 300, dense: 210, strata: 380 }[layout];
  return (
    <div
      className={`grid ${layout === "dense" ? "gap-2" : "gap-3"}`}
      style={{ gridTemplateColumns: `repeat(auto-fill, minmax(${min}px, 1fr))` }}
    >
      {rows.map((row) => (
        <Tile key={row.key} row={row} />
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

/** One PR's own state, for the bars and bands. */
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
  draft: { label: "Draft", color: "var(--line-2)" },
  changes: { label: "Changes requested", color: "var(--del)" },
  failing: { label: "Checks fail", color: "var(--del)" },
  running: { label: "Checks running", color: "var(--chg)" },
  approved: { label: "Approved", color: "var(--add)" },
  waiting: { label: "Needs review", color: "var(--fg-3)" },
};

/** The PRs tip first, as the stack is drawn: tip at the top, base at the bottom. */
function tipFirst(row: Row): PathPr[] {
  return [...row.prs].reverse();
}

function authorsOf(row: Row): string[] {
  return [...new Set(row.prs.flatMap((pr) => pr.author ?? []))];
}

function openedOf(row: Row): string | undefined {
  return row.prs
    .map((pr) => pr.createdAt)
    .filter(Boolean)
    .sort()[0];
}

function isMine(row: Row, pr: PathPr): boolean {
  return row.place?.numbers.includes(pr.number) ?? false;
}

/** A tile that opens its Change or stack; links and buttons inside keep their own clicks. */
function TileShell({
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

/** The tile's title, as the link or button that opens it. */
function TileTitle({ row, className }: { row: Row; className: string }) {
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

/** "acme/app#12 → #15", each number to GitHub. */
function PrRange({ row }: { row: Row }) {
  return (
    <span className="font-mono">
      {row.repo}
      <PrLink repo={row.repo} number={row.rootPr} />
      {row.tipPr !== null && row.tipPr !== row.rootPr && (
        <>
          {" → "}
          <PrLink repo={row.repo} number={row.tipPr} />
        </>
      )}
    </span>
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

/** Initials in a circle, one for each author; GitHub avatars would need a request each. */
function Authors({ names, max = 3 }: { names: string[]; max?: number }) {
  if (names.length === 0) return null;
  return (
    <span className="flex items-center" title={names.join(", ")}>
      {names.slice(0, max).map((name, i) => (
        <span
          key={name}
          className="inline-flex size-5 items-center justify-center rounded-full border border-surface bg-active font-medium text-[10px] text-muted uppercase"
          style={{ marginLeft: i === 0 ? 0 : -6 }}
        >
          {name.slice(0, 2)}
        </span>
      ))}
      {names.length > max && (
        <span className="ml-1 text-[12px] text-faint">+{names.length - max}</span>
      )}
    </span>
  );
}

function StatusDot({ kind, size = 8 }: { kind: ReviewStatusKind; size?: number }) {
  return (
    <span
      aria-hidden="true"
      className="inline-block shrink-0 rounded-full"
      style={{ width: size, height: size, background: STATUS_COLOR[kind] }}
    />
  );
}

/* ---------- A: Cards ---------- */

/**
 * A Linear-style card: title first, then where it is, then one footer line
 * with who, when, status and Strata's run. No per-PR detail.
 */
function CardTile({ row }: { row: Row }) {
  const opened = openedOf(row);
  return (
    <TileShell
      row={row}
      className="flex min-h-[132px] flex-col gap-2 rounded-lg border border-line bg-raised p-3.5 transition-colors hover:border-line-2 hover:bg-hover"
    >
      <div className="flex items-start gap-2.5">
        {row.place && row.place.total > 1 && (
          <span className="mt-0.5" title={row.place.detail}>
            <StackGlyph positions={row.place.positions} total={row.place.total} />
          </span>
        )}
        <div className="min-w-0 flex-1">
          <TileTitle row={row} className="line-clamp-2 font-medium leading-snug" />
          <p className="mt-1 truncate text-[12px] text-faint">
            <PrRange row={row} />
          </p>
        </div>
        <GitHubButton row={row} />
      </div>
      {row.note && <p className="truncate text-[12px] text-muted">{row.note}</p>}
      <div className="mt-auto flex items-center gap-2 pt-1 text-[12px] text-muted">
        <Authors names={authorsOf(row)} />
        <span className="truncate" title={opened}>
          {opened ? ago(opened) : ""}
          {row.requested && (
            <span title={row.requested.detail}> · asked {ago(row.requested.at)}</span>
          )}
        </span>
        <span className="flex-1" />
        {row.place && row.place.total > 1 && (
          <span className="font-mono text-faint" title={row.place.detail}>
            {row.place.label}
          </span>
        )}
      </div>
      <div className="flex items-center gap-2 border-line border-t pt-2 text-[12px]">
        {row.status && (
          <span
            className={`flex min-w-0 items-center gap-1.5 ${TONE[row.status.kind]}`}
            title={row.status.detail}
          >
            <StatusDot kind={row.status.kind} />
            <span className="truncate">{row.status.label}</span>
          </span>
        )}
        <span className="flex-1" />
        {row.strata && <span className="pill h-[18px] px-1.5 text-[11px]">{row.strata}</span>}
      </div>
    </TileShell>
  );
}

/* ---------- B: Dense ---------- */

/**
 * Small tiles, many to a row: status on top, a two-line title, and a bar
 * with one segment for each PR, base on the left, tip on the right.
 */
function DenseTile({ row }: { row: Row }) {
  const opened = openedOf(row);
  const tone = row.status ? STATUS_COLOR[row.status.kind] : "var(--line)";
  return (
    <TileShell
      row={row}
      className="flex flex-col gap-1.5 rounded-md border border-line bg-raised px-2.5 pt-2 pb-2.5 hover:bg-hover"
      style={{ borderLeft: `3px solid ${tone}` }}
    >
      <div className="flex items-center gap-1.5 text-[11px]">
        {row.status && (
          <span
            className={`truncate font-medium ${TONE[row.status.kind]}`}
            title={row.status.detail}
          >
            {row.status.label}
          </span>
        )}
        <span className="flex-1" />
        <span className="shrink-0 font-mono text-faint">
          <PrLink repo={row.repo} number={row.tipPr ?? row.rootPr} />
        </span>
      </div>
      <TileTitle row={row} className="line-clamp-2 min-h-[2.5em] text-[13px] leading-tight" />
      <SegmentBar row={row} />
      <div className="flex items-center gap-1.5 text-[11px] text-faint">
        <span className="truncate">{authorsOf(row).join(", ")}</span>
        <span className="flex-1" />
        <span className="shrink-0" title={opened}>
          {row.requested ? ago(row.requested.at) : opened ? ago(opened) : ""}
        </span>
        {row.strata === "Analysed" && (
          <span className="shrink-0 text-muted" title="Analysed by Strata">
            <Icon name="check" />
          </span>
        )}
      </div>
    </TileShell>
  );
}

/** One segment for each PR, base on the left; yours underlined in the accent. */
function SegmentBar({ row }: { row: Row }) {
  return (
    <span className="flex h-2.5 items-stretch gap-[2px]" aria-hidden="true">
      {row.prs.map((pr) => {
        const kind = PR_KIND[prKind(pr)];
        return (
          <span
            key={pr.number}
            title={`#${pr.number}: ${kind.label}`}
            className="relative flex-1 rounded-[2px]"
            style={{
              background: kind.color,
              boxShadow: isMine(row, pr) ? "0 2px 0 0 var(--accent)" : undefined,
            }}
          />
        );
      })}
    </span>
  );
}

/* ---------- C: Board ---------- */

const BOARD_ORDER: ReviewStatusKind[] = [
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
 * Tiles grouped by status, in the order you act on them: one column for
 * each status, headed by its count. Each tile shows every PR as a chip with
 * its own review and check marks.
 */
function Board({ rows }: { rows: Row[] }) {
  const groups = BOARD_ORDER.map((kind) => ({
    kind,
    label: rows.find((row) => row.status?.kind === kind)?.status?.label ?? "",
    rows: rows.filter((row) => row.status?.kind === kind),
  })).filter((g) => g.rows.length > 0);
  const none = rows.filter((row) => !row.status);
  if (none.length > 0) groups.push({ kind: "needs-review", label: "No status", rows: none });
  // One status: a plain grid. More: one column for each status, like a board.
  const lanes = groups.length > 1;
  return (
    <div
      className={lanes ? "grid gap-3 overflow-x-auto pb-1" : "grid"}
      style={lanes ? { gridAutoFlow: "column", gridAutoColumns: "minmax(200px, 1fr)" } : undefined}
    >
      {groups.map((group) => (
        <div
          key={group.label}
          className={lanes ? "flex flex-col gap-2 rounded-lg bg-hover p-2" : "grid gap-2"}
        >
          <h3
            className={`flex items-center gap-2 px-1 font-medium text-[12px] ${TONE[group.kind]}`}
          >
            <StatusDot kind={group.kind} />
            {group.label}
            <span className="text-faint">{group.rows.length}</span>
          </h3>
          <div
            className="grid gap-2"
            style={
              lanes ? undefined : { gridTemplateColumns: "repeat(auto-fill, minmax(280px, 1fr))" }
            }
          >
            {group.rows.map((row) => (
              <BoardTile key={row.key} row={row} />
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

function BoardTile({ row }: { row: Row }) {
  const kind = row.status?.kind;
  const tint = kind
    ? `color-mix(in srgb, ${STATUS_COLOR[kind]} 7%, var(--raised))`
    : "var(--raised)";
  const edge = kind ? `color-mix(in srgb, ${STATUS_COLOR[kind]} 30%, var(--line))` : "var(--line)";
  const opened = openedOf(row);
  return (
    <TileShell
      row={row}
      className="flex flex-col gap-2 rounded-lg border p-3 hover:brightness-[0.98]"
      style={{ background: tint, borderColor: edge }}
    >
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <TileTitle row={row} className="line-clamp-2 font-medium text-[14px] leading-snug" />
          <p className="mt-0.5 truncate text-[12px] text-faint">
            {row.repo}
            {row.note && <span className="ml-2 text-muted">{row.note}</span>}
          </p>
        </div>
        <GitHubButton row={row} />
      </div>
      <div className="flex flex-wrap gap-1" title={row.status?.detail}>
        {tipFirst(row).map((pr) => (
          <PrChip key={pr.number} row={row} pr={pr} />
        ))}
      </div>
      <div className="flex items-center gap-2 text-[12px] text-muted">
        <Authors names={authorsOf(row)} max={2} />
        <span className="truncate">
          {row.requested ? (
            <span title={row.requested.detail}>asked {ago(row.requested.at)}</span>
          ) : opened ? (
            <span title={opened}>{ago(opened)}</span>
          ) : null}
        </span>
        <span className="flex-1" />
        {row.strata && <span className="text-faint">{row.strata}</span>}
      </div>
    </TileShell>
  );
}

/** "#12 ✓ ●": the number, then its review and checks as marks. */
function PrChip({ row, pr }: { row: Row; pr: PathPr }) {
  const mine = isMine(row, pr);
  const review =
    pr.review === "approved" || pr.latestReview === "approved"
      ? { mark: "✓", color: "var(--add)", text: "approved" }
      : pr.review === "changes-requested"
        ? { mark: "✕", color: "var(--del)", text: "changes requested" }
        : null;
  const checks =
    pr.checks === "success"
      ? { color: "var(--add)", text: "checks pass" }
      : pr.checks === "failure"
        ? { color: "var(--del)", text: "checks fail" }
        : pr.checks === "pending"
          ? { color: "var(--chg)", text: "checks running" }
          : null;
  const done = pr.state !== "open";
  const words = [
    done ? pr.state : pr.draft ? "draft" : null,
    review?.text,
    checks?.text,
    mine ? "yours" : null,
  ].filter(Boolean);
  return (
    <a
      href={prUrl(row.repo, pr.number)}
      target="_blank"
      rel="noreferrer"
      title={`#${pr.number}${pr.title ? ` ${pr.title}` : ""}${words.length ? ` (${words.join(", ")})` : ""}`}
      className={`inline-flex h-[22px] items-center gap-1 rounded-md border bg-raised px-1.5 font-mono text-[11px] hover:text-text ${
        mine ? "border-accent-line text-text" : "border-line text-muted"
      } ${done ? "line-through opacity-60" : ""} ${pr.draft ? "border-dashed" : ""}`}
    >
      #{pr.number}
      {review && <span style={{ color: review.color }}>{review.mark}</span>}
      {checks && (
        <span
          aria-hidden="true"
          className="inline-block size-1.5 rounded-full"
          style={{ background: checks.color }}
        />
      )}
    </a>
  );
}

/* ---------- D: Strata ---------- */

/** How many bands a tile shows before "and N more". */
const BANDS = 5;

/**
 * Wide tiles with the stack drawn as layers, tip on top: one band for each
 * PR with its title and state, your PRs marked in the accent.
 */
function StrataTile({ row }: { row: Row }) {
  const prs = tipFirst(row);
  const shown = prs.slice(0, BANDS);
  const opened = openedOf(row);
  return (
    <TileShell
      row={row}
      className="flex flex-col rounded-xl border border-line bg-raised hover:border-line-2"
    >
      <div className="flex items-start gap-2 px-4 pt-3.5 pb-3">
        <div className="min-w-0 flex-1">
          <div className="mb-1 flex items-center gap-2 text-[12px]">
            {row.status && (
              <span
                className={`flex items-center gap-1.5 font-medium ${TONE[row.status.kind]}`}
                title={row.status.detail}
              >
                <StatusDot kind={row.status.kind} />
                {row.status.label}
              </span>
            )}
            {row.strata && <span className="text-faint">· {row.strata}</span>}
          </div>
          <TileTitle row={row} className="line-clamp-2 font-semibold text-[15px] leading-snug" />
        </div>
        <GitHubButton row={row} />
      </div>
      <ol className="mx-3 grid gap-[3px]">
        {shown.map((pr, i) => (
          <Band key={pr.number} row={row} pr={pr} depth={i} />
        ))}
        {prs.length > BANDS && (
          <li className="px-2 py-0.5 text-[11px] text-faint">
            and {prs.length - BANDS} more below
          </li>
        )}
      </ol>
      <div className="mt-auto flex items-center gap-2 px-4 pt-3 pb-3 text-[12px] text-muted">
        <Authors names={authorsOf(row)} />
        <span className="truncate font-mono text-faint">{row.repo}</span>
        <span className="flex-1" />
        <span className="shrink-0">
          {row.requested ? (
            <span title={row.requested.detail}>asked {ago(row.requested.at)}</span>
          ) : opened ? (
            <span title={opened}>opened {ago(opened)}</span>
          ) : null}
        </span>
      </div>
    </TileShell>
  );
}

function Band({ row, pr, depth }: { row: Row; pr: PathPr; depth: number }) {
  const kind = PR_KIND[prKind(pr)];
  const mine = isMine(row, pr);
  const done = pr.state !== "open";
  return (
    <li
      className="flex h-7 items-center gap-2 overflow-hidden rounded-[5px] pr-2 text-[12px]"
      style={{
        background: `color-mix(in srgb, ${kind.color} ${done ? 6 : 11}%, var(--raised))`,
        boxShadow: `inset 3px 0 0 ${mine ? "var(--accent)" : kind.color}`,
        // Each layer down sits a little wider, like rock strata.
        marginRight: Math.max(0, 8 - depth * 2),
        marginLeft: Math.max(0, 8 - depth * 2),
      }}
      title={`#${pr.number}: ${kind.label}${mine ? " (yours)" : ""}`}
    >
      <span className="w-12 shrink-0 pl-3 font-mono text-muted">
        <PrLink repo={row.repo} number={pr.number} />
      </span>
      <span className={`min-w-0 flex-1 truncate ${done ? "text-faint line-through" : "text-text"}`}>
        {pr.title ?? ""}
      </span>
      {mine && <span className="shrink-0 font-medium text-[11px] text-accent">You</span>}
      <span className="shrink-0 text-[11px]" style={{ color: kind.color }}>
        {kind.label}
      </span>
    </li>
  );
}

/* ---------- Switch ---------- */

/** Table or one of the four grids; a dev toggle while the grids are on trial. */
export function LayoutSwitch({
  layout,
  onChange,
}: {
  layout: HomeLayout;
  onChange: (layout: HomeLayout) => void;
}) {
  return (
    <fieldset
      aria-label="Home layout"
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
