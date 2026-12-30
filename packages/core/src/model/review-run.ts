/**
 * Review runs: Strata reads a whole Change the way a careful reviewer does and
 * lists what it found. The reviewer ticks the findings they agree with, and
 * each ticked finding becomes a comment in that PR's pending review.
 *
 * Findings are about the Change, not about a PR. `placeFinding` then decides,
 * from the diffs alone, which PR changed the line, so a feature split into
 * one PR or five gets the same findings.
 */
import type { LivePr } from "./approval.js";
import type { Hunk } from "./change.js";
import type { ChangeReport } from "./report.js";
import { type CommentSide, commentTarget } from "./review.js";
import type { MethodUsed } from "./review-process.js";
import type { StackPr } from "./stack.js";

export type FindingVerdict = "fix-now" | "follow-up" | "skip";

/** A product finding asks for a decision, so it is never ticked for the reviewer. */
export type FindingNature = "technical" | "product";

/** What a later round says about a finding; every finding of a first round is new. */
export type FindingStatus = "new" | "open" | "fixed" | "answered" | "disputed";

/** The pass that raised it. */
export type FindingLens = "bugs" | "quality";

/** The words of a finding, as the review wrote them. */
export interface FindingText {
  title: string;
  verdict: FindingVerdict;
  nature: FindingNature;
  explanation: string;
  example: string;
  solution: string;
  impact: string;
  /** The PR comment a tick adds: the problem, an example and the fix. */
  comment: string;
}

/**
 * The line a finding is about, kept so a rebase does not lose it: a hunk by
 * its content-derived id, and a line by its place in that hunk.
 */
export interface FindingAnchor {
  hunkId: string;
  path: string;
  /** Index into the hunk's lines; null for the hunk as a whole. */
  index: number | null;
  /** That line's text, to find it again when the hunk changed. */
  text: string | null;
}

/** Where a finding's comment goes. */
export interface FindingPlace {
  pr: number;
  /** Null for a comment on the PR as a whole. */
  path: string | null;
  line: number | null;
  side: CommentSide;
  commitOid: string | null;
  /**
   * `line`: the line itself. `near`: the nearest changed line in its hunk.
   * `pr`: the PR as a whole, with the file and line named in the comment.
   */
  how: "line" | "near" | "pr";
}

export interface ReviewFinding extends FindingText, FindingPlace {
  id: string;
  /** Such as "r1-3": the round that first found it, and its number there. */
  label: string;
  status: FindingStatus;
  /** Why the later round gave this status. */
  statusNote: string | null;
  lenses: FindingLens[];
  anchor: FindingAnchor;
  /** The comment made from it, if any: ticked while pending, then posted. */
  commentState: "pending" | "posted" | null;
  /** The review it went out in. */
  commentUrl: string | null;
}

export interface SkippedPr {
  pr: number;
  reason: string;
}

/** A finding the checks removed, with the reason. */
export interface LeftOut {
  title: string;
  reason: string;
}

export interface ReviewRound {
  id: string;
  changeId: string;
  /** 1 for the first review, 2 for the next. */
  number: number;
  model: string;
  /** The head reviewed, by PR number. */
  heads: Record<string, string>;
  skipped: SkippedPr[];
  leftOut: LeftOut[];
  /** What the run could not read, such as the PR comments. */
  notes: string[];
  /** For a later round: what changed since the last one. */
  changed: string | null;
  findings: ReviewFinding[];
  createdAt: string;
  /** When Strata last looked and found nothing new to review. */
  checkedAt: string | null;
  /** The skills and rules the round was reviewed with; null for a round from before Strata kept them. */
  method: MethodUsed | null;
}

export interface ReviewRunsResponse {
  /** The last review that finished. */
  latest: ReviewRound | null;
  /** The run going now, or the last one when it failed. */
  run: { status: "running" | "failed"; progress: string | null; error: string | null } | null;
}

/** One PR in a Change's last review, for the lists. */
export interface PrReviewSummary {
  pr: number;
  /** The head the review read; null when the review left it out or did not have it. */
  head: string | null;
  /** Why the review left it out, such as "You approved it." */
  skipped: string | null;
  /** Findings still open: not fixed and not answered. */
  open: number;
  /** Of those, the technical ones that say Fix now; a product finding is the reviewer's call. */
  fixNow: number;
  /** Comments ticked and waiting to go out with your review. */
  ticked: number;
  /** Comments already on GitHub. */
  posted: number;
}

