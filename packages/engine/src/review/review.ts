/**
 * A review run. Strata gathers what a reviewer reads, Claude makes two passes
 * over the whole stack and then checks and merges what they found, and Strata
 * places each finding on the PR that changed the line. A later round reads
 * only the code and the replies that are new.
 *
 * Every step's answer is saved under a key made from what the code is, not
 * from commits or line numbers, so a rebase or a second try costs nothing.
 */
import { createHash } from "node:crypto";
import { join } from "node:path";
import {
  anchorFinding,
  byVerdict,
  type ChangeReport,
  type CommentSide,
  DEFAULT_SKILLS_REPO,
  type FindingAnchor,
  type FindingLens,
  type FindingPlace,
  type FindingStatus,
  type FindingText,
  type Hunk,
  hunkOwners,
  isLive,
  type LeftOut,
  placeFinding,
  reanchor,
  reviewHunks,
} from "@strata/core";
import type {
  OutcomeFinding,
  PreviousReview,
  ReviewChangeRequest,
  ReviewOutcome,
  ReviewSeen,
} from "../api.js";
import type { ChatTools } from "../chat/chat.js";
import type { ReadFile } from "../chat/context.js";
import type { PrThread } from "../github/pr-threads.js";
import type { PrText } from "../github/verification.js";
import { type LlmSettings, type ReviewTask, readCached, usageEntry, writeCached } from "../llm.js";
import { askReview } from "./ask.js";
import {
  hunksText,
  largeFilesText,
  prsText,
  rulesText,
  threadsText,
  threadText,
} from "./material.js";
import { builtInMethod, type ReviewPrompts, reviewPrompts } from "./method.js";
import { AGAIN_SCHEMA, MERGE_SCHEMA, PASS_SCHEMA, REVIEW_PROMPT_VERSION } from "./prompts.js";

export interface ReviewContext {
  llm: LlmSettings;
  dataDir: string;
  tools: ChatTools;
  readFile: ReadFile;
  readTexts: (prs: number[]) => Promise<PrText[]>;
  readThreads: (prs: number[]) => Promise<PrThread[]>;
  /** The diff of some files between two heads of one PR; null when git no longer has the old one. */
  diffHeads: (from: string, to: string, paths: string[]) => Promise<string | null>;
  claudePath?: string;
}

/** A finding of one pass, before the check. */
interface PassFinding {
  title: string;
  problem: string;
  example: string;
  fix: string;
  anchor: FindingAnchor;
}

type Found = FindingText & {
  lenses: FindingLens[];
  anchor: FindingAnchor;
};

const NO_EVIDENCE = "It names no code that this Change touches.";

