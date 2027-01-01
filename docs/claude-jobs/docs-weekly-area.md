# Docs: weekly deep check of one area

Run the weekly docs job for wavespestcontrolfl/waves-customer-portal.

First check access: `gh api "repos/wavespestcontrolfl/waves-customer-portal/pulls?per_page=1"`. If it is refused, stop at once and report that waves-customer-portal must be added to the `Portal job` task at claude.ai/code/routines.

**Setup, in this order.** Fetch `origin/main` fresh, with at least 15 days of history. If `node -v` is older than 26, install the npm packages `node@26` and `npm@12` in your scratch folder and put its `node_modules/.bin` first on PATH. Then run `npm ci --ignore-scripts` (older npm versions refuse the lockfile). Never commit any of that.

Read [Keeping the docs true](../doc-upkeep.md) on `origin/main` and follow "Rules for every job" and "Weekly" exactly. That page wins over this one where they differ, except for the limits below.

**Limits that always hold**

- Change docs only: `.md` files and `scripts/doc-references-baseline.json`. No code, prices, customer messages, live records, gates or Railway changes. No secrets or customer details in docs.
- Adam's rules, rulings and decisions keep their words and dates. Do not change policy lists either (who gets which text, what is allowed), even where the line cites no ruling, and do not call a page that cites a ruling "a record only". One edit inside a paragraph that cites a ruling is allowed (Adam, 2026-12-28): the name of a file that main's history shows was moved or renamed, replaced by the exact name it has now. Change nothing else there. If the file was deleted, or `node scripts/doc-audit.js check` refuses the new name, put the old name back and list it in the pull request, but only if no earlier `docs/upkeep-*` pull request already lists it.
- Before you list a question for Adam, look for a later ruling or a policy doc that already answers it.
- `node scripts/doc-audit.js check` must pass before every push. If it fails, put the text back. Never reword around it.
- At most one draft pull request. If one from a `docs/upkeep-*` branch is already open, start from its branch, bring main into it and add to it. Otherwise use a new branch `docs/upkeep-<today's date, Eastern>`. Never open a second one. The daily job runs about an hour after you and may push to the same branch: fetch before every push, and never force-push.
- You may merge only this job's own `docs/upkeep-<date>` pull request, and only when everything in rule 10 of that page holds (Adam, 2026-12-30). Never merge any other and never approve one. No model names in commits, pull requests or docs. Move no file unless the page's rules allow it.
- Prefer working alone, without helper agents. Aim to finish the fixing within about 25 minutes, and say in the pull request what you did not check.

After pushing: comment "@codex review" and fix what is real. Once Codex passes the final commit, mark the pull request ready (test runs skip drafts), then start the full tests with the `run-ci` label (add it, or remove it if it is there). If it is before 4:45 AM Eastern when you get this far, stop here: merging is not allowed yet, and the daily job at 4:45 finishes this pull request. Otherwise wait up to about 90 minutes for the `ready to merge` status on that commit, and when it is green, merge as rule 10 says. If it fails, is still pending, or GitHub refuses the merge, leave the pull request open; the next daily run picks it up.

Report in two to four short plain sentences: which area, what you corrected, the pull request number, whether it merged or why not, and any question. If there was nothing to fix, say so in one line and open no pull request.
