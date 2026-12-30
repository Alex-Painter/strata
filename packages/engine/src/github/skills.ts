/**
 * The reviewer's skills in their GitHub repo: read them all in one query, and
 * save one as a single commit on the branch, with the plugin's version bumped
 * so the other places that use the skills pick up the new copy.
 */
import { createHash } from "node:crypto";
import { SKILL_IDS, type SkillId, type SkillsRepo, type SkillText } from "@strata/core";
import { GitHubError, type GitHubPort } from "./port.js";

export const SKILLS_QUERY = `query StrataSkills($owner: String!, $name: String!, $ref: String!, $review: String!, $bugs: String!, $quality: String!, $reviewPath: String!, $bugsPath: String!, $qualityPath: String!) {
  repository(owner: $owner, name: $name) {
    ref(qualifiedName: $ref) {
      target {
        oid
        ... on Commit {
          reviewLog: history(first: 1, path: $reviewPath) { nodes { oid } }
          bugsLog: history(first: 1, path: $bugsPath) { nodes { oid } }
          qualityLog: history(first: 1, path: $qualityPath) { nodes { oid } }
        }
      }
    }
    review: object(expression: $review) { ... on Blob { oid text } }
    bugs: object(expression: $bugs) { ... on Blob { oid text } }
    quality: object(expression: $quality) { ... on Blob { oid text } }
  }
}`;

export interface SkillsPage {
  repository: {
    ref: {
      target: {
        oid: string;
        reviewLog?: { nodes: { oid: string }[] };
        bugsLog?: { nodes: { oid: string }[] };
        qualityLog?: { nodes: { oid: string }[] };
      };
    } | null;
    review: { oid: string; text: string | null } | null;
    bugs: { oid: string; text: string | null } | null;
    quality: { oid: string; text: string | null } | null;
  } | null;
}

export const SKILL_FILE_QUERY = `query StrataSkillFile($owner: String!, $name: String!, $ref: String!, $file: String!, $plugin: String!) {
  repository(owner: $owner, name: $name) {
    ref(qualifiedName: $ref) { target { oid } }
    file: object(expression: $file) { ... on Blob { oid text } }
    plugin: object(expression: $plugin) { ... on Blob { oid text } }
  }
}`;

export interface SkillFilePage {
  repository: {
    ref: { target: { oid: string } } | null;
    file: { oid: string; text: string | null } | null;
    plugin: { oid: string; text: string | null } | null;
  } | null;
}

export const SAVE_SKILL_MUTATION = `mutation StrataSaveSkill($input: CreateCommitOnBranchInput!) {
  createCommitOnBranch(input: $input) { commit { oid url } }
}`;

export interface SaveSkillPage {
  createCommitOnBranch: { commit: { oid: string; url: string } } | null;
}

/** What the skills repo has: a file that is not there yet is null. */
export type RepoSkills = Record<SkillId, SkillText | null>;

export async function readSkills(port: GitHubPort, source: SkillsRepo): Promise<RepoSkills> {
  const [owner, name] = split(source.repo);
  const at = (path: string) => `${source.branch}:${path}`;
  const page = await port.graphql<SkillsPage>(SKILLS_QUERY, {
    owner,
    name,
    ref: `refs/heads/${source.branch}`,
    review: at(source.paths.review),
    bugs: at(source.paths.bugs),
    quality: at(source.paths.quality),
    reviewPath: source.paths.review,
    bugsPath: source.paths.bugs,
    qualityPath: source.paths.quality,
  });
  const repo = page.repository;
  if (!repo) throw new GitHubError(`GitHub has no repo ${source.repo} that this token can read.`);
  if (!repo.ref) throw new GitHubError(`${source.repo} has no branch ${source.branch}.`);
  const target = repo.ref.target;
  const out = {} as RepoSkills;
  for (const id of SKILL_IDS) {
    const blob = repo[id];
    out[id] =
      blob && typeof blob.text === "string"
        ? {
            id,
            path: source.paths[id],
            text: blob.text,
            oid: blob.oid,
            commit: target[`${id}Log`]?.nodes[0]?.oid ?? null,
            source: "repo",
          }
        : null;
  }
  return out;
}

