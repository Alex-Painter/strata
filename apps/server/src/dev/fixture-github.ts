/**
 * A stand-in GitHub for driving the app with no token or network. It builds
 * the engine's demo repo (acme/app) plus one stack that needs a restack and a
 * branch whose files the inspect rules flag, serves their PRs from a GraphQL
 * endpoint, and leaves the repo on disk for Strata to fetch from. The verify skill starts it with
 * `strata-verify up --github fixture`; point a dev server at it with
 * DEV_GITHUB_GRAPHQL_URL and DEV_GIT_REMOTE.
 *
 *   node --import tsx src/dev/fixture-github.ts [port]
 *
 * Prints `READY <graphql url> <git remote>` once it's listening, and deletes
 * the repo when stopped.
 *
 * It lists #4 and #10 as asking something of the token's user, and #3 as
 * reviewed by them, for the assignment search. It accepts approvals from
 * Strata's Approve action and keeps them in memory until it stops. #12 to
 * #16 are the token user's own, for Your PRs; a merge from Strata squashes
 * the branch onto main in the repo on disk.
 *
 * It also stands in for Claude at POST /v1/messages (fixture-claude.ts): point
 * DEV_ANTHROPIC_BASE_URL at its origin, set any ANTHROPIC_API_KEY, and turn on
 * sendCodeToAnthropic for acme/app in the data folder's settings.
 *
 * Two requests act as #10's author, for a second review round: POST /push/10
 * puts a new commit on it (and on #11, rebased onto it), and POST /reply/10
 * with { to, body } answers a comment that Strata sent.
 *
 * POST /pr/<n> with { state?, isDraft?, reviewDecision? } changes a PR as if
 * someone did it on GitHub, for live updates. A PR it closes or merges stays
 * in the open-PR searches, as GitHub's lagging search index does.
 */
import { createServer } from "node:http";
import { demoRepo, prNode, StackRepo } from "@strata/engine/testing";
import { fixtureChat, fixtureClaude, fixtureReview, sseOf } from "./fixture-claude.js";
import { fixtureSkills } from "./fixture-skills.js";

const remote = await StackRepo.create();
const demo = await demoRepo(remote);

