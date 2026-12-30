/**
 * The review threads on some of your PRs that are still open and that a
 * person started: the input of the open comments on Your PRs. Read only, one
 * request per PR, and only for PRs that the list of your PRs says have open
 * threads, so the PR index query stays light.
 */
import type { OpenComment } from "@strata/core";
import type { GitHubPort } from "./port.js";
import { splitRepo } from "./pr-index.js";

export const OPEN_COMMENTS_QUERY = `
query StrataOpenComments($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      number
      author { login }
      reviewThreads(first: 100) {
        nodes {
          id isResolved isOutdated path line originalLine
          first: comments(first: 1) { nodes { diffHunk } }
          comments(first: 20) {
            totalCount
            nodes { body createdAt url author { __typename login } }
          }
        }
      }
    }
  }
}`;

export interface OpenThreadComment {
  body: string;
  createdAt: string;
  url: string;
  author: { __typename: string; login: string } | null;
}

export interface OpenThreadNode {
  id: string;
  isResolved: boolean;
  isOutdated: boolean;
  path: string;
  line: number | null;
  originalLine: number | null;
  first: { nodes: { diffHunk: string }[] };
  comments: { totalCount: number; nodes: OpenThreadComment[] };
}

export interface OpenCommentsPage {
  repository: {
    pullRequest: {
      number: number;
      author: { login: string } | null;
      reviewThreads: { nodes: OpenThreadNode[] };
    } | null;
  } | null;
}

/** An open thread with what Claude needs to set its level. */
export interface OpenThread {
  comment: OpenComment;
  /** The last lines of the diff hunk it is on. */
  hunk: string;
  /** Every comment in order, by "reviewer" or "author": logins stay out of the prompt. */
  remarks: { by: "reviewer" | "author"; body: string }[];
}

/** Lines of the hunk kept: the commented line is the last of GitHub's diffHunk. */
const HUNK_LINES = 8;

export function isBot(author: OpenThreadComment["author"]): boolean {
  return author?.__typename === "Bot" || Boolean(author?.login.toLowerCase().endsWith("[bot]"));
}

export async function readOpenThreads(
  port: GitHubPort,
  repo: string,
  numbers: number[],
): Promise<OpenThread[]> {
  const [owner, name] = splitRepo(repo);
  const pages = await Promise.all(
    numbers.map((number) =>
      port.graphql<OpenCommentsPage>(OPEN_COMMENTS_QUERY, { owner, name, number }),
    ),
  );
  return pages.flatMap((page) => {
    const pr = page.repository?.pullRequest;
    if (!pr) return [];
    const author = pr.author?.login.toLowerCase() ?? "";
    const isAuthor = (c: OpenThreadComment) => c.author?.login.toLowerCase() === author;
    return pr.reviewThreads.nodes.flatMap((thread): OpenThread[] => {
      const comments = thread.comments.nodes;
      const first = comments[0];
      const last = comments.at(-1);
      // Resolved, a bot's, or a note the author left on their own PR.
      if (thread.isResolved || !first || !last || isBot(first.author) || isAuthor(first)) return [];
      const hunk = (thread.first.nodes[0]?.diffHunk ?? "")
        .split("\n")
        .slice(-HUNK_LINES)
        .join("\n");
      return [
        {
          comment: {
            id: thread.id,
            pr: pr.number,
            path: thread.path,
            line: thread.line ?? thread.originalLine,
            outdated: thread.isOutdated,
            by: first.author?.login ?? "ghost",
            at: first.createdAt,
            body: first.body,
            replies: Math.max(0, thread.comments.totalCount - 1),
            lastBy: isAuthor(last) ? "you" : (last.author?.login ?? "ghost"),
            move: isAuthor(last) ? "them" : "you",
            url: first.url,
            level: null,
            reason: null,
            levelBy: null,
          },
          hunk,
          remarks: comments
            .filter((c) => !isBot(c.author))
            .map((c) => ({ by: isAuthor(c) ? "author" : "reviewer", body: c.body })),
        },
      ];
    });
  });
}