/** The file changed on the branch since the edit started. */
export class SkillConflictError extends Error {
  constructor(readonly current: SkillText | null) {
    super("Changed on GitHub since you opened it.");
    this.name = "SkillConflictError";
  }
}

export interface SaveSkill {
  source: SkillsRepo;
  id: SkillId;
  text: string;
  /** The blob the edit started from; null for a new file. */
  baseOid: string | null;
  message: string;
}

/**
 * Saves one skill as one commit, with the plugin's patch version bumped in the
 * same commit. Stops with SkillConflictError when the file moved on since
 * `baseOid`; another file moving on is fine.
 */
export async function saveSkill(
  port: GitHubPort,
  save: SaveSkill,
): Promise<{ skill: SkillText; commitUrl: string }> {
  const { source, id, text } = save;
  const path = source.paths[id];
  const [owner, name] = split(source.repo);
  for (let attempt = 0; ; attempt++) {
    const page = await port.graphql<SkillFilePage>(SKILL_FILE_QUERY, {
      owner,
      name,
      ref: `refs/heads/${source.branch}`,
      file: `${source.branch}:${path}`,
      plugin: `${source.branch}:${source.pluginPath ?? path}`,
    });
    const repo = page.repository;
    if (!repo?.ref) throw new GitHubError(`Cannot read ${source.repo} ${source.branch}.`);
    const now = repo.file?.oid ?? null;
    if (now !== save.baseOid) {
      throw new SkillConflictError(
        repo.file && typeof repo.file.text === "string"
          ? { id, path, text: repo.file.text, oid: repo.file.oid, commit: null, source: "repo" }
          : null,
      );
    }
    const additions = [{ path, contents: base64(text) }];
    const plugin = source.pluginPath && repo.plugin?.text ? bumpVersion(repo.plugin.text) : null;
    if (source.pluginPath && plugin)
      additions.push({ path: source.pluginPath, contents: base64(plugin) });
    try {
      const result = await port.graphql<SaveSkillPage>(SAVE_SKILL_MUTATION, {
        input: {
          branch: { repositoryNameWithOwner: source.repo, branchName: source.branch },
          message: { headline: save.message.trim() || `${path}: edit from Strata` },
          expectedHeadOid: repo.ref.target.oid,
          fileChanges: { additions },
        },
      });
      const commit = result.createCommitOnBranch?.commit;
      if (!commit) throw new GitHubError("GitHub did not make the commit.");
      return {
        skill: { id, path, text, oid: gitBlobOid(text), commit: commit.oid, source: "repo" },
        commitUrl: commit.url,
      };
    } catch (error) {
      // Someone pushed between the read and the commit: read again once.
      const moved =
        error instanceof Error && /expected branch to point|expectedHeadOid/i.test(error.message);
      if (!moved || attempt > 0) throw error;
    }
  }
}

/** Adds one to the patch number of the manifest's `version`; null when it has none. */
export function bumpVersion(manifest: string): string | null {
  const match = /("version"\s*:\s*")(\d+)\.(\d+)\.(\d+)(")/.exec(manifest);
  if (!match) return null;
  const [all, before, major, minor, patch, after] = match;
  return manifest.replace(all, `${before}${major}.${minor}.${Number(patch) + 1}${after}`);
}

/** The id git gives a file with this text. */
export function gitBlobOid(text: string): string {
  const bytes = Buffer.from(text, "utf8");
  return createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
}

function base64(text: string): string {
  return Buffer.from(text, "utf8").toString("base64");
}

function split(repo: string): [string, string] {
  const [owner, name] = repo.split("/");
  if (!owner || !name) throw new GitHubError(`"${repo}" is not owner/name.`);
  return [owner, name];
}