// One more stack, with review and CI states and some code to read across
// several layers: #10 is behind #9, and #11 is a draft on top.
const lines = (...values: string[]) => `${values.join("\n")}\n`;
await remote.write(
  "b9",
  {
    "app/forecast_cache.py": lines(
      "from datetime import timedelta",
      "",
      "TTL = timedelta(hours=1)",
      "",
      "",
      "def cache_key(account_id: str) -> str:",
      '    return f"forecast:{account_id}"',
    ),
    "migrations/0042_forecast_cache.sql": lines(
      "create table forecast_cache (",
      "  account_id text primary key,",
      "  payload jsonb not null,",
      "  built_at timestamptz not null",
      ");",
    ),
  },
  "main",
);
const h10 = await remote.write(
  "b10",
  {
    "app/jobs/warm_cache.py": lines(
      "from app.forecast_cache import cache_key",
      "",
      "",
      "async def warm_all(accounts, cache, forecasts):",
      "    for account in accounts:",
      "        cache.set(cache_key(account.id), await forecasts.build(account))",
    ),
    "tests/test_warm_cache.py": lines(
      "from app.forecast_cache import cache_key",
      "",
      "",
      "def test_cache_key():",
      '    assert cache_key("a1") == "forecast:a1"',
    ),
    "uv.lock": lines(
      "version = 1",
      "",
      "[[package]]",
      'name = "apscheduler"',
      'version = "3.11.0"',
    ),
  },
  "b9",
);
// #11 also passes the TTL through, rewriting two of #10's lines.
const h11 = await remote.write(
  "b11",
  {
    "app/jobs/warm_cache.py": lines(
      "from app.forecast_cache import TTL, cache_key",
      "",
      "",
      "async def warm_all(accounts, cache, forecasts):",
      "    for account in accounts:",
      "        cache.set(cache_key(account.id), await forecasts.build(account), ttl=TTL)",
    ),
    "web/admin/CacheStats.tsx": lines(
      "export function CacheStats({ hits, misses }: { hits: number; misses: number }) {",
      "  const rate = hits + misses === 0 ? 0 : hits / (hits + misses);",
      "  return <p>Forecast cache hit rate: {Math.round(rate * 100)}%</p>;",
      "}",
    ),
  },
  "b10",
);
// #9 moves on after #10 branched from it.
const h9 = await remote.write("b9", {
  "app/forecast_cache.py": lines(
    "from datetime import timedelta",
    "",
    "TTL = timedelta(hours=6)",
    "",
    "",
    "def cache_key(account_id: str) -> str:",
    '    return f"forecast:v2:{account_id}"',
  ),
});
for (const [n, oid] of [
  [9, h9],
  [10, h10],
  [11, h11],
] as const) {
  await remote.holdPr(n, oid);
}
// A branch with no PR, for a range whose files the inspect rules flag:
// acme/app@main...inspect-demo.
await remote.write(
  "inspect-demo",
  {
    "app/auth/permissions.py": lines(
      "def can_see_forecast(user, account) -> bool:",
      "    return user.account_id == account.id",
    ),
    "migrations/0043_archive_sessions.sql": lines(
      "delete from sessions where expires_at < now() - interval '90 days';",
    ),
    "tests/test_permissions.py": lines(
      "def test_other_accounts_are_hidden(user, other_account):",
      "    assert not can_see_forecast(user, other_account)",
    ),
    "docs/retention.md": lines("# Retention", "", "Sessions are kept for 90 days."),
  },
  "main",
);
const rollup = (state: string) => ({ nodes: [{ commit: { statusCheckRollup: { state } } }] });
// Each reviewer's latest review: a person (maya) and a bot, with no avatar
// URL, so the app draws their initials and the page makes no outside request.
const reviewer = (login: string, state: string, bot = false) => ({
  state,
  author: { __typename: bot ? "Bot" : "User", login, avatarUrl: null },
});
const reviewers = (...nodes: ReturnType<typeof reviewer>[]) => ({ nodes });
// Comments on the PR and its review threads: resolved first, then open ones.
const talk = (general: number, resolved: number[], open: number[]) => ({
  comments: { totalCount: general },
  reviewThreads: {
    totalCount: resolved.length + open.length,
    nodes: [
      ...resolved.map((n) => ({ isResolved: true, comments: { totalCount: n } })),
      ...open.map((n) => ({ isResolved: false, comments: { totalCount: n } })),
    ],
  },
});
demo.github.prs.push(
  prNode(9, h9, {
    ...talk(1, [2, 1], []),
    title: "Cache forecasts per account",
    reviewDecision: "APPROVED",
    commits: rollup("SUCCESS"),
    additions: 42,
    deletions: 7,
    // 12 of its lines are tests, so its box says +30 −7.
    files: { nodes: [{ path: "tests/test_cache.py", additions: 12, deletions: 0 }] },
    reviewers: reviewers(reviewer("maya", "APPROVED"), reviewer("review-bot", "APPROVED", true)),
    updatedAt: "2026-10-01T00:50:00Z",
  }),
  prNode(10, h10, {
    ...talk(0, [], [1]),
    title: "Warm the forecast cache nightly",
    baseRefName: "b9",
    reviewDecision: "REVIEW_REQUIRED",
    commits: rollup("PENDING"),
    additions: 18,
    deletions: 3,
    reviewers: reviewers(reviewer("review-bot", "COMMENTED", true)),
    updatedAt: "2026-10-01T00:45:00Z",
  }),
  prNode(11, h11, {
    title: "Show cache hit rates in the admin page",
    baseRefName: "b10",
    isDraft: true,
    commits: rollup("FAILURE"),
    additions: 120,
    deletions: 0,
    reviewers: reviewers(),
    updatedAt: "2026-10-01T00:46:00Z",
  }),
);
for (const pr of demo.github.prs) {
  if (pr.number === 2)
    Object.assign(pr, { reviewDecision: "APPROVED", commits: rollup("SUCCESS") });
  if (pr.number === 3) {
    Object.assign(pr, { reviewDecision: "CHANGES_REQUESTED", commits: rollup("FAILURE") });
  }
}

