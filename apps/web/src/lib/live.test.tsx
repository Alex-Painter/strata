import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { useLiveUpdates } from "./live";

/** Stands in for the browser's EventSource; `send` plays one server event. */
class FakeSource {
  static last: FakeSource | null = null;
  readonly listeners = new Map<string, ((e: { data: string }) => void)[]>();
  closed = false;
  constructor(readonly url: string) {
    FakeSource.last = this;
  }
  addEventListener(type: string, listener: (e: { data: string }) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  send(type: string, data: unknown) {
    for (const listener of this.listeners.get(type) ?? []) listener({ data: JSON.stringify(data) });
  }
  close() {
    this.closed = true;
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

function Listen() {
  useLiveUpdates(true);
  return null;
}

it("reads the list and the named Change again when the server says they changed", async () => {
  vi.stubGlobal("EventSource", FakeSource);
  const queryClient = new QueryClient();
  const invalidated: unknown[] = [];
  vi.spyOn(queryClient, "invalidateQueries").mockImplementation(async (filters) => {
    invalidated.push(filters?.queryKey);
  });
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () =>
    root.render(
      <QueryClientProvider client={queryClient}>
        <Listen />
      </QueryClientProvider>,
    ),
  );
  const source = FakeSource.last;
  if (!source) throw new Error("No stream was opened.");
  expect(source.url).toBe("/api/events");

  source.send("ready", {});
  expect(invalidated).toEqual([]);
  source.send("changes", { type: "changes", ids: ["chg_1"] });
  expect(invalidated).toEqual([
    ["changes"],
    ["assigned"],
    ["authored"],
    ["change", "chg_1"],
    ["approvals", "chg_1"],
  ]);

  // A reconnect reads the list again, in case an event was missed.
  invalidated.length = 0;
  source.send("ready", {});
  expect(invalidated).toContainEqual(["changes"]);

  await act(async () => root.unmount());
  expect(source.closed).toBe(true);
});
