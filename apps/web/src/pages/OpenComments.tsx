import { byLevel, type CommentLevel, levelCounts, type OpenComment } from "@strata/core/model";
import { Icon } from "../components/Icon";
import { ago } from "../lib/format";

/**
 * Open review comments from people on Your PRs, by level: a count line for
 * each PR's box, and the comments themselves beside the box (or under the
 * boxes of a stack). The levels come from the server; this only shows them.
 */

export const LEVEL: Record<CommentLevel, { label: string; color: string }> = {
  high: { label: "High", color: "var(--del)" },
  medium: { label: "Medium", color: "var(--chg)" },
  low: { label: "Low", color: "var(--fg-3)" },
};

/** What a row shows of its PRs' open comments. */
export interface RowComments {
  /** Open comments on the row's PRs; empty while loading. */
  list: OpenComment[];
  /** PRs whose comments are still loading. */
  loading: number[];
  /** Why some comments have no level. */
  notes: string[];
  /** Why they could not be read at all. */
  error: string | null;
}

function Square({ color, dashed = false }: { color: string; dashed?: boolean }) {
  return (
    <span
      aria-hidden="true"
      className="inline-block size-2 shrink-0 rounded-[2px]"
      style={dashed ? { border: `1px dashed ${color}` } : { background: color }}
    />
  );
}

/** "2 high · 1 medium · 1 low" for one PR's box. */
export function LevelCounts({ comments }: { comments: OpenComment[] }) {
  const counts = levelCounts(comments);
  const parts = [
    ...(["high", "medium", "low"] as const).flatMap((level) =>
      counts[level] > 0 ? [{ key: level, n: counts[level], ...LEVEL[level] }] : [],
    ),
    ...(counts.none > 0 ? [{ key: "none", n: counts.none, label: "", color: "var(--fg-3)" }] : []),
  ];
  return (
    <span
      className="flex min-w-0 items-center gap-2.5 overflow-hidden"
      title={`${comments.length} open comment${comments.length === 1 ? "" : "s"} from people`}
    >
      <span className="text-text">{comments.length} open</span>
      {parts.map((p) => (
        <span
          key={p.key}
          className="flex shrink-0 items-center gap-1"
          title={p.key === "none" ? `${p.n} not sorted yet` : undefined}
        >
          <Square color={p.color} dashed={p.key === "none"} />
          <span className="text-text">{p.n}</span>
          {p.label.toLowerCase()}
        </span>
      ))}
    </span>
  );
}

/**
 * GitHub's thread counts include bots' threads. Once the open comments from
 * people are read, "5 open threads from maya" says their number instead.
 */
export function withPeopleCount(label: string, n: number | null): string {
  if (n === null) return label;
  return label.replace(/^\d+ open threads? from/, `${n} open thread${n === 1 ? "" : "s"} from`);
}

/** The comment's text as one paragraph: code blocks and quotes folded away. */
export function plainBody(body: string): string {
  return body
    .replace(/```suggestion[\s\S]*?```/g, " (suggests a change) ")
    .replace(/```[\s\S]*?```/g, " (code) ")
    .replace(/^>.*$/gm, "")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "(image)")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^#+\s*/gm, "")
    .replace(/\*\*|__|`/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function where(c: OpenComment): string {
  if (!c.path) return "Whole PR";
  return c.line ? `${c.path}:${c.line}` : c.path;
}

function CommentItem({ c, showPr }: { c: OpenComment; showPr: boolean }) {
  const level = c.level ? LEVEL[c.level] : null;
  const text = plainBody(c.body) || "(no text)";
  return (
    <li className="flex items-start gap-2.5 px-3.5 py-2.5">
      <span className="flex h-[19px] items-center" title={level?.label ?? "Not sorted yet"}>
        <Square color={level?.color ?? "var(--fg-3)"} dashed={!level} />
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <p className="m-0 line-clamp-2 text-[13px] text-text leading-snug" title={c.body}>
          {text}
        </p>
        <p className="m-0 flex min-w-0 items-center gap-1.5 text-[12px] text-faint">
          <span className="shrink-0">{c.by}</span>
          {showPr && <span className="shrink-0 font-mono">#{c.pr}</span>}
          <span aria-hidden="true">·</span>
          <span className="min-w-0 truncate font-mono" title={where(c)}>
            {where(c)}
          </span>
          <span aria-hidden="true">·</span>
          <span className="shrink-0" title={c.at}>
            {ago(c.at)}
          </span>
          {c.replies > 0 && (
            <>
              <span aria-hidden="true">·</span>
              <span className="shrink-0">
                {c.replies} repl{c.replies === 1 ? "y" : "ies"}
              </span>
            </>
          )}
          {c.outdated && (
            <>
              <span aria-hidden="true">·</span>
              <span className="shrink-0" title="The lines it is on changed after it was written">
                Code changed since
              </span>
            </>
          )}
        </p>
        {c.reason && (
          <p className="m-0 truncate text-[12px] text-faint" title={c.reason}>
            {level?.label}: {c.reason}
          </p>
        )}
      </div>
      <span className="flex shrink-0 items-center gap-1.5">
        {c.move === "you" ? (
          <span className="rounded bg-accent-soft px-1.5 py-0.5 font-medium text-[11.5px] text-accent">
            Your move
          </span>
        ) : (
          <span
            className="max-w-[200px] truncate whitespace-nowrap text-[11.5px] text-faint"
            title={`You replied last; it waits for ${c.by}`}
          >
            You replied · waits for {c.by}
          </span>
        )}
        <a
          href={c.url}
          target="_blank"
          rel="noreferrer"
          aria-label={`Open ${c.by}'s comment on GitHub`}
          title="Open on GitHub"
          className="inline-flex size-6 items-center justify-center rounded text-faint hover:bg-active hover:text-text"
        >
          <Icon name="external" />
        </a>
      </span>
    </li>
  );
}

/** The row's open comments, high first. Nothing when there are none. */
export function CommentPanel({
  comments,
  showPr,
  width,
  className = "",
}: {
  comments: RowComments;
  showPr: boolean;
  /** In pixels: beside one box, or as wide as a stack's boxes. */
  width: number;
  className?: string;
}) {
  const { list, loading, notes, error } = comments;
  if (error) {
    return (
      <p
        role="alert"
        className={`m-0 self-start rounded-lg border border-line bg-raised px-3.5 py-2.5 text-[12.5px] text-del ${className}`}
        style={{ width }}
      >
        Could not read the open comments: {error}
      </p>
    );
  }
  if (list.length === 0 && loading.length === 0) return null;
  const sorted = byLevel(list);
  const unsorted = list.some((c) => !c.level);
  return (
    <section
      aria-label="Open comments"
      className={`self-start rounded-lg border border-line bg-raised ${className}`}
      style={{ width }}
    >
      {loading.length > 0 && list.length === 0 ? (
        <p role="status" className="m-0 px-3.5 py-2.5 text-[12.5px] text-faint">
          Loading open comments…
        </p>
      ) : (
        <ul className="m-0 list-none divide-y divide-line p-0">
          {sorted.map((c) => (
            <CommentItem key={c.id} c={c} showPr={showPr} />
          ))}
        </ul>
      )}
      {unsorted && notes.length > 0 && (
        <p className="m-0 border-line border-t px-3.5 py-2 text-[12px] text-faint">{notes[0]}</p>
      )}
    </section>
  );
}