export async function runReview(
  request: ReviewChangeRequest,
  context: ReviewContext,
): Promise<ReviewOutcome> {
  const { report, previous, skip, signal } = request;
  const progress = request.onProgress ?? (() => {});
  const skipped = new Set(skip.map((s) => s.pr));
  const path = report.stack?.selectedPath ?? report.parts.map((part) => part.pr);
  const prs = path.filter((pr) => !skipped.has(pr));
  const notes: string[] = [];

  progress("Reading the PRs");
  const [descriptions, threads] = await Promise.all([
    context.readTexts(path).catch(() => null),
    context.readThreads(prs).catch((error: unknown) => {
      context.llm.log?.(`Cannot read the PR comments: ${String(error)}`);
      return null;
    }),
  ]);
  signal?.throwIfAborted();
  if (descriptions === null) notes.push("GitHub did not give the PR descriptions.");
  if (threads === null) {
    notes.push("GitHub did not give the PR comments, so a finding can repeat one of them.");
  }

  const all = reviewHunks(report);
  const inScope = all.filter((hunk) => {
    if (hunk.mechanical) return false;
    if (skipped.size === 0) return true;
    const owners = hunkOwners(report, hunk);
    return owners.length === 0 || owners.some((pr) => !skipped.has(pr));
  });
  const heads = Object.fromEntries(
    prs.flatMap((pr) => {
      const oid = report.stack?.nodes.find((n) => n.pr.number === pr)?.pr.headOid;
      return oid ? [[String(pr), oid]] : [];
    }),
  );
  const said = (threads ?? []).flatMap((t) => t.remarks.filter((r) => r.by !== "you"));
  const seen: ReviewSeen = {
    // Everything seen so far: a PR approved since then was still read once.
    hunks: unique([...(previous?.seen.hunks ?? []), ...inScope.map((h) => h.id)]),
    comments: threads === null ? (previous?.seen.comments ?? []) : unique(said.map((r) => r.id)),
  };
  const base = { heads, seen, notes };

  const seenBefore = new Set(previous?.seen.hunks ?? []);
  const fresh = inScope.filter((hunk) => !seenBefore.has(hunk.id));
  const heard = new Set(previous?.seen.comments ?? []);
  const replies = said.some((remark) => !heard.has(remark.id));
  if (previous && fresh.length === 0 && !replies) {
    return {
      ...base,
      reviewed: false,
      model: context.llm.models["review-again"],
      findings: previous.findings.map((f) => carry(report, f, f.status, f.statusNote)),
      leftOut: [],
      changed: null,
    };
  }

  const count = prs.length === 1 ? "1 PR" : `${prs.length} PRs`;
  const material = [
    prsText(report, descriptions),
    threadsText(threads),
    await rulesText(report, context.readFile),
    await largeFilesText(report, context.readFile),
  ].filter((text) => text !== "");
  const aside = all.filter((hunk) => !inScope.includes(hunk));
  const prompts = reviewPrompts(request.method ?? builtInMethod(DEFAULT_SKILLS_REPO.paths));
  const step = reviewStep(request, context, prompts, {
    scope: inScope.map((h) => h.id),
    aside: aside.map((h) => h.id),
    comments: (threads ?? []).flatMap((t) => t.remarks.map((r) => r.id)),
  });
  const asideText =
    aside.length > 0
      ? `## Other hunks\n\nThis code is mechanical, or the person already approved it. It is context only. Do not report problems in it.\n\n${aside.map((h) => `- ${h.id} ${h.path}`).join("\n")}`
      : "";

  const { found, statuses, leftOut, changed, model } = previous
    ? await again(previous)
    : await first();

  const placed: OutcomeFinding[] = [];
  const out = [...leftOut];
  for (const finding of byVerdict(found)) {
    const place = placeFinding(report, finding.anchor);
    if (!place) {
      out.push({ title: finding.title, reason: NO_EVIDENCE });
    } else if (skipped.has(place.pr)) {
      const reason = skip.find((s) => s.pr === place.pr)?.reason ?? "";
      out.push({ title: finding.title, reason: `It is on #${place.pr}. ${reason}`.trim() });
    } else {
      placed.push({
        ...finding,
        ...place,
        comment: plainComment(finding.comment),
        label: `r${request.round}-${placed.length + 1}`,
        status: "new",
        statusNote: null,
        previousId: null,
      });
    }
  }
  const earlier = (previous?.findings ?? []).map((f) => {
    const told = statuses.get(f.label);
    return carry(report, f, told?.status ?? carriedStatus(f.status), told?.note ?? null, told?.at);
  });
  return {
    ...base,
    reviewed: true,
    model,
    findings: [...placed, ...earlier.filter(isLive), ...earlier.filter((f) => !isLive(f))],
    leftOut: out,
    changed,
  };

  async function first() {
    const prompt = [
      ...material,
      `## The diff of the whole stack\n\n${hunksText(inScope)}`,
      asideText,
      "Review the Change.",
    ]
      .filter((text) => text !== "")
      .join("\n\n");
    const reads = readCounter(`Reviewing ${count}`, progress);
    progress(`Reviewing ${count}`);
    const [bugs, quality] = await Promise.all(
      (["review-bugs", "review-quality"] as const).map((task) =>
        step(task, null, async (onRead) => {
          const answer = (await askReview(
            {
              task,
              system: task === "review-bugs" ? prompts.bugs : prompts.quality,
              prompt,
              schema: PASS_SCHEMA,
            },
            onRead(reads(task)),
          )) as { findings?: unknown };
          return passFindings(report, answer.findings);
        }),
      ),
    );
    const labelled = [
      ...(bugs?.findings ?? []).map((f, i) => ({
        ...f,
        label: `b${i + 1}`,
        lens: "bugs" as const,
      })),
      ...(quality?.findings ?? []).map((f, i) => ({
        ...f,
        label: `q${i + 1}`,
        lens: "quality" as const,
      })),
    ];
    const none: LeftOut[] = [...(bugs?.leftOut ?? []), ...(quality?.leftOut ?? [])];
    const empty = new Map<string, Told>();
    const used = context.llm.models["review-merge"];
    if (labelled.length === 0) {
      return { found: [], statuses: empty, leftOut: none, changed: null, model: used };
    }
    const checking = `Checking ${labelled.length === 1 ? "1 finding" : `${labelled.length} findings`}`;
    progress(checking);
    const merged = await step("review-merge", labelled, async (onRead) => {
      const answer = (await askReview(
        {
          task: "review-merge",
          system: prompts.merge,
          prompt: [
            ...material,
            `## The hunks that the findings are about\n\n${hunksText(all.filter((h) => labelled.some((f) => f.anchor.hunkId === h.id)))}`,
            `## The other hunks of the Change\n\n${all
              .filter((h) => !labelled.some((f) => f.anchor.hunkId === h.id))
              .map((h) => `- ${h.id} ${h.path}`)
              .join("\n")}`,
            `## The findings\n\n${labelled.map((f) => findingText(report, f)).join("\n\n")}`,
            "Check the findings and make the final list.",
          ].join("\n\n"),
          schema: MERGE_SCHEMA,
        },
        onRead(readCounter(checking, progress)("review-merge")),
      )) as { findings?: unknown; left_out?: unknown };
      return mergedFindings(report, answer, labelled);
    });
    return {
      found: merged.findings,
      statuses: empty,
      leftOut: [...none, ...merged.leftOut],
      changed: null,
      model: used,
    };
  }

  async function again(last: PreviousReview) {
    const doing = `Reviewing what is new in ${count}`;
    progress(doing);
    const old = inScope.filter((hunk) => seenBefore.has(hunk.id));
    const diffs = await headDiffs(last.heads, heads, fresh, context);
    const answer = await step(
      "review-again",
      {
        fresh: fresh.map((h) => h.id),
        earlier: last.findings.map((f) => [f.label, f.status, f.title, f.anchor, f.posted]),
      },
      async (onRead) => {
        const raw = (await askReview(
          {
            task: "review-again",
            system: prompts.again,
            prompt: [
              ...material,
              `## The earlier findings\n\n${last.findings.map((f) => earlierText(report, f, threads ?? [])).join("\n\n") || "None."}`,
              `## New since the last review\n\n${hunksText(fresh)}`,
              diffs === "" ? "" : `## The difference between the old and the new heads\n\n${diffs}`,
              old.length > 0
                ? `## Code that you reviewed before\n\n${old.map((h) => `- ${h.id} ${h.path}`).join("\n")}`
                : "",
              asideText,
              "Give each earlier finding a status, then review the new code.",
            ]
              .filter((text) => text !== "")
              .join("\n\n"),
            schema: AGAIN_SCHEMA,
          },
          onRead(readCounter(doing, progress)("review-again")),
        )) as { earlier?: unknown; changed?: unknown; findings?: unknown };
        const merged = mergedFindings(report, { findings: raw.findings }, []);
        return {
          earlier: rows(raw.earlier).flatMap((row) => {
            const status = STATUSES.find((s) => s === row.status);
            const { hunk, path, line, side } = whereOf(row);
            return status
              ? [
                  {
                    label: str(row.label),
                    status,
                    note: str(row.note),
                    at: anchorFinding(report, { hunk, path, line, side }),
                  },
                ]
              : [];
          }),
          changed: str(raw.changed) || null,
          findings: merged.findings,
          leftOut: merged.leftOut,
        };
      },
    );
    const statuses = new Map<string, Told>();
    for (const told of answer.earlier) {
      const finding = last.findings.find((f) => f.label === told.label);
      if (!finding) continue;
      statuses.set(told.label, { ...told, status: checkedStatus(finding, told.status) });
    }
    return {
      found: answer.findings,
      statuses,
      leftOut: answer.leftOut,
      changed: answer.changed,
      model: context.llm.models["review-again"],
    };
  }

  /**
   * What the facts permit: code that did not change cannot be fixed, and a
   * finding that nobody replied to is not answered or disputed.
   */
  function checkedStatus(
    finding: PreviousReview["findings"][number],
    status: FindingStatus,
  ): FindingStatus {
    if (status === "fixed" && fresh.length === 0) {
      return finding.status === "fixed" ? "fixed" : "open";
    }
    if (status === "answered" || status === "disputed") {
      if (finding.status === status) return status;
      if (!said.some((remark) => repliedOn(finding, threads ?? [], remark.id))) return "open";
    }
    return status;
  }
}

