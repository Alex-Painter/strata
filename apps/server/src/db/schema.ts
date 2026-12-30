/**
 * The database schema: who can sign in, their Changes, analysis runs and the
 * reports runs produce, and chat threads. Context sources come later.
 * Change a table here, then run `pnpm --filter @strata/server db:generate` and
 * commit the migration it writes to apps/server/drizzle.
 */
import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

export const users = sqliteTable("users", {
  id: text("id").primaryKey(),
  githubId: integer("github_id").notNull().unique(),
  login: text("login").notNull(),
  name: text("name"),
  avatarUrl: text("avatar_url"),
  /** The user's GitHub OAuth token, AES-256-GCM encrypted (see auth/crypto.ts). */
  githubTokenEnc: text("github_token_enc"),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
});

export const sessions = sqliteTable(
  "sessions",
  {
    /** SHA-256 of the session token. The token itself only lives in the cookie. */
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [index("sessions_user_id_idx").on(table.userId)],
);

/**
 * A Change is one path through a stack: a bottom PR and a tip PR. Each user
 * has at most one Change per path, so asking again finds the same one.
 */
export const changes = sqliteTable(
  "changes",
  {
    id: text("id").primaryKey(),
    /** The user who added it. Not a foreign key: the dev bypass user has no row. */
    ownerId: text("owner_id").notNull(),
    /** `owner/name`. */
    repo: text("repo").notNull(),
    rootPr: integer("root_pr").notNull(),
    tipPr: integer("tip_pr").notNull(),
    /** What the user typed, as `describeInput` writes it. */
    input: text("input").notNull(),
    title: text("title").notNull(),
    /** "assigned" when the assignment search made it, "added" once the user asks for it. */
    origin: text("origin", { enum: ["added", "assigned"] })
      .notNull()
      .default("added"),
    /**
     * The path's PR heads (JSON, bottom first) when the assignment search
     * last queued a run, so it runs again only once one moves.
     */
    queuedHeads: text("queued_heads"),
    /**
     * The path's PRs as GitHub last showed them (JSON PathPr[], bottom first):
     * author, when opened, state, review and checks.
     */
    pathPrs: text("path_prs"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [
    uniqueIndex("changes_path_idx").on(table.ownerId, table.repo, table.rootPr, table.tipPr),
  ],
);

export const runs = sqliteTable(
  "runs",
  {
    id: text("id").primaryKey(),
    changeId: text("change_id")
      .notNull()
      .references(() => changes.id, { onDelete: "cascade" }),
    status: text("status", { enum: ["queued", "running", "done", "failed"] }).notNull(),
    progress: text("progress"),
    error: text("error"),
    queuedAt: integer("queued_at", { mode: "timestamp_ms" }).notNull(),
    startedAt: integer("started_at", { mode: "timestamp_ms" }),
    finishedAt: integer("finished_at", { mode: "timestamp_ms" }),
  },
  (table) => [index("runs_change_id_idx").on(table.changeId)],
);

export const reports = sqliteTable(
  "reports",
  {
    id: text("id").primaryKey(),
    changeId: text("change_id")
      .notNull()
      .references(() => changes.id, { onDelete: "cascade" }),
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    schemaVersion: integer("schema_version").notNull(),
    /** The ChangeReport as JSON. */
    body: text("body").notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [index("reports_change_id_idx").on(table.changeId)],
);

/**
 * A PR GitHub lists for a user in a repo Strata searches, and the Change for
 * its path. Kept once GitHub stops listing it (merged, closed, unassigned,
 * reviewed), with `active` false, since the Change lives on.
 */
export const assignments = sqliteTable(
  "assignments",
  {
    id: text("id").primaryKey(),
    ownerId: text("owner_id").notNull(),
    repo: text("repo").notNull(),
    pr: integer("pr").notNull(),
    /** Null until its Change is resolved, or when resolving it failed (see `error`). */
    changeId: text("change_id").references(() => changes.id, { onDelete: "set null" }),
    /** AssignedReason[] as JSON. */
    reasons: text("reasons").notNull(),
    active: integer("active", { mode: "boolean" }).notNull(),
    error: text("error"),
    firstSeenAt: integer("first_seen_at", { mode: "timestamp_ms" }).notNull(),
    lastSeenAt: integer("last_seen_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [
    uniqueIndex("assignments_pr_idx").on(table.ownerId, table.repo, table.pr),
    index("assignments_change_id_idx").on(table.changeId),
  ],
);

/**
 * An approving review that Strata sent to GitHub for a person who asked for
 * it. One row per review GitHub accepted, never changed: GitHub keeps the
 * review itself, and this is Strata's log of what it sent.
 */
export const prReviews = sqliteTable(
  "pr_reviews",
  {
    id: text("id").primaryKey(),
    ownerId: text("owner_id").notNull(),
    /** The Change the reviewer approved from; null once that Change is gone. */
    changeId: text("change_id").references(() => changes.id, { onDelete: "set null" }),
    repo: text("repo").notNull(),
    pr: integer("pr").notNull(),
    /** The GitHub login the review went out as. */
    login: text("login").notNull(),
    /** The commit the review names: the head Strata analysed. */
    commitOid: text("commit_oid").notNull(),
    url: text("url").notNull(),
    submittedAt: integer("submitted_at", { mode: "timestamp_ms" }).notNull(),
    /** APPROVE, REQUEST_CHANGES or COMMENT. */
    event: text("event", { enum: ["APPROVE", "REQUEST_CHANGES", "COMMENT"] })
      .notNull()
      .default("APPROVE"),
  },
  (table) => [index("pr_reviews_pr_idx").on(table.ownerId, table.repo, table.pr)],
);

/** A conversation with Claude about one Change. */
export const chatThreads = sqliteTable(
  "chat_threads",
  {
    id: text("id").primaryKey(),
    changeId: text("change_id")
      .notNull()
      .references(() => changes.id, { onDelete: "cascade" }),
    /** Empty until the first message names it. */
    title: text("title").notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [index("chat_threads_change_id_idx").on(table.changeId)],
);

export const chatMessages = sqliteTable(
  "chat_messages",
  {
    id: text("id").primaryKey(),
    threadId: text("thread_id")
      .notNull()
      .references(() => chatThreads.id, { onDelete: "cascade" }),
    role: text("role", { enum: ["user", "assistant"] }).notNull(),
    text: text("text").notNull(),
    /** Anchor[] as JSON. */
    anchors: text("anchors").notNull(),
    /** The report the message was asked against (its analysis.startedAt). */
    analysedAt: text("analysed_at"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    /** ChatRead[] as JSON: the tool reads behind an assistant answer. */
    reads: text("reads").notNull().default("[]"),
  },
  (table) => [index("chat_messages_thread_id_idx").on(table.threadId)],
);

/** A comment in a PR's pending review, kept until the reviewer sends the review. */
export const prComments = sqliteTable(
  "pr_comments",
  {
    id: text("id").primaryKey(),
    ownerId: text("owner_id").notNull(),
    changeId: text("change_id")
      .notNull()
      .references(() => changes.id, { onDelete: "cascade" }),
    pr: integer("pr").notNull(),
    /** Null for a comment on the PR as a whole. */
    path: text("path"),
    line: integer("line"),
    side: text("side", { enum: ["RIGHT", "LEFT"] }).notNull(),
    body: text("body").notNull(),
    /** The Ask answer that drafted it. */
    messageId: text("message_id"),
    /** The head the line refers to. */
    commitOid: text("commit_oid"),
    state: text("state", { enum: ["pending", "posted"] }).notNull(),
    /** The review it went out in. */
    url: text("url"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    /** The review finding it was made from, in the latest round. */
    findingId: text("finding_id"),
  },
  (table) => [
    index("pr_comments_change_idx").on(table.changeId, table.pr),
    index("pr_comments_finding_idx").on(table.findingId),
  ],
);

/** One review run over a Change's path, and what it read. */
export const reviewRounds = sqliteTable(
  "review_rounds",
  {
    id: text("id").primaryKey(),
    changeId: text("change_id")
      .notNull()
      .references(() => changes.id, { onDelete: "cascade" }),
    /** 1 for the first review of the Change. */
    number: integer("number").notNull(),
    status: text("status", { enum: ["running", "done", "failed"] }).notNull(),
    progress: text("progress"),
    error: text("error"),
    model: text("model").notNull().default(""),
    /** The head reviewed, by PR number, as JSON. */
    heads: text("heads").notNull().default("{}"),
    /** ReviewSeen as JSON: the hunks and comments it read. */
    seen: text("seen").notNull().default('{"hunks":[],"comments":[]}'),
    /** SkippedPr[] as JSON. */
    skipped: text("skipped").notNull().default("[]"),
    /** LeftOut[] as JSON. */
    leftOut: text("left_out").notNull().default("[]"),
    /** string[] as JSON. */
    notes: text("notes").notNull().default("[]"),
    changed: text("changed"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    finishedAt: integer("finished_at", { mode: "timestamp_ms" }),
    /** The last time a run found nothing new since this round. */
    checkedAt: integer("checked_at", { mode: "timestamp_ms" }),
    /** MethodUsed as JSON: the skills and rules the round was reviewed with. */
    method: text("method"),
  },
  (table) => [index("review_rounds_change_idx").on(table.changeId)],
);

export const reviewFindings = sqliteTable(
  "review_findings",
  {
    id: text("id").primaryKey(),
    roundId: text("round_id")
      .notNull()
      .references(() => reviewRounds.id, { onDelete: "cascade" }),
    /** Its place in the round's list. */
    position: integer("position").notNull(),
    label: text("label").notNull(),
    pr: integer("pr").notNull(),
    verdict: text("verdict", { enum: ["fix-now", "follow-up", "skip"] }).notNull(),
    nature: text("nature", { enum: ["technical", "product"] }).notNull(),
    status: text("status", { enum: ["new", "open", "fixed", "answered", "disputed"] }).notNull(),
    statusNote: text("status_note"),
    /** FindingLens[] as JSON. */
    lenses: text("lenses").notNull(),
    title: text("title").notNull(),
    explanation: text("explanation").notNull(),
    example: text("example").notNull(),
    solution: text("solution").notNull(),
    impact: text("impact").notNull(),
    /** The comment a tick adds; an edited one comes back here when it is unticked. */
    comment: text("comment").notNull(),
    /** Null for a comment on the PR as a whole. */
    path: text("path"),
    line: integer("line"),
    side: text("side", { enum: ["RIGHT", "LEFT"] }).notNull(),
    commitOid: text("commit_oid"),
    how: text("how", { enum: ["line", "near", "pr"] }).notNull(),
    /** FindingAnchor as JSON: the hunk and line in the whole-stack diff. */
    anchor: text("anchor").notNull(),
  },
  (table) => [index("review_findings_round_idx").on(table.roundId)],
);

export type User = typeof users.$inferSelect;
export type ChangeRow = typeof changes.$inferSelect;
export type RunRow = typeof runs.$inferSelect;
export type AssignmentRow = typeof assignments.$inferSelect;
export type PrReviewRow = typeof prReviews.$inferSelect;
export type ChatThreadRow = typeof chatThreads.$inferSelect;
export type ChatMessageRow = typeof chatMessages.$inferSelect;
export type PrCommentRow = typeof prComments.$inferSelect;
export type ReviewRoundRow = typeof reviewRounds.$inferSelect;
export type ReviewFindingRow = typeof reviewFindings.$inferSelect;
