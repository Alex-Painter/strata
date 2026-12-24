/**
 * The engine's only door to the GitHub API. Tests swap in a fake that replays
 * recorded responses, so nothing else in the engine talks to the network.
 */

export interface GitHubPort {
  /** Runs a GraphQL query and returns its `data`. */
  graphql<T>(query: string, variables: Record<string, unknown>): Promise<T>;
}

export class GitHubError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "GitHubError";
  }
}

export interface GitHubPortOptions {
  token: string;
  endpoint?: string;
  fetch?: typeof globalThis.fetch;
  /** Waits before each retry of a 502, 503 or 504. Defaults to 1 s then 3 s. */
  retryDelaysMs?: number[];
  /** Gives up on one request after this long. Defaults to 60 s. */
  timeoutMs?: number;
}

interface GraphqlResponse<T> {
  data?: T;
  errors?: { type?: string; message: string }[];
}

/** GitHub's gateway gave up on the request; the same request often works a moment later. */
const RETRY_STATUSES = new Set([502, 503, 504]);

export function createGitHubPort(options: GitHubPortOptions): GitHubPort {
  const endpoint = options.endpoint ?? "https://api.github.com/graphql";
  const send = options.fetch ?? globalThis.fetch;
  const delays = options.retryDelaysMs ?? [1000, 3000];
  const timeoutMs = options.timeoutMs ?? 60_000;
  return {
    async graphql<T>(query: string, variables: Record<string, unknown>): Promise<T> {
      const body = JSON.stringify({ query, variables });
      let response: Response;
      for (let attempt = 0; ; attempt++) {
        try {
          response = await send(endpoint, {
            method: "POST",
            headers: {
              authorization: `bearer ${options.token}`,
              "content-type": "application/json",
              "user-agent": "strata",
            },
            body,
            signal: AbortSignal.timeout(timeoutMs),
          });
        } catch (error) {
          if (error instanceof Error && error.name === "TimeoutError") {
            throw new GitHubError(`GitHub did not answer within ${timeoutMs / 1000} s.`);
          }
          throw error;
        }
        const delay = delays[attempt];
        if (!RETRY_STATUSES.has(response.status) || delay === undefined) break;
        await response.body?.cancel().catch(() => {});
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
      if (!response.ok) {
        throw new GitHubError(await failureMessage(response), response.status);
      }
      const data = (await response.json()) as GraphqlResponse<T>;
      if (data.errors?.length) {
        throw new GitHubError(
          `GitHub GraphQL: ${data.errors.map((error) => error.message).join("; ")}`,
        );
      }
      if (!data.data) throw new GitHubError("GitHub GraphQL did not return data.");
      return data.data;
    },
  };
}

async function failureMessage(response: Response): Promise<string> {
  if (response.status === 401)
    return "GitHub did not accept the token (401). Examine GITHUB_TOKEN.";
  const reset = response.headers.get("x-ratelimit-reset");
  if (response.headers.get("x-ratelimit-remaining") === "0" && reset) {
    const at = new Date(Number(reset) * 1000).toISOString();
    return `GitHub's rate limit stops requests until ${at}.`;
  }
  const text = await response.text().catch(() => "");
  // A gateway error is an nginx HTML page: its status says all there is.
  if (/^\s*</.test(text)) return `GitHub returned ${response.status} ${response.statusText}`.trim();
  let message = text;
  try {
    message = (JSON.parse(text) as { message?: string }).message ?? text;
  } catch {}
  return `GitHub returned ${response.status}: ${message.slice(0, 300)}`;
}
