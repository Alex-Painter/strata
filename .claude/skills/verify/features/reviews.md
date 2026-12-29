# Review runs

Strata reviews a whole Change when the reviewer asks it to, and lists everything it found on the stack's main page, grouped by what to do about it. The reviewer ticks the findings they agree with, and each tick puts a comment in that PR's pending review. Nothing goes to GitHub until the reviewer sends a review or an approval (see [approvals.md](./approvals.md)). A later run reads only the new commits and gives each earlier finding a status.

## Sub-features

- `run` is `button "Run review"` in `region "Review …"` on the Change's overview and in `region "Findings …"` on each PR. It starts only on a click. While it runs, a `status` line shows the step. After a round, the button says `Review again`, or `Review new commits` when a head moved, with the line `New commits since review`. With new commits, one press reads them first (an analysis without summaries; the step says `Reading the new commits`), then reviews.
- `home` is the review on To review and Your PRs, for every row that is a Change. In Rows, each open PR's box has `listitem "Strata review: <state>. <detail>"`, one of `No Strata review yet`, `Left out of the review` (a PR you approved), `<n> findings` or `<n> findings, <k> fix now` (technical Fix now only), `No findings`, `New commits since the review`, or `Reviewing: <step>…` while one runs. The row's top line has `button "Run review"` (no round yet) or `button "Review new commits"` (a PR is not reviewed at its head), `Reviewing…` while it runs, and no button when every open PR's review is up to date. In Table, the `Strata` column has the same in a few words with the button. A failure shows under the row. The lists poll every 2 s while a review runs.
- `groups` is the Change's Review region, under the summary: before a run it says `No review yet. A review reads the whole stack and lists what to comment on.`; after one, every finding on the path in `region "Fix now"`, `region "Your call"` (every product finding, whatever its verdict), `region "Follow-up"` and `region "Skip"`, in that order, each heading in its colour (red, amber, blue, grey) with its count and hint. Ticked findings are outlined in the accent colour. Each finding has `button "#<n>"` that opens its PR, and no number or verdict pill. A PR that is closed or that you approved shows `Not reviewed: #<n>. <reason>`. `<n> findings left out by the checks` opens the findings with no evidence, with the reason for each.
- `send` is `region "Send the review"`, which sticks to the bottom of the canvas: `<n> comments to post on #a, #b` (or `No comments to post`), then `Suggested: Comment. A Fix now finding is still open.` while a ticked comment comes from an open Fix now finding, else `Suggested: Approve. Nothing you ticked blocks the stack.`. The suggested button is the primary one. `Comment` sends each PR with waiting comments its own `COMMENT` review and then says `Comments sent to #a on GitHub`; `Approve with comments` (or `Approve`) approves each PR you can approve, with its comments, as Approve stack does. Strata's rule picks the suggestion; no Claude call.
- `copy` is `button "Copy as Markdown"`, for the whole round.
- `findings` is the list under a PR's review box, and the cards in the stack's groups. Each has a tick, a title, `Fix now`, `Follow-up` or `Skip`, a `Product` mark when it asks for a decision, a button with its file and line that shows the code, the comment, and `Details` with the four sections.
- `tick` is `checkbox "Add the comment for: <title>"`. A tick adds the comment to the review box with `from the review`; a second click takes it out. Only new technical `Fix now` findings start ticked. A posted finding shows `link "Posted"` and its tick is locked. Every tick is locked once you approved the PR.
- `rounds`: from round 2, each finding shows `New`, `Still open`, `Fixed`, `Answered` or `Disputed` with a note, and the Change shows `What changed since the last review`.
- `model` is `group "Review model"` in `region "Reviews"` on `/settings`: `Sonnet 5.6` (the default) or `Opus 5.6`. The server keeps it, and the next review uses it.
- `cli` is `strata review <input>`: it analyses, reviews, and prints the round as Markdown. It saves no page and posts nothing.
- `api` is `GET` and `POST /api/changes/:id/review-runs`, and `PATCH /api/findings/:id` with `{ ticked }`.

