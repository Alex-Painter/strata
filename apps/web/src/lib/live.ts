import type { QueryClient } from "@tanstack/react-query";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";

/** What the server sends on /api/events when GitHub status a tab shows has changed. */
export interface LiveEvent {
  type: "changes";
  /** The Changes whose PRs changed; empty when only the list did. */
  ids: string[];
}

/** Reads again what a live event says has changed. */
export function applyLiveEvent(queryClient: QueryClient, event: LiveEvent): void {
  void queryClient.invalidateQueries({ queryKey: ["changes"] });
  void queryClient.invalidateQueries({ queryKey: ["assigned"] });
  void queryClient.invalidateQueries({ queryKey: ["authored"] });
  for (const id of event.ids) {
    void queryClient.invalidateQueries({ queryKey: ["change", id] });
    void queryClient.invalidateQueries({ queryKey: ["approvals", id] });
  }
}

/**
 * Listens to the server's live updates while the app is open, so PR status
 * changes on GitHub show without a reload. The browser reconnects by itself;
 * each (re)connect reads the list again in case an event was missed.
 */
export function useLiveUpdates(enabled: boolean): void {
  const queryClient = useQueryClient();
  useEffect(() => {
    if (!enabled || typeof EventSource === "undefined") return;
    const source = new EventSource("/api/events");
    let opened = false;
    source.addEventListener("ready", () => {
      if (opened) applyLiveEvent(queryClient, { type: "changes", ids: [] });
      opened = true;
    });
    source.addEventListener("changes", (message) => {
      try {
        applyLiveEvent(queryClient, JSON.parse((message as MessageEvent<string>).data));
      } catch {
        // A malformed event is dropped; the next poll catches up.
      }
    });
    return () => source.close();
  }, [enabled, queryClient]);
}
