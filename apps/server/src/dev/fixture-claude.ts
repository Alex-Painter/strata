/**
 * A stand-in for the Anthropic Messages API, served by the fixture GitHub at
 * POST /v1/messages, so the summaries and the Guide can be driven with no key,
 * cost or network. It reads Strata's own prompts and answers from them, the
 * same way every time:
 *
 * - Layer questions: every file is logic.
 * - The whole stack: one sentence per group (four at most), plus one citing a
 *   hunk that doesn't exist, which Strata must drop. The Guide reads the logic
 *   groups first, then the data model; the other groups are left for Strata
 *   to place.
 * - One PR: a sentence per file, three at most.
 * - Why: one sentence that quotes the first line of the first PR description,
 *   issue or commit that has text, plus one with a quote that is not in its
 *   source, which Strata must drop.
 * - Chat (a streamed request with tools): first it reads the first hunk the
 *   system prompt lists, then it answers in one sentence that cites that hunk
 *   and a hunk that does not exist, which Strata must drop. When the question
 *   asks for a comment on a PR ("comment on #10"), it reads the hunk in that
 *   PR's own diff too, then drafts a comment on its first added line and one
 *   on the PR as a whole.
 * - Open comment levels: a thread that says a row is lost, or names a bug or
 *   a permission, is high; one with a question is medium; the rest are low.
 * - Review runs (streamed, with tools and a JSON schema): each step reads the
 *   first hunk, then answers. The bug pass finds one problem on the first added
 *   line of each of the first three files, and one on a hunk that does not
 *   exist, which Strata must leave out. The quality pass repeats the first and
 *   adds one. The check merges those two, calls the second a product question,
 *   makes the quality one a follow-up, and leaves out the third. A later round
 *   calls each earlier finding fixed when its file is in the new code, and
 *   finds one problem in the new code.
 */

interface MessageBody {
  model: string;
  system: string;
  messages: Array<{ content: string }>;
}

interface Group {
  label: string;
  title: string;
  paths: string[];
  hunks: string[];
}

export function fixtureClaude(body: MessageBody): unknown {
  const prompt = body.messages[0]?.content ?? "";
  const answer = body.system.includes("sort the open review comments")
    ? { comments: levels(prompt) }
    : body.system.includes("sort the files of a code change")
      ? { files: sorted(prompt) }
      : body.system.includes("why a code change exists")
        ? { why: why(prompt) }
        : body.system.includes("one pull request")
          ? { summary: partSummary(prompt) }
          : wholeStack(prompt);
  return {
    id: "msg_fixture",
    type: "message",
    role: "assistant",
    model: body.model,
    content: [{ type: "text", text: JSON.stringify(answer), citations: null }],
    stop_reason: "end_turn",
    stop_sequence: null,
    usage: { input_tokens: 0, output_tokens: 0 },
  };
}

function why(prompt: string) {
  let label: string | null = null;
  let words = "";
  for (const line of prompt.slice(prompt.indexOf("The sources:")).split("\n")) {
    const head = /^([dich]\d+) /.exec(line);
    if (head) {
      label = head[1] as string;
      continue;
    }
    const text = line.trim();
    if (!label || !/^[dic]/.test(label) || !text || text.startsWith("#") || text.startsWith("("))
      continue;
    words = text.split(/\s+/).slice(0, 8).join(" ");
    break;
  }
  if (!label || !words) return [];
  return [
    { text: `The authors say: ${words}.`, sources: [{ label, quote: words }] },
    { text: "This sentence quotes words that are not there.", sources: [{ label, quote: "zzz" }] },
  ];
}

function levels(prompt: string) {
  return prompt
    .split(/^## /m)
    .slice(1)
    .map((part) => {
      const label = /^(t\d+) /.exec(part)?.[1] ?? "";
      const text = part.replace(/```[\s\S]*?```/g, "");
      return /lost|lose|bug|permission|security/i.test(text)
        ? { label, level: "high", reason: "The comment says that data is lost." }
        : text.includes("?")
          ? { label, level: "medium", reason: "The comment asks a question." }
          : { label, level: "low", reason: "The comment is not urgent." };
    });
}

function sorted(prompt: string) {
  return [...prompt.matchAll(/^### (\S+) \(/gm)].map((match) => ({
    path: match[1],
    layer: "logic",
    reason: "The fixture Claude calls every file logic",
  }));
}

