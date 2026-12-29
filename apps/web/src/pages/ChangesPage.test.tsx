import type {
  AssignedStatus,
  AuthoredPr,
  ChangeSummary,
  StackPrSummary,
  StackSummary,
} from "@strata/core/model";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ChangesPage, ranges, requestedOf, YoursPage } from "./ChangesPage";

const change = (id: string, fields: Partial<ChangeSummary>): ChangeSummary => ({
  id,
  title: `Change ${id}`,
  repo: "acme/app",
  input: `acme/app#${id}`,
  status: "done",
  origin: "added",
  yours: [],
  waiting: false,
  rootPr: Number(id),
  tipPr: Number(id),
  prs: [],
  review: null,
  createdAt: "2026-10-01T00:00:00Z",
  updatedAt: "2026-10-01T00:00:00Z",
  ...fields,
});
const seenAt = "2026-10-01T00:00:00Z";
const list: ChangeSummary[] = [
  change("3", {
    origin: "assigned",
    waiting: true,
    rootPr: 2,
    prs: [2, 3].map((number) => ({
      number,
      author: "sam",
      createdAt: seenAt,
      state: "open" as const,
      draft: false,
      review: null,
      checks: null,
    })),
    yours: [
      {
        number: 3,
        reasons: [
          {
            kind: "review-requested",
            direct: false,
            teams: ["acme/backend"],
            requestedAt: "2026-10-01T09:30:00Z",
          },
        ],
        active: true,
        seenAt,
      },
    ],
  }),
  // Opened by hand from #20's stack.
  change("20", { rootPr: 20, tipPr: 21 }),
  change("6", {
    origin: "assigned",
    yours: [{ number: 6, reasons: [{ kind: "reviewed" }], active: true, seenAt }],
  }),
  // Asked of you, and approved, so it no longer waits on you.
  change("12", {
    origin: "assigned",
    prs: [
      {
        number: 12,
        author: "kim",
        createdAt: seenAt,
        state: "open" as const,
        draft: false,
        review: "approved" as const,
        checks: null,
      },
    ],
    yours: [
      {
        number: 12,
        reasons: [{ kind: "review-requested", direct: true, teams: [] }],
        active: true,
        seenAt,
      },
    ],
  }),
  // The search made #2 → #4 before #3's review moved to a longer path.
  change("8", { origin: "assigned", rootPr: 2, tipPr: 4 }),
];
const pr = (number: number, fields: Partial<StackPrSummary> = {}) =>
  ({ number, title: `PR ${number}`, author: "sam", state: "open", ...fields }) as StackPrSummary;
const stack = (root: number, prs: StackPrSummary[]) =>
  ({
    id: `s${root}`,
    repo: "acme/app",
    root,
    prs,
    defaultPath: prs.map((pr) => pr.number),
    paths: [prs.map((pr) => pr.number)],
    updatedAt: seenAt,
  }) as unknown as StackSummary;
const stacks = {
  repo: "acme/app",
  readAt: seenAt,
  refreshing: true,
  stacks: [
    // #2-#3 is yours (waiting), #5-#6 too (reviewed): neither is listed again.
    stack(2, [pr(2), pr(3)]),
    stack(5, [pr(5), pr(6)]),
    stack(20, [pr(20), pr(21)]),
    stack(30, [pr(30, { author: "kim" }), pr(31)]),
    // Yours: listed under "Your PRs and stacks", not with the others.
    stack(50, [
      pr(50, {
        author: "alex",
        additions: 12,
        deletions: 3,
        comments: { total: 5, threads: 2, resolved: 1 },
        reviewers: [
          { login: "maya", avatarUrl: null, bot: false, state: "approved" },
          { login: "ci-bot", avatarUrl: null, bot: true, state: "commented" },
        ],
      }),
      // Only a bot approved: it still waits for a person.
      pr(51, {
        author: "alex",
        comments: { total: 3, threads: 3, resolved: 3 },
        reviewers: [{ login: "ci-bot", avatarUrl: null, bot: true, state: "approved" }],
      }),
    ]),
    // All merged: not open, so not listed.
    stack(40, [pr(40, { state: "merged" }), pr(41, { state: "merged" })]),
  ],
};
const mine = (number: number) => ({
  number,
  title: `My PR ${number}`,
  url: `https://github.com/acme/app/pull/${number}`,
  author: "alex",
  state: "open" as const,
  draft: number === 60,
  createdAt: seenAt,
  updatedAt: seenAt,
  review: null,
  checks: null,
});
// Newest first: #51 and #50 share a stack; #60 is alone.
const authored: { repo: string; viewer: string; prs: AuthoredPr[] } = {
  repo: "acme/app",
  viewer: "alex",
  prs: [mine(51), mine(60), mine(50)],
};
let status: AssignedStatus;
const posts: string[] = [];

