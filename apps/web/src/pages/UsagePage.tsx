import type { MeResponse, UsageResponse, UsageTotals } from "@strata/core/model";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Link } from "wouter";
import { AppShell, Breadcrumb, HomeNav } from "../components/AppShell";
import { Info } from "../components/Info";
import { api } from "../lib/api";

const PERIODS = [7, 30, 90] as const;
type Period = (typeof PERIODS)[number];

/** The name a person sees for each task in the usage log. A new task shows its own name. */
export const FEATURES: Record<string, { label: string; color: string; info: string }> = {
  layers: {
    label: "Layers",
    color: "var(--accent-2)",
    info: "Claude puts the files that the layer rules do not match in a layer.",
  },
  "pr-summary": {
    label: "PR summaries",
    color: "var(--add)",
    info: "Claude writes a short summary of each PR in a stack.",
  },
  "whole-summary": {
    label: "Whole-stack summary and Guide",
    color: "var(--chg)",
    info: "Claude writes the summary of the whole stack and the Guide.",
  },
  "change-why": {
    label: "Why",
    color: "var(--accent)",
    info: "Claude says why the Change exists, from the PR descriptions, commits, comments and tests.",
  },
  "comment-level": {
    label: "Comment levels",
    color: "var(--hl-comment)",
    info: "Sorts the open review comments on Your PRs into high, medium and low.",
  },
  "review-bugs": {
    label: "Review: bugs",
    color: "var(--hl-keyword)",
    info: "A review run reads the Change for bugs and risks.",
  },
  "review-quality": {
    label: "Review: code quality",
    color: "var(--hl-string)",
    info: "A review run reads the Change for code quality.",
  },
  "review-merge": {
    label: "Review: check",
    color: "var(--hl-title)",
    info: "Joins the findings of a review run, and checks each one against the code.",
  },
  "review-again": {
    label: "Review: new commits",
    color: "var(--hl-type)",
    info: "Reads only what changed since the last review.",
  },
  chat: {
    label: "Ask",
    color: "var(--hl-number)",
    info: "Claude answers the questions in the Ask tab.",
  },
  "chat-read-check": {
    label: "Ask read check",
    color: "var(--del)",
    info: "An extra Ask round when an answer says it read code but made no tool call.",
  },
};

const feature = (task: string) => FEATURES[task] ?? { label: task, color: "var(--fg-3)", info: "" };

export function money(usd: number): string {
  if (usd > 0 && usd < 0.01) return "<$0.01";
  return `$${usd.toFixed(2)}`;
}

function tokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1000) return `${Math.round(n / 1000)}k`;
  return String(n);
}

/** What Strata sent to Claude, and what it cost, by feature, day and Change. */
export function UsagePage({ me }: { me: MeResponse }) {
  const [days, setDays] = useState<Period>(30);
  const usage = useQuery({ queryKey: ["usage", days], queryFn: () => api.usage(days) });
  const data = usage.data;
  return (
    <AppShell
      me={me}
      navLabel="Strata"
      nav={<HomeNav current={null} page="usage" />}
      top={<Breadcrumb items={[{ label: "Usage" }]} />}
    >
      <main className="page">
        <div className="page-in gap-6">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h1 className="h1">
              Usage
              <Info text="Strata calculates each cost from the token counts and the list prices. The amount that Anthropic bills can be different." />
            </h1>
            <fieldset className="flex gap-1" aria-label="Period">
              {PERIODS.map((period) => (
                <button
                  key={period}
                  type="button"
                  className="chip cursor-pointer"
                  aria-pressed={days === period}
                  onClick={() => setDays(period)}
                >
                  {period} days
                </button>
              ))}
            </fieldset>
          </div>
          {usage.error && <p className="alert">{usage.error.message}</p>}
          {!data && !usage.error && (
            <p role="status" className="text-[13px] text-muted">
              Loading…
            </p>
          )}
          {data && <UsageBody data={data} />}
        </div>
      </main>
    </AppShell>
  );
}

