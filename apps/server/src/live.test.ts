import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { AssignedSearch } from "./assigned.js";
import { openDatabase } from "./db/client.js";
import { changes } from "./db/schema.js";
import { type LiveEvent, LiveHub, LiveWatcher } from "./live.js";
import type { PrStatusRefresher } from "./pr-status.js";

const migrations = fileURLToPath(new URL("../drizzle", import.meta.url));

describe("LiveHub", () => {
  it("sends a user's events only to that user's streams, until they close", () => {
    const hub = new LiveHub();
    const mine: LiveEvent[] = [];
    const theirs: LiveEvent[] = [];
    const close = hub.subscribe("u1", (e) => mine.push(e));
    hub.subscribe("u2", (e) => theirs.push(e));
    expect(hub.watching().sort()).toEqual(["u1", "u2"]);

    hub.emit("u1", { type: "changes", ids: ["c1"] });
    expect(mine).toEqual([{ type: "changes", ids: ["c1"] }]);
    expect(theirs).toEqual([]);

    close();
    hub.emit("u1", { type: "changes", ids: ["c2"] });
    expect(mine).toHaveLength(1);
    expect(hub.watching()).toEqual(["u2"]);
  });

  it("keeps sending to the other streams when one throws", () => {
    const hub = new LiveHub();
    const got: LiveEvent[] = [];
    hub.subscribe("u1", () => {
      throw new Error("closed");
    });
    hub.subscribe("u1", (e) => got.push(e));
    hub.emit("u1", { type: "changes", ids: [] });
    expect(got).toHaveLength(1);
  });
});

describe("LiveWatcher", () => {
  function setup() {
    const { db, close } = openDatabase(":memory:", migrations);
    const now = new Date(Date.UTC(2026, 11, 24));
    for (const [id, ownerId] of [
      ["c1", "u1"],
      ["c2", "u2"],
    ] as const) {
      db.insert(changes)
        .values({
          id,
          ownerId,
          repo: "acme/app",
          rootPr: 1,
          tipPr: 2,
          input: "acme/app#1",
          title: "A Change",
          createdAt: now,
          updatedAt: now,
        })
        .run();
    }
    const refreshed: { userId: string; ids: string[]; scope: string }[] = [];
    const prStatus = {
      refresh: async (userId: string, rows: { id: string }[], scope: string) => {
        refreshed.push({ userId, ids: rows.map((r) => r.id), scope });
      },
    } as unknown as PrStatusRefresher;
    const searched: string[] = [];
    const assigned = {
      repos: ["acme/app"],
      search: async (userId: string) => {
        searched.push(userId);
      },
    } as unknown as AssignedSearch;
    let clock = 0;
    const hub = new LiveHub();
    const watcher = new LiveWatcher(db, hub, prStatus, assigned, {
      searchMs: 120_000,
      now: () => clock,
    });
    const tick = (ms: number) => {
      clock += ms;
      return watcher.tick();
    };
    return { hub, tick, refreshed, searched, close };
  }

  it("does nothing while no tab is open", async () => {
    const { tick, refreshed, searched, close } = setup();
    await tick(20_000);
    expect(refreshed).toEqual([]);
    expect(searched).toEqual([]);
    close();
  });

  it("re-reads an open tab's Changes each tick, and searches every 2 minutes", async () => {
    const { hub, tick, refreshed, searched, close } = setup();
    const events: LiveEvent[] = [];
    hub.subscribe("u1", (e) => events.push(e));

    await tick(0);
    expect(refreshed).toEqual([{ userId: "u1", ids: ["c1"], scope: "repo" }]);
    expect(searched).toEqual(["u1"]);
    expect(events).toEqual([{ type: "changes", ids: ["c1"] }]);

    await tick(20_000);
    expect(refreshed).toHaveLength(2);
    expect(searched).toEqual(["u1"]);

    await tick(100_000);
    expect(searched).toEqual(["u1", "u1"]);
    close();
  });
});