function wholeStack(prompt: string) {
  const groups = parseGroups(prompt.slice(0, prompt.indexOf("\n\nThe hunks:")));
  const cited = groups.filter((group) => group.hunks.length > 0);
  const summary = [
    ...cited.slice(0, 4).map((group) => ({
      text: `${group.title} changes ${group.paths.join(", ")}.`,
      hunks: group.hunks,
    })),
    { text: "This sentence cites a hunk that doesn't exist.", hunks: ["h999"] },
  ];
  const named = (prefix: string) => cited.filter((group) => group.title.startsWith(prefix));
  const sections = [
    { title: "Read first: the logic", groups: named("Logic") },
    { title: "Then the storage", groups: named("Data model") },
  ]
    .filter((section) => section.groups.length > 0)
    .map((section) => ({
      title: section.title,
      groups: section.groups.map((group) => group.label),
      about: [
        {
          text: `Covers ${section.groups.flatMap((group) => group.paths).join(", ")}.`,
          hunks: section.groups.flatMap((group) => group.hunks.slice(0, 1)),
        },
      ],
    }));
  // The same as the bottom PR's title, so the verify steps read the same with or without Claude.
  // The shortest context level: one sentence about the whole change, citing every group's first hunk.
  const brief = [
    {
      text: `Changes ${cited.length} groups of files as one change.`,
      hunks: cited.flatMap((group) => group.hunks.slice(0, 1)),
    },
  ];
  return { name: "Cache forecasts per account", brief, summary, sections };
}

function partSummary(prompt: string) {
  const files = [...prompt.matchAll(/^ {2}(\S+) \(.*\): (h\d+(?: h\d+)*)$/gm)];
  return files.slice(0, 3).map((match) => ({
    text: `Changes ${match[1]}.`,
    hunks: (match[2] as string).split(" "),
  }));
}

/** Strata's groups as its prompt lists them: `g1 Title`, then a line per file ending in hunk labels. */
function parseGroups(text: string): Group[] {
  const groups: Group[] = [];
  for (const line of text.split("\n")) {
    const group = /^(g\d+) (.+)$/.exec(line);
    if (group) {
      groups.push({ label: group[1] as string, title: group[2] as string, paths: [], hunks: [] });
      continue;
    }
    const file = /^ {2}(\S+) \(.*\): (.+)$/.exec(line);
    const current = groups[groups.length - 1];
    if (!file || !current) continue;
    current.paths.push(file[1] as string);
    current.hunks.push(...(file[2] as string).split(" ").filter((label) => /^h\d+$/.test(label)));
  }
  return groups;
}

interface ChatBody {
  model: string;
  system: Array<{ text: string }>;
  messages: Array<{ role: string; content: unknown }>;
}

type Block =
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: unknown };

interface Spot {
  hunk: string;
  path: string;
  line: number;
  side: "RIGHT";
}

