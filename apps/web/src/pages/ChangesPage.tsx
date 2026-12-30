import {
  type AssignedStatus,
  type AuthoredPr,
  type AuthoredResponse,
  allApproved,
  type ChangeSummary,
  type MeResponse,
  type MergeBlock,
  type MergeGroup,
  type MergePlan,
  mergePlan,
  type OpenCommentsResponse,
  type PathPr,
  type ReviewStage,
  type ReviewStageKind,
  type RunStatus,
  reviewStage,
  type StackSummary,
  type StacksResponse,
  waitsOnYou,
} from "@strata/core/model";
import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { createContext, useContext, useEffect, useRef, useState } from "react";
import { Link, useLocation } from "wouter";
import { AppShell, Breadcrumb, HomeNav } from "../components/AppShell";
import { Icon } from "../components/Icon";
import { Info } from "../components/Info";
import { api, HttpError, isPending, pollStacks } from "../lib/api";
import { ago, countPrs, formatDateTime, yoursLabel } from "../lib/format";
import { prUrl } from "../lib/github";
import { prefetchHref, usePrefetchAhead } from "../lib/prefetch";
import { matchesSearch } from "../lib/search";
import { type ReviewStatus, type ReviewStatusKind, reviewStatus } from "../lib/status";
import { useStored } from "../lib/stored";
import { ChangeGrid, type HomeLayout, isLayout, LayoutSwitch, TableMerge } from "./ChangeGrid";
import { type RowComments, withPeopleCount } from "./OpenComments";
import { type RowReview, TableReview } from "./RowReview";

/**
 * The home page: what asks for your review. Changes that wait on you (from
 * your GitHub assignments), which Strata analyses by itself, then a closed
 * list of the ones you were on that are now approved. Your own PRs are on
 * /yours, ones you reviewed on /reviewed, and each repo's stacks (with the
 * Changes you added by hand) on its Stacks page.
 */
export function ChangesPage({ me }: { me: MeResponse }) {
  const queryClient = useQueryClient();
  const [query, setQuery] = useState("");
  const [layout, setLayout] = useLayout("review");
  const assigned = useQuery({
    queryKey: ["assigned"],
    queryFn: api.assigned,
    // Quick while a search runs; otherwise often enough to see the server's own.
    refetchInterval: (query) => (query.state.data?.running ? 1000 : 30_000),
    refetchOnWindowFocus: true,
  });
  const lastFinished = assigned.data?.lastFinishedAt ?? null;
  const changes = useQuery({
    queryKey: ["changes", lastFinished],
    queryFn: api.changes,
    refetchInterval: pollChanges,
    refetchOnWindowFocus: true,
  });
  const search = useMutation({
    mutationFn: api.searchAssigned,
    onSuccess: (status) => queryClient.setQueryData(["assigned"], status),
  });
  const [showTeams, setShowTeams] = useStored("strata-show-team-requests", true);
  const hidden = changes.data?.filter(teamOnly).length ?? 0;
  const all = showTeams ? changes.data : changes.data?.filter((c) => !teamOnly(c));
  const error = changes.error?.message ?? null;
  // Ones you were asked to review, are assigned or reviewed, whose open PRs
  // all have a person's approval. A bot's alone keeps a Change waiting.
  const approved = all?.filter((c) => !c.waiting && c.yours.length > 0 && allApproved(c.prs));
  return (
    <AppShell
      me={me}
      navLabel="Strata"
      nav={<HomeNav current={null} page="review" />}
      top={<Breadcrumb items={[{ label: "To review" }]} />}
    >
      <main className="page">
        <div className="page-in wide">
          <PageTools query={query} onQuery={setQuery} layout={layout} onLayout={setLayout} />
          <LayoutContext.Provider value={layout}>
            <SearchContext.Provider value={query}>
              <WaitingOnYou
                changes={all?.filter((c) => c.waiting)}
                error={error}
                status={assigned.data ?? null}
                searching={search.isPending || Boolean(assigned.data?.running)}
                onSearch={() => search.mutate()}
                searchError={search.error?.message ?? assigned.error?.message ?? null}
                teams={{ show: showTeams, hidden, onChange: setShowTeams }}
              />
              {approved && approved.length > 0 && <Approved changes={approved} />}
            </SearchContext.Provider>
          </LayoutContext.Provider>
        </div>
      </main>
    </AppShell>
  );
}

