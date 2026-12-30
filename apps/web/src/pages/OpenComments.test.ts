import { expect, it } from "vitest";
import { plainBody, withPeopleCount } from "./OpenComments";

it("shows a comment as one paragraph, with code folded away", () => {
  expect(plainBody("nit: `send_all` → `send_in_batches`")).toBe("nit: send_all → send_in_batches");
  expect(plainBody("```suggestion\nx = 1\n```\nUse the **shared** helper.")).toBe(
    "(suggests a change) Use the shared helper.",
  );
  expect(plainBody("> quoted\n\n## Why\nSee [the docs](https://x).")).toBe("Why See the docs.");
});

it("counts people's threads once they are read", () => {
  expect(withPeopleCount("5 open threads from maya", 4)).toBe("4 open threads from maya");
  expect(withPeopleCount("5 open threads from maya", 1)).toBe("1 open thread from maya");
  expect(withPeopleCount("5 open threads from maya", null)).toBe("5 open threads from maya");
  expect(withPeopleCount("Approved by maya", 2)).toBe("Approved by maya");
});