// The verify bot's own open PRs, for the Your PRs page and its Merge buttons:
// #12 → #13, both approved by a person with passing CI, so the stack can
// merge; #14 alone, also ready; #15 still waits for a review; #16 is a draft;
// #17 looks ready, but the branch rule's required check "CI success" never ran on it;
// #18 had maya's comments, all resolved now, so it waits on a re-request.
const own = { author: { login: "verify-bot" } };
const approvedByMaya = reviewers(reviewer("maya", "APPROVED"));
const h12 = await remote.write(
  "b12",
  { "app/health.py": lines("def health() -> dict:", '    return {"ok": True}') },
  "main",
);
const h13 = await remote.write(
  "b13",
  { "web/admin/Health.tsx": lines("export const Health = () => <p>OK</p>;") },
  "b12",
);
const h14 = await remote.write(
  "b14",
  { "app/webhooks/retry.py": lines("BACKOFF_SECONDS = [1, 5, 30, 120]") },
  "main",
);
const h15 = await remote.write(
  "b15",
  { "app/jobs/forecast_job.py": lines("NAME = 'forecast-nightly'") },
  "main",
);
const h17 = await remote.write(
  "b17",
  { "app/forecast/labels.py": lines("BUILT_IN = 'Amount (CRM)'") },
  "main",
);
const h18 = await remote.write(
  "b18",
  { "app/mcp/forecasting.py": lines("TOOLS = ['set_quota', 'set_seats']") },
  "main",
);
const h19 = await remote.write(
  "b19",
  {
    "app/sync/batch.py": lines(
      "def send_all(rows):",
      "    for i in range(0, len(rows) - 50, 50):",
      "        send(rows[i : i + 50])",
    ),
  },
  "main",
);
const h16 = await remote.write(
  "b16",
  { "web/charts/README.md": lines("# Charts", "", "Trying a new chart library.") },
  "main",
);
for (const [n, oid] of [
  [12, h12],
  [13, h13],
  [14, h14],
  [15, h15],
  [16, h16],
  [17, h17],
  [18, h18],
  [19, h19],
] as const) {
  await remote.holdPr(n, oid);
}
demo.github.prs.push(
  prNode(12, h12, {
    ...talk(2, [3, 1], [2]),
    ...own,
    title: "Add a health check endpoint",
    reviewDecision: "APPROVED",
    commits: rollup("SUCCESS"),
    additions: 2,
    deletions: 0,
    reviewers: approvedByMaya,
    updatedAt: "2026-10-01T00:30:00Z",
  }),
  prNode(13, h13, {
    ...own,
    title: "Show the health check on the admin page",
    baseRefName: "b12",
    reviewDecision: "APPROVED",
    commits: rollup("SUCCESS"),
    additions: 1,
    deletions: 0,
    reviewers: approvedByMaya,
    updatedAt: "2026-10-01T00:31:00Z",
  }),
  prNode(14, h14, {
    ...talk(0, [1], []),
    ...own,
    title:
      "Retry webhook deliveries with a backoff instead of dropping them after the first failure",
    reviewDecision: "APPROVED",
    commits: rollup("SUCCESS"),
    additions: 1,
    deletions: 0,
    reviewers: approvedByMaya,
    updatedAt: "2026-10-01T00:32:00Z",
  }),
  prNode(15, h15, {
    ...talk(1, [], []),
    ...own,
    title: "Rename the nightly forecast job",
    reviewDecision: "REVIEW_REQUIRED",
    commits: rollup("PENDING"),
    additions: 1,
    deletions: 0,
    reviewers: reviewers(),
    updatedAt: "2026-10-01T00:33:00Z",
  }),
  prNode(16, h16, {
    ...own,
    title: "Try a new chart library",
    isDraft: true,
    additions: 3,
    deletions: 0,
    reviewers: reviewers(),
    updatedAt: "2026-10-01T00:34:00Z",
  }),
  prNode(17, h17, {
    ...own,
    title: "Label the built-in amount like the CRM field it reads",
    reviewDecision: "APPROVED",
    commits: rollup("SUCCESS"),
    additions: 1,
    deletions: 0,
    reviewers: approvedByMaya,
    updatedAt: "2026-10-01T00:35:00Z",
  }),
);
demo.github.prs.push(
  prNode(18, h18, {
    ...talk(1, [2, 1], []),
    ...own,
    title: "Let admins configure forecasting from MCP",
    reviewDecision: "REVIEW_REQUIRED",
    commits: rollup("SUCCESS"),
    additions: 1,
    deletions: 0,
    reviewers: reviewers(reviewer("maya", "COMMENTED"), reviewer("review-bot", "COMMENTED", true)),
    updatedAt: "2026-10-01T00:36:00Z",
  }),
);
// #19 has maya's open comments: a bug, a question, a nit and one on code that
// changed since, plus a bot's thread that Your PRs leaves out. #12's open
// thread is kim's, and the author replied last, so it waits on kim.
demo.github.prs.push(
  prNode(19, h19, {
    ...talk(0, [1], [1, 1, 1, 2, 1]),
    ...own,
    title: "Batch CRM writes so a sync of a big account does not time out",
    reviewDecision: "REVIEW_REQUIRED",
    commits: rollup("SUCCESS"),
    additions: 3,
    deletions: 0,
    reviewers: reviewers(reviewer("maya", "COMMENTED"), reviewer("lint-bot", "COMMENTED", true)),
    updatedAt: "2026-10-01T00:37:00Z",
  }),
);
const said = (by: string, body: string, at: string, bot = false) => ({ by, body, at, bot });
demo.github.openThreads = {
  12: [
    {
      id: "PRRT_12a",
      path: "app/health.py",
      line: 2,
      hunk: '@@ -0,0 +1,2 @@\n+def health() -> dict:\n+    return {"ok": True}',
      comments: [
        said("kim", "Should this also check the database connection?", "2026-10-01T00:40:00Z"),
        said("verify-bot", "Good idea. I will add it in a follow-up.", "2026-10-01T00:41:00Z"),
      ],
    },
  ],
  19: [
    {
      id: "PRRT_19a",
      path: "app/sync/batch.py",
      line: 2,
      hunk: "@@ -0,0 +1,3 @@\n+def send_all(rows):\n+    for i in range(0, len(rows) - 50, 50):",
      comments: [
        said(
          "maya",
          "This drops the last batch when the count isn't a multiple of 50, so CRM rows are lost.",
          "2026-10-01T00:42:00Z",
        ),
      ],
    },
    {
      id: "PRRT_19b",
      path: "app/sync/batch.py",
      line: 3,
      comments: [said("maya", "Could you add a test for the retry path?", "2026-10-01T00:43:00Z")],
    },
    {
      id: "PRRT_19c",
      path: "app/sync/batch.py",
      line: 1,
      comments: [said("maya", "nit: `send_all` → `send_in_batches`", "2026-10-01T00:44:00Z")],
    },
    {
      id: "PRRT_19d",
      path: "app/sync/batch.py",
      line: 1,
      outdated: true,
      comments: [
        said("maya", "Log the batch size so we can tune it later.", "2026-10-01T00:45:00Z"),
        said("maya", "Not urgent, it can wait.", "2026-10-01T00:46:00Z"),
      ],
    },
    {
      id: "PRRT_19e",
      path: "app/sync/batch.py",
      line: 2,
      comments: [said("lint-bot", "Line too long.", "2026-10-01T00:47:00Z", true)],
    },
    {
      id: "PRRT_19f",
      path: "app/sync/batch.py",
      line: 3,
      resolved: true,
      comments: [said("maya", "Use a constant for 50.", "2026-10-01T00:41:00Z")],
    },
  ],
};
// GitHub blocks #17: the rule wants "CI success", and only "build" ran.
demo.github.mergeState[17] = "BLOCKED";
demo.github.requiredChecks = ["CI success"];
demo.github.checkRuns[17] = [{ name: "build", conclusion: "SUCCESS" }];
// A merge through the fake squashes the branch onto main, as GitHub does.
// The reviewer's skills repo, for the Review process page.
demo.github.skillRepos["Alex-Painter/skills"] = fixtureSkills();
demo.github.onMerge = (pr, trunk) => remote.squashMerge(pr.headRefName, trunk);