/** Your open PRs on GitHub, with their stacks, in each searched repo. */
export function YoursPage({ me }: { me: MeResponse }) {
  const [query, setQuery] = useState("");
  const [layout, setLayout] = useLayout("yours");
  const assigned = useQuery({ queryKey: ["assigned"], queryFn: api.assigned });
  const changes = useQuery({
    queryKey: ["changes"],
    queryFn: api.changes,
    refetchInterval: pollChanges,
    refetchOnWindowFocus: true,
  });
  const repos = assigned.data?.repos ?? [];
  const authored = useQueries({
    queries: repos.map((repo) => ({
      queryKey: ["authored", repo],
      queryFn: () => api.authored(repo),
      // One GitHub search each time; GitHub limits searches to 30 a minute.
      refetchInterval: 60_000,
      refetchOnWindowFocus: true,
    })),
  });
  // The same queries as each repo's Stacks page, so the list is read once.
  const stackLists = useQueries({
    queries: repos.map((repo) => ({
      queryKey: ["stacks", repo],
      queryFn: () => api.stacks(repo),
      refetchInterval: pollStacks,
    })),
  });
  // Only your open, non-draft PRs that GitHub says have open threads.
  const withThreads = repos.map((_, i) =>
    (authored[i]?.data?.prs ?? [])
      .filter(
        (pr) =>
          pr.state === "open" &&
          !pr.draft &&
          pr.comments &&
          pr.comments.threads > pr.comments.resolved,
      )
      .map((pr) => pr.number)
      .slice(0, 25),
  );
  const openComments = useQueries({
    queries: repos.map((repo, i) => ({
      queryKey: ["open-comments", repo, withThreads[i]?.join(",") ?? ""],
      queryFn: () => api.openComments(repo, withThreads[i] ?? []),
      enabled: (withThreads[i]?.length ?? 0) > 0,
      refetchInterval: 60_000,
      placeholderData: (previous: OpenCommentsResponse | undefined) => previous,
    })),
  });
  const commentsOf = (i: number): YourComments => ({
    asked: withThreads[i] ?? [],
    data: openComments[i]?.data ?? null,
    error: commentsError(openComments[i]?.error ?? null),
  });
  const yours = repos.map((repo, i) => {
    const stacksData = stackLists[i]?.data;
    return yourRepo(
      repo,
      authored[i]?.data ?? null,
      stacksData && !isPending(stacksData) ? stacksData : null,
      changes.data ?? [],
    );
  });
  return (
    <AppShell
      me={me}
      navLabel="Strata"
      nav={<HomeNav current={null} page="yours" />}
      top={<Breadcrumb items={[{ label: "Your PRs" }]} />}
    >
      <main className="page">
        <div className="page-in wide">
          <PageTools query={query} onQuery={setQuery} layout={layout} onLayout={setLayout} />
          <LayoutContext.Provider value={layout}>
            <SearchContext.Provider value={query}>
              {assigned.error ? (
                <p className="alert">{assigned.error.message}</p>
              ) : assigned.data && repos.length === 0 ? (
                <div className="empty">No repos to search.</div>
              ) : (
                <YourPrs
                  repos={yours}
                  comments={repos.map((_, i) => commentsOf(i))}
                  errors={authored.flatMap((q, i) =>
                    q.error ? [`${repos[i]}: ${q.error.message}`] : [],
                  )}
                />
              )}
            </SearchContext.Provider>
          </LayoutContext.Provider>
        </div>
      </main>
    </AppShell>
  );
}

/** Every 30 s, and every 2 s while a review runs, to follow it. */
function pollChanges(query: { state: { data?: ChangeSummary[] } }): number {
  return query.state.data?.some((c) => c.review?.run?.status === "running") ? 2000 : 30_000;
}

/** The page's layout, rows or the table, remembered for each page. */
function useLayout(page: "review" | "yours"): [HomeLayout, (layout: HomeLayout) => void] {
  const [stored, setStored] = useStored<HomeLayout>(`strata-layout-${page}`, "rows");
  return [isLayout(stored) ? stored : "rows", setStored];
}

/** The search box and the layout switch, at the top of each list page. */
function PageTools({
  query,
  onQuery,
  layout,
  onLayout,
}: {
  query: string;
  onQuery: (query: string) => void;
  layout: HomeLayout;
  onLayout: (layout: HomeLayout) => void;
}) {
  return (
    <div className="flex items-start gap-3">
      <div className="flex-1">
        <SearchBox query={query} onChange={onQuery} />
      </div>
      <LayoutSwitch layout={layout} onChange={onLayout} />
    </div>
  );
}

function WaitingOnYou({
  changes,
  error,
  status,
  searching,
  onSearch,
  searchError,
  teams,
}: {
  changes: ChangeSummary[] | undefined;
  error: string | null;
  status: AssignedStatus | null;
  searching: boolean;
  onSearch: () => void;
  searchError: string | null;
  teams: { show: boolean; hidden: number; onChange: (show: boolean) => void };
}) {
  // With no repos to search there's nothing to refresh, but the list still shows.
  const searchable = !status || status.repos.length > 0;
  const repos = status?.repos.join(", ") ?? "";
  const note = searching
    ? (status?.progress ?? "Searching…")
    : status?.lastFinishedAt
      ? `Searched ${repos} ${ago(status.lastFinishedAt)}`
      : `Not searched ${repos} yet`;
  const problems = [...(searchError ? [searchError] : []), ...(status?.errors ?? [])];
  return (
    <section className="grid gap-3" aria-labelledby="waiting-h">
      <div className="flex items-center gap-3">
        <h2 id="waiting-h" className="h2 flex-1 text-[15px]">
          Waiting on you
        </h2>
        <label className="flex items-center gap-1.5 text-[13px] text-muted">
          <input
            type="checkbox"
            checked={teams.show}
            onChange={(event) => teams.onChange(event.target.checked)}
          />
          Show team requests
          {!teams.show && teams.hidden > 0 && ` (${teams.hidden} hidden)`}
        </label>
        {searchable && (
          <button type="button" className="btn h-8" disabled={searching} onClick={onSearch}>
            {searching ? "Searching…" : "Refresh"}
          </button>
        )}
      </div>
      {searchable && (
        <p className="-mt-1 text-[13px] text-muted" aria-live="polite">
          {note}
        </p>
      )}
      {problems.map((problem) => (
        <p key={problem} className="alert">
          {problem}
        </p>
      ))}
      <ChangeList changes={changes} error={error} empty="Nothing is waiting on you." />
    </section>
  );
}