interface Told {
  status: FindingStatus;
  note: string;
  at: FindingAnchor | null;
}

const STATUSES = ["open", "fixed", "answered", "disputed"] as const;

/** A finding with no news keeps its status; "new" is only for the round that found it. */
function carriedStatus(status: FindingStatus): FindingStatus {
  return status === "new" ? "open" : status;
}

/** An earlier finding on the new report: found again by its hunk or its text, and placed again. */
function carry(
  report: ChangeReport,
  finding: PreviousReview["findings"][number],
  status: FindingStatus,
  note: string | null,
  at?: FindingAnchor | null,
): OutcomeFinding {
  const { title, verdict, nature, explanation, example, solution, impact, comment } = finding;
  const anchor = (isLive({ status }) ? at : null) ?? reanchor(report, finding.anchor);
  const place: FindingPlace = (anchor && placeFinding(report, anchor)) ?? {
    pr: finding.pr,
    path: null,
    line: null,
    side: "RIGHT",
    commitOid: null,
    how: "pr",
  };
  return {
    title,
    verdict,
    nature,
    explanation,
    example,
    solution,
    impact,
    comment,
    ...place,
    // A posted comment stays on the PR it was posted to.
    ...(finding.posted === null ? {} : { pr: finding.pr }),
    anchor: anchor ?? finding.anchor,
    label: finding.label,
    status,
    statusNote: note || null,
    lenses: finding.lenses,
    previousId: finding.id,
  };
}

