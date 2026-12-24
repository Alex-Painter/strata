/**
 * Turns a stack input into a Change: find the stack, pick the path, build
 * each PR's diff and the whole-stack diff, sort them into layers, and
 * describe it. Claude writes the summaries and orders the Guide when the
 * repo's settings allow it; otherwise the Guide is Strata's own groups and
 * the report says why there's no summary.
 */
import {
  type ChangeHint,
  type ChangeInput,
  type ChangeReport,
  describeRepo,
  linkedGroups,
  type PrIndex,
  REPORT_SCHEMA_VERSION,
  type Stack,
  StackError,
  type StackSeed,
  stableId,
  type Verification,
} from "@strata/core";
import type { AnalyzeOptions, ResolvedChange } from "../api.js";
import type { RepoCache } from "../git/cache.js";
import { type CommitMessage, commitMessages } from "../git/diff.js";
import type { GitHubPort } from "../github/port.js";
import { type PrText, readVerification } from "../github/verification.js";
import { type ClaudeSteps, explainWhy, summarise, wholeNotes } from "../whole.js";
import { buildStackDiffs, type StackDiffs } from "./parts.js";
import { resolveStack } from "./resolve.js";

export type StackInput = Extract<ChangeInput, { kind: "stack-of" | "stack" }>;

export class StackInputError extends Error {}

/** The PR heads to fetch before building the stack around `seed`. */
export function pullsFor(index: PrIndex, seed: StackSeed): number[] {
  const seeds = index.prs
    .filter((pr) => ("pr" in seed ? pr.number === seed.pr : pr.headRef === seed.branch))
    .map((pr) => pr.number);
  const groups = linkedGroups(index).filter((group) => group.some((n) => seeds.includes(n)));
  return [...new Set([...seeds, ...groups.flat()])].sort((a, b) => a - b);
}

export async function resolveStackChange(
  input: StackInput,
  index: PrIndex,
  cache: Pick<RepoCache, "gitDir" | "fetch">,
): Promise<ResolvedChange & { stack: Stack }> {
  const seed: StackSeed =
    input.kind === "stack-of"
      ? input.seed
      : { pr: input.numbers[0] as number, leaf: input.numbers[input.numbers.length - 1] as number };
  await cache.fetch({ pulls: pullsFor(index, seed) });
  let stack: Stack;
  try {
    stack = await resolveStack(index, seed, cache.gitDir);
  } catch (error) {
    const left = leftStack(index, seed, error);
    if (!left) throw error;
    // The saved bottom PR merged and GitHub lost its link: take the stack below the tip.
    const fromTip: StackSeed = { pr: left.tip, leaf: left.tip };
    await cache.fetch({ pulls: pullsFor(index, fromTip) });
    const found = await resolveStack(index, fromTip, cache.gitDir);
    stack = {
      ...found,
      notes: [
        ...found.notes,
        `GitHub no longer links #${left.bottom} to #${left.tip}. ` +
          `Thus Strata shows the stack below #${left.tip}, from #${found.selectedPath[0]}.`,
      ],
    };
  }
  if (input.kind === "stack" && stack.selectedPath.join(",") !== input.numbers.join(",")) {
    throw new StackInputError(
      `${input.numbers.map((n) => `#${n}`).join(", ")} is not a chain of branch links. ` +
        `The stack through #${input.numbers[0]} is ${describePath(stack.selectedPath)}.`,
    );
  }

  const nodes = new Map(stack.nodes.map((node) => [node.pr.number, node]));
  const path = stack.selectedPath.map((n) => nodes.get(n)).filter((node) => node !== undefined);
  const tip = path[path.length - 1];
  const root = path[0];
  if (!root || !tip) throw new StackInputError("The stack has no PRs.");
  const hints: ChangeHint[] = path.flatMap((node) =>
    node.anchor
      ? [
          {
            kind: "pr" as const,
            label: `#${node.pr.number} ${node.pr.title}`,
            url: node.pr.url,
            base: node.anchor,
            head: node.pr.headOid,
          },
        ]
      : [],
  );
  return {
    repo: input.repo,
    gitDir: cache.gitDir,
    revisions: stack.base ? { base: stack.base, head: tip.pr.headOid } : null,
    title: root.pr.title,
    hints,
    // PR descriptions aren't in the index yet.
    prDescriptions: [],
    stack,
  };
}

