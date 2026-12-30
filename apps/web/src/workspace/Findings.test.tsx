import type {
  ApprovalState,
  ChangeReport,
  ReviewComment,
  ReviewFinding,
  ReviewRound,
  ReviewRunsResponse,
} from "@strata/core/model";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ApprovalsView } from "./Approve";
import { FindingList, StackReview, suggestVerdict } from "./Findings";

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
  method: null,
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

/** Both PRs of the path, each open to your approval. */
const both = (approve: ApprovalsView["approve"] = () => {}): ApprovalsView => ({
  ...approvals({ kind: "can-approve" }),
  data: {
    viewer: "alex",
    prs: [2, 3].map((number) => ({
      number,
      url: "",
      analysedHead: HEAD,
      liveHead: HEAD,
      review: null,
      state: { kind: "can-approve" as const },
    })),
  },
  approve,
});
const pendingOn = (pr: number, findingId: string): ReviewComment => ({
  id: `cmt_${findingId}`,
  changeId: "chg_1",
  pr,
  path: "app/cache.py",
  line: 1,
  side: "RIGHT",
  body: "b",
  messageId: null,
  findingId,
  commitOid: HEAD,
  state: "pending",
  url: null,
  createdAt: "2026-12-23T10:00:00Z",
});

let runs: ReviewRunsResponse;
let comments: ReviewComment[];
let reviews: unknown[];
let ticks: unknown[];
let starts: number;
let refusal: string | null;
beforeEach(() => {
  runs = { latest: null, run: null };
  comments = [];
  reviews = [];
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
      if (url === "/api/changes/chg_1/comments") return Response.json(comments);
      if (url === "/api/changes/chg_1/review") {
        const body = JSON.parse(String(init?.body));
        reviews.push(body);
        return Response.json({ url: "u", event: body.event, posted: [], approvals: both().data });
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

const stack = (view?: ApprovalsView, onScope: (pr: number | null) => void = () => {}) => (
  <StackReview
    changeId="chg_1"
    report={report}
    approvals={view}
    onCite={() => {}}
    onScope={onScope}
  />
);

it("says there is no review yet, and offers to run one", async () => {
  const container = await mount(stack(both()));
  expect(container.textContent).toContain("No review yet.");
  expect(button("Run review")).toBeDefined();
  expect(container.querySelector(".send-bar")).toBeNull();
});

it("lists every PR's findings on the stack, grouped and coloured by what to do", async () => {
  runs.latest = round(
    [
      finding("a", { verdict: "skip" }),
      finding("b", { verdict: "follow-up", pr: 3 }),
      finding("c", { verdict: "follow-up", nature: "product", pr: 3 }),
      finding("d"),
    ],
    {
      leftOut: [{ title: "Slow query", reason: "The code it names is not in this Change." }],
      changed: "The cache key has a version.",
    },
  );
  const scoped: Array<number | null> = [];
  const container = await mount(stack(both(), (n) => scoped.push(n)));
  const groups = [...container.querySelectorAll<HTMLElement>(".finding-group")];
  expect(groups.map((g) => [g.dataset.kind, g.querySelector("h3")?.textContent])).toEqual([
    ["fix-now", "Fix now1· Ticked for you"],
    ["call", "Your call1· A product question"],
    ["follow-up", "Follow-up1· Can wait"],
    ["skip", "Skip1· Not worth a comment"],
  ]);
  expect(groups[1]?.textContent).toContain("Title c");
  expect(container.textContent).toContain("4 open findings · round 1");
  expect(container.textContent).toContain("1 finding left out by the checks");
  expect(container.textContent).toContain("The cache key has a version.");
  // Which PR a finding is on is a small link, not a place to go first.
  act(() => button("#3")?.click());
  expect(scoped).toEqual([3]);
});

it("suggests Comment while a ticked Fix now finding is open, and sends each PR its comments", async () => {
  runs.latest = round([finding("a"), finding("b", { verdict: "follow-up", pr: 3 })]);
  comments = [pendingOn(2, "a"), pendingOn(3, "b")];
  const container = await mount(stack(both()));
  const bar = container.querySelector(".send-bar");
  expect(bar?.textContent).toContain("2 comments to post");
  expect(bar?.textContent).toContain("on #2, #3");
  expect(bar?.textContent).toContain("Suggested: Comment. A Fix now finding is still open.");
  expect(button("Comment")?.className).toContain("primary");
  expect(button("Approve with comments")?.className).not.toContain("primary");
  await act(async () => button("Comment")?.click());
  await flush();
  expect(reviews).toEqual([
    { pr: 2, headOid: HEAD, event: "COMMENT", body: "", commentIds: ["cmt_a"] },
    { pr: 3, headOid: HEAD, event: "COMMENT", body: "", commentIds: ["cmt_b"] },
  ]);
});

it("suggests Approve when nothing ticked blocks, and approves the stack", async () => {
  runs.latest = round([finding("a"), finding("b", { verdict: "follow-up", pr: 3 })]);
  comments = [pendingOn(3, "b")];
  const sent: unknown[] = [];
  await mount(stack(both((prs, from) => sent.push([prs.map((p) => p.number), from]))));
  expect(button("Approve with comments")?.className).toContain("primary");
  act(() => button("Approve with comments")?.click());
  expect(sent).toEqual([[[2, 3], "stack"]]);
});

it("suggests a verdict from the ticks alone", () => {
  const fix = finding("a");
  const fixed = finding("b", { status: "fixed" });
  const later = finding("c", { verdict: "follow-up" });
  const all = [fix, fixed, later];
  expect(suggestVerdict(all, [])).toBe("approve");
  expect(suggestVerdict(all, [{ findingId: "c" }])).toBe("approve");
  expect(suggestVerdict(all, [{ findingId: "b" }])).toBe("approve");
  expect(suggestVerdict(all, [{ findingId: "a" }, { findingId: null }])).toBe("comment");
});
