# Assigned Changes

Strata searches the repos it's told to (`STRATA_ASSIGNED_REPOS`, GlyphicAI/maverick-backend by default) for open PRs that are assigned to the user or ask for their review, directly or through a team. It leaves out the user's own PRs. Each PR becomes the Change for its whole path, the same Change typing it in would give: a lone PR gives a one-PR Change, and one PR in a stack gives the whole stack. The search runs when the server starts, every 10 minutes after that, and on Refresh. New Changes are analysed straight away and again once a head moves. The home page, "To review" (`/`), shows them under "Waiting on you". A PR that you reviewed does not wait on you, unless GitHub asks you by name again. A Change also stops waiting on you once every open PR on its path is approved: by GitHub's review decision, or by a reviewer's latest review (a bot's too), with nobody asking for changes. It then shows on the Reviewed page.

## Sub-features

- `waiting` lists the Changes with a PR GitHub still lists for you, saying which PR and why.
- `whole-path` means a PR in the middle of a stack gives the Change for the whole path.
- `refresh` starts a search now and shows its progress.
- `not-waiting` lists Changes with a PR you've reviewed already, or that GitHub no longer lists for you, on the Reviewed page (`link "Reviewed"` in the sidebar, `/reviewed`). It shows the last 14 days, by the newest time GitHub listed your PR on the stack; `button "Show N older"` shows the rest. They're analysed too.
- `opened` lists Changes you made yourself (Analyse on a stack nobody asked you about) under "Added by you", on To review below "Waiting on you".
- `yours` is the Your PRs page (`link "Your PRs"`, `/yours`): your own open PRs on GitHub, each as the Change or stack that holds it, else alone. A stack that forks shows the path with most of your PRs.
- `other-stacks`: the searched repo's other open stacks are only on its Stacks page (`/repos/<owner>/<name>`, "Stacks by repo" in the sidebar), unanalysed until you choose Analyse there. A stack page path that already has a Change shows Open instead.
- `rows` is the default layout on To review and Your PRs: one row for each stack (a lone PR is a row of one), with its title across the whole row (only a very long one is cut), then its status, when you were asked (else when it was opened), Strata's run and its authors on the left, then one box for each PR from the PR on the trunk at the left to the tip at the right, joined by arrows. Boxes have one width, so the PRs at the same place line up down the page. Each box shows the PR number (a link to GitHub), its title, `link "Open #<n> on GitHub"`, its review (`✓ Approved`, `✕ Changes`, `○ Review`) with each reviewer's avatar stacked beside it (a bot's is square, a person's round; the ring is green for approved, red for changes requested, grey for a comment; the hover names each one and says `(bot)`; without an avatar URL it shows their initial), a CI dot, its lines with test files left out (`+30 −7`: GitHub's totals less each file Strata's default layer rules put in Tests), `You` on the PRs that ask for you (`Yours` on Your PRs), and a coloured top edge for its state; its hover lists all of that with its author and age. `fieldset "Layout"` switches between `button "Rows"` and `button "Table"`; each page keeps its own choice in the browser.
- `table` shows each section as a table with the columns Change, Author, In stack (the PR's place on the path, such as `2/3`; `–/<n>` under Other stacks, where no PR asks for you), Opened, Requested (only in a table where a row has one: when GitHub last asked for your review on the PRs that still wait on you, the oldest of them, from the PR's review-request events; the hover gives each PR's date and time), Status (from GitHub's reviews and checks, and from what GitHub asks of you), Strata and GitHub (`link "Open #<n> on GitHub"`, a new tab). Each PR number under the title (`acme/app#9 → #11`) is a link to that PR on GitHub, in a new tab; a click on it does not open the Change.
- `team-toggle` is `checkbox "Show team requests"` in "Waiting on you". Off, it hides rows that only a team's review request put there, and its name says how many it hides. The choice is kept in the browser.
- `yours-marker` checks that the workspace opens on the whole stack, and that its Pull requests list has no `yours` label.

## How to get to it (user POV)

- Open the home page, To review. "Waiting on you" sits at the top, with a Refresh button. Choose `Table` to see the table.
- Open a Change from that list. It opens on the whole stack.

## Driving it with strata-verify

Preconditions:

- One instance from `strata-verify up --github fixture --assigned acme/app`, passing `doctor`. `$R` is its RUN_ID. The fixture lists `#4` as assigned to `verify-bot`, asks for its review on `#10` through the team `acme/backend`, and has it as a reviewer of `#3`. Without `--assigned`, the search is off and the section is hidden.

- **Search status.** `strata-verify http $R assigned/status GET /api/assigned`. A few seconds after start, expect `200` with `"repos":["acme/app"]`, `"running":false`, a `lastFinishedAt` and `"errors":[]`.
- **Rows.** `navigate` to `URL/`. `button "Rows"` is pressed. Under "Waiting on you", the row `Cache forecasts per account` has three boxes, `#9`, `#10`, `#11` from left to right; `#10` says `You`, `#9` says `✓ Approved` and `+30 −7` (its 12 test lines left out) with two faces, `M` (round) and `R` (square), whose hover reads `maya approved` and `review-bot (bot) approved`; `#10` says `+18 −3` with `review-bot (bot) commented`; `#11` says `+120 −0`, has no faces and a dashed border (a draft). `Fix a typo` has one box, `#4`, with `You`. Choose `button "Table"` for the next step; a reload keeps it.
- **Waiting on you.** With the table on, `read_page`. Expect `heading "Waiting on you"`, `button "Refresh"`, the text `Searched acme/app`, `checkbox "Show team requests"` (checked) and a table with two rows: `Cache forecasts per account` with `#10 review requested from acme/backend`, `dev`, `2/3`, a Requested cell `30m ago` whose hover starts `#10: review requested` and gives today's date and time, `Needs your review`, and `Fix a typo` with `#4 assigned`, `1/1`, an empty Requested cell, `Needs your review`. Each says `Analysed` once its run finishes and has `link "Open #<n> on GitHub"` to `https://github.com/acme/app/pull/<n>`. Save it with `strata-verify note $R assigned/home.aria.txt`.
- **Whole path.** `strata-verify http $R assigned/changes GET /api/changes`, take the id of the Change whose `input` is `acme/app#10`, then `strata-verify http $R assigned/change GET /api/changes/<id>`. Its `report.stack.selectedPath` is `[9,10,11]`.
- **Team toggle.** Uncheck `Show team requests`. The #10 row goes, and the checkbox reads `Show team requests (1 hidden)`. Check it again and the row comes back.
- **Yours marker.** `navigate` to `URL/changes/<id>`. `button "Whole stack"` is current, and the Change pane's Pull requests list row `Show #10 Warm the forecast cache nightly` does not contain the text `yours`.
- **Reviewed, and other stacks.** Choose `link "Reviewed"`: `heading "Reviewed"` lists `Add the forecast model` with `#3 reviewed by you`, `3/3` and `Changes requested`. Go back to To review: it has no "Other stacks" section. Choose `acme/app` under "Stacks by repo": `Stack from #5`'s `button "Analyse 2 PRs"` makes and runs the Change. Back on To review, the stack shows under `heading "Added by you"`, and on the stack page that path now shows `link "Open"` and `This path already has a Change.`
- **Your PRs.** Choose `link "Your PRs"`: `heading "Your PRs and stacks"` and `You have no open PRs.` (the fixture's `verify-bot` opened none).
- **Refresh.** Choose `Refresh`. The note under the heading shows a search step, such as `Searching acme/app`, then `Searched acme/app just now`. No new rows appear and nothing runs again, since no head moved.

## Claude per repo

- The sidebar links `Settings` (`/settings`). There, `heading "Settings"` and, for each searched repo, `region "acme/app"` with `checkbox "Send the code in acme/app to Claude"`, off until `settings/acme/app.json` in the data folder says `"sendCodeToAnthropic": true`. Turning it on writes that file (other settings in it stay). `GET` and `POST /api/repos/:owner/:name/settings` read and change it; a file broken by hand answers `422` with what is wrong. Without an Anthropic API key, the hint under it says the setting has no effect.
- Above the repos, `region "Display"` holds `checkbox "Show the paper texture"`, off by default. Turning it on sets `data-paper="on"` on `<html>` and `strata-paper` in localStorage, so it stays on after a reload: a fibre layer covers the app and text gets a grain mask, and the code too. Turning it off removes both.

## Gotchas

- The search reads GitHub as the token's user, which isn't always the signed-in login. Under the fixture both are `verify-bot`.
- A Change typed in by hand stays under "Added by you" (origin `added`) even if it's also assigned. It shows in "Waiting on you" while one of its PRs is listed for you.
- A stack that grows a new PR on top gives a new, longer Change on the next search. The shorter one moves to the Reviewed page.
