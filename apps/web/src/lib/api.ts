/**
 * Typed fetch helpers for the server's JSON API. Requests are same-origin
 * (the Vite dev server proxies /api), so the session cookie rides along.
 */
import type {
  ApiError,
  ApprovalsResponse,
  ApproveRequest,
  ApproveResponse,
  AssignedStatus,
  AuthoredResponse,
  ChangeDetail,
  ChangeSummary,
  ChatMessage,
  ChatStreamEvent,
  ChatThread,
  ClaudeSettingsResponse,
  CreateChangeRequest,
  FileResponse,
  MeResponse,
  MergeRequest,
  MergeResponse,
  OpenCommentsResponse,
  PendingResponse,
  PostChatMessageRequest,
  RepoSettingsResponse,
  ReviewComment,
  ReviewFinding,
  ReviewProcessResponse,
  ReviewRunsResponse,
  RuleId,
  RunInfo,
  SaveSkillRequest,
  SaveSkillResponse,
  SkillId,
  StacksResponse,
  SubmitReviewRequest,
  SubmitReviewResponse,
  UsageResponse,
} from "@strata/core/model";

export class HttpError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    /** The error's JSON body, for answers that carry more than a message. */
    public readonly body: unknown = null,
  ) {
    super(message);
    this.name = "HttpError";
  }
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: {
      Accept: "application/json",
      ...(init.body ? { "Content-Type": "application/json" } : {}),
      ...init.headers,
    },
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as ApiError | null;
    throw new HttpError(res.status, body?.error ?? `${res.status} ${res.statusText}`, body);
  }
  return (res.status === 204 ? undefined : await res.json()) as T;
}

const post = (body: unknown): RequestInit => ({ method: "POST", body: JSON.stringify(body) });

/** The server is still working on it (a 202): ask again for progress or the result. */
export function isPending(body: unknown): body is PendingResponse {
  return typeof body === "object" && body !== null && (body as PendingResponse).pending === true;
}

/**
 * How often a query asks again while the server is still working: each second,
 * until it answers or fails. A failed read isn't retried by itself, since each
 * try starts the whole read again.
 */
export function pollWhilePending(query: {
  state: { status: string; data: unknown };
}): number | false {
  return query.state.status !== "error" && isPending(query.state.data) ? 1000 : false;
}

/**
 * How often a stack list asks again: like pollWhilePending, then every few
 * seconds while the server reads a newer list behind the one it answered.
 */
