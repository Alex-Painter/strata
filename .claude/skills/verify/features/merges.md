# Your PRs groups and merges

Your PRs lists your own open PRs in three groups, as Linear does: Ready to merge, Open and Draft. Each row is a stack (a lone PR is a stack of one). A row is under Ready to merge when GitHub can merge its lowest open PR now: a person approved it, its checks pass or it has none, GitHub finds no conflicts, and it targets the default branch. A row is under Draft when every one of your open PRs on it is a draft, and under Open otherwise. On a ready row you can merge the lowest PR alone, or the whole stack when every open PR on it can merge. Merging is the third place, after approvals and reviews, where Strata writes to GitHub, and it cannot be undone: test it only on the fixture GitHub, never on a real repo.

## Sub-features

- `groups`: `region "Ready to merge <n>"`, `region "Open <n>"` and `region "Draft <n>"` (each heading has an info tip), in that order. A group with no rows is not shown. There is no heading over the whole list.
- `status`: the row's status says what stands between it and a merge: `Ready to merge`, `Needs review`, `Changes requested`, `Checks failed`, `Checks running`, `Merge conflicts`, `Checking for conflicts`, `Waits for the PR below` or `Draft`. Its hover gives the reason, such as `#22 has checks still running.`
- `merge-one`: on a ready row, the lowest PR's box has `button "Merge"` (title `Merge #<n> on GitHub`) on its own line. In the table it is in the Merge column.
- `merge-stack`: `button "Merge stack (<n>)"` beside the row's title when there are two or more open PRs and all can merge (title `Merge #12, #13 on GitHub, from the bottom up`). In the table it takes the place of Merge.
- `confirm`: the first press only turns the button green and changes it to `Confirm` (`Confirm merge of <n> PRs` for a stack); the second press sends it. It goes back after 5 seconds, on Escape, or when focus leaves it. While GitHub answers, it says `Merging…` with a spinner.
- `merged`: a merged PR leaves the page at once, and a row with nothing of yours open leaves with it. If GitHub refuses a PR in a stack, the PRs below it stay merged and the row says, in red, `Merged #<n>. GitHub did not merge #<m>. <GitHub's reason>`.
- `api`: `POST /api/repos/<owner>/<name>/merge` with `{ prs: [{ number, headOid }] }`, bottom first. Strata checks every PR first and sends nothing (409) when one has new commits, is a draft, is not yours, or does not sit on the PR before it (the first on the default branch). Then it merges them in order (squash if the repo allows it), moving each next PR onto the default branch first, and stops at the first that GitHub refuses. Only from Strata's own page (403 otherwise).

## How to get to it (user POV)

- Choose `link "Your PRs"` in the sidebar.

## Driving it with strata-verify

Preconditions:

- One instance from `strata-verify up --github fixture`, passing `doctor`. `$R` is its RUN_ID. The fixture's `verify-bot` opened #12 → #13 (both approved by maya, CI passing), #14 (ready), #15 (waits for review, CI running), #16 (a draft), #18 (maya commented, every thread resolved, not re-requested) and #17 (approved, CI passing, but GitHub's `mergeStateStatus` is BLOCKED: the branch rule requires `CI success`, and only `build` ran). A merge squashes the branch onto `main` in the fixture's repo on disk.

- **Groups.** `navigate` to `URL/yours`. Expect `heading "Ready to merge 2"` with the rows `Retry webhook deliveries…` (#14) and `Add a health check endpoint` (#12, #13), `heading "Open 3"` with `Label the built-in amount like the CRM field it reads` (`Required check missing`; its box has the line `Required “CI success” has not passed` and no Merge button; the status hover starts `#17 needs the required check "CI success" to pass on its latest commit.`) and `Rename the nightly forecast job` (`Needs review`) and `heading "Draft 1"` with `Try a new chart library`. #12's box has `button "Merge"`, #13's has none, and the #12 row has `button "Merge stack (2)"`. #15, #16 and #17 have no Merge button.
- **Merge one.** In the #14 row choose `button "Merge"`: it reads `Confirm` and nothing is sent. Choose `button "Confirm"`: the row leaves the page.
- **Merge a stack.** In the #12 row choose `button "Merge stack (2)"`, then `button "Confirm merge of 2 PRs"`: the row leaves, and `Ready to merge` with it. `strata-verify capture $R merges/main -- git -C <fixture repo> log --oneline -3 main` (the repo is the second path on the fixture's `READY` line in `instance/github.log`) shows `Squash b13`, `Squash b12`, `Squash b14`, and `Squash b13` holds only `web/admin/Health.tsx`.
- **Refused.** On a fresh instance, `strata-verify http $R merges/moved POST /api/repos/acme/app/merge -H 'Content-Type: application/json' -d '{"prs":[{"number":14,"headOid":"0000000"}]}'`: 409 with `#14 has new commits. Look at it again before you merge.` `-d '{"prs":[{"number":13,"headOid":"<#13 head>"}]}'`: 409 with `#13 targets b12, not main. Merge the PR below it first.`

## Gotchas

- Merges change the fixture for the rest of the run: start a new instance to see the groups again.
- GitHub's search can list a merged PR as open for a few seconds; the page hides what it merged itself, so a row does not come back.
- A partial failure (`Merged #20. GitHub did not merge #21…`) and the long-title and many-reviewer cases need route mocks of `/api/repos/acme/app/authored` and `/stacks`; the fixture has no refusing PR.

- **Branch rules.** Ready to merge follows GitHub's `mergeStateStatus`: only CLEAN, UNSTABLE or HAS_HOOKS can be ready. BLOCKED shows `Required check missing` (with the check names, read by one extra query only for a PR that otherwise looks ready) or `Blocked by a branch rule`; BEHIND shows `Branch out of date`. A refusal from GitHub reads as a sentence, for example `GitHub did not merge #17: the required check "CI success" has not reported on its latest commit.`

- **Review stage.** On Your PRs, a PR's review line and its row status say where it is in review and whose move is next (bots never count): `No reviewer asked` (#15), `Waits for <login>`, `<n> open threads from <login>`, `<login> asked for changes`, `Addressed · re-request <login>` (#18), `Re-requested <login>`, `Approved by <login>`. The hover gives the next step. #18's box has `button "Re-request review"`: one press sends GitHub's requestReviews for the people who reviewed (it notifies them; use the fixture only, never a real PR), and the row then says `Re-requested maya`. `POST /api/repos/acme/app/prs/18/request-review {"logins":["maya"]}` needs Strata's Origin (403 otherwise) and answers 409 for someone who never reviewed.
