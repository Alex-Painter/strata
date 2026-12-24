import type { UsageResponse } from "@strata/core/model";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { costTicks, tickMoney, UsagePage } from "./UsagePage";

const totals = (costUsd: number, requests = 1, cached = 0) => ({
  requests,
  cached,
  inputTokens: 12_000,
  outputTokens: 800,
  costUsd,
  unpriced: 0,
});
const today = new Date().toISOString().slice(0, 10);

const usage = (days: number): UsageResponse => ({
  since: "2026-10-14T00:00:00.000Z",
  days,
  total: totals(1.5, 3, 2),
  byTask: [
    { task: "whole-summary", models: ["claude-sonnet-5-5"], ...totals(1.2) },
    { task: "layers", models: ["claude-haiku-5-5"], ...totals(0.3, 2, 2) },
  ],
  byModel: [],
  byBackend: [],
  fallbacks: 0,
  byDay: [{ day: today, costByTask: { "whole-summary": 1.2, layers: 0.3 }, ...totals(1.5, 3, 2) }],
  byChange: [
    { changeId: "chg_1", repo: "acme/app", title: "Add billing", ...totals(1.4) },
    { changeId: null, repo: null, title: null, ...totals(0.1) },
  ],
  billed: { costUsd: 1.62, scope: "key" },
  billedError: null,
});

const asked: string[] = [];
beforeEach(() => {
  asked.length = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      asked.push(url);
      if (url.startsWith("/api/usage")) {
        return Response.json(usage(Number(new URL(url, "http://x").searchParams.get("days"))));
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

async function render() {
  const container = document.createElement("div");
  document.body.append(container);
  act(() =>
    createRoot(container).render(
      <QueryClientProvider client={new QueryClient()}>
        <UsagePage me={{ login: "alex", name: null, avatarUrl: null }} />
      </QueryClientProvider>,
    ),
  );
  await flush();
  await flush();
  return container;
}

it("shows the cost by feature and by Change, and the billed amount", async () => {
  const page = await render();
  expect(asked).toContain("/api/usage?days=30");
  const text = page.textContent ?? "";
  expect(text).toContain("Estimated cost$1.50");
  expect(text).toContain("Billed by Anthropic$1.62");
  expect(text).toContain("Answers from the cache2");
  const features = [...page.querySelectorAll("section[aria-labelledby='feature-h'] tbody tr")];
  expect(features.map((row) => row.querySelector("td")?.textContent)).toEqual([
    "Whole-stack summary and Guide",
    "Layers",
  ]);
  expect(features[0]?.textContent).toContain("80%");
  const change = page.querySelector("a[href='/changes/chg_1']");
  expect(change?.textContent).toContain("Add billing");
  expect(text).toContain("No Change recorded");
  const bar = page.querySelector(`li[data-day='${today}']`);
  expect(bar?.getAttribute("aria-label")).toBe(
    `${today}: $1.50 (Whole-stack summary and Guide $1.20, Layers $0.30)`,
  );
});

it("puts the chart on a dollar axis and shows a day's costs on hover", async () => {
  const page = await render();
  const axis = page.querySelector("section[aria-labelledby='day-h']")?.textContent ?? "";
  for (const tick of ["$0", "$0.50", "$1.00", "$1.50"]) expect(axis).toContain(tick);
  expect(page.querySelectorAll("ol[aria-label='Cost each day'] > li")).toHaveLength(30);
  const bar = page.querySelector(`li[data-day='${today}']`);
  act(() => {
    bar?.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
  });
  const tip = page.querySelector("[role='tooltip']");
  expect(tip?.textContent).toContain("$1.50");
  expect(tip?.textContent).toContain("Whole-stack summary and Guide$1.20");
  expect(tip?.textContent).toContain("Layers$0.30");
  expect(tip?.textContent).toContain("3 requests, 2 from the cache");
});

it("rounds the axis to a step that fits the highest day", () => {
  expect(costTicks(1.5)).toEqual([0, 0.5, 1, 1.5]);
  expect(costTicks(0.62)).toEqual([0, 0.2, 0.4, 0.6, 0.8]);
  expect(costTicks(0.003)).toEqual([0, 0.001, 0.002, 0.003]);
  expect(costTicks(0)).toEqual([0, 0.25]);
  expect(tickMoney(0.5, 0.25)).toBe("$0.50");
  expect(tickMoney(4, 1)).toBe("$4");
  expect(tickMoney(0, 1)).toBe("$0");
});

it("asks again for the period that you select", async () => {
  const page = await render();
  const seven = [...page.querySelectorAll("button")].find((b) => b.textContent === "7 days");
  expect(seven?.getAttribute("aria-pressed")).toBe("false");
  act(() => seven?.click());
  await flush();
  expect(asked).toContain("/api/usage?days=7");
  expect(seven?.getAttribute("aria-pressed")).toBe("true");
});