function UsageBody({ data }: { data: UsageResponse }) {
  const t = data.total;
  if (t.requests + t.cached === 0) {
    return (
      <>
        <Totals data={data} />
        <div className="empty">No Claude requests in this period.</div>
      </>
    );
  }
  return (
    <>
      <Totals data={data} />
      <DayChart data={data} />
      <BackendTable data={data} />
      <FeatureTable data={data} />
      <ChangeTable data={data} />
    </>
  );
}

function Stat({ label, value, info }: { label: string; value: string; info?: string }) {
  return (
    <div className="grid gap-0.5">
      <span className="flex items-center text-[12px] text-faint">
        {label}
        {info && <Info text={info} />}
      </span>
      <span className="font-mono text-[20px] text-text tabular-nums">{value}</span>
    </div>
  );
}

function Totals({ data }: { data: UsageResponse }) {
  const t = data.total;
  return (
    <section className="grid gap-2" aria-label="Totals">
      <div className="flex flex-wrap gap-x-10 gap-y-3">
        <Stat label="Estimated cost" value={money(t.costUsd)} />
        {data.billed && (
          <Stat
            label="Billed by Anthropic"
            value={money(data.billed.costUsd)}
            info={
              data.billed.scope === "key"
                ? "Anthropic's Admin API gives this amount for Strata's API key. It can be some hours late."
                : "Anthropic's Admin API gives this amount for all the API keys in the organization. It can be some hours late."
            }
          />
        )}
        <Stat label="Requests to Claude" value={String(t.requests)} />
        <Stat
          label="Answers from the cache"
          value={String(t.cached)}
          info="Strata used an answer that it kept before. These answers cost nothing."
        />
      </div>
      {t.unpriced > 0 && (
        <p className="text-[13px] text-faint">
          Strata does not know the price of some models. Their cost is not in the totals.
        </p>
      )}
      {data.billedError && (
        <p className="alert">Strata cannot read the billed amount. {data.billedError}</p>
      )}
    </section>
  );
}

/** The UTC days in the period, oldest first, as YYYY-MM-DD. */
function periodDays(count: number): string[] {
  const today = new Date();
  return Array.from({ length: count }, (_, i) =>
    new Date(
      Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() - (count - 1 - i)),
    )
      .toISOString()
      .slice(0, 10),
  );
}

/** A round top for the cost axis, and the ticks from $0 up to it. */
export function costTicks(max: number): number[] {
  const target = (max > 0 ? max : 1) / 4;
  const power = 10 ** Math.floor(Math.log10(target));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * power).find((s) => s >= target) ?? 10 * power;
  const count = Math.max(1, Math.ceil(max / step - 1e-9));
  return Array.from({ length: count + 1 }, (_, i) => Number((i * step).toPrecision(6)));
}

/** A tick label, with as many decimals as the step needs. */
export function tickMoney(usd: number, step: number): string {
  const decimals = step >= 1 ? 0 : step >= 0.01 ? 2 : 3;
  return `$${usd.toFixed(usd === 0 ? 0 : decimals)}`;
}

const dayLabel = (day: string, options: Intl.DateTimeFormatOptions) =>
  new Date(`${day}T00:00:00Z`).toLocaleDateString("en-GB", { timeZone: "UTC", ...options });

