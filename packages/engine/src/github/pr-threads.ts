/**
 * What people already said on a PR: review threads, review summaries and
 * comments. A review run reads them so that it does not repeat a point, and a
 * later round reads the replies to its own comments. Read only.
 */
import type { GitHubPort } from "./port.js";
import { splitRepo } from "./pr-index.js";

export const PR_THREADS_QUERY = `
query StrataPrThreads($owner: String!, $name: String!, $number: Int!) {
  viewer { login }
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      number
      author { login }
      reviewThreads(last: 100) {
        nodes {
          isResolved path line originalLine
          comments(first: 30) { nodes { id body author { login } } }
        }
      }
      reviews(last: 50) { nodes { id body author { login } } }
      comments(last: 50) { nodes { id body author { login } } }
    }
  }
}`;

export interface CommentNode {
  id: string;
  body: string;
  author: { login: string } | null;
}

export interface PrThreadsNode {
  number: number;
  author: { login: string } | null;
  reviewThreads: {
    nodes: {
      isResolved: boolean;
      path: string;
      line: number | null;
      originalLine: number | null;
      comments: { nodes: CommentNode[] };
    }[];
  };
  reviews: { nodes: CommentNode[] };
  comments: { nodes: CommentNode[] };
}

export interface PrThreadsPage {
  viewer: { login: string };
  repository: { pullRequest: PrThreadsNode | null } | null;
}

/** Who wrote a comment. Logins stay out, so no name reaches a finding. */
export type Speaker = "you" | "the PR author" | "another person";

export interface PrRemark {
  id: string;
  by: Speaker;
  body: string;
}

export interface PrThread {
  pr: number;
  /** Null for a comment on the PR as a whole. */
  path: string | null;
  line: number | null;
  resolved: boolean;
  remarks: PrRemark[];
}

export async function readPrThreads(
  port: GitHubPort,
  repo: string,
  numbers: number[],
): Promise<PrThread[]> {
  const [owner, name] = splitRepo(repo);
  const pages = await Promise.all(
    numbers.map((number) => port.graphql<PrThreadsPage>(PR_THREADS_QUERY, { owner, name, number })),
  );
  return pages.flatMap((page) => {
    const pr = page.repository?.pullRequest;
    if (!pr) return [];
    const viewer = page.viewer.login.toLowerCase();
    const author = pr.author?.login.toLowerCase();
    const remark = (node: CommentNode): PrRemark => {
      const by = node.author?.login.toLowerCase();
      return {
        id: node.id,
        by: by === viewer ? "you" : by && by === author ? "the PR author" : "another person",
        body: node.body,
      };
    };
    const inline = pr.reviewThreads.nodes.map((thread) => ({
      pr: pr.number,
      path: thread.path,
      line: thread.line ?? thread.originalLine,
      resolved: thread.isResolved,
      remarks: thread.comments.nodes.map(remark),
    }));
    const whole = [...pr.reviews.nodes, ...pr.comments.nodes]
      .filter((node) => node.body.trim() !== "")
      .map((node) => ({
        pr: pr.number,
        path: null,
        line: null,
        resolved: false,
        remarks: [remark(node)],
      }));
    return [...inline, ...whole];
  });
}
