import { describe, expect, it } from "vitest";
import { byLevel, levelCounts, ruleLevel } from "./open-comments.js";

describe("ruleLevel", () => {
  it("says low for comments the reviewer marks as optional", () => {
    expect(ruleLevel("nit: amt → amount")).toEqual({
      level: "low",
      reason: 'The reviewer marks it "nit".',
    });
    expect(ruleLevel("Nitpick: trailing space")?.level).toBe("low");
    expect(ruleLevel("**Optional**: log the batch size")?.reason).toBe(
      'The reviewer marks it "optional".',
    );
    expect(ruleLevel("typo in the docstring")?.level).toBe("low");
    expect(ruleLevel("> quoted line\n\nminor: rename this")?.level).toBe("low");
  });

  it("leaves the rest for Claude, and never says high", () => {
    expect(ruleLevel("This drops the last batch.")).toBeNull();
    expect(ruleLevel("Could you add a test?")).toBeNull();
    expect(ruleLevel("Is this a nit? No, it loses data.")).toBeNull();
    expect(ruleLevel("Nitrogen levels are wrong")).toBeNull();
  });
});

describe("levelCounts and byLevel", () => {
  const c = (level: "high" | "medium" | "low" | null, at: string) => ({ level, at });
  it("counts and sorts high first, oldest first, no level last", () => {
    const list = [c("low", "3"), c(null, "1"), c("high", "2"), c("high", "1"), c("medium", "1")];
    expect(levelCounts(list)).toEqual({ high: 2, medium: 1, low: 1, none: 1 });
    expect(byLevel(list)).toEqual([
      c("high", "1"),
      c("high", "2"),
      c("medium", "1"),
      c("low", "3"),
      c(null, "1"),
    ]);
  });
});
