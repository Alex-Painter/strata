/**
 * Live updates: tells open Strata tabs when GitHub status they show has
 * changed, so they read it again without a reload.
 *
 * `LiveHub` keeps the open event streams per user. `LiveWatcher` runs only
 * while a user has one open: it re-reads their Changes' open PRs every
 * `pollMs` and runs their assignment search every `searchMs`. Nothing here
 * calls Claude.
 */
import { eq } from "drizzle-orm";
import type { AssignedSearch } from "./assigned.js";
import type { Db } from "./db/client.js";
import { changes } from "./db/schema.js";
import type { PrStatusRefresher } from "./pr-status.js";

/** Something a tab shows has changed; `ids` names the Changes, empty for the list only. */
export interface LiveEvent {
  type: "changes";
  ids: string[];
}

type Listener = (event: LiveEvent) => void;

export class LiveHub {
  private readonly listeners = new Map<string, Set<Listener>>();

  /** Sends the user's events to `listener` until the returned function runs. */
  subscribe(userId: string, listener: Listener): () => void {
    let set = this.listeners.get(userId);
    if (!set) {
      set = new Set();
      this.listeners.set(userId, set);
    }
    set.add(listener);
    return () => {
      const current = this.listeners.get(userId);
      current?.delete(listener);
      if (current?.size === 0) this.listeners.delete(userId);
    };
  }

  emit(userId: string, event: LiveEvent): void {
    for (const listener of this.listeners.get(userId) ?? []) {
      try {
        listener(event);
      } catch {
        // A closed stream must not stop the others.
      }
    }
  }

  /** The users with at least one open stream. */
  watching(): string[] {
    return [...this.listeners.keys()];
  }
}

/** How often an open tab's Changes are read again from GitHub. */
export const POLL_MS = 20_000;
/** How often the assignment search runs while a tab is open (10 min otherwise). */
export const SEARCH_MS = 2 * 60_000;

export class LiveWatcher {
  private readonly lastSearch = new Map<string, number>();

  constructor(
    private readonly db: Db,
    private readonly hub: LiveHub,
    private readonly prStatus: PrStatusRefresher,
    private readonly assigned: AssignedSearch | null,
    private readonly options: { pollMs?: number; searchMs?: number; now?: () => number } = {},
  ) {}

  /** Ticks every `pollMs`. Returns a stop function. */
  start(): () => void {
    const timer = setInterval(() => void this.tick(), this.options.pollMs ?? POLL_MS);
    timer.unref?.();
    return () => clearInterval(timer);
  }

  /** One round for every user with an open stream. Never rejects. */
  async tick(): Promise<void> {
    await Promise.all(this.hub.watching().map((userId) => this.watch(userId)));
  }

  private async watch(userId: string): Promise<void> {
    const rows = this.db.select().from(changes).where(eq(changes.ownerId, userId)).all();
    // The refresher only reads open PRs, and emits when it saves a change.
    await this.prStatus.refresh(userId, rows, "repo");
    if (!this.assigned || this.assigned.repos.length === 0) return;
    const now = (this.options.now ?? Date.now)();
    const last = this.lastSearch.get(userId);
    if (last !== undefined && now - last < (this.options.searchMs ?? SEARCH_MS)) return;
    this.lastSearch.set(userId, now);
    await this.assigned.search(userId);
    // The search saves what it finds without a diff, so every Change may have moved.
    const ids = this.db
      .select({ id: changes.id })
      .from(changes)
      .where(eq(changes.ownerId, userId))
      .all()
      .map((row) => row.id);
    this.hub.emit(userId, { type: "changes", ids });
  }
}