/**
 * The saved path's bottom and tip, when the tip is no longer above the bottom
 * because the bottom merged or closed. GitHub can retarget a child onto the
 * trunk without a record of its old base, which cuts the link for good.
 */
function leftStack(
  index: PrIndex,
  seed: StackSeed,
  error: unknown,
): { bottom: number; tip: number } | null {
  if (!(error instanceof StackError) || !("pr" in seed) || seed.leaf === undefined) return null;
  const bottom = index.prs.find((pr) => pr.number === seed.pr);
  const tip = index.prs.find((pr) => pr.number === seed.leaf);
  if (!bottom || !tip || bottom.state === "open" || tip.number === bottom.number) return null;
  return { bottom: bottom.number, tip: tip.number };
}

export async function stackReport(
  resolved: ResolvedChange & { stack: Stack },
  options: AnalyzeOptions,
  meta: ClaudeSteps & {
    engineVersion: string;
    startedAt: Date;
    /** The model `ask` uses for the whole-stack summary. */
    model?: string;
    /** Reads each PR's checks, reviews and PR body. Absent: the report has no verification. */
    github?: GitHubPort | null;
  },
): Promise<ChangeReport> {
  const diffs = await buildStackDiffs(resolved.stack, resolved.gitDir, {
    repoRules: meta.settings.layerRules,
    judge: meta.judge,
    ...(options.signal ? { signal: options.signal } : {}),
  });
  const whole = diffs.whole;
  const path = resolved.stack.selectedPath;
  // Read first: the why reads the PRs' titles, bodies and issues from the same query.
  const read = meta.github
    ? await verificationOf(meta.github, resolved, path, diffs, options)
    : undefined;
  const { texts = [], ...verification } = read ?? {};
  const [summaries, why] = await Promise.all([
    summarise(whole?.model ?? null, diffs.parts, meta, options),
    meta.ask
      ? explainWhy(
          {
            repo: resolved.stack.repo,
            prs: texts,
            commits: await pathCommits(resolved, path),
            whole: whole?.model ?? null,
          },
          meta,
          options,
        )
      : { why: [], sources: [], notes: [] },
  ]);
  // Notes that depend on how the work was split go on the stack, out of the whole-stack view.
  const stack: Stack = {
    ...resolved.stack,
    issues: [...resolved.stack.issues, ...diffs.issues],
    notes: [
      ...resolved.stack.notes,
      ...diffNotes(resolved.stack, diffs),
      ...summaries.partNotes,
      ...why.notes,
    ],
  };
  return {
    schemaVersion: REPORT_SCHEMA_VERSION,
    change: {
      id: stableId(
        "chg",
        describeRepo(resolved.repo),
        String(path[0]),
        String(path[path.length - 1]),
      ),
      // Claude's name for the whole change, like Linear's stack names; else the bottom PR's title.
      title: summaries.name ?? resolved.title,
      repo: resolved.repo,
      revisions: whole ? { base: whole.from, head: whole.to } : null,
      files: whole?.model.files ?? [],
      hunks: whole?.model.hunks ?? [],
      layers: whole?.model.layers ?? [],
      hints: resolved.hints,
    },
    stack,
    parts: diffs.parts.map((part) => ({ ...part, summary: summaries.parts.get(part.pr) ?? [] })),
    sources: [...(options.sources ?? []), ...why.sources],
    ...(read ? { verification: verification as Verification } : {}),
    ...(why.why.length > 0 ? { why: why.why } : {}),
    ...(summaries.brief.length > 0 ? { brief: summaries.brief } : {}),
    summary: summaries.summary,
    guide: summaries.guide,
    layerSummaries: [],
    diagrams: [],
    notes: [
      ...diffs.layerNotes,
      ...wholeNotes(resolved.repo, whole?.model ?? null, meta),
      ...summaries.notes,
    ],
    raw: { diff: whole?.diff ?? "" },
    analysis: {
      engineVersion: meta.engineVersion,
      ...(meta.ask && meta.model ? { model: meta.model } : {}),
      ...(meta.deferred ? { summariesDeferred: true } : {}),
      startedAt: meta.startedAt.toISOString(),
      durationMs: Date.now() - meta.startedAt.getTime(),
    },
  };
}