/** Where a Change's review stands, for the lists, read from Strata's own data alone. */
export interface ReviewSummary {
  /** The run going now, or the last one when it failed. */
  run: ReviewRunsResponse["run"];
  /** The last review that finished; null before the first. */
  round: { number: number; at: string; prs: PrReviewSummary[] } | null;
}

const NOT_REVIEWED = "No Strata review yet";

export type PrReviewStateKind =
  | "none"
  | "running"
  | "skipped"
  | "moved"
  | "clean"
  | "findings"
  | "fix-now";

/**
 * One PR's review, as a box in the lists shows it. `head` is the PR's head as
 * GitHub shows it now; when it is not the one reviewed, the review is out of date.
 */
export function prReviewState(
  review: ReviewSummary | null,
  pr: number,
  head: string | undefined,
): { kind: PrReviewStateKind; label: string; detail: string } {
  if (review?.run?.status === "running") {
    const step = review.run.progress ?? "Starting the review";
    return { kind: "running", label: "Reviewing", detail: step };
  }
  const round = review?.round;
  const seen = round?.prs.find((p) => p.pr === pr);
  if (!round || !seen) {
    return { kind: "none", label: NOT_REVIEWED, detail: "Strata has not reviewed this PR." };
  }
  if (seen.skipped) {
    return { kind: "skipped", label: "Left out of the review", detail: seen.skipped };
  }
  if (!seen.head) {
    return { kind: "none", label: NOT_REVIEWED, detail: "Strata has not reviewed this PR." };
  }
  if (head && head !== seen.head) {
    return {
      kind: "moved",
      label: "New commits since the review",
      detail: `Strata reviewed ${seen.head.slice(0, 7)}; the PR is now at ${head.slice(0, 7)}.`,
    };
  }
  const extras = [
    seen.ticked > 0 ? `${seen.ticked} ticked` : null,
    seen.posted > 0 ? `${seen.posted} on GitHub` : null,
  ].filter(Boolean);
  const detail = [`Round ${round.number}`, ...extras].join(", ");
  if (seen.open === 0) return { kind: "clean", label: "No findings", detail };
  const count = `${seen.open} finding${seen.open === 1 ? "" : "s"}`;
  if (seen.fixNow > 0) {
    return { kind: "fix-now", label: `${count}, ${seen.fixNow} fix now`, detail };
  }
  return { kind: "findings", label: count, detail };
}

export interface TickFindingRequest {
  ticked: boolean;
}

export type PrReviewVerdict = "ready" | "ready-when-green" | "needs-fixes";

export const PR_REVIEW_VERDICT: Record<PrReviewVerdict, string> = {
  ready: "Ready to merge",
  "ready-when-green": "Ready to merge when CI is green",
  "needs-fixes": "Needs fixes",
};

export const FINDING_VERDICT: Record<FindingVerdict, string> = {
  "fix-now": "Fix now",
  "follow-up": "Follow-up",
  skip: "Skip",
};

export const FINDING_STATUS: Record<FindingStatus, string> = {
  new: "New",
  open: "Still open",
  fixed: "Fixed",
  answered: "Answered",
  disputed: "Disputed",
};

/** True while the finding still asks for something. */
export function isLive(finding: Pick<ReviewFinding, "status">): boolean {
  return finding.status !== "fixed" && finding.status !== "answered";
}

/** Only new technical Fix now findings start ticked; the reviewer decides on the rest. */
export function startsTicked(
  finding: Pick<ReviewFinding, "verdict" | "nature" | "status">,
): boolean {
  return (
    finding.verdict === "fix-now" && finding.nature === "technical" && finding.status === "new"
  );
}

export function prReviewVerdict(
  findings: Pick<ReviewFinding, "pr" | "verdict" | "status">[],
  pr: number,
  checks: StackPr["checks"],
): PrReviewVerdict {
  const blocked = findings.some((f) => f.pr === pr && f.verdict === "fix-now" && isLive(f));
  if (blocked) return "needs-fixes";
  return checks === "failure" || checks === "pending" ? "ready-when-green" : "ready";
}

