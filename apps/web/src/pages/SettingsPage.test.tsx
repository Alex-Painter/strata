import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SettingsPage } from "./SettingsPage";

let send = false;
const REVIEWS = {
  reviewModel: "claude-sonnet-5-6",
  reviewModels: ["claude-sonnet-5-6", "claude-opus-5-6"],
};
const SIGNED_OUT = {
  installed: true,
  signedIn: false,
  plan: false,
  planType: null,
  email: null,
  configDir: null,
};
const NO_PLAN = { backend: "api", planAllowed: false, apiKey: true, claudeCode: null, ...REVIEWS };
let claude: Record<string, unknown> = NO_PLAN;
beforeEach(() => {
  send = false;
  claude = { ...NO_PLAN };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/assigned") {
        return Response.json({
          repos: ["acme/app"],
          running: false,
          progress: null,
          lastFinishedAt: null,
          errors: [],
        });
      }
      if (url === "/api/claude") {
        if (init?.method === "POST") Object.assign(claude, JSON.parse(String(init.body)));
        return Response.json(claude);
      }
      if (url === "/api/repos/acme/app/settings") {
        if (init?.method === "POST") send = JSON.parse(String(init.body)).sendCodeToAnthropic;
        return Response.json({
          repo: "acme/app",
          sendCodeToAnthropic: send,
          claudeAvailable: true,
        });
      }
      return Response.json([]);
    }),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

const flush = () => act(() => new Promise((resolve) => setTimeout(resolve, 20)));

it("turns Claude on for each searched repo, off until you do", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  act(() =>
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <SettingsPage me={{ login: "alex", name: null, avatarUrl: null }} />
      </QueryClientProvider>,
    ),
  );
  await flush();
  await flush();
  const claude = [...container.querySelectorAll("label")]
    .find((l) => l.textContent?.startsWith("Send the code in acme/app to Claude"))
    ?.querySelector("input") as HTMLInputElement;
  expect(claude.checked).toBe(false);
  act(() => claude.click());
  await flush();
  expect(send).toBe(true);
  expect(claude.checked).toBe(true);
  act(() => root.unmount());
});

it("turns the paper texture on and off, and the browser keeps it", async () => {
  localStorage.removeItem("strata-paper");
  delete document.documentElement.dataset.paper;
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  act(() =>
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <SettingsPage me={{ login: "alex", name: null, avatarUrl: null }} />
      </QueryClientProvider>,
    ),
  );
  await flush();
  const paper = [...container.querySelectorAll("label")]
    .find((l) => l.textContent === "Show the paper texture")
    ?.querySelector("input") as HTMLInputElement;
  expect(paper.checked).toBe(false);
  expect(document.documentElement.dataset.paper).toBeUndefined();
  act(() => paper.click());
  expect(paper.checked).toBe(true);
  expect(document.documentElement.dataset.paper).toBe("on");
  expect(localStorage.getItem("strata-paper")).toBe("on");
  act(() => paper.click());
  expect(document.documentElement.dataset.paper).toBeUndefined();
  expect(localStorage.getItem("strata-paper")).toBe("off");
  act(() => root.unmount());
});

function renderSettings() {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  act(() =>
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <SettingsPage me={{ login: "alex", name: null, avatarUrl: null }} />
      </QueryClientProvider>,
    ),
  );
  return { container, root };
}

it("switches Claude to your own plan and says whether Claude Code is signed in", async () => {
  claude = {
    backend: "api",
    planAllowed: true,
    apiKey: true,
    claudeCode: { ...SIGNED_OUT },
    ...REVIEWS,
  };
  const { container, root } = renderSettings();
  await flush();
  const radio = (label: string) =>
    [...container.querySelectorAll("label")]
      .find((l) => l.textContent?.startsWith(label))
      ?.querySelector("input") as HTMLInputElement;
  expect(radio("Use the API key").checked).toBe(true);
  expect(container.querySelector('[aria-label="Claude Code status"]')).toBeNull();
  act(() => radio("Use my Claude plan").click());
  await flush();
  expect(claude.backend).toBe("subscription");
  expect(radio("Use my Claude plan").checked).toBe(true);
  expect(container.querySelector('[aria-label="Claude Code status"]')?.textContent).toBe(
    "Claude Code is not signed in. Run claude auth login in a terminal. Until then, Strata uses the API key.",
  );
  act(() => root.unmount());
});

it("switches the model for review runs, also where a plan is not allowed", async () => {
  const { container, root } = renderSettings();
  await flush();
  const radio = (label: string) =>
    [...container.querySelectorAll('[aria-label="Review model"] label')]
      .find((l) => l.textContent?.startsWith(label))
      ?.querySelector("input") as HTMLInputElement;
  expect(radio("Sonnet 5.6").checked).toBe(true);
  act(() => radio("Opus 5.6").click());
  await flush();
  expect(claude.reviewModel).toBe("claude-opus-5-6");
  expect(radio("Opus 5.6").checked).toBe(true);
  act(() => root.unmount());
});

it("hides the Claude backend where a plan is not allowed", async () => {
  const { container, root } = renderSettings();
  await flush();
  expect(container.querySelector('[aria-label="Claude"]')).toBeNull();
  act(() => root.unmount());
});

it("names the plan and account in use, and the sign-in command for Strata's own folder", async () => {
  const status = async (code: object) => {
    claude = {
      ...NO_PLAN,
      backend: "subscription",
      planAllowed: true,
      claudeCode: { ...SIGNED_OUT, ...code },
    };
    const { container, root } = renderSettings();
    await flush();
    const text = container.querySelector('[aria-label="Claude Code status"]')?.textContent;
    act(() => root.unmount());
    return text;
  };
  expect(
    await status({ signedIn: true, plan: true, planType: "team", email: "dev@example.com" }),
  ).toBe(
    "Signed in to your Team plan as dev@example.com. If it fails or you reach a plan limit, Strata uses the API key.",
  );
  const own = await status({ configDir: "/Users/dev/.claude-strata" });
  expect(own).toContain("Run CLAUDE_CONFIG_DIR=/Users/dev/.claude-strata claude auth login in");
  expect(own).toContain("Strata has its own sign-in, in /Users/dev/.claude-strata.");
});