/** Changes you were on that are approved, closed until you open the list. */
function Approved({ changes }: { changes: ChangeSummary[] }) {
  const [open, setOpen] = useState(false);
  return (
    <section className="grid gap-3" aria-labelledby="approved-h">
      <h2 id="approved-h" className="h2 flex items-center gap-1 text-[15px]">
        <button
          type="button"
          className="flex items-center gap-1.5"
          aria-expanded={open}
          aria-controls="approved-list"
          onClick={() => setOpen(!open)}
        >
          <span aria-hidden className="inline-block w-3 text-muted">
            {open ? "▾" : "▸"}
          </span>
          Approved
          <span className="text-muted">{changes.length}</span>
        </button>
        <Info text="Changes you were asked to review, are assigned or reviewed, whose open PRs all have a person's approval." />
      </h2>
      {open && (
        <div id="approved-list">
          <ChangeList changes={changes} error={null} empty="" />
        </div>
      )}
    </section>
  );
}

/** A stack with no Change yet, as a row that opens it on the Stacks page. */
function stackRow(stack: StackSummary): Row {
  const root = stack.prs.find((pr) => pr.number === stack.root);
  return {
    key: stack.id,
    href: `/repos/${stack.repo}#stack-${stack.root}`,
    title: root?.title ?? `#${stack.root}`,
    note: countPrs(stack.prs),
    repo: stack.repo,
    rootPr: stack.root,
    tipPr: null,
    prs: stack.prs,
    path: stack.defaultPath,
    githubPr: stack.root,
    place: null,
    status: reviewStatus(stack.prs, { waiting: false, reviewed: false }),
    strata: "Not analysed",
  };
}

interface YourRepo {
  repo: string;
  /** Your open PRs, by number, as the search for them gave them. */
  authored: Map<number, AuthoredPr>;
  viewer: string | null;
  /** Null until both your PRs and the repo's stacks are read. */
  rows: (Row | LonePr)[] | null;
  /** The Changes and stacks the rows show, so other sections do not show them again. */
  changeIds: string[];
  stackIds: string[];
}

/** One of your PRs with no stack and no Change: selecting it makes and runs its Change. */
interface LonePr {
  lone: AuthoredPr;
  repo: string;
}

/**
 * Your open PRs in one repo as rows: the Change that holds a PR if there is
 * one, else its stack, else the PR alone. A Change or stack shows once,
 * however many of your PRs it holds.
 */
function yourRepo(
  repo: string,
  authored: AuthoredResponse | null,
  stacks: StacksResponse | null,
  changes: ChangeSummary[],
): YourRepo {
  const result: YourRepo = {
    repo,
    authored: new Map((authored?.prs ?? []).map((pr) => [pr.number, pr])),
    viewer: authored?.viewer ?? null,
    rows: null,
    changeIds: [],
    stackIds: [],
  };
  if (!authored || !stacks) return result;
  const rows: (Row | LonePr)[] = [];
  const mine = authored.prs.map((pr) => pr.number);
  for (const pr of authored.prs) {
    const change = changes.find(
      (c) => c.repo === repo && c.prs.some((p) => p.number === pr.number),
    );
    if (change) {
      if (result.changeIds.includes(change.id)) continue;
      result.changeIds.push(change.id);
      const path = change.prs.map((p) => p.number);
      rows.push({
        ...changeRow(change),
        mineKind: "yours",
        note: null,
        place: placeOf(
          path.filter((n) => mine.includes(n)),
          path,
        ),
        // Your own PRs do not wait on you.
        status: reviewStatus(change.prs, { waiting: false, reviewed: false }),
      });
      continue;
    }
    const stack = stacks.stacks.find((s) => s.prs.some((p) => p.number === pr.number));
    if (stack) {
      if (result.stackIds.includes(stack.id)) continue;
      result.stackIds.push(stack.id);
      // On a stack that forks, the path that holds most of your PRs.
      const count = (path: number[]) => path.filter((n) => mine.includes(n)).length;
      const path = [stack.defaultPath, ...stack.paths].reduce((best, p) =>
        count(p) > count(best) ? p : best,
      );
      rows.push({
        ...stackRow(stack),
        mineKind: "yours",
        path,
        place: placeOf(
          path.filter((n) => mine.includes(n)),
          path,
        ),
      });
      continue;
    }
    rows.push({ lone: pr, repo });
  }
  result.rows = rows;
  return result;
}

const GROUPS: { id: MergeGroup; label: string; info: string }[] = [
  {
    id: "ready",
    label: "Ready to merge",
    info: "GitHub can merge the lowest open PR now: a person approved it, its checks pass and it has no conflicts.",
  },
  { id: "open", label: "Open", info: "Open PRs that cannot merge yet." },
  { id: "draft", label: "Draft", info: "Stacks where every one of your open PRs is a draft." },
];

/** A 404 means the server is older than the page: it needs a restart. */
function commentsError(error: Error | null): string | null {
  if (!error) return null;
  if (error instanceof HttpError && error.status === 404)
    return "this server is older than the page. Restart Strata.";
  return error.message;
}

/** The open comments asked for in one repo, and the answer once it comes. */
interface YourComments {
  asked: number[];
  data: OpenCommentsResponse | null;
  /** Why they could not be read; the rows say so instead of loading for ever. */
  error: string | null;
}

