import type { ClaudeSettingsResponse, MeResponse } from "@strata/core/model";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { AppShell, Breadcrumb, HomeNav } from "../components/AppShell";
import { api } from "../lib/api";
import { setPaper, storedPaper } from "../lib/paper";

/** Settings for this browser, then for each repo that Strata searches. */
export function SettingsPage({ me }: { me: MeResponse }) {
  const assigned = useQuery({ queryKey: ["assigned"], queryFn: api.assigned });
  const repos = assigned.data?.repos ?? [];
  return (
    <AppShell
      me={me}
      navLabel="Strata"
      nav={<HomeNav current={null} page="settings" />}
      top={<Breadcrumb items={[{ label: "Settings" }]} />}
    >
      <main className="page">
        <div className="page-in gap-6">
          <h1 className="h1">Settings</h1>
          <section className="grid gap-3" aria-label="Display">
            <h2 className="h2">Display</h2>
            <PaperSetting />
          </section>
          <ClaudeBackendSetting />
          <ReviewModelSetting />
          {assigned.error && <p className="alert">{assigned.error.message}</p>}
          {assigned.data && repos.length === 0 && (
            <div className="empty">No repos to search yet.</div>
          )}
          {repos.map((repo) => (
            <section key={repo} className="grid gap-3" aria-label={repo}>
              <h2 className="h2 font-mono">{repo}</h2>
              <ClaudeSetting repo={repo} />
            </section>
          ))}
        </div>
      </main>
    </AppShell>
  );
}

/** The printed-paper texture. This browser keeps the choice. */
function PaperSetting() {
  const [on, setOn] = useState(storedPaper);
  return (
    <div className="grid gap-0.5 text-[14px]">
      <label className="flex items-center gap-1.5 text-muted">
        <input
          type="checkbox"
          checked={on}
          onChange={(event) => {
            setPaper(event.target.checked);
            setOn(event.target.checked);
          }}
        />
        Show the paper texture
      </label>
      <span className="pl-5 text-[13px] text-faint">
        Strata shows the pages and the code as printed paper. This browser keeps the setting.
      </span>
    </div>
  );
}

/**
 * Which backend runs Strata's Claude calls: the server's API key, or your own
 * Claude plan through the Claude Code on this machine. Shown only on a local
 * Strata, where a plan is allowed.
 */
function ClaudeBackendSetting() {
  const queryClient = useQueryClient();
  const settings = useQuery({
    queryKey: ["claude-settings"],
    queryFn: api.claudeSettings,
    // Back from a terminal, the account can be a different one.
    refetchOnWindowFocus: true,
  });
  const save = useMutation({
    mutationFn: api.setClaudeBackend,
    onSuccess: (next) => queryClient.setQueryData(["claude-settings"], next),
  });
  const data = settings.data;
  if (!data?.planAllowed) return null;
  const error = settings.error?.message ?? save.error?.message ?? null;
  const choice = (backend: ClaudeSettingsResponse["backend"], label: string, note: string) => (
    <label className="grid gap-0.5">
      <span className="flex items-center gap-1.5 text-muted">
        <input
          type="radio"
          name="claude-backend"
          checked={data.backend === backend}
          disabled={save.isPending}
          onChange={() => save.mutate(backend)}
        />
        {label}
      </span>
      <span className="pl-5 text-[13px] text-faint">{note}</span>
    </label>
  );
  return (
    <section className="grid gap-3" aria-label="Claude">
      <h2 className="h2">Claude</h2>
      <div className="grid gap-2 text-[14px]">
        {choice(
          "subscription",
          "Use my Claude plan",
          "Runs summaries, layers, reviews and Ask through the Claude Code on this computer, signed in with your own plan. Strata never sees your sign-in.",
        )}
        {choice(
          "api",
          "Use the API key",
          data.apiKey
            ? "Billed to the server's Anthropic API key."
            : "The server has no Anthropic API key.",
        )}
        {data.backend === "subscription" && (
          <span className="text-[13px] text-faint" role="status" aria-label="Claude Code status">
            {claudeCodeLine(data)}
            {data.claudeCode?.configDir && (
              <span className="block">
                Strata has its own sign-in, in{" "}
                <span className="font-mono text-[12px]">{data.claudeCode.configDir}</span>.
              </span>
            )}
          </span>
        )}
        {error && <span className="alert">{error}</span>}
      </div>
    </section>
  );
}