/** One bar a day, oldest on the left, split by feature, on a dollar axis. */
function DayChart({ data }: { data: UsageResponse }) {
  const [active, setActive] = useState<number | null>(null);
  const byDay = new Map(data.byDay.map((row) => [row.day, row]));
  const days = periodDays(data.days);
  const ticks = costTicks(Math.max(0, ...data.byDay.map((row) => row.costUsd)));
  const top = ticks[ticks.length - 1] ?? 1;
  const step = ticks[1] ?? top;
  const tasks = data.byTask.map((row) => row.task);
  // About five date labels, always one on today.
  const every = days.length <= 7 ? 1 : days.length <= 30 ? 7 : 14;
  const activeDay = active === null ? undefined : days[active];
  const activeRow = activeDay ? byDay.get(activeDay) : undefined;
  const axisWidth = <span className="invisible block">{tickMoney(top, step)}</span>;
  return (
    <section className="grid gap-3" aria-labelledby="day-h">
      <h2 id="day-h" className="h2">
        Cost each day
        <Info text="Days are in UTC. Hover over a day to see the cost of each feature." />
      </h2>
      <div className="grid gap-2">
        <div className="flex gap-2 pt-1.5">
          <div className="relative h-44 shrink-0 font-mono text-[11px] text-faint" aria-hidden>
            {axisWidth}
            {ticks.map((tick) => (
              <span
                key={tick}
                className="absolute right-0 translate-y-1/2 leading-none tabular-nums"
                style={{ bottom: `${(tick / top) * 100}%` }}
              >
                {tickMoney(tick, step)}
              </span>
            ))}
          </div>
          <div className="relative min-w-0 flex-1">
            {ticks.map((tick) => (
              <div
                key={tick}
                aria-hidden
                className={`absolute inset-x-0 border-t ${tick === 0 ? "border-line-2" : "border-dashed border-line"}`}
                style={{ bottom: `${(tick / top) * 100}%` }}
              />
            ))}
            <ol
              className="relative flex h-44 items-end gap-px"
              aria-label="Cost each day"
              onMouseLeave={() => setActive(null)}
            >
              {days.map((day, i) => {
                const row = byDay.get(day);
                const cost = row?.costUsd ?? 0;
                const split = tasks
                  .filter((task) => (row?.costByTask[task] ?? 0) > 0)
                  .map((task) => `${feature(task).label} ${money(row?.costByTask[task] ?? 0)}`)
                  .join(", ");
                const label = `${day}: ${money(cost)}${split ? ` (${split})` : ""}`;
                return (
                  <li
                    key={day}
                    aria-label={label}
                    data-day={day}
                    // biome-ignore lint/a11y/noNoninteractiveTabindex: focus shows the day's costs to keyboard users.
                    tabIndex={0}
                    onMouseEnter={() => setActive(i)}
                    onFocus={() => setActive(i)}
                    onBlur={() => setActive(null)}
                    className={`flex h-full min-w-0 flex-1 flex-col-reverse outline-none ${active === i ? "bg-hover" : ""}`}
                  >
                    {tasks.map((task) => {
                      const part = row?.costByTask[task] ?? 0;
                      if (part <= 0) return null;
                      return (
                        <div
                          key={task}
                          style={{
                            height: `${(part / top) * 100}%`,
                            background: feature(task).color,
                          }}
                        />
                      );
                    })}
                  </li>
                );
              })}
            </ol>
            {active !== null && activeDay && (
              <div
                role="tooltip"
                className="day-tip"
                style={
                  active < days.length / 2
                    ? { left: `calc(${((active + 1) / days.length) * 100}% + 8px)` }
                    : { right: `calc(${((days.length - active) / days.length) * 100}% + 8px)` }
                }
              >
                <div className="flex items-baseline justify-between gap-6">
                  <span className="font-medium text-text">
                    {dayLabel(activeDay, { weekday: "short", day: "numeric", month: "short" })}
                  </span>
                  <span className="font-mono text-[13px] text-text tabular-nums">
                    {money(activeRow?.costUsd ?? 0)}
                  </span>
                </div>
                {activeRow ? (
                  <>
                    {tasks
                      .filter((task) => (activeRow.costByTask[task] ?? 0) > 0)
                      .sort(
                        (a, b) => (activeRow.costByTask[b] ?? 0) - (activeRow.costByTask[a] ?? 0),
                      )
                      .map((task) => (
                        <div key={task} className="flex items-center justify-between gap-6">
                          <span className="flex items-center gap-1.5 text-muted">
                            <span
                              aria-hidden
                              className="inline-block size-2 rounded-[2px]"
                              style={{ background: feature(task).color }}
                            />
                            {feature(task).label}
                          </span>
                          <span className="font-mono text-text tabular-nums">
                            {money(activeRow.costByTask[task] ?? 0)}
                          </span>
                        </div>
                      ))}
                    <span className="text-faint">
                      {activeRow.requests} {activeRow.requests === 1 ? "request" : "requests"}
                      {activeRow.cached > 0 ? `, ${activeRow.cached} from the cache` : ""}
                    </span>
                  </>
                ) : (
                  <span className="text-faint">No requests</span>
                )}
              </div>
            )}
          </div>
        </div>
        <div className="flex gap-2 font-mono text-[11px] text-faint" aria-hidden>
          <div className="shrink-0">{axisWidth}</div>
          <div className="relative h-4 min-w-0 flex-1">
            {days.map((day, i) =>
              (days.length - 1 - i) % every === 0 ? (
                <span
                  key={day}
                  // Today's label ends at the right edge, so that it is not cut off.
                  className={`absolute whitespace-nowrap ${i === days.length - 1 ? "" : "-translate-x-1/2"}`}
                  style={
                    i === days.length - 1
                      ? { right: 0 }
                      : { left: `${((i + 0.5) / days.length) * 100}%` }
                  }
                >
                  {dayLabel(day, { day: "numeric", month: "short" })}
                </span>
              ) : null,
            )}
          </div>
        </div>
        <div className="flex flex-wrap gap-x-4 gap-y-1 text-[12px] text-muted">
          {tasks.map((task) => (
            <span key={task} className="flex items-center gap-1.5">
              <span
                aria-hidden
                className="inline-block size-2 rounded-[2px]"
                style={{ background: feature(task).color }}
              />
              {feature(task).label}
            </span>
          ))}
        </div>
      </div>
    </section>
  );
}