/**
 * Why a review run leaves a PR out; null when it reviews it. A PR you
 * approved is never reviewed again, even when it has new commits.
 */
export function reviewSkip(pr: Pick<LivePr, "state" | "viewerReview">): string | null {
  if (pr.state !== "open") return `It is ${pr.state}.`;
  return pr.viewerReview?.state === "approved" ? "You approved it." : null;
}

const VERDICT_ORDER: Record<FindingVerdict, number> = { "fix-now": 0, "follow-up": 1, skip: 2 };

/** Fix now first, then Follow-up, then Skip; the order inside each stays. */
export function byVerdict<T extends Pick<FindingText, "verdict">>(findings: readonly T[]): T[] {
  return [...findings].sort((a, b) => VERDICT_ORDER[a.verdict] - VERDICT_ORDER[b.verdict]);
}

/**
 * Turns the line a review named into an anchor. The hunk comes from the diffs
 * in the report, so a finding always has evidence; null means the review named
 * nothing that the Change touches.
 */
export function anchorFinding(
  report: ChangeReport,
  named: { hunk: string | null; path: string | null; line: number | null; side: CommentSide },
): FindingAnchor | null {
  const all = reviewHunks(report);
  const inPath = named.path === null ? [] : all.filter((h) => h.path === named.path);
  const byId = all.filter((h) => h.id === named.hunk);
  // The line decides between two hunks, since a review can mix up two ids of one file.
  const { line, side } = named;
  if (line !== null) {
    for (const hunk of [...byId, ...inPath]) {
      const index = lineIndex(hunk, line, side);
      if (index >= 0) return anchorAt(hunk, index);
    }
  }
  const hunk = byId[0] ?? (line === null ? inPath[0] : nearestHunk(inPath, line, side));
  return hunk ? anchorAt(hunk, null) : null;
}

/** Finds an earlier round's line in a newer report. Null when the Change no longer has it. */
export function reanchor(report: ChangeReport, anchor: FindingAnchor): FindingAnchor | null {
  const hunks = reviewHunks(report);
  const same = hunks.find((h) => h.id === anchor.hunkId);
  if (same) return anchor;
  const inPath = hunks.filter((h) => h.path === anchor.path);
  if (anchor.text !== null && anchor.text.trim() !== "") {
    for (const hunk of inPath) {
      const changed = hunk.lines.findIndex(
        (l) => l.kind !== "context" && l.content === anchor.text,
      );
      const index = changed >= 0 ? changed : hunk.lines.findIndex((l) => l.content === anchor.text);
      if (index >= 0) return anchorAt(hunk, index);
    }
  }
  return inPath[0] ? anchorAt(inPath[0], null) : null;
}

/** The hunks a review reads: the whole-stack diff, and the own diff of each PR that is not in it. */
export function reviewHunks(report: ChangeReport): Hunk[] {
  return [
    ...report.change.hunks,
    ...report.parts.filter((p) => p.how === "apart").flatMap((p) => p.hunks),
  ];
}

/**
 * The PR to comment on, and the line in its own diff. The PR that last
 * changed the line gets the comment. Claude has no part in this.
 */
export function placeFinding(report: ChangeReport, anchor: FindingAnchor): FindingPlace | null {
  const hunk = reviewHunks(report).find((h) => h.id === anchor.hunkId);
  if (!hunk) return null;
  const apart = report.change.hunks.includes(hunk)
    ? null
    : (report.parts.find((p) => p.how === "apart" && p.hunks.includes(hunk))?.pr ?? null);
  const target = anchor.index === null ? undefined : hunk.lines[anchor.index];
  const onChanged = target !== undefined && target.kind !== "context";
  // The line itself first, then the changed lines of its hunk, nearest first.
  const around = hunk.lines
    .map((line, index) => ({ line, index }))
    .filter(({ line }) => line.kind !== "context")
    .sort(
      (a, b) => Math.abs(a.index - (anchor.index ?? 0)) - Math.abs(b.index - (anchor.index ?? 0)),
    );
  let owner: number | null = null;
  for (const { line, index } of around) {
    const found =
      apart === null
        ? ownerOf(report, hunk, index)
        : { pr: apart, line: (line.kind === "add" ? line.newLine : line.oldLine) ?? 0 };
    if (!found) continue;
    owner ??= found.pr;
    if (found.pr !== owner) continue;
    const side: CommentSide = line.kind === "add" ? "RIGHT" : "LEFT";
    const put = commentTarget(report, found.pr, hunk.path, found.line, side);
    if (!put.ok) break;
    return {
      pr: found.pr,
      path: hunk.path,
      line: found.line,
      side,
      commitOid: put.commitOid,
      how: onChanged && index === anchor.index ? "line" : "near",
    };
  }
  const pr = owner ?? lastToTouch(report, hunk.path);
  if (pr === null) return null;
  return { pr, path: null, line: null, side: "RIGHT", commitOid: null, how: "pr" };
}

