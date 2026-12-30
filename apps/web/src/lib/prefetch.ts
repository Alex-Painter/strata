/**
 * Reading ahead, so a click shows its page at once. Only data that costs no
 * Claude call: a Change as Strata saved it and its review runs (both from
 * Strata's own database), and the lists behind the other pages. Read-ahead
 * never starts a run or a review; the page reads everything again, GitHub
 * status included, when it opens.
 */
import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { api } from "./api";

/** How long read-ahead data counts as new, so a second hover reads nothing. */
const FRESH_MS = 30_000;
/** Rows of a list read ahead as soon as it shows, before any hover. */
export const AHEAD = 8;

/** The Change id in a `/changes/<id>` link, else null. */
export function changeIdOf(href: string | null | undefined): string | null {
  const match = href?.match(/^\/changes\/([^/?#]+)/);
  return match?.[1] ? decodeURIComponent(match[1]) : null;
}

/** Reads the page behind `href` into the cache, if it is a Change's. */
export function prefetchHref(queryClient: QueryClient, href: string | null | undefined): void {
  const id = changeIdOf(href);
  if (!id) return;
  void queryClient.prefetchQuery({
    queryKey: ["change", id],
    queryFn: () => api.prefetchChange(id),
    staleTime: FRESH_MS,
  });
  void queryClient.prefetchQuery({
    queryKey: ["review-runs", id],
    queryFn: () => api.reviewRuns(id),
    staleTime: FRESH_MS,
  });
}

/** Handlers for a row or link: hovering or focusing it reads its page ahead. */
export function usePrefetchOnIntent(href: string | null | undefined) {
  const queryClient = useQueryClient();
  if (!changeIdOf(href)) return {};
  const read = () => prefetchHref(queryClient, href);
  return { onPointerEnter: read, onFocus: read };
}

/** Reads the first rows' pages ahead once the browser is idle. */
export function usePrefetchAhead(hrefs: (string | null | undefined)[]): void {
  const queryClient = useQueryClient();
  const key = hrefs
    .filter((href) => changeIdOf(href))
    .slice(0, AHEAD)
    .join(" ");
  useEffect(() => {
    if (!key) return;
    return whenIdle(() => {
      for (const href of key.split(" ")) prefetchHref(queryClient, href);
    });
  }, [key, queryClient]);
}

/**
 * Once per page load, reads the other list pages' data ahead: To review's
 * Changes (Strata's database) and, for each searched repo, Your PRs' search
 * and stack list. One GitHub search per repo; nothing calls Claude.
 */
export function usePrefetchPages(enabled: boolean): void {
  const queryClient = useQueryClient();
  useEffect(() => {
    if (!enabled) return;
    return whenIdle(async () => {
      const assigned = await queryClient.fetchQuery({
        queryKey: ["assigned"],
        queryFn: api.assigned,
        staleTime: FRESH_MS,
      });
      void queryClient.prefetchQuery({
        queryKey: ["changes", assigned.lastFinishedAt ?? null],
        queryFn: api.changes,
        staleTime: FRESH_MS,
      });
      for (const repo of assigned.repos) {
        void queryClient.prefetchQuery({
          queryKey: ["authored", repo],
          queryFn: () => api.authored(repo),
          staleTime: 60_000,
        });
        void queryClient.prefetchQuery({
          queryKey: ["stacks", repo],
          queryFn: () => api.stacks(repo),
          staleTime: FRESH_MS,
        });
      }
    }, 1500);
  }, [enabled, queryClient]);
}

/** Runs `work` when the browser is idle (or after `delayMs`); returns a cancel. */
function whenIdle(work: () => unknown, delayMs = 300): () => void {
  const run = () => {
    Promise.resolve()
      .then(work)
      .catch(() => {});
  };
  if (typeof requestIdleCallback === "function") {
    const handle = requestIdleCallback(run, { timeout: delayMs + 2000 });
    return () => cancelIdleCallback(handle);
  }
  const timer = setTimeout(run, delayMs);
  return () => clearTimeout(timer);
}