const STEP_PROMPT: Record<ReviewTask, keyof ReviewPrompts> = {
  "review-bugs": "bugs",
  "review-quality": "quality",
  "review-merge": "merge",
  "review-again": "again",
};

/** Runs one step, or reads its saved answer. */
function reviewStep(
  request: ReviewChangeRequest,
  context: ReviewContext,
  prompts: ReviewPrompts,
  code: { scope: string[]; aside: string[]; comments: string[] },
) {
  const dir = join(context.dataDir, "llm-cache", "reviews");
  return async <T>(
    task: ReviewTask,
    extra: unknown,
    run: (onRead: (read: (reads: number) => void) => Parameters<typeof askReview>[1]) => Promise<T>,
  ): Promise<T> => {
    const model = context.llm.models[task];
    // The method's text is part of the key: an edit to a skill or a rule asks Claude again.
    const system = prompts[STEP_PROMPT[task]];
    const key = createHash("sha256")
      .update(JSON.stringify({ version: REVIEW_PROMPT_VERSION, task, model, system, code, extra }))
      .digest("hex");
    const file = join(dir, `${key}.json`);
    const saved = (await readCached(file)) as T | null;
    if (saved !== null) {
      context.llm.recordUsage(usageEntry(task, model, null, true));
      return saved;
    }
    const answer = await run((onRead) => ({
      llm: context.llm,
      report: request.report,
      tools: context.tools,
      onRead,
      ...(context.claudePath ? { claudePath: context.claudePath } : {}),
      ...(request.signal ? { signal: request.signal } : {}),
    }));
    await writeCached(dir, file, answer);
    return answer;
  };
}