/** The comment a tick adds. One on the PR as a whole names the file and line it is about. */
export function commentBody(
  report: ChangeReport,
  finding: { comment: string; how: FindingPlace["how"]; anchor: FindingAnchor },
): string {
  if (finding.how !== "pr") return finding.comment;
  const hunk = reviewHunks(report).find((h) => h.id === finding.anchor.hunkId);
  const line = finding.anchor.index === null ? undefined : hunk?.lines[finding.anchor.index];
  const at = line?.newLine ?? line?.oldLine ?? hunk?.newStart;
  return `\`${finding.anchor.path}${at ? `:${at}` : ""}\`: ${finding.comment}`;
}

/** The PRs that changed the lines of a hunk of `reviewHunks`. Empty when Strata cannot tell. */
export function hunkOwners(report: ChangeReport, hunk: Hunk): number[] {
  if (!report.change.hunks.includes(hunk)) {
    const part = report.parts.find((p) => p.how === "apart" && p.hunks.includes(hunk));
    return part ? [part.pr] : [];
  }
  const owners = new Set<number>();
  for (const index of hunk.lines.keys()) {
    const owner = ownerOf(report, hunk, index);
    if (owner) owners.add(owner.pr);
  }
  return [...owners];
}

/** The PR whose own diff last changed a line of the whole-stack diff, and its number there. */
function ownerOf(
  report: ChangeReport,
  hunk: Hunk,
  index: number,
): { pr: number; line: number } | null {
  const line = hunk.lines[index];
  if (!line || line.kind === "context") return null;
  const added = line.kind === "add";
  const start = (added ? line.newLine : line.oldLine) ?? 0;
  const path = report.stack?.selectedPath ?? report.parts.map((p) => p.pr);
  const parts = path.flatMap((pr) => {
    const part = report.parts.find((p) => p.pr === pr);
    return part && part.how !== "apart" && part.how !== "unknown" ? [part] : [];
  });
  // An added line is followed down from the tip, a deleted one up from the bottom.
  if (added) parts.reverse();
  let at = start;
  const tries: { pr: number; hunks: Hunk[]; expected: number }[] = [];
  for (const part of parts) {
    const hunks = part.hunks.filter((h) => h.path === hunk.path);
    const hit = hunks
      .flatMap((h) => h.lines)
      .find((l) => l.kind === line.kind && (added ? l.newLine : l.oldLine) === at);
    if (hit?.content === line.content) return { pr: part.pr, line: at };
    tries.push({ pr: part.pr, hunks, expected: at });
    at = added ? toOld(hunks, at) : toNew(hunks, at);
  }
  // A PR that needs a restack shifts the numbers: match the text, nearest first.
  if (line.content.trim().length <= 3) return null;
  for (const { pr, hunks, expected } of tries) {
    const numbers = hunks
      .flatMap((h) => h.lines)
      .filter((l) => l.kind === line.kind && l.content === line.content)
      .map((l) => (added ? l.newLine : l.oldLine) ?? 0)
      .sort((a, b) => Math.abs(a - expected) - Math.abs(b - expected));
    if (numbers[0] !== undefined) return { pr, line: numbers[0] };
  }
  return null;
}

