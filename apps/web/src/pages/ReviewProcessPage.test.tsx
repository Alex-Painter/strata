import type { ReviewProcessResponse } from "@strata/core/model";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ReviewProcessPage } from "./ReviewProcessPage";

const REVIEW =
  "---\nname: al-pr-review\ndescription: Reviews PRs.\n---\n\n# PR review\n\n## Workflow\n\n1. **Get the context.**";

const data = (): ReviewProcessResponse => ({
  source: {
    repo: "Alex-Painter/skills",
    branch: "main",
    paths: {
      review: "al-pr-review/SKILL.md",
      bugs: "al-thermo-nuclear-review/SKILL.md",
      quality: "al-thermo-nuclear-code-quality-review/SKILL.md",
    },
    pluginPath: ".claude-plugin/plugin.json",
  },
  skills: [
    {
      id: "review",
      path: "al-pr-review/SKILL.md",
      text: REVIEW,
      oid: "o1",
      commit: "7e353fd0aa",
      source: "repo",
    },
    {
      id: "bugs",
      path: "al-thermo-nuclear-review/SKILL.md",
      text: "---\nname: al-thermo-nuclear-review\n---\n# Thermo",
      oid: "o2",
      commit: null,
      source: "repo",
    },
    {
      id: "quality",
      path: "al-thermo-nuclear-code-quality-review/SKILL.md",
      text: "# Code-quality review",
      oid: null,
      commit: null,
      source: "built-in",
    },
  ],
  rules: [
    { id: "names", title: "Names", text: "No names.", defaultText: "Default names.", edited: true },
  ],
  languageRule: "Write all text in ASD-STE100.",
  models: {
    bugs: "claude-sonnet-5-6",
    quality: "claude-sonnet-5-6",
    merge: "claude-sonnet-5-6",
    again: "claude-sonnet-5-6",
  },
  note: null,
});

const sent: { url: string; method: string; body: unknown }[] = [];
let saveStatus = 200;
beforeEach(() => {
  sent.length = 0;
  saveStatus = 200;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      sent.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : null });
      if (url === "/api/review-process") return Response.json(data());
      if (url.startsWith("/api/review-process/skills/")) {
        return saveStatus === 409
          ? Response.json(
              {
                error: "Changed on GitHub since you opened it.",
                current: { ...data().skills[0], text: "Newer.", oid: "o9" },
              },
              { status: 409 },
            )
          : Response.json({ skill: data().skills[0], commitUrl: "https://github.com/x" });
      }
      if (method !== "GET") return Response.json({ ok: true });
      return Response.json([]);
    }),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

const flush = () => act(() => new Promise((resolve) => setTimeout(resolve, 20)));

async function render() {
  const container = document.createElement("div");
  document.body.append(container);
  act(() =>
    createRoot(container).render(
      <QueryClientProvider client={new QueryClient()}>
        <ReviewProcessPage me={{ login: "alex", name: null, avatarUrl: null }} />
      </QueryClientProvider>,
    ),
  );
  await flush();
  await flush();
  return container;
}

const button = (page: HTMLElement, text: string) =>
  [...page.querySelectorAll("button")].find(
    (b) => b.textContent?.trim() === text,
  ) as HTMLButtonElement;

function type(element: HTMLTextAreaElement | HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), "value")?.set;
  act(() => {
    setter?.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

it("shows the steps and the skill behind each, from the repo", async () => {
  const page = await render();
  const steps = [...page.querySelectorAll(".rp-step")].map((s) => s.textContent);
  expect(steps).toEqual([
    "GatherDiffs, PR descriptions, comments, AGENTS.md",
    "Bugs passal-thermo-nuclear-reviewSonnet 5.6",
    "Quality passal-thermo-nuclear-code-quality-reviewSonnet 5.6",
    "Merge and checkal-pr-reviewSonnet 5.6",
    "Findings by PREach on the PR that changed the line",
    "You approveTick findings, then Approve or Comment",
    "Review againal-pr-review · new code onlySonnet 5.6",
  ]);
  expect(page.querySelector("h3")?.textContent).toBe("PR review");
  expect(page.querySelector(".rp-front")?.textContent).toContain("name: al-pr-review");
  expect(page.querySelector("a[href$='/commit/7e353fd0aa']")?.textContent).toBe("7e353fd");
  act(() => button(page, "Quality passal-thermo-nuclear-code-quality-reviewSonnet 5.6").click());
  expect(page.textContent).toContain("Strata's own text");
  expect(button(page, "Add to Alex-Painter/skills")).toBeTruthy();
});

it("commits an edit with the blob it started from", async () => {
  const page = await render();
  act(() => button(page, "Edit").click());
  const area = page.querySelector("textarea") as HTMLTextAreaElement;
  type(area, `${REVIEW}\nMore.`);
  type(page.querySelector("input[aria-label='Commit message']") as HTMLInputElement, "Say more");
  act(() => button(page, "Commit to main").click());
  await flush();
  expect(sent.find((s) => s.method === "PUT")).toEqual({
    url: "/api/review-process/skills/review",
    method: "PUT",
    body: { text: `${REVIEW}\nMore.`, baseOid: "o1", message: "Say more" },
  });
  expect(page.querySelector("textarea")).toBeNull();
});

it("keeps the edit when the file changed on GitHub, and saves on top of the newer one", async () => {
  saveStatus = 409;
  const page = await render();
  act(() => button(page, "Edit").click());
  type(page.querySelector("textarea") as HTMLTextAreaElement, "Mine.");
  act(() => button(page, "Commit to main").click());
  await flush();
  expect(page.textContent).toContain("al-pr-review changed on GitHub since you opened it.");
  expect((page.querySelector("textarea") as HTMLTextAreaElement).value).toBe("Mine.");
  saveStatus = 200;
  act(() => button(page, "Commit to main").click());
  await flush();
  expect(
    sent.filter((s) => s.method === "PUT").map((s) => (s.body as { baseOid: string }).baseOid),
  ).toEqual(["o1", "o9"]);
});

it("edits a rule and puts it back to the default", async () => {
  const page = await render();
  act(() => button(page, "Strata's rules").click());
  expect(page.textContent).toContain("Write all text in ASD-STE100.");
  act(() => button(page, "Back to default").click());
  await flush();
  expect(
    sent.some((s) => s.method === "DELETE" && s.url === "/api/review-process/rules/names"),
  ).toBe(true);
  act(() => button(page, "Edit").click());
  type(page.querySelector("textarea") as HTMLTextAreaElement, "Fewer names.");
  act(() => button(page, "Save").click());
  await flush();
  expect(sent.find((s) => s.method === "PUT")?.body).toEqual({ text: "Fewer names." });
});
