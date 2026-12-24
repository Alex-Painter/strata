import type {
  ApprovalState,
  ChangeReport,
  ReviewFinding,
  ReviewRound,
  ReviewRunsResponse,
} from "@strata/core/model";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ApprovalsView } from "./Approve";
import { FindingList, RunReview } from "./Findings";

const HEAD = "2".repeat(40);
const hunk = {
  id: "hunk_1",
  path: "app/cache.py",
  oldStart: 1,
  oldLines: 0,
  newStart: 1,
  newLines: 1,
  header: "",
  lines: [{ kind: "add", content: "TTL = 6", newLine: 1 }],
};
const report = {
  change: { title: "Cache", hunks: [hunk], files: [] },
  parts: [],
  stack: {
    repo: "acme/app",
    selectedPath: [2, 3],
    nodes: [2, 3].map((number) => ({
      pr: { number, title: `PR ${number}`, headOid: HEAD, checks: "success", url: "" },
    })),
  },
} as unknown as ChangeReport;

const finding = (id: string, values: Partial<ReviewFinding> = {}): ReviewFinding => ({
  id,
  label: "r1-1",
  title: `Title ${id}`,
  verdict: "fix-now",
  nature: "technical",
  explanation: "The key has no version.",
  example: "e",
  solution: "s",
  impact: "i",
  comment: `Comment ${id}`,
  lenses: ["bugs"],
  status: "new",
  statusNote: null,
  anchor: { hunkId: "hunk_1", path: "app/cache.py", index: 0, text: "TTL = 6" },
  pr: 2,
  path: "app/cache.py",
  line: 1,
  side: "RIGHT",
  commitOid: HEAD,
  how: "line",
  commentState: null,
  commentUrl: null,
  ...values,
});
const round = (findings: ReviewFinding[], values: Partial<ReviewRound> = {}): ReviewRound => ({
  id: "rvw_1",
  changeId: "chg_1",
  number: 1,
  model: "claude-sonnet-5-6",
  heads: { 2: HEAD, 3: HEAD },
  skipped: [],
  leftOut: [],
  notes: [],
  changed: null,
  findings,
  createdAt: "2026-12-23T10:00:00Z",
  checkedAt: null,
  ...values,
});
const approvals = (state: ApprovalState, liveHead = HEAD): ApprovalsView => ({
  data: {
    viewer: "alex",
    prs: [{ number: 2, url: "", analysedHead: HEAD, liveHead, review: null, state }],
  },
  error: null,
  sending: [],
  results: [],
  sendError: null,
  approve: () => {},
});

let runs: ReviewRunsResponse;
let ticks: unknown[];
let starts: number;
let refusal: string | null;
beforeEach(() => {
  runs = { latest: null, run: null };
  ticks = [];
  starts = 0;
  refusal = null;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/changes/chg_1/review-runs") {
        if (init?.method === "POST") {
          if (refusal) return Response.json({ error: refusal }, { status: 409 });
          starts += 1;
          runs = {
            ...runs,
            run: { status: "running", progress: "Reading 3 files", error: null },
          };
        }
        return Response.json(runs);
      }
      if (url.startsWith("/api/findings/")) {
        const { ticked } = JSON.parse(String(init?.body));
        const id = url.split("/").at(-1);
        ticks.push([id, ticked]);
        const found = runs.latest?.findings.find((f) => f.id === id);
        if (!found) return Response.json({ error: "Not found." }, { status: 404 });
        found.commentState = ticked ? "pending" : null;
        return Response.json(found);
      }
      return Response.json([]);
    }),
  );
});
let root: Root | null = null;
afterEach(() => {
  act(() => root?.unmount());
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});
const flush = () => act(() => new Promise((resolve) => setTimeout(resolve, 20)));
async function mount(node: ReactNode) {
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  act(() =>
    root?.render(<QueryClientProvider client={new QueryClient()}>{node}</QueryClientProvider>),
  );
  await flush();
  return container;
}
const button = (label: string) =>
  [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === label);
const list = (view?: ApprovalsView, onCite: (id: string) => void = () => {}) => (
  <FindingList
    changeId="chg_1"
    report={report}
    pr={2}
    approvals={view}
    onCite={onCite}
    onScope={() => {}}
  />
);
const boxes = () => [...document.querySelectorAll<HTMLInputElement>(".finding input")];