beforeEach(() => {
  // Most tests read the table; the rows have their own test.
  localStorage.setItem("strata-layout-review", JSON.stringify("table"));
  localStorage.setItem("strata-layout-yours", JSON.stringify("table"));
  status = {
    repos: ["acme/app"],
    running: false,
    progress: null,
    lastFinishedAt: null,
    errors: ["acme/app#9: no luck"],
  };
  posts.length = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === "POST" && url === "/api/changes") {
        posts.push(`${url} ${init.body}`);
        return Response.json({ change: change("60", {}) }, { status: 201 });
      }
      if (init?.method === "POST" && url === "/api/repos/acme/app/merge") {
        posts.push(`${url} ${init.body}`);
        return Response.json({
          results: [
            { number: 50, ok: true, url: "https://github.com/acme/app/pull/50" },
            { number: 51, ok: false, error: "GitHub did not merge #51. Base branch was modified." },
          ],
        });
      }
      if (init?.method === "POST" && url.endsWith("/review-runs")) {
        posts.push(url);
        return Response.json({ latest: null, run: null }, { status: 202 });
      }
      if (init?.method === "POST") {
        posts.push(url);
        status = { ...status, running: true, progress: "Searching acme/app" };
        return Response.json(status, { status: 202 });
      }
      if (url === "/api/assigned") return Response.json(status);
      if (url === "/api/changes") return Response.json(list);
      if (url === "/api/repos/acme/app/stacks") return Response.json(stacks);
      if (url === "/api/repos/acme/app/authored") return Response.json(authored);
      return Response.json({ error: "Not found." }, { status: 404 });
    }),
  );
});
afterEach(() => {
  localStorage.clear();
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

const flush = () => act(() => new Promise((resolve) => setTimeout(resolve, 20)));

/** Renders a page and gives helpers to read its sections. */
async function show(page: "review" | "yours") {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const me = { login: "alex", name: null, avatarUrl: null };
  act(() =>
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        {page === "review" ? <ChangesPage me={me} /> : <YoursPage me={me} />}
      </QueryClientProvider>,
    ),
  );
  await flush();
  await flush();
  const section = (heading: string) =>
    container.querySelector(`section[aria-labelledby="${heading}"]`) as HTMLElement;
  const rows = (heading: string) =>
    [...section(heading).querySelectorAll("tbody tr")].map((tr) => [
      tr.querySelector("a")?.getAttribute("href"),
      tr.textContent,
    ]);
  return { container, root, section, rows };
}

it("lists what waits on your review and what is approved, and searches on request", async () => {
  const { container, root, section, rows } = await show("review");

  const waiting = section("waiting-h");
  expect(rows("waiting-h")).toHaveLength(1);
  expect(waiting.textContent).toContain("#3 review requested from acme/backend");
  expect(waiting.textContent).toContain("Needs your review");
  expect(waiting.querySelector('td[title="#3 is PR 2 of 2 in the stack."]')?.textContent).toBe(
    "2/2",
  );
  expect(waiting.textContent).toContain("acme/app#9: no luck");
  // When your review was requested, next to when the PRs were opened.
  expect([...waiting.querySelectorAll("th")].map((th) => th.textContent)).toContain("Requested");
  const requested = waiting.querySelector('td[title^="#3: review requested"]');
  expect(requested?.textContent).toMatch(/ago$|\d{4}$/);
  expect(requested?.getAttribute("title")).toMatch(/^#3: review requested 1 Oct 2026, \d\d:\d\d$/);

  // Changes you reviewed before are on the Reviewed page, not here.
  expect(section("assigned-h")).toBeNull();
  expect(container.textContent).not.toContain("#6 reviewed by you");
  // Each PR number opens that PR on GitHub in a new tab, and does not open the Change.
  const numbers = [...waiting.querySelectorAll('a[title^="Open #"]')].filter((a) =>
    a.textContent?.startsWith("#"),
  );
  expect(numbers.map((a) => a.getAttribute("href"))).toEqual(
    expect.arrayContaining([
      "https://github.com/acme/app/pull/2",
      "https://github.com/acme/app/pull/3",
    ]),
  );
  expect(numbers.every((a) => a.getAttribute("target") === "_blank")).toBe(true);
  const before = location.pathname;
  // jsdom cannot open a tab: stop the link itself, and let the click reach the row.
  numbers[0]?.addEventListener("click", (event) => event.preventDefault());
  act(() => (numbers[0] as HTMLAnchorElement).click());
  expect(location.pathname).toBe(before);

  // Approved Changes you were on are in a list that starts closed.
  // The Change added by hand (#20) is on its repo's Stacks page instead.
  const approved = section("approved-h");
  const toggle = approved.querySelector("button[aria-expanded]") as HTMLButtonElement;
  expect(toggle.textContent).toBe("▸Approved1");
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(rows("approved-h")).toHaveLength(0);
  act(() => toggle.click());
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  expect(rows("approved-h").map(([href]) => href)).toEqual(["/changes/12"]);
  expect(container.textContent).not.toContain("Added by you");

  // Your own PRs and the repo's other stacks are on other pages.
  expect(section("yours-h")).toBeNull();
  expect(container.textContent).not.toContain("Other stacks");

  // #3 asks only acme/backend, one of your teams: the toggle hides it.
  const teams = [...waiting.querySelectorAll("label")]
    .find((l) => l.textContent?.startsWith("Show team requests"))
    ?.querySelector("input") as HTMLInputElement;
  expect(teams.checked).toBe(true);
  act(() => teams.click());
  expect(rows("waiting-h")).toHaveLength(0);
  expect(waiting.textContent).toContain("Show team requests (1 hidden)");
  act(() => teams.click());
  expect(rows("waiting-h")).toHaveLength(1);

  const refresh = [...waiting.querySelectorAll("button")].find(
    (b) => b.textContent === "Refresh",
  ) as HTMLButtonElement;
  act(() => refresh.click());
  await flush();
  expect(posts).toEqual(["/api/assigned/search"]);
  expect(waiting.textContent).toContain("Searching acme/app");

  act(() => root.unmount());
});

it("lists your own PRs with their stacks on their own page, in Open and Draft", async () => {
  const { root, section, rows } = await show("yours");
  // No header over the whole list: only the groups.
  expect(document.body.textContent).not.toContain("Your PRs and stacks");
  expect(section("yours-ready")).toBeNull();
  // Your own PRs: #50 and #51 as one stack row under Open, #60, a draft, alone under Draft.
  const open = rows("yours-open");
  expect(open).toHaveLength(1);
  expect(section("yours-open").querySelector("h2")?.textContent).toContain("Open1");
  expect(open[0]?.[0]).toBe("/repos/acme/app#stack-50");
  expect(open[0]?.[1]).toContain("1–2/2");
  // The stack as bars, tip on top: both of #50's stack are yours.
  const glyph = section("yours-open").querySelector("tbody tr td:nth-child(3) [aria-hidden]");
  expect(glyph?.children).toHaveLength(2);
  expect(glyph?.querySelectorAll("[data-mine]")).toHaveLength(2);
  expect(open[0]?.[1]).toContain("Not analysed");
  const drafts = rows("yours-draft");
  expect(drafts).toHaveLength(1);
  expect(drafts[0]?.[1]).toContain("My PR 60");
  expect(drafts[0]?.[1]).toContain("Draft");
  expect(section("yours-draft").querySelector("tbody tr:last-child a")?.getAttribute("href")).toBe(
    "https://github.com/acme/app/pull/60",
  );
  // No review requests here, so no Requested column; nothing can merge, so no Merge button.
  expect(document.body.textContent).not.toContain("Requested");
  expect(document.body.textContent).not.toContain("Merge");
  // Selecting a lone PR of yours makes its Change.
  const lone = [...section("yours-draft").querySelectorAll("tbody button")].find(
    (b) => b.textContent === "My PR 60",
  ) as HTMLButtonElement;
  act(() => lone.click());
  await flush();
  expect(posts).toContain('/api/changes {"input":"acme/app#60"}');
  act(() => root.unmount());
});

it("puts a stack that can merge under Ready to merge, with Merge on its lowest PR and Merge stack", async () => {
  const ready = (number: number, base: string) => ({
    ...mine(number),
    review: "approved" as const,
    checks: "success" as const,
    reviewers: [{ login: "maya", avatarUrl: null, bot: false, state: "approved" as const }],
    merge: {
      headOid: `h${number}`,
      headRef: `b${number}`,
      baseRef: base,
      onTrunk: base === "main",
      mergeable: "mergeable" as const,
    },
  });
  const before = authored.prs;
  authored.prs = [ready(51, "b50"), mine(60), ready(50, "main")];
  try {
    // Rows: the lowest PR's box has Merge, the next one has none; the row has Merge stack.
    localStorage.setItem("strata-layout-yours", JSON.stringify("rows"));
    const view = await show("yours");
    const stack = view.section("yours-ready").querySelector("article") as HTMLElement;
    const buttons = [...stack.querySelectorAll("button")].map((b) => b.textContent);
    expect(buttons).toEqual(["Merge stack (2)", "Merge"]);
    act(() => view.root.unmount());
    document.body.innerHTML = "";

    localStorage.setItem("strata-layout-yours", JSON.stringify("table"));
    const { root, section, rows } = await show("yours");
    expect(rows("yours-ready")).toHaveLength(1);
    expect(section("yours-open")).toBeNull();
    expect(rows("yours-draft")).toHaveLength(1);
    const button = [...section("yours-ready").querySelectorAll("button")].find((b) =>
      b.textContent?.startsWith("Merge stack"),
    ) as HTMLButtonElement;
    // The first press only asks; nothing goes to GitHub yet.
    act(() => button.click());
    expect(button.textContent).toBe("Confirm merge of 2 PRs");
    expect(posts.some((p) => p.includes("/merge"))).toBe(false);
    act(() => button.click());
    await flush();
    expect(posts).toContain(
      '/api/repos/acme/app/merge {"prs":[{"number":50,"headOid":"h50"},{"number":51,"headOid":"h51"}]}',
    );
    // #50 merged and #51 did not: the row says both.
    expect(document.body.textContent).toContain(
      "Merged #50. GitHub did not merge #51. Base branch was modified.",
    );
    act(() => root.unmount());
  } finally {
    authored.prs = before;
  }
});

it("shows each stack as a row of PR boxes, the trunk PR on the left, by default", async () => {
  localStorage.clear();
  const { container, root } = await show("yours");
  const switcher = container.querySelector('fieldset[aria-label="Layout"]') as HTMLElement;
  const rows = switcher.querySelector('button[aria-pressed="true"]');
  expect(rows?.textContent).toBe("Rows");
  // #50 → #51 is one row: #50, on the trunk, first.
  const stack = [...container.querySelectorAll("article")].find((a) =>
    a.textContent?.includes("PR 50"),
  ) as HTMLElement;
  // A box's hover lists its facts, joined by " · ".
  const boxes = [...stack.querySelectorAll("[title*=' · ']")].map((b) => b.getAttribute("title"));
  expect(boxes.map((t) => t?.split(" ")[0])).toEqual(["#50", "#51"]);
  // Each box says what GitHub says about that PR.
  // A person's approval counts; a bot's alone does not.
  expect(boxes[0]).toContain("Approved by a person");
  expect(boxes[1]).toContain("Waits for a person's review");
  expect(boxes[0]).toContain("yours");
  // A box shows its lines, its reviewers (a bot's avatar is square) and a GitHub link.
  const first = stack.querySelector("[title*=' · ']") as HTMLElement;
  expect(first.textContent).toContain("+12 −3");
  // Comments: open review threads read as a step still to do.
  expect(first.textContent).toContain("1 of 2 threads resolved · 5 comments");
  expect(stack.textContent).toContain("3 comments, all resolved");
  // Every PR in the row is yours, so no box says so.
  expect(stack.textContent).not.toContain("Yours");
  const faces = [...first.querySelectorAll("[title*='approved'] > span")];
  expect(faces.map((f) => f.textContent)).toEqual(["m", "c"]);
  expect(faces.map((f) => f.hasAttribute("data-bot"))).toEqual([false, true]);
  expect(first.querySelector("[title*='approved']")?.getAttribute("title")).toBe(
    "maya approved\nci-bot (bot) commented",
  );
  expect(first.querySelector('a[aria-label="Open #50 on GitHub"]')?.getAttribute("href")).toBe(
    "https://github.com/acme/app/pull/50",
  );
  // A PR read before Strata kept its lines shows none.
  const second = stack.querySelectorAll("[title*=' · ']")[1] as HTMLElement;
  expect(second.textContent).not.toMatch(/\+\d/);
  expect(first.querySelector('[role="img"][aria-label="Approved by a person"] svg')).not.toBeNull();
  // Waiting for a person is an icon, named for screen readers and on hover.
  expect(
    second.querySelector('[role="img"][aria-label="Waits for a person\'s review"] svg'),
  ).not.toBeNull();
  expect(second.textContent).not.toContain("Needs a person");
  expect(stack.textContent).not.toContain("Review");
  // The lone #60 is a row with one box.
  const lone = [...container.querySelectorAll("article")].find((a) =>
    a.textContent?.includes("My PR 60"),
  ) as HTMLElement;
  expect(lone.querySelectorAll("[title*=' · ']")).toHaveLength(1);
  // The choice is kept for this page.
  const table = [...switcher.querySelectorAll("button")].find((b) => b.textContent === "Table");
  act(() => (table as HTMLButtonElement).click());
  expect(container.querySelector("tbody tr")).not.toBeNull();
  expect(localStorage.getItem("strata-layout-yours")).toBe('"table"');
  act(() => root.unmount());
});

it("shows Strata's review of each PR in its box, and starts one from the row", async () => {
  localStorage.clear();
  const open = (number: number, headOid: string) => ({
    number,
    title: `PR ${number}`,
    author: "sam",
    createdAt: seenAt,
    state: "open" as const,
    draft: false,
    review: null,
    checks: null,
    headOid,
  });
  const reviewed = change("70", {
    origin: "assigned",
    waiting: true,
    rootPr: 70,
    tipPr: 72,
    prs: [open(70, "a70"), open(71, "b71"), open(72, "c72")],
    yours: [{ number: 72, reasons: [{ kind: "assignee" }], active: true, seenAt }],
    review: {
      run: null,
      round: {
        number: 1,
        at: seenAt,
        prs: [
          { pr: 70, head: "a70", skipped: null, open: 0, fixNow: 0, ticked: 0, posted: 0 },
          { pr: 71, head: "a71", skipped: null, open: 2, fixNow: 1, ticked: 1, posted: 0 },
          { pr: 72, head: "c72", skipped: null, open: 3, fixNow: 1, ticked: 1, posted: 0 },
        ],
      },
    },
  });
  list.push(reviewed);
  try {
    const { container, root } = await show("review");
    const row = [...container.querySelectorAll("article")].find((a) =>
      a.textContent?.includes("Change 70"),
    ) as HTMLElement;
    const boxes = [...row.querySelectorAll("[title*=' · ']")] as HTMLElement[];
    expect(boxes.map((b) => b.querySelector("li[title^='Strata review']")?.textContent)).toEqual([
      "No findings",
      // #71 has new commits since the review read it.
      "New commits since the review",
      "3 findings, 1 fix now",
    ]);
    // A Change that Strata has not reviewed says so in each open PR's box.
    const plain = [...container.querySelectorAll("article")].find((a) =>
      a.textContent?.includes("Change 3"),
    ) as HTMLElement;
    expect(plain.textContent).toContain("No Strata review yet");
    expect(plain.textContent).toContain("Run review");
    // One press starts a review of the new commits, without opening the Change.
    const button = [...row.querySelectorAll("button")].find(
      (b) => b.textContent === "Review new commits",
    ) as HTMLButtonElement;
    await act(async () => button.click());
    await flush();
    expect(posts).toContain("/api/changes/70/review-runs");
    act(() => root.unmount());
  } finally {
    list.pop();
  }
});

it("filters every list by PR number or by text", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  act(() =>
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <ChangesPage me={{ login: "alex", name: null, avatarUrl: null }} />
      </QueryClientProvider>,
    ),
  );
  await flush();
  await flush();

  const box = container.querySelector('input[type="search"]') as HTMLInputElement;
  const type = (value: string) =>
    act(() => {
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      set?.call(box, value);
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
  const shown = () =>
    [...container.querySelectorAll("tbody tr a:first-child")]
      .map((a) => a.getAttribute("href"))
      .filter((href) => href?.startsWith("/"));
  const section = (heading: string) =>
    container.querySelector(`section[aria-labelledby="${heading}"]`) as HTMLElement;

  // "/" puts the cursor in the box.
  act(() => {
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "/", bubbles: true }));
  });
  expect(document.activeElement).toBe(box);

  // A number matches any PR in the row, with or without "#".
  // Open the Approved list so its rows show too.
  act(() => (section("approved-h").querySelector("button") as HTMLButtonElement).click());
  type("#12");
  expect(shown()).toEqual(["/changes/12"]);
  expect(section("waiting-h").textContent).toContain("Nothing matches your search.");
  type("#3");
  expect(shown()).toEqual(["/changes/3"]);

  // Text matches titles and authors, without regard to case.
  type("SAM");
  expect(shown()).toEqual(["/changes/3"]);
  type("change 12");
  expect(shown()).toEqual(["/changes/12"]);

  // Escape clears the search, and every row comes back.
  act(() => {
    box.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });
  expect(box.value).toBe("");
  expect(shown()).toEqual(["/changes/3", "/changes/12"]);
  act(() => root.unmount());
});