const th = "whitespace-nowrap px-3 py-1.5 font-normal";
const num = "whitespace-nowrap px-3 py-1.5 text-right font-mono text-[13px] tabular-nums";

function NumberCells({ row, total }: { row: UsageTotals; total: number }) {
  return (
    <>
      <td className={num}>{row.requests}</td>
      <td className={num}>{row.cached}</td>
      <td
        className={`${num} text-text`}
        title={`${tokens(row.inputTokens)} input tokens, ${tokens(row.outputTokens)} output tokens`}
      >
        {money(row.costUsd)}
        {row.unpriced > 0 ? "*" : ""}
      </td>
      <td className={`${num} text-faint`}>
        {total > 0 ? `${Math.round((row.costUsd / total) * 100)}%` : "–"}
      </td>
    </>
  );
}

function NumberHeads() {
  return (
    <>
      <th className={`${th} text-right`}>Requests</th>
      <th className={`${th} text-right`}>
        <span title="Answers from the cache">Cached</span>
      </th>
      <th className={`${th} text-right`}>Cost</th>
      <th className={`${th} text-right`}>Share</th>
    </>
  );
}

/** Your Claude plan next to the API key. Only shown once the plan has been used or tried. */
function BackendTable({ data }: { data: UsageResponse }) {
  if (data.fallbacks === 0 && !data.byBackend.some((row) => row.backend === "subscription")) {
    return null;
  }
  return (
    <section className="grid gap-3" aria-labelledby="backend-h">
      <h2 id="backend-h" className="h2">
        Plan and API key
        <Info text="Requests on your Claude plan cost $0 here, but count towards your plan's limits." />
      </h2>
      <div className="list overflow-x-auto">
        <table className="w-full min-w-[600px] border-collapse text-left">
          <thead className="text-[12px] text-faint">
            <tr className="border-b border-line">
              <th className={th}>Paid by</th>
              <th className={`${th} text-right`}>Requests</th>
              <th className={`${th} text-right`}>Input tokens</th>
              <th className={`${th} text-right`}>Output tokens</th>
              <th className={`${th} text-right`}>Cost</th>
            </tr>
          </thead>
          <tbody>
            {data.byBackend.map((row) => (
              <tr key={row.backend} className="border-b border-line last:border-b-0">
                <td className="whitespace-nowrap px-3 py-1.5 font-medium text-text">
                  {row.backend === "subscription" ? "Claude plan" : "API key"}
                </td>
                <td className={num}>{row.requests}</td>
                <td className={num}>{tokens(row.inputTokens)}</td>
                <td className={num}>{tokens(row.outputTokens)}</td>
                <td className={`${num} text-text`}>
                  {money(row.costUsd)}
                  {row.unpriced > 0 ? "*" : ""}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {data.fallbacks > 0 && (
        <p className="text-[13px] text-faint">
          {data.fallbacks} {data.fallbacks === 1 ? "request" : "requests"} used the API key because
          your Claude plan did not answer.
        </p>
      )}
    </section>
  );
}

function FeatureTable({ data }: { data: UsageResponse }) {
  return (
    <section className="grid gap-3" aria-labelledby="feature-h">
      <h2 id="feature-h" className="h2">
        By feature
      </h2>
      <div className="list overflow-x-auto">
        <table className="w-full min-w-[600px] border-collapse text-left">
          <thead className="text-[12px] text-faint">
            <tr className="border-b border-line">
              <th className={th}>Feature</th>
              <th className={th}>Model</th>
              <NumberHeads />
            </tr>
          </thead>
          <tbody>
            {data.byTask.map((row) => {
              const f = feature(row.task);
              return (
                <tr key={row.task} className="border-b border-line last:border-b-0">
                  <td className="px-3 py-1.5">
                    <span className="flex items-center gap-2 whitespace-nowrap font-medium text-text">
                      <span
                        aria-hidden
                        className="inline-block size-2 rounded-[2px]"
                        style={{ background: f.color }}
                      />
                      {f.label}
                      {f.info && <Info text={f.info} />}
                    </span>
                  </td>
                  <td className="whitespace-nowrap px-3 py-1.5 font-mono text-[12px] text-muted">
                    {row.models.join(", ") || "–"}
                  </td>
                  <NumberCells row={row} total={data.total.costUsd} />
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function ChangeTable({ data }: { data: UsageResponse }) {
  return (
    <section className="grid gap-3" aria-labelledby="change-h">
      <h2 id="change-h" className="h2">
        By Change
        <Info text="Strata started to record the Change of each request on 12 November 2026. Earlier requests are in the row without a Change." />
      </h2>
      <div className="list overflow-x-auto">
        <table className="w-full min-w-[600px] border-collapse text-left">
          <thead className="text-[12px] text-faint">
            <tr className="border-b border-line">
              <th className={th}>Change</th>
              <NumberHeads />
            </tr>
          </thead>
          <tbody>
            {data.byChange.map((row) => (
              <tr key={row.changeId ?? "none"} className="border-b border-line last:border-b-0">
                <td className="min-w-0 max-w-[420px] px-3 py-1.5">
                  {row.changeId === null ? (
                    <span className="text-muted">No Change recorded</span>
                  ) : row.title ? (
                    <Link
                      href={`/changes/${encodeURIComponent(row.changeId)}`}
                      className="block truncate font-medium text-text"
                    >
                      {row.title}
                      {row.repo && (
                        <span className="ml-2 font-mono text-[12px] font-normal text-faint">
                          {row.repo}
                        </span>
                      )}
                    </Link>
                  ) : (
                    <span className="text-muted">
                      A deleted Change
                      {row.repo && (
                        <span className="ml-2 font-mono text-[12px] text-faint">{row.repo}</span>
                      )}
                    </span>
                  )}
                </td>
                <NumberCells row={row} total={data.total.costUsd} />
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