export function pollStacks(query: { state: { status: string; data: unknown } }): number | false {
  const data = query.state.data as { refreshing?: boolean } | undefined;
  return (
    pollWhilePending(query) || (query.state.status !== "error" && data?.refreshing ? 5000 : false)
  );
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export interface PollOptions {
  onProgress?: (step: string | null) => void;
  /** Stops asking; the request then rejects. */
  signal?: AbortSignal;
}

/** Sends the request until it's done, passing on the progress of each 202. */
async function untilDone<T>(
  send: () => Promise<T | PendingResponse>,
  { onProgress, signal }: PollOptions,
): Promise<T> {
  for (;;) {
    const body = await send();
    signal?.throwIfAborted();
    if (!isPending(body)) return body;
    onProgress?.(body.progress);
    await sleep(1000);
    signal?.throwIfAborted();
  }
}

const repoPath = (repo: string) => repo.split("/").map(encodeURIComponent).join("/");

export const api = {
  me: () => request<MeResponse>("/api/me"),
  /** `repo` is `owner/name`. */
  claudeSettings: () => request<ClaudeSettingsResponse>("/api/claude"),
  setClaudeBackend: (backend: ClaudeSettingsResponse["backend"]) =>
    request<ClaudeSettingsResponse>("/api/claude", post({ backend })),
  setReviewModel: (reviewModel: string) =>
    request<ClaudeSettingsResponse>("/api/claude", post({ reviewModel })),
  repoSettings: (repo: string) =>
    request<RepoSettingsResponse>(`/api/repos/${repoPath(repo)}/settings`),
  setSendCode: (repo: string, sendCodeToAnthropic: boolean) =>
    request<RepoSettingsResponse>(
      `/api/repos/${repoPath(repo)}/settings`,
      post({ sendCodeToAnthropic }),
    ),
  signOut: () => request<void>("/auth/logout", post({})),
  /** `repo` is `owner/name`. Pending while the server is still reading it; ask again. */
  stacks: (repo: string) =>
    request<StacksResponse | PendingResponse>(
      `/api/repos/${repo.split("/").map(encodeURIComponent).join("/")}/stacks`,
    ),
  /** `repo` is `owner/name`. Your own open PRs there, newest update first. */
  authored: (repo: string) => request<AuthoredResponse>(`/api/repos/${repoPath(repo)}/authored`),
  /** Open review comments that people left on some of your PRs, each with a level. */
  openComments: (repo: string, prs: number[]) =>
    request<OpenCommentsResponse>(
      `/api/repos/${repoPath(repo)}/open-comments?prs=${prs.join(",")}`,
    ),
  /** Merges your own PRs on GitHub, bottom first. */
  merge: (repo: string, body: MergeRequest) =>
    request<MergeResponse>(`/api/repos/${repoPath(repo)}/merge`, post(body)),
  /** Re-requests a review of your PR from people who reviewed it. It notifies them. */
  requestReview: (repo: string, number: number, logins: string[]) =>
    request<{ ok: true }>(
      `/api/repos/${repoPath(repo)}/prs/${number}/request-review`,
      post({ logins }),
    ),
  changes: () => request<ChangeSummary[]>("/api/changes"),
  /** Where the search for PRs assigned to you stands. */
  assigned: () => request<AssignedStatus>("/api/assigned"),
  /** Starts that search now, or joins the one going. */
  searchAssigned: () => request<AssignedStatus>("/api/assigned/search", post({})),
  change: (id: string) => request<ChangeDetail>(`/api/changes/${encodeURIComponent(id)}`),
  /** The saved Change, read ahead of a click: starts no GitHub read and no run. */
  prefetchChange: (id: string) =>
    request<ChangeDetail>(`/api/changes/${encodeURIComponent(id)}?prefetch=1`),
  createChange: (body: CreateChangeRequest, options: PollOptions = {}) =>
    untilDone(
      () =>
        request<ChangeDetail | PendingResponse>("/api/changes", {
          ...post(body),
          ...(options.signal ? { signal: options.signal } : {}),
        }),
      options,
    ),
  /** What the Approve action can do for each PR on the Change's path, read from GitHub now. */
  approvals: (id: string) =>
    request<ApprovalsResponse>(`/api/changes/${encodeURIComponent(id)}/approvals`),
  /** Sends approving reviews to GitHub. Only call it from a person's click. */
  approve: (id: string, body: ApproveRequest) =>
    request<ApproveResponse>(`/api/changes/${encodeURIComponent(id)}/approve`, post(body)),
  /** The comments of a Change's pending reviews, and the ones already sent. */
  comments: (changeId: string) =>
    request<ReviewComment[]>(`/api/changes/${encodeURIComponent(changeId)}/comments`),
  updateComment: (id: string, body: string) =>
    request<ReviewComment>(`/api/comments/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify({ body }),
    }),
  deleteComment: (id: string) =>
    request<void>(`/api/comments/${encodeURIComponent(id)}`, { method: "DELETE" }),
  /** Sends one PR's review to GitHub. */
  submitReview: (changeId: string, body: SubmitReviewRequest) =>
    request<SubmitReviewResponse>(
      `/api/changes/${encodeURIComponent(changeId)}/review`,
      post(body),
    ),
  /** The Change's last review with its findings, and the run going now. */
  reviewRuns: (changeId: string) =>
    request<ReviewRunsResponse>(`/api/changes/${encodeURIComponent(changeId)}/review-runs`),
  /** Starts a review, which asks Claude. Only call it from a person's click. */
  startReview: (changeId: string) =>
    request<ReviewRunsResponse>(
      `/api/changes/${encodeURIComponent(changeId)}/review-runs`,
      post({}),
    ),
  /** Adds a finding's comment to its PR's pending review, or takes it out again. */
  tickFinding: (id: string, ticked: boolean) =>
    request<ReviewFinding>(`/api/findings/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify({ ticked }),
    }),
  runAgain: (id: string) =>
    request<RunInfo>(`/api/changes/${encodeURIComponent(id)}/runs`, post({})),
  threads: (changeId: string) =>
    request<ChatThread[]>(`/api/changes/${encodeURIComponent(changeId)}/threads`),
  createThread: (changeId: string) =>
    request<ChatThread>(`/api/changes/${encodeURIComponent(changeId)}/threads`, post({})),
  messages: (threadId: string) =>
    request<ChatMessage[]>(`/api/threads/${encodeURIComponent(threadId)}/messages`),
  /** One file of a Change at a revision its report names. */
  file: (changeId: string, path: string, revision: string) =>
    request<FileResponse>(
      `/api/changes/${encodeURIComponent(changeId)}/file?path=${encodeURIComponent(path)}&rev=${encodeURIComponent(revision)}`,
    ),
  /** The review skills from the skills repo, and Strata's rules round them. */
  reviewProcess: () => request<ReviewProcessResponse>("/api/review-process"),
  /** Commits a skill to the skills repo as the signed-in user. A 409 means it changed on GitHub. */
  saveSkill: (id: SkillId, body: SaveSkillRequest) =>
    request<SaveSkillResponse>(`/api/review-process/skills/${id}`, {
      method: "PUT",
      body: JSON.stringify(body),
    }),
  saveRule: (id: RuleId, text: string) =>
    request<{ ok: true }>(`/api/review-process/rules/${id}`, {
      method: "PUT",
      body: JSON.stringify({ text }),
    }),
  resetRule: (id: RuleId) =>
    request<{ ok: true }>(`/api/review-process/rules/${id}`, { method: "DELETE" }),
  /** What Strata sent to Claude in the last `days` days, and what it cost. */
  usage: (days: number) => request<UsageResponse>(`/api/usage?days=${days}`),
  ask,
};

/**
 * Posts a question and reads the answer as it streams: each server-sent
 * event goes to `onEvent`. Resolves when the stream ends.
 */
async function ask(
  threadId: string,
  body: PostChatMessageRequest,
  onEvent: (event: ChatStreamEvent) => void,
  signal?: AbortSignal,
): Promise<void> {
  const res = await fetch(`/api/threads/${encodeURIComponent(threadId)}/messages`, {
    method: "POST",
    headers: { Accept: "text/event-stream", "Content-Type": "application/json" },
    body: JSON.stringify(body),
    ...(signal ? { signal } : {}),
  });
  if (!res.ok || !res.body) {
    const error = (await res.json().catch(() => null)) as ApiError | null;
    throw new HttpError(res.status, error?.error ?? `${res.status} ${res.statusText}`);
  }
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += value;
    let end = buffer.indexOf("\n\n");
    while (end !== -1) {
      const data = buffer
        .slice(0, end)
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trimStart())
        .join("\n");
      buffer = buffer.slice(end + 2);
      if (data) onEvent(JSON.parse(data) as ChatStreamEvent);
      end = buffer.indexOf("\n\n");
    }
  }
}
