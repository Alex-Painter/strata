import { QueryClient } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { changeIdOf, prefetchHref } from "./prefetch";

afterEach(() => vi.unstubAllGlobals());

it("finds the Change in a link, and nothing in other links", () => {
  expect(changeIdOf("/changes/chg_1?pr=2")).toBe("chg_1");
  expect(changeIdOf("/repos/acme/app#stack-4")).toBeNull();
  expect(changeIdOf(null)).toBeNull();
});

it("reads a Change ahead with ?prefetch=1, and only once while it is new", async () => {
  const asked: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      asked.push(url);
      return new Response(JSON.stringify({ change: { id: "chg_1" } }), {
        headers: { "content-type": "application/json" },
      });
    }),
  );
  const queryClient = new QueryClient();
  prefetchHref(queryClient, "/changes/chg_1");
  await vi.waitFor(() => expect(queryClient.getQueryData(["change", "chg_1"])).toBeTruthy());
  prefetchHref(queryClient, "/changes/chg_1");
  prefetchHref(queryClient, "/repos/acme/app#stack-4");
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(asked.sort()).toEqual(["/api/changes/chg_1/review-runs", "/api/changes/chg_1?prefetch=1"]);
});
