#!/usr/bin/env -S npx tsx
/**
 * strata: analyse or review a stack from the terminal, list a repo's stacks, or show
 * what Strata spent on Claude.
 * `analyze` prints each PR's diff and the whole-stack diff in brief, then
 * writes the review page and the full report as JSON (see html.ts for where).
 */
import { type ChangeReport, parseChangeInput, reviewMarkdown, reviewSkip } from "@strata/core";
import { type Engine, readCheckout } from "@strata/engine";
import { type Command, parseCommand, resolvePaths, USAGE, UsageError } from "./args.js";
import { cliEngine, dataDirOf } from "./engine.js";
import {
  injectReport,
  readTemplate,
  refuseCheckouts,
  reportPaths,
  reportsDir,
  writeOutput,
} from "./html.js";
import { progressPrinter } from "./progress.js";
import { formatReport } from "./report.js";
import { formatStacks } from "./stacks.js";
import { formatUsage, readUsage } from "./usage.js";

async function stacks(command: Extract<Command, { kind: "stacks" }>): Promise<void> {
  if (command.json) await refuseCheckouts([command.json]);
  const checkouts = command.repoPath ? { [command.repo]: command.repoPath } : undefined;
  const engine = cliEngine({
    dataDir: dataDirOf(command.dataDir),
    ...(checkouts ? { checkouts } : {}),
  });
  const found = await engine.discoverStacks(command.repo, { onProgress: progressPrinter() });
  process.stdout.write(formatStacks(command.repo, found));
  if (command.json) {
    const json = `${JSON.stringify({ repo: command.repo, stacks: found }, null, 2)}\n`;
    await writeOutput(command.json, json);
    console.error(`Wrote ${command.json}`);
  }
}

/** The findings of one review, as Markdown on stdout. Nothing goes to GitHub. */
async function review(engine: Engine, report: ChangeReport): Promise<void> {
  const { repo } = report.change;
  const path = report.stack?.selectedPath ?? [];
  if (repo.kind !== "github" || path.length === 0) {
    throw new UsageError("review must have a stack or a PR.");
  }
  const reads = await Promise.all(
    path.map((number) => engine.readPr(`${repo.owner}/${repo.name}`, number)),
  );
  const skip = reads.flatMap(({ pr }) => {
    const reason = reviewSkip(pr);
    return reason ? [{ pr: pr.number, reason }] : [];
  });
  if (skip.length === path.length) {
    throw new Error("Every PR on this path is approved by you or closed.");
  }
  const outcome = await engine.reviewChange({
    report,
    skip,
    previous: null,
    round: 1,
    onProgress: progressPrinter(),
  });
  process.stdout.write(
    reviewMarkdown(report, {
      ...outcome,
      id: "",
      changeId: "",
      number: 1,
      method: null,
      skipped: skip,
      createdAt: new Date().toISOString(),
      checkedAt: null,
      findings: outcome.findings.map((finding) => ({
        ...finding,
        id: finding.label,
        commentState: null,
        commentUrl: null,
      })),
    }),
  );
}

async function run(
  command: Extract<Command, { kind: "analyze" | "review" }>,
  cwd: string,
): Promise<void> {
  const dataDir = dataDirOf(command.dataDir);
  const reviewing = command.kind === "review";
  // Checked before the analysis, which can take minutes, and again once the
  // default paths are known. A review writes no page, so it needs no template.
  await refuseCheckouts([
    command.out ?? reportsDir(dataDir),
    ...(command.json ? [command.json] : []),
  ]);
  const template = reviewing ? "" : await readTemplate();

  let checkout = command.repoPath;
  let raw = command.input;
  if (raw === undefined) {
    const found = await readCheckout(checkout ?? cwd);
    const give = "Give the input instead, such as owner/repo#123.";
    if (!found.repo) {
      throw new Error(
        `${found.root} does not have a remote on GitHub. Thus Strata cannot find the repo. ${give}`,
      );
    }
    if (!found.branch) throw new Error(`${found.root} is not on a branch. ${give}`);
    raw = `${found.repo}:${found.branch}`;
    checkout = found.root;
    console.error(`… The stack around ${raw}, the branch that is checked out in ${found.root}`);
  }
  let input = parseChangeInput(raw, { localRepoPath: checkout ?? cwd });
  if (command.leaf !== undefined) {
    if (input.kind !== "stack-of") throw new UsageError("--leaf must have a PR or branch input.");
    input = { ...input, seed: { ...input.seed, leaf: command.leaf } };
  }
  const checkouts =
    checkout && input.repo.kind === "github"
      ? { [`${input.repo.owner}/${input.repo.name}`]: checkout }
      : undefined;
  // TODO(milestone 1): read command.sources into redacted context sources.
  const engine = cliEngine({ dataDir, ...(checkouts ? { checkouts } : {}) });
  const report = await engine.analyzeChange(input, {
    onProgress: progressPrinter(),
    // A review reads the code, not the summaries, so it does not pay for them.
    deferSummaries: reviewing,
  });
  if (reviewing) return review(engine, report);
  process.stdout.write(formatReport(report));

  const paths = reportPaths(dataDir, report, {
    ...(command.out ? { out: command.out } : {}),
    ...(command.json ? { json: command.json } : {}),
  });
  await refuseCheckouts([paths.page, paths.json]);
  await writeOutput(paths.page, injectReport(template, report));
  await writeOutput(paths.json, `${JSON.stringify(report, null, 2)}\n`);
  console.error(`Wrote ${paths.page}`);
  console.error(`Wrote ${paths.json}`);
}

async function main(argv: string[]): Promise<number> {
  // pnpm --filter runs the CLI in its own folder, and says where it was started.
  const cwd = process.env.INIT_CWD || process.cwd();
  let command: Command;
  try {
    command = resolvePaths(parseCommand(argv), cwd);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    console.error(`${error.message}\n\n${USAGE}`);
    return 2;
  }
  if (command.kind === "help") {
    console.log(USAGE);
    return 0;
  }
  try {
    if (command.kind === "stacks") await stacks(command);
    else if (command.kind === "usage") {
      const dataDir = dataDirOf(command.dataDir);
      const since = new Date(Date.now() - command.days * 24 * 60 * 60 * 1000);
      process.stdout.write(formatUsage(await readUsage(dataDir), since, dataDir));
    } else await run(command, cwd);
    return 0;
  } catch (error) {
    if (process.env.STRATA_DEBUG === "1") console.error(error);
    else console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

process.exitCode = await main(process.argv.slice(2));