/** The row's share of its repo's open comments: only its own PRs. */
function rowComments(row: Row, found: YourComments | undefined): RowComments | undefined {
  if (!found || found.asked.length === 0) return undefined;
  const numbers = new Set(row.prs.map((pr) => pr.number));
  const asked = found.asked.filter((n) => numbers.has(n));
  if (asked.length === 0) return undefined;
  const list = (found.data?.comments ?? []).filter((c) => numbers.has(c.pr));
  return {
    list,
    loading: found.data || found.error ? [] : asked,
    notes: found.data?.notes ?? [],
    error: found.data ? null : found.error,
  };
}

/** The row's "N open threads from X" counts people's threads only, once they are read. */
function peopleCount(row: Row): Row {
  // A stack's status is about one of its PRs; the count is left as GitHub gives it.
  if (
    !row.status ||
    !row.comments ||
    row.comments.error ||
    row.comments.loading.length > 0 ||
    row.prs.length > 1
  )
    return row;
  const label = withPeopleCount(row.status.label, row.comments.list.length);
  return label === row.status.label ? row : { ...row, status: { ...row.status, label } };
}

function YourPrs({
  repos,
  comments = [],
  errors,
}: {
  repos: YourRepo[];
  comments?: YourComments[];
  errors: string[];
}) {
  const [, navigate] = useLocation();
  const queryClient = useQueryClient();
  const query = useContext(SearchContext);
  const open = useMutation({
    mutationFn: (input: string) => api.createChange({ input }),
    onSuccess: (detail) => {
      queryClient.setQueryData(["change", detail.change.id], detail);
      queryClient.invalidateQueries({ queryKey: ["changes"] });
      navigate(`/changes/${detail.change.id}`);
    },
  });
  // What this page merged, as repo#number, so a slow search does not show them again.
  const [merged, setMerged] = useState<string[]>([]);
  const [merging, setMerging] = useState<{ key: string; numbers: number[] } | null>(null);
  const [mergeErrors, setMergeErrors] = useState<Record<string, string>>({});
  const merge = async (key: string, repo: string, prs: AuthoredPr[]) => {
    if (merging) return;
    const heads = prs.flatMap((pr) =>
      pr.merge ? [{ number: pr.number, headOid: pr.merge.headOid }] : [],
    );
    setMerging({ key, numbers: heads.map((pr) => pr.number) });
    setMergeErrors(({ [key]: _, ...rest }) => rest);
    try {
      const { results } = await api.merge(repo, { prs: heads });
      setMerged((done) => [
        ...done,
        ...results.filter((r) => r.ok).map((r) => `${repo}#${r.number}`),
      ]);
      const failed = results.find((r) => !r.ok);
      if (failed?.error) {
        const done = results.filter((r) => r.ok).map((r) => `#${r.number}`);
        setMergeErrors((all) => ({
          ...all,
          [key]: `${done.length > 0 ? `Merged ${done.join(", ")}. ` : ""}${failed.error}`,
        }));
      }
    } catch (error) {
      setMergeErrors((all) => ({
        ...all,
        [key]: error instanceof Error ? error.message : String(error),
      }));
    } finally {
      setMerging(null);
      for (const key of [["authored", repo], ["stacks", repo], ["changes"]]) {
        void queryClient.invalidateQueries({ queryKey: key });
      }
    }
  };

  const [reRequesting, setReRequesting] = useState<{ key: string; number: number } | null>(null);
  const reRequest = async (key: string, repo: string, number: number, logins: string[]) => {
    if (reRequesting) return;
    setReRequesting({ key, number });
    setMergeErrors(({ [key]: _, ...rest }) => rest);
    try {
      await api.requestReview(repo, number, logins);
    } catch (error) {
      setMergeErrors((all) => ({
        ...all,
        [key]: error instanceof Error ? error.message : String(error),
      }));
    } finally {
      await queryClient.invalidateQueries({ queryKey: ["authored", repo] });
      setReRequesting(null);
    }
  };

  const waitingFor = repos.filter((r) => !r.rows).map((r) => r.repo);
  const rows = repos.flatMap((r, i) =>
    (r.rows ?? []).flatMap((row): Row[] => {
      const lone = "lone" in row ? loneRow(row, open) : row;
      const found = rowComments(lone, comments[i]);
      const base = found ? { ...lone, comments: found } : lone;
      return withMerge(base, r, merged, {
        sending: merging?.key === base.key ? merging.numbers : [],
        busy: merging !== null,
        error: mergeErrors[base.key] ?? null,
        onMerge: (prs) => void merge(base.key, r.repo, prs),
        onReRequest: (n, logins) => void reRequest(base.key, r.repo, n, logins),
        reRequesting: reRequesting?.key === base.key ? reRequesting.number : null,
      }).map((row) => peopleCount(row));
    }),
  );
  const shown = rows.filter((row) => rowMatches(row, query));
  // One Merge column in every group's table, so their columns line up.
  const mergeColumn = shown.some(
    (row) =>
      row.merge && (row.merge.plan.stack || row.merge.plan.single !== null || row.merge.error),
  );
  const problems = [...errors, ...(open.error ? [open.error.message] : [])];
  return (
    <div className="grid gap-8">
      {problems.map((problem) => (
        <p key={problem} className="alert">
          {problem}
        </p>
      ))}
      {GROUPS.map((group) => {
        const inGroup = shown.filter((row) => row.merge?.plan.group === group.id);
        if (inGroup.length === 0) return null;
        return (
          <section key={group.id} className="grid gap-3" aria-labelledby={`yours-${group.id}`}>
            <h2 id={`yours-${group.id}`} className="h2 flex items-center gap-1.5 text-[15px]">
              {group.label}
              <span className="text-muted">{inGroup.length}</span>
              <Info text={group.info} />
            </h2>
            <ChangeTable rows={inGroup} mergeColumn={mergeColumn} />
          </section>
        );
      })}
      {waitingFor.length > 0 && errors.length === 0 ? (
        <p role="status" className="text-[13px] text-muted">
          Loading your PRs in {waitingFor.join(", ")}…
        </p>
      ) : rows.length === 0 ? (
        errors.length === 0 && <div className="empty">You have no open PRs.</div>
      ) : (
        shown.length === 0 && <div className="empty">Nothing matches your search.</div>
      )}
    </div>
  );
}

