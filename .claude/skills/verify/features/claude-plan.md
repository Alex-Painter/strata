# Claude plan

On a local Strata, Claude calls (layers, summaries, the why, reviews and Ask) can run on your own Claude plan through the `claude` command on this computer. The API key, when there is one, answers when the plan does not. Production has no plan option.

## Sub-features

- `choice` is `region "Claude"` on `/settings`: `radio "Use my Claude plan …"` and `radio "Use the API key …"`. The choice is kept in `<data>/settings/claude.json` and applies to the next call, with no restart.
- `status` is `status "Claude Code status"`, shown when the plan is chosen: not installed, not signed in, signed in with an API key, or `Signed in to your <Team> plan as <email>.` With `CLAUDE_CONFIG_DIR` set, it also names that folder, and the sign-in command includes it. Leave the email out of saved evidence.
- `ask` runs Ask through `claude -p`, with Ask's tools served by an MCP server on 127.0.0.1. The Ask panel looks the same as on the API key.
- `fallback`: when `claude` fails, the server log says `Claude Code failed, using the API key instead: <why>` (Ask: `… for Ask instead`), and the Usage page counts it.
- `api` is `GET /api/claude` and `POST /api/claude` with `{"backend":"api"|"subscription"}`. Another value answers 400; the plan in production answers 403.

## How to get to it (user POV)

- Open Settings and choose `Use my Claude plan`. Then ask a question on a Change.

## Driving it with strata-verify

Preconditions: `up --github fixture --claude fixture --assigned acme/app`. The instance finds `claude` on the `PATH` of the shell that ran `up`.

- choice: choose each radio, reload, and expect the choice to stay.
- fallback: with a `claude` that is not signed in, choose the plan and add a Change. The report finishes with the stand-in Claude's summaries, and each usage line has `"fallback":true`.
- ask on the plan, with no login or cost: put a wrapper named `claude` first on `PATH` before `up`. For `auth status` it prints `{"loggedIn":true,"authMethod":"claude.ai"}`; for the rest it sets `ANTHROPIC_BASE_URL` to a local stand-in for the Messages API, a dummy `ANTHROPIC_API_KEY` and a throwaway `HOME`, then runs the real `claude`. The stand-in calls the tool `mcp__strata__read_hunk`, then cites the hunk. Expect `Read 1 hunk` and a citation button.

## Gotchas

- `--safe-mode` turns off `--mcp-config` too, so Ask's `claude` call does not use it.
- Only a run on a real signed-in plan proves plan limits and answer quality.