// What GitHub lists for the verify bot, for the assignment search (strata-verify
// up --assigned acme/app): #10 in the middle of #9-#11 through a team, the
// lone #4 by name, and #3, which it has reviewed already.
demo.github.viewer = "verify-bot";
demo.github.requests = {
  3: { reviewedBy: ["verify-bot"] },
  4: { assignees: ["verify-bot"] },
  10: { teams: [{ slug: "acme/backend", members: ["verify-bot"] }] },
};

// What each PR of #9-#11 carries as proof, for the Verification sections:
// #9 passes, with a bot verdict and before/after screenshots that this server
// serves; #10's CI still runs, and its body has a walk, a gap and manual steps;
// #11's tests fail while its body says they pass, and it shows no picture of
// its admin page.
const run = (name: string, conclusion: string | null, status = "COMPLETED") => ({
  __typename: "CheckRun" as const,
  name,
  status,
  conclusion,
  detailsUrl: `https://github.com/acme/app/actions/runs/1/job/${name.length}`,
  startedAt: "2026-10-01T00:40:00Z",
  completedAt: status === "COMPLETED" ? "2026-10-01T00:44:00Z" : null,
  checkSuite: { app: { name: "GitHub Actions" }, workflowRun: null },
});
const headCommit = (oid: string, contexts: ReturnType<typeof run>[]) => ({
  nodes: [
    {
      commit: {
        oid,
        committedDate: "2026-10-01T00:30:00Z",
        statusCheckRollup: { contexts: { nodes: contexts } },
        deployments: null,
      },
    },
  ],
});
const verdictReview = (oid: string) => ({
  author: { __typename: "Bot", login: "airspeed-dev-bot" },
  state: "COMMENTED",
  body: `<!-- airspeed-verdict {"head_sha":"${oid}","risk":"medium","reason":"The PR adds a cache table and a key format.","findings":0,"complete":true,"has_blocking_findings":false} -->`,
  submittedAt: "2026-10-01T00:48:00Z",
  url: "https://github.com/acme/app/pull/9#pullrequestreview-1",
  commit: { oid },
});
demo.github.verification = {
  9: {
    body: [
      "## Why",
      "",
      "Big accounts wait 4 seconds for the forecast page. A cache per account makes it fast.",
      "",
      "## Verification",
      "",
      "- `uv run pytest tests/` passed.",
      "",
      "## Screenshots",
      "",
      "Before: the forecast page loads in 4 seconds.",
      "",
      "![](ORIGIN/assets/before.svg)",
      "",
      "After: the forecast page loads from the cache.",
      "",
      "![](ORIGIN/assets/after.svg)",
    ].join("\n"),
    lastEditedAt: "2026-10-01T00:50:00Z",
    commits: headCommit(h9, [run("Backend CI / Unit tests", "SUCCESS"), run("Lint", "SUCCESS")]),
    reviews: { nodes: [verdictReview(h9)] },
    latestReviews: {
      nodes: [
        {
          author: { __typename: "User", login: "maya" },
          state: "APPROVED",
          submittedAt: "2026-10-01T00:49:00Z",
          url: "https://github.com/acme/app/pull/9#pullrequestreview-2",
          commit: { oid: h9 },
        },
      ],
    },
  },
  10: {
    body: [
      "## Testing",
      "",
      "### Manual testing",
      "",
      "1. Seed three accounts.",
      "2. Run the job. It gives `warm-cache accounts=3 failures=0`.",
      "",
      "Not run: the job on a real account with 10,000 deals.",
    ].join("\n"),
    lastEditedAt: "2026-10-01T00:50:00Z",
    commits: headCommit(h10, [
      run("Backend CI / Unit tests", null, "IN_PROGRESS"),
      run("Lint", "SUCCESS"),
    ]),
  },
  11: {
    body: "## Verification\n\n- Backend unit tests and `tsc` pass locally.\n",
    lastEditedAt: "2026-10-01T00:50:00Z",
    commits: headCommit(h11, [
      run("Frontend CI / Test", "FAILURE"),
      run("Lint", "SUCCESS"),
      run("Deploy preview", "SKIPPED"),
    ]),
  },
};