/** One of your PRs with no stack and no Change: selecting it makes and runs its Change. */
function loneRow(
  { lone: pr, repo }: LonePr,
  open: { isPending: boolean; variables?: string; mutate: (input: string) => void },
): Row {
  const input = `${repo}#${pr.number}`;
  return {
    key: `pr-${input}`,
    mineKind: "yours",
    href: null,
    onOpen: () => {
      if (!open.isPending) open.mutate(input);
    },
    title: pr.title,
    note: null,
    repo,
    rootPr: pr.number,
    tipPr: null,
    prs: [pr],
    githubPr: pr.number,
    place: { label: "1/1", detail: "", positions: [1], numbers: [pr.number], total: 1 },
    status: reviewStatus([pr], { waiting: false, reviewed: false }),
    strata: open.isPending && open.variables === input ? "Opening…" : "Not analysed",
  };
}

/**
 * The row with GitHub's newest word on your PRs (from the search for them),
 * and what can merge. A PR of yours that the search no longer lists is not
 * open any more, even if the stack list, read earlier, says so.
 */
function withMerge(
  row: Row,
  repo: YourRepo,
  merged: string[],
  action: Omit<RowMerge, "plan" | "prs">,
): Row[] {
  const fresh = row.prs.map((pr): PathPr => {
    if (merged.includes(`${row.repo}#${pr.number}`)) return { ...pr, state: "merged" };
    const mine = repo.authored.get(pr.number);
    return mine ? { ...pr, ...mine } : pr;
  });
  const gone = (pr: PathPr) =>
    pr.state === "open" &&
    !repo.authored.has(pr.number) &&
    pr.author?.toLowerCase() === repo.viewer?.toLowerCase();
  const path = (row.path ?? row.prs.map((pr) => pr.number)).flatMap(
    (n) => fresh.find((pr) => pr.number === n) ?? [],
  );
  const plan = mergePlan(
    path.filter((pr) => !gone(pr)),
    repo.authored,
  );
  // Nothing of yours is open on it any more: it leaves the page.
  if (
    !path.some(
      (pr) =>
        pr.state === "open" &&
        repo.authored.has(pr.number) &&
        !merged.includes(`${row.repo}#${pr.number}`),
    )
  ) {
    return [];
  }
  // Where the lowest open PR of yours is in review, for the row's status.
  const lowest = path.find((pr) => pr.state === "open" && repo.authored.has(pr.number));
  const authoredLowest = lowest && repo.authored.get(lowest.number);
  const stage = authoredLowest ? reviewStage(authoredLowest) : null;
  return [
    {
      ...row,
      prs: fresh,
      status: mergeStatus(plan, reviewStatus(fresh, { waiting: false, reviewed: false }), stage),
      merge: { ...action, plan, prs: repo.authored },
    },
  ];
}

/** On Your PRs the status says what stands between the stack and a merge. */
const MERGE_STATUS: Partial<Record<MergeBlock["kind"], { kind: ReviewStatusKind; label: string }>> =
  {
    draft: { kind: "draft", label: "Draft" },
    "needs-review": { kind: "needs-review", label: "Needs review" },
    "changes-requested": { kind: "changes-requested", label: "Changes requested" },
    "checks-failed": { kind: "checks-failed", label: "Checks failed" },
    "checks-running": { kind: "needs-review", label: "Checks running" },
    conflicts: { kind: "checks-failed", label: "Merge conflicts" },
    checking: { kind: "needs-review", label: "Checking for conflicts" },
    "not-on-trunk": { kind: "needs-review", label: "Waits for the PR below" },
    "checks-missing": { kind: "needs-review", label: "Required check missing" },
    behind: { kind: "needs-review", label: "Branch out of date" },
    blocked: { kind: "needs-review", label: "Blocked by a branch rule" },
  };

/** Whose move it is at each review stage: yours (blue) or a reviewer's (grey). */
const STAGE_STATUS: Record<ReviewStageKind, ReviewStatusKind> = {
  approved: "ready",
  changes: "needs-you",
  comments: "needs-you",
  addressed: "needs-you",
  "re-requested": "needs-review",
  waiting: "needs-review",
  "no-reviewer": "needs-you",
};

