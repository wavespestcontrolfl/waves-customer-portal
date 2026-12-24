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

**Adam's exception.** The label `owner-exception` skips the Codex half, never the tests. Only on Adam's word for that PR, quoted in a comment. Adding any label starts a `tests` run, and the check follows when it ends. The label stays in force until removed.

**What it does not do.** It stops mistakes, not someone set on getting around it: every session uses the same GitHub login. It does not know the restart windows (3:50 to 4:20 AM daily, 6:40 to 7:15 AM Mondays); those stay on Adam's Mac.

**Where it lives.** `.github/workflows/merge-ready.yml` runs `scripts/merge-ready` from `main`, so a PR cannot change its own check. Settings are in `scripts/merge-ready/config.js`. To see the answer for a PR: `node scripts/merge-ready <number>`.

**Turn it off.** In GitHub: Settings, Rules, "Protect main", remove the required check `ready to merge`. That takes effect at once. Do this if GitHub Actions is down and something must ship.
