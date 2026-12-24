/**
 * What a review reads, as text: the diff, the PR descriptions, what people
 * already said, the repo's own rules, and the files that are getting large.
 * All of it is deterministic.
 */
import type { ChangeReport, Hunk } from "@strata/core";
import { descriptionsText, numberedLines } from "../chat/chat.js";
import type { ReadFile } from "../chat/context.js";
import type { PrThread } from "../github/pr-threads.js";
import type { PrText } from "../github/verification.js";

/** Characters of diff text in the prompt, about 90,000 tokens. Claude reads the rest with a tool. */
const DIFF_CHARS = 300_000;
const RULES_FILE_CHARS = 16_000;
const RULES_CHARS = 48_000;
const THREADS_CHARS = 40_000;
const REMARK_CHARS = 1_500;
/** The size that the quality pass holds files to. */
const LARGE_FILE_LINES = 1_000;

/**
 * Hunks as text, in the report's order. Mechanical ones, and those past the
 * limit, are listed by id only.
 */
export function hunksText(hunks: Hunk[], limit = DIFF_CHARS): string {
  const out: string[] = [];
  const listed: string[] = [];
  let left = limit;
  for (const hunk of hunks) {
    const text = `### ${hunk.id} ${hunk.path}${hunk.section ? ` (${hunk.section.trim()})` : ""}\n${numberedLines(hunk)}`;
    if (hunk.mechanical) {
      listed.push(`- ${hunk.id} ${hunk.path} (${hunk.mechanical.kind})`);
    } else if (text.length > left) {
      listed.push(`- ${hunk.id} ${hunk.path} (not shown here; read it with \`read_hunk\`)`);
    } else {
      left -= text.length;
      out.push(text);
    }
  }
  if (listed.length > 0) out.push(`Other hunks:\n${listed.join("\n")}`);
  return out.length > 0 ? out.join("\n\n") : "(None.)";
}

/** The PRs on the path and their descriptions. */
export function prsText(report: ChangeReport, descriptions: PrText[] | null): string {
  const lines = (report.stack?.selectedPath ?? []).map((number) => {
    const pr = report.stack?.nodes.find((n) => n.pr.number === number)?.pr;
    return `- #${number} ${pr?.title ?? ""}`;
  });
  return `# ${report.change.title}\n\n## PRs, bottom first\n\n${lines.join("\n")}\n\n${descriptionsText(descriptions)}`;
}

export function threadsText(threads: PrThread[] | null): string {
  const head = "## What people already said on the PRs";
  if (threads === null) return `${head}\n\nStrata cannot read the PR comments from GitHub now.`;
  if (threads.length === 0) return `${head}\n\nNo comments.`;
  const out = [head];
  let left = THREADS_CHARS;
  for (const thread of threads) {
    const text = threadText(thread);
    if (text.length > left) {
      out.push("(More comments are not shown.)");
      break;
    }
    left -= text.length;
    out.push(text);
  }
  return out.join("\n\n");
}

export function threadText(thread: PrThread): string {
  const at = thread.path ? ` on ${thread.path}${thread.line ? `:${thread.line}` : ""}` : "";
  const remarks = thread.remarks.map((remark) => {
    const body = remark.body.trim();
    const cut = body.length > REMARK_CHARS ? `${body.slice(0, REMARK_CHARS)} (cut)` : body;
    return `<remark by="${remark.by}">\n${cut}\n</remark>`;
  });
  return `<thread pr="${thread.pr}"${thread.resolved ? ' resolved="true"' : ""}>${at}\n${remarks.join("\n")}\n</thread>`;
}

/** The AGENTS.md files that hold for the changed paths, from the root down. */
export async function rulesText(report: ChangeReport, readFile: ReadFile): Promise<string> {
  const folders = new Set<string>([""]);
  for (const file of report.change.files) {
    const parts = file.path.split("/").slice(0, -1);
    for (let i = 1; i <= parts.length; i++) folders.add(`${parts.slice(0, i).join("/")}/`);
  }
  const paths = [...folders].sort().map((folder) => `${folder}AGENTS.md`);
  const found = await inBatches(paths, async (path) => ({
    path,
    text: await readFile(path, "head"),
  }));
  let left = RULES_CHARS;
  const out: string[] = [];
  for (const { path, text } of found) {
    if (text === null || left <= 0) continue;
    const shown = text.slice(0, Math.min(RULES_FILE_CHARS, left));
    left -= shown.length;
    out.push(`<rules path="${path}">\n${shown}\n</rules>`);
  }
  return out.length > 0 ? `## AGENTS.md\n\n${out.join("\n\n")}` : "";
}

/** The changed files that are past the size limit at the head, with their size before. */
export async function largeFilesText(report: ChangeReport, readFile: ReadFile): Promise<string> {
  const files = report.change.files.filter(
    (file) => !file.mechanical && !file.binary && file.status !== "deleted" && file.additions > 0,
  );
  const sizes = await inBatches(files, async (file) => {
    const head = lineCount(await readFile(file.path, "head"));
    if (head <= LARGE_FILE_LINES) return null;
    const base = lineCount(await readFile(file.oldPath ?? file.path, "base"));
    return `- ${file.path}: ${base} lines before, ${head} lines after`;
  });
  const large = sizes.filter((line) => line !== null);
  return large.length > 0 ? `## Large files\n\n${large.join("\n")}` : "";
}

function lineCount(text: string | null): number {
  return text === null || text === "" ? 0 : text.replace(/\n$/, "").split("\n").length;
}

/** Each read starts a git process, so only a few run at once. */
async function inBatches<T, R>(items: T[], run: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < items.length; i += 8) {
    out.push(...(await Promise.all(items.slice(i, i + 8).map(run))));
  }
  return out;
}