/** Adds up the reads of the steps that run together, so the progress line moves. */
function readCounter(text: string, progress: (step: string) => void) {
  const reads = new Map<string, number>();
  return (task: string) => (n: number) => {
    reads.set(task, n);
    const total = [...reads.values()].reduce((sum, count) => sum + count, 0);
    progress(`${text}, ${total === 1 ? "1 read" : `${total} reads`} so far`);
  };
}

function passFindings(
  report: ChangeReport,
  raw: unknown,
): { findings: PassFinding[]; leftOut: LeftOut[] } {
  const findings: PassFinding[] = [];
  const leftOut: LeftOut[] = [];
  for (const row of rows(raw)) {
    const title = str(row.title);
    if (title === "") continue;
    const anchor = anchorFinding(report, whereOf(row));
    if (!anchor) leftOut.push({ title, reason: NO_EVIDENCE });
    else {
      findings.push({
        title,
        problem: str(row.problem),
        example: str(row.example),
        fix: str(row.fix),
        anchor,
      });
    }
  }
  return { findings, leftOut };
}

/** The checked list. A pass finding that the answer does not account for is said to be left out. */
function mergedFindings(
  report: ChangeReport,
  answer: { findings?: unknown; left_out?: unknown },
  labelled: Array<PassFinding & { label: string; lens: FindingLens }>,
): { findings: Found[]; leftOut: LeftOut[] } {
  const findings: Found[] = [];
  const leftOut: LeftOut[] = [];
  const told = new Set<string>();
  for (const row of rows(answer.findings)) {
    const title = str(row.title);
    const comment = str(row.comment);
    if (title === "" || comment === "") continue;
    const from = labelled.filter((f) => Array.isArray(row.from) && row.from.includes(f.label));
    for (const f of from) told.add(f.label);
    const anchor = anchorFinding(report, whereOf(row)) ?? from[0]?.anchor ?? null;
    if (!anchor) {
      leftOut.push({ title, reason: NO_EVIDENCE });
      continue;
    }
    const lenses: FindingLens[] =
      from.length > 0
        ? (["bugs", "quality"] as const).filter((lens) => from.some((f) => f.lens === lens))
        : [row.lens === "quality" ? "quality" : "bugs"];
    findings.push({
      title,
      comment,
      explanation: str(row.explanation),
      example: str(row.example),
      solution: str(row.solution),
      impact: str(row.impact),
      verdict:
        row.verdict === "fix-now" ? "fix-now" : row.verdict === "skip" ? "skip" : "follow-up",
      // Unsure means product: a person decides.
      nature: row.nature === "technical" ? "technical" : "product",
      lenses,
      anchor,
    });
  }
  for (const row of rows(answer.left_out)) {
    const finding = labelled.find((f) => f.label === row.label);
    if (!finding || told.has(finding.label)) continue;
    told.add(finding.label);
    leftOut.push({ title: finding.title, reason: str(row.reason) });
  }
  for (const finding of labelled) {
    if (told.has(finding.label)) continue;
    leftOut.push({ title: finding.title, reason: "The check did not say why." });
  }
  return { findings, leftOut };
}

/** A line of a finding in a prompt: its hunk, and the line's number in this report. */
function atText(report: ChangeReport, anchor: FindingAnchor): string {
  const hunk = reviewHunks(report).find((h) => h.id === anchor.hunkId);
  const line = anchor.index === null ? undefined : hunk?.lines[anchor.index];
  const at = line
    ? line.newLine === undefined
      ? `, base line ${line.oldLine}`
      : `, head line ${line.newLine}`
    : "";
  return `${anchor.path}${at}, ${hunk ? anchor.hunkId : "a hunk that is not in the Change now"}`;
}

