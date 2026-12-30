# Live updates

An open Strata tab shows GitHub status changes without a reload. The tab listens on `GET /api/events` (Server-Sent Events). While at least one tab is open for a user, the server reads the open PRs of that user's Changes again every 20 s, and runs their assignment search every 2 minutes. When a PR's state, draft, review, checks, title or size changed, the tab gets an event and reads the list, the named Changes and their approvals again. With no tab open, none of this runs. Nothing here calls Claude.

## Sub-features

- `stream`: `GET /api/events` answers `content-type: text/event-stream`, sends `event: ready` at once, then `event: changes` with `data: {"type":"changes","ids":[<Change ids>]}`, and a `: ping` comment every 25 s.
- `watch`: a PR that changes on GitHub shows the new status on the home page and on its Change's page within about 20 s, with no reload.
- `focus`: coming back to the tab reads the Changes list and the open Change again.

## How to get to it (user POV)

- Open any page and leave it open. Change a PR on GitHub. The page updates by itself.

## Driving it with strata-verify

Preconditions:

- One instance from `strata-verify up --github fixture --assigned acme/app`, passing `doctor`. `$R` is its RUN_ID. `$F` is the fixture's origin, from the `READY` line in `instance/github.log` (without `/graphql`).

- **Stream.** `curl -sN URL/api/events` prints `event: ready`. In another shell, `curl -X POST $F/pr/11 -d '{"isDraft":false}'`. Within 20 s the stream prints `event: changes` naming the Change for `#9 → #10 → #11`.
- **Home page.** `navigate` to `URL/`. `curl -X POST $F/pr/10 -d '{"reviewDecision":"CHANGES_REQUESTED"}'`. Within 20 s, without a reload, the `#10` row's status image changes from `Waits for a person's review` to `Changes requested`.
- **Change page.** Open the Change for `#10`. `curl -X POST $F/pr/11 -d '{"isDraft":false}'`. Within 20 s, without a reload, `list "Pull requests"` gains `button "Approve #11 Show cache hit rates in the admin page"` (a draft has none). Record the page's requests: after the change, one `GET /api/changes/<id>` and one `GET /api/changes/<id>/approvals` follow.

## Gotchas

- `POST $F/pr/<n>` takes `{ state?, isDraft?, reviewDecision? }` and changes only the fixture's memory. A PR it closes or merges stays in the fixture's open-PR searches, as GitHub's search index does for a while; Strata must still leave it out. `curl -X POST $F/pr/15 -d '{"state":"CLOSED"}'`, then reload `URL/yours`: `Rename the nightly forecast job` is gone. `#11` starts as a draft, so setting `isDraft: true` first changes nothing and sends no event.
- The wait is up to 20 s (the watcher's tick), or up to 2 minutes when the change only shows through the assignment search.
- The home page also polls every 30 s, so a change that shows after 25 s or more may come from the poll, not the stream. Check the stream with curl to tell them apart.