function mergeStatus(
  plan: MergePlan,
  found: ReviewStatus | null,
  stage: ReviewStage | null = null,
): ReviewStatus | null {
  const why = plan.block?.message ?? plan.stackBlock;
  if (!found && plan.group !== "ready" && !why) return null;
  const status = found ?? { kind: "needs-review", label: "", detail: "", lines: [] };
  // "Its checks passed" would contradict a required check that has not.
  const own = plan.block?.kind === "checks-missing" ? "" : status.detail;
  const detail = [why, own].filter(Boolean).join("\n");
  if (plan.group === "ready") return { ...status, kind: "ready", label: "Ready to merge", detail };
  // Held up in review: say where, and what comes next.
  if (stage && (plan.block?.kind === "needs-review" || plan.block?.kind === "changes-requested")) {
    return {
      ...status,
      kind: STAGE_STATUS[stage.kind],
      label: stage.label,
      detail: [stage.next, status.detail].filter(Boolean).join("\n"),
    };
  }
  const mapped = plan.block && MERGE_STATUS[plan.block.kind];
  if (mapped) return { ...status, ...mapped, detail };
  return found && { ...found, detail };
}

/**
 * True when GitHub asks for your review only through a team: no PR on the
 * path names you directly, as assignee or as reviewer.
 */
function teamOnly(change: ChangeSummary): boolean {
  const active = change.yours.filter((pr) => pr.active);
  return (
    active.length > 0 &&
    active.every((pr) => pr.reasons.every((r) => r.kind === "review-requested" && !r.direct))
  );
}

const STATUS: Record<RunStatus, string> = {
  queued: "Queued",
  running: "Running",
  done: "Analysed",
  failed: "Failed",
};

export function ChangeList({
  changes,
  error,
  empty,
}: {
  changes: ChangeSummary[] | undefined;
  error: string | null;
  empty: string;
}) {
  if (error) return <p className="alert">{error}</p>;
  if (!changes) return null;
  if (changes.length === 0) return <div className="empty">{empty}</div>;
  return <ChangeTable rows={changes.map(changeRow)} />;
}

function changeRow(change: ChangeSummary): Row {
  const path = change.prs.map((pr) => pr.number);
  // Your PRs that GitHub still lists for you, bottom first; the button opens the lowest.
  const mine = path.filter((n) => change.yours.some((pr) => pr.active && pr.number === n));
  const active = mine[0] ?? change.yours.find((pr) => pr.active)?.number;
  return {
    key: change.id,
    href: `/changes/${change.id}`,
    title: change.title,
    note: change.yours.length > 0 ? yoursLabel(change.yours) : null,
    repo: change.repo,
    rootPr: change.rootPr,
    tipPr: change.tipPr,
    prs: change.prs,
    githubPr: active ?? change.rootPr,
    place: withMine(placeOf(mine.length > 0 ? mine : [active ?? change.rootPr], path), mine),
    status: reviewStatus(change.prs, {
      waiting: change.waiting,
      reviewed: change.yours.some((pr) => pr.reasons.some((r) => r.kind === "reviewed")),
    }),
    strata: change.status ? STATUS[change.status] : null,
    requested: requestedOf(change),
    review: {
      changeId: change.id,
      summary: change.review ?? null,
      analysing: change.status === "queued" || change.status === "running",
    },
  };
}

/**
 * When your review was requested on the PRs that still wait on you: the
 * oldest such request, with each PR's time in `detail`. Null when none has a time.
 */
export function requestedOf(change: ChangeSummary): Row["requested"] {
  const times = change.yours
    .filter((pr) => pr.active && waitsOnYou(pr.reasons))
    .flatMap((pr) =>
      pr.reasons.flatMap((r) =>
        r.kind === "review-requested" && r.requestedAt
          ? [{ number: pr.number, at: r.requestedAt }]
          : [],
      ),
    )
    .sort((a, b) => a.number - b.number);
  if (times.length === 0) return null;
  const at = times.map((t) => t.at).sort()[0] as string;
  const detail = times
    .map((t) => `#${t.number}: review requested ${formatDateTime(t.at)}`)
    .join("\n");
  return { at, detail };
}

export interface Row {
  key: string;
  /** Where the row goes; null when `onOpen` does the work instead. */
  href: string | null;
  onOpen?: () => void;
  title: string;
  note: string | null;
  repo: string;
  rootPr: number;
  tipPr: number | null;
  prs: PathPr[];
  /** Whose the marked PRs are: ones that ask for your review, or your own. */
  mineKind?: "asks" | "yours";
  /** For a stack with forks: the PRs of its default path, bottom first. Else `prs` is the path. */
  path?: number[];
  /** The PR the GitHub button opens. */
  githubPr: number;
  /** Where the row's PRs sit in the path, as "2/4" or "2, 3/4"; "–/4" when none of them is yours. */
  place: {
    label: string;
    detail: string;
    positions: number[];
    /** The row's PRs that are yours, by number. */
    numbers: number[];
    total: number;
  } | null;
  status: ReviewStatus | null;
  strata: string | null;
  /** When your review was requested, for the Requested column. */
  requested?: { at: string; detail: string } | null;
  /** On Your PRs: which group the row is in, and the Merge action. */
  merge?: RowMerge;
  /** For a row that is a Change: Strata's review of it, and Run review. */
  review?: RowReview;
  /** On Your PRs: open review comments from people on your PRs in the row. */
  comments?: RowComments;
}

export interface RowMerge {
  plan: MergePlan;
  /** Your open PRs with what a merge needs, by number. */
  prs: Map<number, AuthoredPr>;
  /** Presses Merge: your PRs to merge, bottom first. */
  onMerge: (prs: AuthoredPr[]) => void;
  /** The PRs of this row merging now. */
  sending: number[];
  /** True while any merge on the page runs. */
  busy: boolean;
  /** What went wrong with this row's last merge or re-request. */
  error: string | null;
  /** Presses Re-request on a PR's box: people to ask to review it again. */
  onReRequest: (pr: number, logins: string[]) => void;
  /** The PR of this row whose re-request is being sent. */
  reRequesting: number | null;
}