function findingText(report: ChangeReport, f: PassFinding & { label: string; lens: string }) {
  return `### ${f.label} ${f.title}\nReviewer: ${f.lens}. At ${atText(report, f.anchor)}.\nProblem: ${f.problem}\nExample: ${f.example}\nFix: ${f.fix}`;
}

function earlierText(
  report: ChangeReport,
  f: PreviousReview["findings"][number],
  threads: PrThread[],
): string {
  const thread = threadOf(f, threads);
  return [
    `### ${f.label} ${f.title}`,
    `Status: ${f.status}. Verdict: ${f.verdict}. On #${f.pr}, at ${atText(report, f.anchor)}.`,
    f.anchor.text ? `The line was: ${f.anchor.text.trim()}` : "",
    `Problem: ${f.explanation}`,
    `Fix: ${f.solution}`,
    f.posted === null
      ? "The person did not send this finding to the author."
      : thread
        ? `The thread on the PR:\n${threadText(thread)}`
        : "The person sent this finding to the author.",
  ]
    .filter((line) => line !== "")
    .join("\n");
}

/** The thread that a posted finding started, found by the text that was sent. */
function threadOf(
  finding: PreviousReview["findings"][number],
  threads: PrThread[],
): PrThread | null {
  const posted = finding.posted?.trim();
  if (!posted) return null;
  return (
    threads.find(
      (t) =>
        t.pr === finding.pr && t.remarks[0]?.by === "you" && t.remarks[0].body.trim() === posted,
    ) ?? null
  );
}

/** Whether a remark can be about the finding: on its own thread, or on the PR when it has none. */
function repliedOn(
  finding: PreviousReview["findings"][number],
  threads: PrThread[],
  remark: string,
): boolean {
  const own = threadOf(finding, threads);
  const where = own ? [own] : threads.filter((t) => t.pr === finding.pr);
  return where.some((t) => t.remarks.some((r) => r.id === remark));
}

/** Characters of old-to-new diff in a later round's prompt. */
const HEAD_DIFF_CHARS = 60_000;

async function headDiffs(
  before: Record<string, string>,
  after: Record<string, string>,
  fresh: Hunk[],
  context: ReviewContext,
): Promise<string> {
  const paths = unique(fresh.map((hunk) => hunk.path));
  if (paths.length === 0) return "";
  const out: string[] = [];
  let left = HEAD_DIFF_CHARS;
  for (const [pr, to] of Object.entries(after)) {
    const from = before[pr];
    if (!from || from === to || left <= 0) continue;
    const diff = await context.diffHeads(from, to, paths);
    if (!diff) continue;
    const shown = diff.slice(0, left);
    left -= shown.length;
    out.push(`### #${pr}\n\`\`\`diff\n${shown}\n\`\`\``);
  }
  return out.length > 0
    ? `When a branch was rebased, this also shows code that came from the branch below it.\n\n${out.join("\n\n")}`
    : "";
}

/** A comment goes out as the reviewer's own words: no emoji in front, no line on what wrote it. */
export function plainComment(text: string): string {
  return text
    .split("\n")
    .filter(
      (line) =>
        !/^\W*(?:generated|written|reviewed) (?:by|with) .*\b(?:claude|strata|ai)\b/i.test(line),
    )
    .join("\n")
    .replace(/^(?:\p{Extended_Pictographic}|\uFE0F|\s)+/u, "")
    .trim();
}

function rows(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value)
    ? value.filter((v): v is Record<string, unknown> => typeof v === "object" && v !== null)
    : [];
}

function str(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function whereOf(row: Record<string, unknown>) {
  const side: CommentSide = row.side === "LEFT" ? "LEFT" : "RIGHT";
  return {
    hunk: str(row.hunk) || null,
    path: str(row.path) || null,
    line: typeof row.line === "number" ? row.line : null,
    side,
  };
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}