/**
 * The commits of each PR on the path, from its base as GitHub recorded it to
 * its head, oldest first and each once. A PR whose commits git does not have
 * gives none.
 */
async function pathCommits(
  resolved: ResolvedChange & { stack: Stack },
  path: number[],
): Promise<CommitMessage[]> {
  const nodes = new Map(resolved.stack.nodes.map((node) => [node.pr.number, node]));
  const seen = new Set<string>();
  const out: CommitMessage[] = [];
  for (const number of path) {
    const node = nodes.get(number);
    const from = node?.pr.baseOid ?? node?.anchor ?? resolved.stack.base;
    if (!node || !from) continue;
    for (const commit of await commitMessages(resolved.gitDir, from, node.pr.headOid)) {
      if (seen.has(commit.oid)) continue;
      seen.add(commit.oid);
      out.push(commit);
    }
  }
  return out;
}

/** A failure to read GitHub costs the report its verification, not the whole run. */
async function verificationOf(
  github: GitHubPort,
  resolved: ResolvedChange & { stack: Stack },
  path: number[],
  diffs: StackDiffs,
  options: AnalyzeOptions,
): Promise<Verification & { texts?: PrText[] }> {
  options.onProgress?.("Reading checks, reviews and verification for each PR");
  const files = new Map(diffs.parts.map((part) => [part.pr, part.files]));
  try {
    return await readVerification(
      github,
      resolved.stack.repo,
      path.map((number) => ({ number, files: files.get(number) ?? null })),
    );
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { prs: [], notes: [`Strata cannot read the verification from GitHub. ${reason}`] };
  }
}

/** Says when the whole-stack diff doesn't cover the whole path. */
function diffNotes(stack: Stack, diffs: StackDiffs): string[] {
  const path = stack.selectedPath;
  if (!stack.base) {
    return [
      `Strata cannot find where the stack left ${stack.trunk.name}. Thus there are no diffs.`,
    ];
  }
  if (!diffs.whole) {
    return [
      `Strata cannot put #${path[0]} on ${stack.trunk.name}. Thus there is no whole-stack diff.`,
    ];
  }
  const moved = diffs.moved
    ? [
        `#${diffs.moved.by} sits on newer ${stack.trunk.name} code than the PRs below it. ` +
          `Thus the whole-stack diff starts at ${diffs.moved.to.slice(0, 7)} on ${stack.trunk.name}, without the changes of this stack.`,
        ...(diffs.moved.kept.length > 0
          ? [
              `${stack.trunk.name} also changed ${describeFiles(diffs.moved.kept)} after the stack left it. ` +
                `Thus, in ${diffs.moved.kept.length === 1 ? "this file" : "these files"}, the whole-stack diff shows only the changes of #${diffs.moved.by} and the PRs above it.`,
            ]
          : []),
      ]
    : [];
  if (diffs.placed.length < path.length) {
    const left = path.filter((n) => !diffs.placed.includes(n));
    return [
      `The whole-stack diff covers ${describePath(diffs.placed)} only. ` +
        `${describePrs(left)} ${left.length === 1 ? "is not" : "are not"} in it. The stack's issues give the cause.`,
      ...moved,
    ];
  }
  return moved;
}

function describePrs(numbers: number[]): string {
  const refs = numbers.map((n) => `#${n}`);
  return refs.length <= 2
    ? refs.join(" and ")
    : `${refs.slice(0, -1).join(", ")} and ${refs.at(-1)}`;
}

function describeFiles(paths: string[]): string {
  return paths.length <= 3 ? paths.join(", ") : `${paths.length} files`;
}

function describePath(path: number[]): string {
  return path.map((n) => `#${n}`).join(" → ");
}