/** The place, with only the PRs that ask for you marked as yours. */
function withMine(place: Row["place"], mine: number[]): Row["place"] {
  return place && { ...place, numbers: place.numbers.filter((n) => mine.includes(n)) };
}

/** Where `prs` sit on `path`, bottom first, counted from 1. */
function placeOf(prs: number[], path: number[]): Row["place"] {
  const at = prs.filter((n) => path.includes(n));
  if (at.length === 0) return null;
  const positions = at.map((n) => path.indexOf(n) + 1);
  return {
    label: `${ranges(positions)}/${path.length}`,
    positions,
    numbers: at,
    total: path.length,
    detail: at
      .map((n, i) => `#${n} is PR ${positions[i]} of ${path.length} in the stack.`)
      .join(" "),
  };
}

/** Positions as runs: [2, 3, 4, 6] is "2–4, 6". */
export function ranges(positions: number[]): string {
  const sorted = [...new Set(positions)].sort((a, b) => a - b);
  const runs: string[] = [];
  for (let i = 0; i < sorted.length; i++) {
    const start = sorted[i] as number;
    let end = start;
    while (sorted[i + 1] === end + 1) end = sorted[++i] as number;
    runs.push(end === start ? `${start}` : `${start}–${end}`);
  }
  return runs.join(", ");
}

/** The tallest the drawing gets, in px; a long stack gets thinner bars. */
const GLYPH_HEIGHT = 28;

/** The stack as a small column of bars, tip on top, your PRs filled. */
export function StackGlyph({ positions, total }: { positions: number[]; total: number }) {
  if (total < 2) return null;
  const gap = total > 12 ? 0.5 : 1;
  const bar = Math.max(1, Math.min(5, (GLYPH_HEIGHT - gap * (total - 1)) / total));
  return (
    <span aria-hidden="true" className="flex w-3 shrink-0 flex-col-reverse" style={{ gap }}>
      {Array.from({ length: total }, (_, i) => (
        <span
          // biome-ignore lint/suspicious/noArrayIndexKey: one bar per position, which never moves.
          key={i}
          data-mine={positions.includes(i + 1) || undefined}
          className={`block rounded-[1px] ${positions.includes(i + 1) ? "bg-accent" : "bg-line-2"}`}
          style={{ height: bar }}
        />
      ))}
    </span>
  );
}

export const TONE: Record<ReviewStatusKind, string> = {
  "needs-you": "text-accent",
  ready: "text-add",
  "changes-requested": "text-del",
  "checks-failed": "text-del",
  draft: "text-faint",
  merged: "text-faint",
  closed: "text-faint",
  reviewed: "text-muted",
  "needs-review": "text-muted",
};

/** A PR number that opens the PR on GitHub in a new tab, not the Change. */
export function PrLink({ repo, number }: { repo: string; number: number }) {
  return (
    <a
      href={prUrl(repo, number)}
      target="_blank"
      rel="noreferrer"
      title={`Open #${number} on GitHub`}
      className="hover:text-text hover:underline"
    >
      #{number}
    </a>
  );
}

/** The text in the search box: every table on the page shows only the rows that match it. */
export const SearchContext = createContext("");

/** Table or one of the trial grids, for every list on the page. */
const LayoutContext = createContext<HomeLayout>("table");

/** Filters the page's lists by PR number ("123", "#123") or by text. "/" puts the cursor in it. */
export function SearchBox({
  query,
  onChange,
}: {
  query: string;
  onChange: (query: string) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (event.key !== "/" || event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest("input, textarea, select, [contenteditable='true']")) return;
      event.preventDefault();
      input.current?.focus();
    };
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  }, []);
  return (
    <div className="relative -mb-4 max-w-md">
      <span className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-faint">
        <Icon name="search" />
      </span>
      <input
        ref={input}
        type="search"
        aria-label="Search the Changes and stacks"
        placeholder="Search by PR number or text"
        className="field w-full pr-16 pl-8"
        value={query}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== "Escape") return;
          if (query) onChange("");
          else event.currentTarget.blur();
        }}
      />
      <span className="absolute top-1/2 right-2 flex -translate-y-1/2 items-center">
        {query ? (
          <button
            type="button"
            aria-label="Clear the search"
            title="Clear the search"
            className="inline-flex size-6 cursor-pointer items-center justify-center rounded-md text-faint hover:bg-active hover:text-text"
            onClick={() => {
              onChange("");
              input.current?.focus();
            }}
          >
            <Icon name="x" />
          </button>
        ) : (
          <kbd title="Type / to go to the search">/</kbd>
        )}
      </span>
    </div>
  );
}

function rowMatches(row: Row, query: string): boolean {
  return matchesSearch(
    {
      title: row.title,
      repo: row.repo,
      note: row.note,
      numbers: [
        row.rootPr,
        ...(row.tipPr === null ? [] : [row.tipPr]),
        ...row.prs.map((pr) => pr.number),
      ],
      text: [
        ...row.prs.flatMap((pr) => [pr.title, pr.author, pr.headRef, pr.baseRef]),
        row.status?.label,
        row.strata,
      ],
    },
    query,
  );
}

/**
 * Changes or stacks as a table: what, who, when opened, when your review was
 * requested (only when a row has that), review status, Strata's run, GitHub.
 */
