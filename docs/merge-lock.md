# The merge lock

Adam approved this on 2026-12-23: GitHub refuses a portal merge unless the full `tests` and the Codex review passed on the PR's final commit.

**What you see.** A status named `ready to merge` on the PR's last commit. Its text says what is missing. A new commit starts with no status, so it cannot merge until it is checked.

**When it is checked.** When Codex comments, when a `tests` run starts or ends, and when someone comments `/ready`. Use `/ready` after resolving Codex notes, because GitHub sends no signal for that. The check never starts tests.

**On a busy night.** A PR's own check can wait 45 minutes for a GitHub machine. So every check, whichever PR started it, also stamps the other open PRs that have passed both halves and whose own check is still waiting.

**What counts as passed**

| Half | Passes when |
| --- | --- |
| Tests | the newest `tests` run on the final commit is green; or the final commit has no run, only automatic merges of `main` came after an earlier commit, and that commit's newest run is green |
| Codex | it passed the final commit; or it passed an earlier one and only automatic merges of `main` came after; or the small-fix rule holds (at most 40 lines after a round with no P0 or P1, no risky files, every note resolved) |

**After merging `main` into a PR (Adam, 2026-12-24).** Start no new `tests` run when git merged it without a conflict: the earlier green counts. Comment `/ready` and it is checked. A run you start anyway decides, so the PR waits for it, and a re-run on the earlier commit updates the check too. A merge fixed by hand, or any other new commit, needs its own run. What this gives up: a clash between the PR and newer code on `main` shows in `main`'s own full run, after the merge. That was already possible, because GitHub does not ask for a PR to be up to date.

**When a test failed because of `main`, and `main` is fixed now.** Merge `main` into the PR, push, and only then start a new run. Putting the `run-ci` label on again, or re-running the failed job, is not enough: GitHub can reuse the PR and `main` combined before the fix, and the same test fails again.

**Batches (on; seen running 2026-12-30).** Adam asked for this on 2026-12-24. While the repository variable `MERGE_BATCH` is `on`, PRs that Codex has passed share one full `tests` run instead of each having its own.

- Up to 4 PRs that need the same kind of tests go on top of `main` together. At most 3 batches run at once. When it is quiet, a PR goes alone at once. A PR that clashes with `main` waits outside the line until the clash is fixed.
- Green: every PR in the batch gets `ready to merge`, and each is merged as before. Nothing merges by itself.
- Red: each PR in it is tested alone, so one bad PR does not hold the others. To try a red one again without a new commit, re-run its failed jobs in GitHub.
- Adding or removing `run-ci` still works: it asks for a place in a batch. The label `tests-alone` gives a PR its own run. A draft needs it, because batches skip drafts, and so does a PR that changes a workflow file.
- A batch can hide that one PR needs another PR from the same batch. The run on `main` shows it if only one of them merges.
- While `main` itself is red, every batch is red too. Fix `main` first.

To test PRs together by hand: Actions, `merge-batch`, Run workflow, with PR numbers. That changes nothing on the PRs. The switch is in Settings, Secrets and variables, Actions, Variables: `MERGE_BATCH` = `on`. Turn it off: delete the variable, then add or remove `run-ci` on PRs that still wait. The code is in `scripts/merge-batch`.

**When `main` goes red.** `.github/workflows/main-red.yml` wakes one Claude thread each time the full `tests` run on `main` fails. The thread says which PR broke it, whether it is a flake, and the likely fix. It only reports: Adam decides there whether to open the fix. PR runs and cancelled runs send nothing.

- Set up 2026-12-26 under the contact@wavespestcontrol.com Claude login. A token works only for the task it was made for, so a new task needs both its id in `main-red.yml` and a new token. To replace the token: at claude.ai/code/routines open "Main CI failure alert" and generate a new one on its API trigger. Save it in GitHub (Settings, Secrets and variables, Actions) as `CLAUDE_MAIN_RED_TOKEN`. Without it, the workflow leaves a warning and sends nothing.
- Undo: pause that task, or delete the secret.

**Adam's exception.** The label `owner-exception` skips the Codex half, never the tests. Only on Adam's word for that PR, quoted in a comment. Adding any label starts a `tests` run, and the check follows when it ends. The label stays in force until removed.

**What it does not do.** It stops mistakes, not someone set on getting around it: every session uses the same GitHub login. It does not know the restart windows (3:50 to 4:20 AM daily, 6:40 to 7:15 AM Mondays); those stay on Adam's Mac.

**Where it lives.** `.github/workflows/merge-ready.yml` runs `scripts/merge-ready` from `main`, so a PR cannot change its own check. Settings are in `scripts/merge-ready/config.js`. To see the answer for a PR: `node scripts/merge-ready <number>`.

**Turn it off.** In GitHub: Settings, Rules, "Protect main", remove the required check `ready to merge`. That takes effect at once. Do this if GitHub Actions is down and something must ship.