it("starts a review only on a click, and shows how it goes", async () => {
  const container = await mount(list());
  expect(container.textContent).toContain("No review yet.");
  expect(starts).toBe(0);
  act(() => button("Run review")?.click());
  await flush();
  expect(starts).toBe(1);
  expect(container.querySelector('[role="status"]')?.textContent).toBe("Reading 3 files…");
  expect(button("Run review")).toBeUndefined();
});

it("says why a review did not start, and why the last one failed", async () => {
  runs = { latest: null, run: { status: "failed", progress: null, error: "It was too long." } };
  refusal = "#3 has new commits.";
  const container = await mount(list());
  expect(container.querySelector('[role="alert"]')?.textContent).toBe(
    "The last review failed: It was too long.",
  );
  act(() => button("Run review")?.click());
  await flush();
  expect(container.querySelector('[role="alert"]')?.textContent).toBe("#3 has new commits.");
});

it("lists only this PR's findings, and a tick adds or removes the comment", async () => {
  runs.latest = round([
    finding("a", { commentState: "pending" }),
    finding("b", { nature: "product" }),
    finding("c", { pr: 3 }),
  ]);
  const container = await mount(list(approvals({ kind: "can-approve" })));
  expect(container.textContent).toContain("Needs fixes");
  expect(container.textContent).toContain("Comment a");
  expect(container.textContent).not.toContain("Comment c");
  expect(container.querySelector('[aria-label="Title b"]')?.textContent).toContain("Product");
  expect(boxes().map((b) => b.checked)).toEqual([true, false]);
  act(() => boxes()[1]?.click());
  await flush();
  act(() => boxes()[0]?.click());
  await flush();
  expect(ticks).toEqual([
    ["b", true],
    ["a", false],
  ]);
  expect(boxes().map((b) => b.checked)).toEqual([false, true]);
});

it("shows the code a finding is about, and opens it in its layer", async () => {
  runs.latest = round([finding("a")]);
  const cited: string[] = [];
  const container = await mount(list(undefined, (id) => cited.push(id)));
  expect(container.textContent).not.toContain("TTL = 6");
  act(() => button("app/cache.py:1")?.click());
  expect(container.textContent).toContain("TTL = 6");
});

it("locks what is posted, and everything once you approved the PR", async () => {
  runs.latest = round([
    finding("a", { commentState: "posted", commentUrl: "https://github.com/x" }),
    finding("b"),
  ]);
  const container = await mount(list(approvals({ kind: "can-approve" })));
  expect(boxes().map((b) => b.disabled)).toEqual([true, false]);
  expect(container.querySelector('a[href="https://github.com/x"]')?.textContent).toBe("Posted");
  act(() => root?.unmount());
  await mount(list(approvals({ kind: "approved", url: "", at: null })));
  expect(boxes().map((b) => b.disabled)).toEqual([true, true]);
});

it("offers the new commits, and says what a later round found", async () => {
  runs.latest = round(
    [finding("a", { status: "fixed", statusNote: "The key has a version now." })],
    { number: 2 },
  );
  const moved = approvals({ kind: "head-moved", analysed: HEAD, live: "f" }, "f".repeat(40));
  const container = await mount(list(moved));
  expect(container.textContent).toContain("New commits since review.");
  expect(button("Review new commits")).toBeDefined();
  expect(container.textContent).toContain("Fixed");
  expect(container.textContent).toContain("The key has a version now.");
  expect(container.textContent).toContain("Ready to merge");
});

it("gives each PR's verdict on the Change, tip first", async () => {
  runs.latest = round([finding("a"), finding("b"), finding("c", { verdict: "follow-up", pr: 3 })], {
    skipped: [],
    leftOut: [{ title: "Slow query", reason: "The code it names is not in this Change." }],
    changed: "The cache key has a version.",
  });
  const scoped: number[] = [];
  const container = await mount(
    <RunReview changeId="chg_1" report={report} onScope={(n) => scoped.push(n)} />,
  );
  const rows = [...container.querySelectorAll(".lrow")];
  expect(rows.map((r) => r.textContent)).toEqual([
    "#3PR 3Ready to merge",
    "#2PR 2Needs fixes2 Fix now",
  ]);
  expect(container.textContent).toContain("3 open findings · round 1");
  expect(container.textContent).toContain("1 finding left out by the checks");
  expect(container.textContent).toContain("The cache key has a version.");
  act(() => (rows[1] as HTMLElement).click());
  expect(scoped).toEqual([2]);
});