it("writes positions in the stack as runs", () => {
  expect(ranges([2, 3, 4, 5, 6, 7, 8, 9])).toBe("2–9");
  expect(ranges([1, 3, 4, 6])).toBe("1, 3–4, 6");
  expect(ranges([5])).toBe("5");
});

it("shows the oldest request that still waits on you, with each PR's time", () => {
  const asked = (requestedAt?: string) => ({
    kind: "review-requested" as const,
    direct: true,
    teams: [],
    ...(requestedAt ? { requestedAt } : {}),
  });
  const result = requestedOf(
    change("9", {
      yours: [
        { number: 9, reasons: [asked("2026-10-03T10:00:00Z")], active: true, seenAt },
        { number: 7, reasons: [asked("2026-10-02T10:00:00Z")], active: true, seenAt },
        // Merged or no longer asked: not counted.
        { number: 5, reasons: [asked("2026-09-01T10:00:00Z")], active: false, seenAt },
        // Reviewed, and asked only through a team since: it does not wait on you.
        {
          number: 4,
          reasons: [{ kind: "reviewed" }, { ...asked("2026-09-02T10:00:00Z"), direct: false }],
          active: true,
          seenAt,
        },
        { number: 8, reasons: [asked()], active: true, seenAt },
      ],
    }),
  );
  expect(result?.at).toBe("2026-10-02T10:00:00Z");
  expect(result?.detail.split("\n").map((line) => line.split(":")[0])).toEqual(["#7", "#9"]);
  expect(
    requestedOf(change("6", { yours: [{ number: 6, reasons: [asked()], active: true, seenAt }] })),
  ).toBeNull();
});
