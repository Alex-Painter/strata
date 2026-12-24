/**
 * Re-requesting a review on your own PR, from people who reviewed it before.
 * It notifies them, so Strata sends it only when a person presses the button.
 */
import { GitHubError, type GitHubPort } from "./port.js";
import { splitRepo } from "./pr-index.js";

export const REVIEW_REQUEST_READ_QUERY = `
query StrataReviewRequestRead($owner: String!, $name: String!, $number: Int!) {
  viewer { login }
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      id number state
      author { login }
      latestReviews(first: 50) { nodes { author { __typename login ... on User { id } } } }
    }
  }
}`;

export const REQUEST_REVIEWS_MUTATION = `
mutation StrataRequestReviews($id: ID!, $users: [ID!]!) {
  requestReviews(input: { pullRequestId: $id, userIds: $users, union: true }) {
    pullRequest { number }
  }
}`;

export interface ReviewRequestReadPage {
  viewer: { login: string };
  repository: {
    pullRequest: {
      id: string;
      number: number;
      state: "OPEN" | "MERGED" | "CLOSED";
      author: { login: string } | null;
      latestReviews: {
        nodes: ({ author: { __typename: string; login: string; id?: string } | null } | null)[];
      };
    } | null;
  } | null;
}

/** Strata checked and sent nothing: the request does not fit the PR. */
export class ReviewRequestRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReviewRequestRefused";
  }
}

export async function requestReview(
  port: GitHubPort,
  repo: string,
  number: number,
  logins: string[],
): Promise<void> {
  const [owner, name] = splitRepo(repo);
  const page = await port.graphql<ReviewRequestReadPage>(REVIEW_REQUEST_READ_QUERY, {
    owner,
    name,
    number,
  });
  const pr = page.repository?.pullRequest;
  if (!pr) throw new ReviewRequestRefused(`GitHub has no PR #${number} in ${repo}.`);
  if (pr.state !== "OPEN") throw new ReviewRequestRefused(`#${number} is not open.`);
  if (pr.author?.login.toLowerCase() !== page.viewer.login.toLowerCase()) {
    throw new ReviewRequestRefused(`#${number} is not yours.`);
  }
  const people = new Map(
    pr.latestReviews.nodes.flatMap((n) =>
      n?.author?.__typename === "User" && n.author.id
        ? [[n.author.login.toLowerCase(), n.author.id] as const]
        : [],
    ),
  );
  const ids = logins.map((login) => {
    const id = people.get(login.toLowerCase());
    if (!id) throw new ReviewRequestRefused(`${login} has not reviewed #${number}.`);
    return id;
  });
  try {
    await port.graphql(REQUEST_REVIEWS_MUTATION, { id: pr.id, users: ids });
  } catch (error) {
    if (error instanceof GitHubError) {
      throw new GitHubError(
        `GitHub did not re-request the review on #${number}. ${error.message.replace(/^GitHub GraphQL:\s*/, "")}`,
        error.status,
      );
    }
    throw error;
  }
}
