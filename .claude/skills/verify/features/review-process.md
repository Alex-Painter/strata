# Review process

The Review process page (`/review-process`, `link "Review process"` in the sidebar) shows how Run review works and the text behind each step. The method comes from the reviewer's skills in a GitHub repo (default `Alex-Painter/skills` on `main`); Strata's rules wrap it. Both can be edited from the page, and a review reads them just before it starts.

## Sub-features

- `steps` is the row under `heading "Steps"`: `Gather`, then `Bugs pass` and `Quality pass` stacked, `Merge and check`, `Findings by PR`, `You approve`, and under it `New commits or replies:` with `Review again`. The steps whose method comes from a skill are tinted, name their skill (`al-thermo-nuclear-review`, `al-thermo-nuclear-code-quality-review`, `al-pr-review`) and the model from Settings (`Sonnet 5.6`). Choosing one opens its tab below; `Gather` opens `Strata's rules`.
- `skills` is the tab list: one `tab` per skill, named from its front matter, then `tab "Strata's rules"`. A skill tab shows its path, `From the repo`, `Last copy read` or `Strata's own text`, the short commit that last changed it (a link), `link "Open on GitHub"`, the front matter as a mono block, and the rest rendered as Markdown (headings, lists, `code`, **bold**, web links).
- `note` is an `alert` above the steps: `<repo> has no <path>, so Strata uses its own text for it.`, or `Cannot read <repo>: <why> Using the last copy Strata read.` / `… Using Strata's built-in method.`
- `edit` is `button "Edit"` (or `button "Add to <repo>"` for a skill the repo does not have): a textarea beside a live preview, `textbox "Commit message"`, `button "Commit to main"` and `button "Cancel"`. Commit makes ONE commit on the branch as the signed-in user, with the skill and `.claude-plugin/plugin.json`'s patch version bumped. When the file changed on GitHub since the edit started, the page says `<skill> changed on GitHub since you opened it. Your text is still here.` with `button "Start again from the newer text"`; a second Commit saves on top of the newer file.
- `rules` is the `Strata's rules` tab: one box per rule (`Bugs pass: role`, `Quality pass: role`, `Merge and check: steps`, `Review again: steps`, `What the model gets`, `What to report`, `How to use the skills`, `Finding fields`, `Evidence`, `Names`), each with `button "Edit"`, an `Edited` pill and `button "Back to default"` once changed. `Language` (the STE rule) is shown but not editable.
- `round` is the Change's Review line: `… · round <n> <when> · <link "al-pr-review <sha7>">` (`, edited rules` when a rule differs from the default; `Strata's own method` when no skill was read). The link opens `/review-process`.
- `api` is `GET /api/review-process`, `PUT /api/review-process/skills/:id` with `{ text, baseOid, message }` (409 with `current` on a conflict), `PUT` and `DELETE /api/review-process/rules/:id`.

## Driving it with strata-verify

Preconditions: one instance from `strata-verify up --github fixture --claude fixture`. The fixture GitHub serves `Alex-Painter/skills` with copies of the real `al-pr-review` and `al-thermo-nuclear-review`, and no quality skill. `$R` is its RUN_ID.

- **Page.** Open `URL/review-process`. Expect the note `Alex-Painter/skills has no al-thermo-nuclear-code-quality-review/SKILL.md, so Strata uses its own text for it.`, the steps above, and the `al-pr-review` tab with `From the repo` and `f000000`. Check light and dark: long skill names wrap inside their boxes and nothing runs off the page.
- **Add the quality skill.** Choose `Quality pass`, then `Add to Alex-Painter/skills`. The textarea starts with the front matter `name: al-thermo-nuclear-code-quality-review`. Fill the commit message, choose `Commit to main`. Expect one `PUT /api/review-process/skills/quality`, the note gone, `From the repo` and a `c000…` commit.
- **Rule.** On `Strata's rules`, edit `Names`, save: `Edited` shows. `Back to default` removes it.
- **Review.** Make the Change for `acme/app#10` (as in approvals.md) and run a review (reviews.md). `GET /api/changes/$ID/review-runs` has `latest.method.skills.review.source: "repo"`. The Change's Review line ends with `al-pr-review f000000`.