/** A head line number of a diff as its base number, for a line the diff does not add. */
function toOld(hunks: Hunk[], line: number): number {
  let shift = 0;
  for (const hunk of hunks) {
    const inside = hunk.lines.find((l) => l.newLine === line);
    if (inside?.oldLine !== undefined) return inside.oldLine;
    if (hunk.newStart + hunk.newLines <= line) shift += hunk.oldLines - hunk.newLines;
  }
  return line + shift;
}

function toNew(hunks: Hunk[], line: number): number {
  let shift = 0;
  for (const hunk of hunks) {
    const inside = hunk.lines.find((l) => l.oldLine === line);
    if (inside?.newLine !== undefined) return inside.newLine;
    if (hunk.oldStart + hunk.oldLines <= line) shift += hunk.newLines - hunk.oldLines;
  }
  return line + shift;
}

function lastToTouch(report: ChangeReport, path: string): number | null {
  const order = report.stack?.selectedPath ?? report.parts.map((p) => p.pr);
  for (const pr of [...order].reverse()) {
    if (report.parts.find((p) => p.pr === pr)?.files.some((f) => f.path === path)) return pr;
  }
  return null;
}

function lineIndex(hunk: Hunk, line: number, side: CommentSide): number {
  return hunk.lines.findIndex((l) =>
    side === "RIGHT"
      ? l.kind !== "del" && l.newLine === line
      : l.kind !== "add" && l.oldLine === line,
  );
}

function nearestHunk(hunks: Hunk[], line: number, side: CommentSide): Hunk | undefined {
  const gap = (h: Hunk) => {
    const start = side === "RIGHT" ? h.newStart : h.oldStart;
    const end = start + (side === "RIGHT" ? h.newLines : h.oldLines);
    return line < start ? start - line : Math.max(0, line - end);
  };
  return [...hunks].sort((a, b) => gap(a) - gap(b))[0];
}

function anchorAt(hunk: Hunk, index: number | null): FindingAnchor {
  return {
    hunkId: hunk.id,
    path: hunk.path,
    index,
    text: index === null ? null : (hunk.lines[index]?.content ?? null),
  };
}

/** The round as Markdown, to copy into a doc or print in a terminal. */
export function reviewMarkdown(report: ChangeReport, round: ReviewRound): string {
  const out = [`# Review of ${report.change.title}`, ""];
  const path = report.stack?.selectedPath ?? [];
  for (const number of path) {
    const pr = report.stack?.nodes.find((n) => n.pr.number === number)?.pr;
    if (!pr) continue;
    const skip = round.skipped.find((s) => s.pr === number);
    const verdict = skip
      ? `Not reviewed. ${skip.reason}`
      : `${PR_REVIEW_VERDICT[prReviewVerdict(round.findings, number, pr.checks)]}.`;
    out.push(
      `PR: [#${number}](${pr.url}) \`${pr.title}\`. Head \`${(round.heads[number] ?? pr.headOid).slice(0, 7)}\`. ${verdict}`,
      "",
    );
  }
  out.push("Checked by reading the code. No tests were run.", "");
  if (round.changed) out.push("## What changed since the last review", "", round.changed, "");
  if (round.findings.length === 0) out.push("No findings.", "");
  for (const [i, f] of round.findings.entries()) {
    const status = round.number > 1 ? ` (${FINDING_STATUS[f.status]})` : "";
    out.push(`### ${i + 1}. ${f.title}${status}`, "", `#${f.pr}, \`${placeLabel(f)}\``, "");
    if (f.statusNote) out.push(f.statusNote, "");
    out.push(
      "**Explanation**",
      "",
      f.explanation,
      "",
      "**Example of the issue**",
      "",
      f.example,
      "",
      "**Proposed solution**",
      "",
      f.solution,
      "",
      "**Impact if we don't do now**",
      "",
      `${f.impact} ${FINDING_VERDICT[f.verdict]}.`,
      "",
    );
  }
  return `${out.join("\n").trimEnd()}\n`;
}

/** "warm_cache.py:6", or the path when the comment is on the PR as a whole. */
export function placeLabel(finding: Pick<ReviewFinding, "path" | "line" | "side" | "anchor">) {
  if (finding.path === null) return finding.anchor.path;
  return `${finding.path}:${finding.line}${finding.side === "LEFT" ? " (old)" : ""}`;
}