const MODEL_NAMES: Record<string, { label: string; note: string }> = {
  "claude-sonnet-5-6": { label: "Sonnet 5.6", note: "About $1 for a stack of three PRs." },
  "claude-opus-5-6": { label: "Opus 5.6", note: "Costs about twice as much." },
};

/** The model that review runs use, on the API key and on a Claude plan. */
function ReviewModelSetting() {
  const queryClient = useQueryClient();
  const settings = useQuery({ queryKey: ["claude-settings"], queryFn: api.claudeSettings });
  const save = useMutation({
    mutationFn: api.setReviewModel,
    onSuccess: (next) => queryClient.setQueryData(["claude-settings"], next),
  });
  const data = settings.data;
  const error = settings.error?.message ?? save.error?.message ?? null;
  return (
    <section className="grid gap-3" aria-label="Reviews">
      <h2 className="h2">Reviews</h2>
      <fieldset className="grid gap-2 text-[14px]" aria-label="Review model">
        {data?.reviewModels.map((model) => (
          <label key={model} className="grid gap-0.5">
            <span className="flex items-center gap-1.5 text-muted">
              <input
                type="radio"
                name="review-model"
                checked={data.reviewModel === model}
                disabled={save.isPending}
                onChange={() => save.mutate(model)}
              />
              {MODEL_NAMES[model]?.label ?? model}
            </span>
            <span className="pl-5 text-[13px] text-faint">{MODEL_NAMES[model]?.note}</span>
          </label>
        ))}
        {data && !data.reviewModels.includes(data.reviewModel) && (
          <span className="text-[13px] text-faint">
            Using {data.reviewModel}, from the server's environment.
          </span>
        )}
        <span className="text-[13px] text-faint">
          The model for Run review. Applies to the next review, and costs nothing extra on a Claude
          plan.
        </span>
        {error && <span className="alert">{error}</span>}
      </fieldset>
    </section>
  );
}

function claudeCodeLine(data: ClaudeSettingsResponse): string {
  const code = data.claudeCode;
  const fallback = data.apiKey
    ? " Until then, Strata uses the API key."
    : " Until then, Strata cannot ask Claude.";
  if (!code?.installed) return `Claude Code is not installed on this computer.${fallback}`;
  // With its own folder, a plain sign-in would change the wrong account.
  const signIn = `${code.configDir ? `CLAUDE_CONFIG_DIR=${shellQuote(code.configDir)} ` : ""}claude auth login`;
  if (!code.signedIn)
    return `Claude Code is not signed in. Run ${signIn} in a terminal.${fallback}`;
  if (!code.plan)
    return `Claude Code is signed in with an API key, not a Claude plan. Run ${signIn} in a terminal to use your plan.`;
  const plan = code.planType
    ? `${code.planType.charAt(0).toUpperCase()}${code.planType.slice(1)} plan`
    : "Claude plan";
  const account = `Signed in to your ${plan}${code.email ? ` as ${code.email}` : ""}.`;
  return data.apiKey
    ? `${account} If it fails or you reach a plan limit, Strata uses the API key.`
    : account;
}

const shellQuote = (path: string) =>
  /^[\w@%+=:,./-]+$/.test(path) ? path : `'${path.replaceAll("'", "'\\''")}'`;

/**
 * Whether Claude may read this repo's code. Off by default; it writes the
 * same setting as settings/<owner>/<name>.json in Strata's data folder.
 */
function ClaudeSetting({ repo }: { repo: string }) {
  const queryClient = useQueryClient();
  const settings = useQuery({
    queryKey: ["repo-settings", repo],
    queryFn: () => api.repoSettings(repo),
  });
  const save = useMutation({
    mutationFn: (send: boolean) => api.setSendCode(repo, send),
    onSuccess: (next) => queryClient.setQueryData(["repo-settings", repo], next),
  });
  const data = settings.data;
  const error = settings.error?.message ?? save.error?.message ?? null;
  return (
    <div className="grid gap-0.5 text-[14px]">
      <label className="flex items-center gap-1.5 text-muted">
        <input
          type="checkbox"
          checked={data?.sendCodeToAnthropic ?? false}
          disabled={!data || save.isPending}
          onChange={(event) => save.mutate(event.target.checked)}
        />
        Send the code in {repo} to Claude
      </label>
      <span className="pl-5 text-[13px] text-faint">
        {data && !data.claudeAvailable
          ? "Strata has no Anthropic API key or Claude plan, so this setting has no effect."
          : "Claude writes the summaries and puts unclear files in a layer. The setting applies to the next analysis."}
      </span>
      {error && <span className="alert">{error}</span>}
    </div>
  );
}