/** The first added line of each file's first hunk in a review prompt. */
function spots(text: string): Spot[] {
  const out: Spot[] = [];
  for (const block of text.split(/^### (?=hunk_)/m).slice(1)) {
    const head = /^(hunk_\w+) (\S+)/.exec(block);
    const line = /^\s+(\d+) \+\S/m.exec(block)?.[1];
    if (!head || !line || out.some((spot) => spot.path === head[2])) continue;
    out.push({
      hunk: head[1] as string,
      path: head[2] as string,
      line: Number(line),
      side: "RIGHT",
    });
  }
  return out;
}

const fileOf = (path: string) => path.split("/").at(-1);
const passFinding = (title: string, spot: Spot) => ({
  ...spot,
  title,
  problem: "The fixture Claude says that this line is wrong.",
  example: "An account opens the page and sees an old value.",
  fix: "Change the line.",
});
const fullFinding = (title: string, spot: Spot, verdict: string, nature: string) => ({
  ...spot,
  title,
  explanation: `The first line that \`${spot.path}\` adds does not do what its name says.`,
  example: "An account opens the page and sees an old value.",
  solution: "Change the line, and add a test for the old value.",
  impact: "The account sees a wrong number until the cache is built again. The fix is one line.",
  verdict,
  nature,
  comment: `${title}. An account opens the page and sees an old value. Can you change the line and add a test for it?`,
});

/** One step of a review run, or null when the request is not one. */
export function fixtureReview(body: ChatBody): ReturnType<typeof fixtureChat> | null {
  const system = body.system[0]?.text ?? "";
  const step = system.startsWith("You are a security expert")
    ? "bugs"
    : system.startsWith("You are a strict senior engineer")
      ? "quality"
      : system.startsWith("You finish a code review")
        ? "merge"
        : system.startsWith("You review a code change again")
          ? "again"
          : null;
  if (!step) return null;
  const first = body.messages[0]?.content as string | Array<{ text: string }>;
  const prompt = typeof first === "string" ? first : (first[0]?.text ?? "");
  const code = spots(prompt);
  if (body.messages.length === 1 && code[0]) {
    return {
      model: body.model,
      stop: "tool_use",
      content: [
        { type: "tool_use", id: "toolu_review", name: "read_hunk", input: { id: code[0].hunk } },
      ],
    };
  }
  const answer = { bugs, quality, merge, again }[step]();
  return {
    model: body.model,
    stop: "end_turn",
    content: [{ type: "text", text: JSON.stringify(answer) }],
  };

  function bugs() {
    const none: Spot = {
      hunk: "hunk_ffffffffffffffff",
      path: "app/none.py",
      line: 1,
      side: "RIGHT",
    };
    return {
      findings: [
        ...code
          .slice(0, 3)
          .map((spot) => passFinding(`${fileOf(spot.path)} gives an old value`, spot)),
        passFinding("A problem in a file that does not exist", none),
      ],
    };
  }
  function quality() {
    const last = code.at(-1);
    return {
      findings: [
        ...(code[0] ? [passFinding("The first file repeats itself", code[0])] : []),
        ...(last && code.length > 3 ? [passFinding(`${fileOf(last.path)} has no test`, last)] : []),
      ],
    };
  }
  function merge() {
    const labels = [
      ...prompt.matchAll(/^### ([bq]\d+) (.+)\nReviewer: .*\. At .*, (hunk_\w+)\./gm),
    ].map((m) => ({
      label: m[1] as string,
      title: m[2] as string,
      spot: code.find((s) => s.hunk === m[3]),
    }));
    const by = (label: string) => labels.find((l) => l.label === label);
    const list = [
      { from: ["b1", "q1"], verdict: "fix-now", nature: "technical" },
      { from: ["b2"], verdict: "fix-now", nature: "product" },
      { from: ["q2"], verdict: "follow-up", nature: "technical" },
    ];
    return {
      findings: list.flatMap(({ from, verdict, nature }) => {
        const found = by(from[0] as string);
        return found?.spot
          ? [{ from, ...fullFinding(found.title, found.spot, verdict, nature) }]
          : [];
      }),
      left_out: by("b3") ? [{ label: "b3", reason: "The caller already checks the value." }] : [],
    };
  }
  function again() {
    const fresh = spots(
      prompt.slice(
        prompt.indexOf("## New since the last review"),
        prompt.indexOf("Give each earlier finding a status"),
      ),
    );
    const earlier = [...prompt.matchAll(/^### (r\d+-\d+) .+\n.* at (\S+?)(?:,| )/gm)].map((m) => {
      const now = fresh.find((spot) => spot.path === m[2]);
      const replied = prompt.includes(`Won't change ${m[1]}`);
      return {
        label: m[1],
        status: now ? "fixed" : replied ? "disputed" : "open",
        note: now
          ? "The new code does not have the problem."
          : replied
            ? "The author does not agree. The code still has the problem."
            : "The code did not change.",
        hunk: "",
        path: "",
        line: 0,
        side: "RIGHT",
      };
    });
    const spot = fresh[0];
    return {
      earlier,
      changed: spot ? `The author changed \`${spot.path}\`.` : "The code did not change.",
      findings: spot
        ? [
            {
              lens: "bugs",
              ...fullFinding(`${fileOf(spot.path)} skips an account`, spot, "fix-now", "technical"),
            },
          ]
        : [],
    };
  }
}

/** One chat turn: a tool call first, then the answer once a tool result came back. */
export function fixtureChat(body: ChatBody): { model: string; content: Block[]; stop: string } {
  // The first system block holds an example id; the digest has its own block, before the PR descriptions.
  const digest =
    body.system.find((b) => b.text.startsWith("The Change, as Strata analysed it"))?.text ?? "";
  const hunk = /hunk_[0-9a-f]{16}/.exec(digest)?.[0] ?? "hunk_0000000000000000";
  const last = body.messages.at(-1)?.content;
  const answered = Array.isArray(last) && last.some((b) => b?.type === "tool_result");
  if (!answered) {
    return {
      model: body.model,
      stop: "tool_use",
      content: [{ type: "tool_use", id: "toolu_fixture", name: "read_hunk", input: { id: hunk } }],
    };
  }
  // The question is the last user turn that is text, not tool results.
  const question = [...body.messages]
    .reverse()
    .find((m) => m.role === "user" && typeof m.content === "string")?.content as string | undefined;
  const asked = /comment on #(\d+)/i.exec(question ?? "");
  const rounds = body.messages.filter(
    (m) => Array.isArray(m.content) && m.content.some((b) => b?.type === "tool_result"),
  ).length;
  if (asked && rounds === 1) {
    return {
      model: body.model,
      stop: "tool_use",
      content: [
        {
          type: "tool_use",
          id: "toolu_fixture_pr",
          name: "read_hunk",
          input: { id: hunk, pr: Number(asked[1]) },
        },
      ],
    };
  }
  if (asked && rounds === 2) {
    const pr = Number(asked[1]);
    const result = Array.isArray(last)
      ? String(last.find((b) => b?.type === "tool_result")?.content ?? "")
      : "";
    const path = /^(\S+) @@/.exec(result)?.[1];
    const line = /^\s*\d*\s+(\d+) \+/m.exec(result)?.[1];
    const drafts: Block[] = [
      {
        type: "tool_use",
        id: "toolu_fixture_general",
        name: "draft_comment",
        input: { pr, body: "The fixture Claude asks for a rollout note in the description." },
      },
    ];
    if (path && line) {
      drafts.unshift({
        type: "tool_use",
        id: "toolu_fixture_line",
        name: "draft_comment",
        input: { pr, path, line: Number(line), body: "The fixture Claude asks why this line." },
      });
    }
    return { model: body.model, stop: "tool_use", content: drafts };
  }
  if (asked) {
    return {
      model: body.model,
      stop: "end_turn",
      content: [
        { type: "text", text: `The fixture Claude put comments in the review of #${asked[1]}.` },
      ],
    };
  }
  return {
    model: body.model,
    stop: "end_turn",
    content: [
      {
        type: "text",
        text: `The fixture Claude read one hunk. It cites it [${hunk}]. It also cites a hunk that does not exist [hunk_ffffffffffffffff].`,
      },
    ],
  };
}

/** A turn as the Messages API streams it: server-sent events. */
export function sseOf(turn: { model: string; content: Block[]; stop: string }): string {
  const event = (type: string, data: unknown) =>
    `event: ${type}\ndata: ${JSON.stringify({ type, ...(data as object) })}\n\n`;
  const usage = { input_tokens: 0, output_tokens: 0 };
  const out = [
    event("message_start", {
      message: {
        id: "msg_fixture",
        type: "message",
        role: "assistant",
        model: turn.model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage,
      },
    }),
  ];
  turn.content.forEach((block, index) => {
    if (block.type === "text") {
      out.push(event("content_block_start", { index, content_block: { type: "text", text: "" } }));
      // Two pieces, so the stream is seen to arrive in parts.
      const half = Math.ceil(block.text.length / 2);
      for (const piece of [block.text.slice(0, half), block.text.slice(half)]) {
        out.push(
          event("content_block_delta", { index, delta: { type: "text_delta", text: piece } }),
        );
      }
    } else {
      out.push(
        event("content_block_start", {
          index,
          content_block: { type: "tool_use", id: block.id, name: block.name, input: {} },
        }),
      );
      out.push(
        event("content_block_delta", {
          index,
          delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) },
        }),
      );
    }
    out.push(event("content_block_stop", { index }));
  });
  out.push(
    event("message_delta", { delta: { stop_reason: turn.stop, stop_sequence: null }, usage }),
  );
  out.push(event("message_stop", {}));
  return out.join("");
}