## How to get to it (user POV)

- Open a Change and choose Run review. Tick or untick the findings on the Change's own page.
- Send them with the send bar's Comment or Approve, a PR's review box, or Approve stack.

## Driving it with strata-verify

Preconditions:

- One instance from `strata-verify up --github fixture --claude fixture --assigned acme/app`, passing `doctor`. `$R` is its RUN_ID. Make the Change for `acme/app#10` as in approvals.md (`$ID`). Its path is `#9 → #10 → #11`; `#11` is a draft.
- `GH` is the fixture's address: `/tmp/strata-verify/runs/$R/instance/graphql` without `/graphql`.

Do the steps in this order. Each one uses the state that the one before it left.

- **Model.** On `/settings`, choose `radio "Opus 5.6 …"` and reload. It stays chosen. Choose `Sonnet 5.6` again.
- **Run.** On `/changes/$ID`, choose `Run review`. Expect one `POST …/review-runs`, a `status`, then `3 open findings · round 1`, `region "Fix now"` with `forecast_cache.py gives an old value` (`#9`, ticked), `region "Your call"` with `warm_cache.py gives an old value` (`#11`, not ticked) and `region "Follow-up"` with `CacheStats.tsx has no test` (`#11`). The send bar reads `1 comment to post on #9` and `Suggested: Comment.` `2 findings left out by the checks` names a file that does not exist. `GET /api/changes/$ID/comments` has one comment, on #9. The fixture has no review from you yet.
- **Tick.** On `?pr=11`, the `Product` finding is not ticked. Tick it: the box says `1 comment`, `On the PR`, `from the review`. Untick it: `No comments yet`. Tick it again and choose `Only comment`: one `POST …/review`, and the finding shows `Posted` with a locked tick.
- **Evidence.** Choose the finding's `app/jobs/warm_cache.py` button. Its hunk shows under it.
- **Home.** On `/`, the `Cache forecasts per account` row's boxes read `1 finding, 1 fix now` (#9), `No findings` (#10) and `2 findings` (#11), with no review button on the row. In Table, its `Strata` cell reads `3 findings, 1 fix now`.
- **New commits.** `curl -X POST $GH/push/10`, wait 15 s, then reload `/`. #10 and #11 read `New commits since the review` and the row has `button "Review new commits"`. On `/changes/$ID`, expect `New commits since review.`, `button "Review new commits"` and a disabled `Approve stack`. Choose the review button: the step reads `Reading the new commits`, then the review runs. Expect `round 2`, `What changed since the last review`, a `New` finding on #10 that is ticked, and the older ones `Still open`.
- **Approve with comments.** `button "Approve stack"` has the title `Approve #9 with 1 comment, #10 with 1 comment on GitHub`. Choose it. The one `POST …/approve` has each PR's own `commentIds`. On #9, the finding is `Posted`.
- **CLI.** `strata-verify cli $R reviews/cli review 'acme/app#11'`. Expect exit 0, `Not reviewed. You approved it.` for #9 and #10, and the findings on #11.
- **Usage.** `/usage` has the rows `Review: bugs`, `Review: code quality`, `Review: check` and `Review: new commits`.

To check it on a Claude plan with no login or cost, use the wrapper in [claude-plan.md](./claude-plan.md). The stand-in must answer with the tool `StructuredOutput`, whose input is the step's JSON. Each `review-*` usage line then has `"backend":"subscription"`.

## Gotchas

- The stand-in Claude always finds the same things. It tests the plumbing, not how good a review is. Judge that with a real key on a real stack.
- `curl -X POST $GH/reply/10 -d '{"to":"<comment text>","body":"Won't change r1-2"}'` answers a comment as the author, for the `Disputed` status.
- An approved PR is never reviewed again, even with new commits. Approve last.
- With `--github gh`, a review reads real PRs and an approval is real. Never send one to verify this.