function ChangeTable({ rows: all, mergeColumn }: { rows: Row[]; mergeColumn?: boolean }) {
  const [, navigate] = useLocation();
  const query = useContext(SearchContext);
  const rows = all.filter((row) => rowMatches(row, query));
  const withRequested = all.some((row) => row.requested);
  // A Merge column only where a row can merge, or says why its merge failed.
  const withMerge =
    mergeColumn ??
    all.some(
      (row) =>
        row.merge && (row.merge.plan.stack || row.merge.plan.single !== null || row.merge.error),
    );
  const withReview = all.some((row) => row.review);
  const layout = useContext(LayoutContext);
  const queryClient = useQueryClient();
  // The first rows' Changes are read ahead, so opening one shows it at once.
  usePrefetchAhead(rows.map((row) => row.href));
  if (rows.length === 0 && all.length > 0) {
    return <div className="empty">Nothing matches your search.</div>;
  }
  if (layout === "rows") return <ChangeGrid rows={rows} />;
  return (
    <div className="list overflow-x-auto">
      <table
        className="w-full table-fixed border-collapse text-left"
        style={{
          minWidth: (withRequested ? 936 : withMerge ? 1016 : 840) + (withReview ? 80 : 0),
        }}
      >
        <colgroup>
          <col />
          <col className="w-32" />
          <col className="w-24" />
          <col className="w-24" />
          {withRequested && <col className="w-24" />}
          <col className="w-40" />
          <col className={withReview ? "w-48" : "w-28"} />
          {withMerge && <col className="w-44" />}
          <col className="w-10" />
        </colgroup>
        <thead className="text-[14px] text-faint">
          <tr className="border-b border-line">
            <th className="px-3 py-2 font-normal">Change</th>
            <th className="px-3 py-2 font-normal">Author</th>
            <th className="px-3 py-2 font-normal">In stack</th>
            <th className="px-3 py-2 font-normal">Opened</th>
            {withRequested && <th className="px-3 py-2 font-normal">Requested</th>}
            <th className="px-3 py-2 font-normal">Status</th>
            <th className="px-3 py-2 font-normal">Strata</th>
            {withMerge && (
              <th className="px-3 py-2 font-normal">
                <span className="sr-only">Merge</span>
              </th>
            )}
            <th className="px-3 py-2 font-normal">
              <span className="sr-only">GitHub</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => {
            const authors = [...new Set(row.prs.flatMap((pr) => pr.author ?? []))];
            const opened = row.prs
              .map((pr) => pr.createdAt)
              .filter(Boolean)
              .sort()[0];
            return (
              <tr
                key={row.key}
                className="cursor-pointer border-b border-line last:border-b-0 hover:bg-hover"
                onPointerEnter={() => prefetchHref(queryClient, row.href)}
                onFocus={() => prefetchHref(queryClient, row.href)}
                onClick={(event) => {
                  if ((event.target as Element).closest("a, button")) return;
                  if (row.href) navigate(row.href);
                  else row.onOpen?.();
                }}
              >
                <td className="min-w-0 px-3 py-2.5">
                  {row.href ? (
                    <Link href={row.href} className="block truncate font-medium text-text">
                      {row.title}
                    </Link>
                  ) : (
                    <button
                      type="button"
                      onClick={row.onOpen}
                      className="block w-full truncate text-left font-medium text-text"
                    >
                      {row.title}
                    </button>
                  )}
                  <span className="block truncate text-[14px] text-faint">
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
                    {row.note && <span className="ml-2 text-muted">{row.note}</span>}
                  </span>
                </td>
                <td
                  className="truncate px-3 py-2.5 text-[14px] text-muted"
                  title={authors.join(", ")}
                >
                  {authors.join(", ")}
                </td>
                <td
                  className="px-3 py-2.5 font-mono text-[14px] text-muted"
                  title={row.place?.detail}
                >
                  {row.place && (
                    <span className="flex items-center gap-2 whitespace-nowrap">
                      <StackGlyph positions={row.place.positions} total={row.place.total} />
                      {row.place.label}
                    </span>
                  )}
                </td>
                <td className="px-3 py-2.5 text-[14px] text-muted" title={opened}>
                  {opened ? ago(opened) : ""}
                </td>
                {withRequested && (
                  <td className="px-3 py-2.5 text-[14px] text-muted" title={row.requested?.detail}>
                    {row.requested ? ago(row.requested.at) : ""}
                  </td>
                )}
                <td
                  className={`truncate px-3 py-2.5 text-[14px] ${row.status ? TONE[row.status.kind] : ""}`}
                  title={row.status?.detail}
                >
                  {row.status?.label}
                </td>
                <td className="min-w-0 px-3 py-2.5">
                  {row.review && !row.review.analysing && row.strata !== "Failed" ? (
                    <TableReview review={row.review} prs={row.prs} />
                  ) : (
                    row.strata && <span className="pill">{row.strata}</span>
                  )}
                </td>
                {withMerge && (
                  <td className="min-w-0 px-3 py-2.5">
                    {row.merge && <TableMerge merge={row.merge} />}
                  </td>
                )}
                <td className="px-2 py-2.5 text-right">
                  <a
                    href={prUrl(row.repo, row.githubPr)}
                    target="_blank"
                    rel="noreferrer"
                    aria-label={`Open #${row.githubPr} on GitHub`}
                    title={`Open #${row.githubPr} on GitHub`}
                    className="inline-flex size-7 items-center justify-center rounded-md text-faint hover:bg-active hover:text-text"
                  >
                    <Icon name="external" />
                  </a>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
