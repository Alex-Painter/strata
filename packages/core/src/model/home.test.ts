import { expect, it } from "vitest";
import { changeHome } from "./home.js";

const pr = (author: string | null) => ({ author }) as never;

it("puts a Change of your own PRs under Your PRs, unless it waits on your review", () => {
  expect(changeHome({ waiting: false, prs: [pr("Alex-Painter")] }, "alex-painter")).toBe("yours");
  expect(changeHome({ waiting: true, prs: [pr("Alex-Painter")] }, "alex-painter")).toBe("review");
  expect(changeHome({ waiting: false, prs: [pr("maya"), pr(null)] }, "alex-painter")).toBe(
    "review",
  );
  expect(changeHome({ waiting: false, prs: [] }, "alex-painter")).toBe("review");
});