// The fixture's clock starts on 1 Oct 2026. Move every timestamp so the newest
// is an hour ago, keeping the PRs inside the 90 days Strata reads.
const newest = Math.max(...demo.github.prs.map((pr) => Date.parse(pr.updatedAt)));
const shift = Date.now() - 3_600_000 - newest;
demo.github.prs = demo.github.prs.map((pr) => shiftTimes(pr, shift));
demo.github.verification = shiftTimes(demo.github.verification, shift);
// The team was asked for #10's review 30 minutes ago, after the PRs opened.
const asked = demo.github.requests[10];
if (asked) asked.requestedAt = new Date(Date.now() - 30 * 60_000).toISOString();

// Two small pictures for #9's screenshots.
const picture = (label: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180"><rect width="320" height="180" fill="#e5e5e5"/><text x="160" y="96" font-family="sans-serif" font-size="20" text-anchor="middle">${label}</text></svg>`;

/** A new commit on #10 that adds a test, with #11 rebased onto it. */
async function pushToTen() {
  const before = await remote.tip("b10");
  const test = lines(
    "from app.forecast_cache import cache_key",
    "",
    "",
    "def test_cache_key():",
    '    assert cache_key("a1") == "forecast:v2:a1"',
    "",
    "",
    "def test_cache_keys_differ():",
    '    assert cache_key("a1") != cache_key("a2")',
  );
  const heads = {
    10: await remote.write("b10", { "tests/test_warm_cache.py": test }),
    11: await remote.rebase("b11", "b10", before),
  };
  for (const [n, oid] of Object.entries(heads)) {
    await remote.holdPr(Number(n), oid);
    const pr = demo.github.prs.find((node) => node.number === Number(n));
    if (pr) Object.assign(pr, { headRefOid: oid, updatedAt: new Date().toISOString() });
  }
}

const server = createServer(async (req, res) => {
  const asset = req.method === "GET" ? /^\/assets\/(before|after)\.svg$/.exec(req.url ?? "") : null;
  if (asset) {
    res
      .writeHead(200, { "content-type": "image/svg+xml" })
      .end(picture(asset[1] === "before" ? "Before: 4 s" : "After: from the cache"));
    return;
  }
  if (req.method === "POST" && req.url === "/push/10") {
    await pushToTen();
    res.writeHead(204).end();
    return;
  }
  if (req.method === "POST" && req.url === "/reply/10") {
    const parts: Buffer[] = [];
    for await (const chunk of req) parts.push(chunk as Buffer);
    const { to, body } = JSON.parse(Buffer.concat(parts).toString("utf8"));
    demo.github.replies[10] = [...(demo.github.replies[10] ?? []), { to, by: "alex", body }];
    res.writeHead(204).end();
    return;
  }
  const change = req.method === "POST" ? /^\/pr\/(\d+)$/.exec(req.url ?? "") : null;
  if (change) {
    const parts: Buffer[] = [];
    for await (const chunk of req) parts.push(chunk as Buffer);
    const { state, isDraft, reviewDecision } = JSON.parse(Buffer.concat(parts).toString("utf8"));
    const pr = demo.github.prs.find((node) => node.number === Number(change[1]));
    if (!pr) {
      res.writeHead(404).end();
      return;
    }
    if (state !== undefined) pr.state = state;
    // As GitHub's search index does for a while, keep listing it as open.
    if (state !== undefined && state !== "OPEN") demo.github.staleSearch.add(pr.number);
    if (isDraft !== undefined) pr.isDraft = isDraft;
    if (reviewDecision !== undefined) pr.reviewDecision = reviewDecision;
    pr.updatedAt = new Date().toISOString();
    res.writeHead(204).end();
    return;
  }
  if (req.method !== "POST" || (req.url !== "/graphql" && req.url !== "/v1/messages")) {
    res.writeHead(404).end();
    return;
  }
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  if (req.url === "/v1/messages") {
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (body.stream) {
      res
        .writeHead(200, { "content-type": "text/event-stream" })
        .end(sseOf(fixtureReview(body) ?? fixtureChat(body)));
      return;
    }
    const answer = fixtureClaude(body);
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(answer));
    return;
  }
  try {
    const { query, variables } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const data = await demo.github.graphql(query, variables ?? {});
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data }));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    res
      .writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify({ errors: [{ message }] }));
  }
});

server.listen(Number(process.argv[2] ?? 0), "127.0.0.1", () => {
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const body = demo.github.verification[9]?.body;
  if (body) {
    (demo.github.verification[9] as { body: string }).body = body.replaceAll(
      "ORIGIN",
      `http://127.0.0.1:${port}`,
    );
  }
  console.log(`READY http://127.0.0.1:${port}/graphql ${remote.dir}`);
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, async () => {
    server.close();
    await remote.remove();
    process.exit(0);
  });
}

function shiftTimes<T>(value: T, ms: number): T {
  if (typeof value === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(value)) {
    return new Date(Date.parse(value) + ms).toISOString().replace(/\.\d{3}Z$/, "Z") as T;
  }
  if (Array.isArray(value)) return value.map((item) => shiftTimes(item, ms)) as T;
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, shiftTimes(item, ms)]),
    ) as T;
  }
  return value;
}
