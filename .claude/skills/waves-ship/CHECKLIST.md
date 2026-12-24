# waves-ship merge gate checklist

Run top to bottom before merging any portal/astro PR. Every unchecked item is a blocked merge.

## Before the PR opens
- [ ] Review tier named in the PR body (waves-ship §4): Full by default; Light only when every touched file qualifies
- [ ] Under ~600 changed lines excluding mechanical bulk — otherwise split now, not after round 4
- [ ] Review map in the PR body: requirement → files → invariant at risk → proving command (Full: every requirement; Light: one line each)

## Pre-push
- [ ] `git branch --show-current` matches the intended branch
- [ ] Staged explicit paths only (no `git add -A`)
- [ ] Diff touches `client/` → `npm run check:portal-brand` passes
- [ ] Diff touches blog schema → `npm run verify:blog-schema` passes
- [ ] New raw SQL / migration → waves-db verification completed against
  verified dev/preview PostgreSQL; deployment-specific claims have the
  separately required production evidence
- [ ] Money-touching diff → waves-billing invariants reviewed

## Post-push
- [ ] `git ls-remote origin <branch>` shows my SHA
- [ ] Re-checked remote tip ~2 min later (external Codex hijack watch)
- [ ] **(portal only)** `scripts/verify-pr-checks.sh` passed — PR head == my SHA and NOT CONFLICTING (a CONFLICTING PR can never get a `tests` run, and a stale green from the OLD head is not CI). It also reports whether this head has a `tests` run; none is normal after a push (waves-ship §4: `tests` runs on request). Astro repo: no script — check mergeable + the Pages build by hand.
- [ ] `@codex review` posted explicitly via `~/.claude/bin/gh-write` (never bare `@codex`; skip only when a conflict-free base merge carries a clean verdict over) on a settled head: hook clean, `verify-pr-checks.sh` passed (portal) / mergeable + Pages build checked (astro), no known fix still unpushed
- [ ] Session owns the CI/review wait and remediation under waves-ship §4; pending results are not handed to Adam to relay

## CI green gate (separate from the post-push check above)
- [ ] **(portal only)** A `tests` run was requested for the FINAL head (the `run-ci` label changed after that head was pushed, or the PR opened on it) — a push alone starts none. Not needed when only conflict-free automatic merges of main came after a commit whose `tests` run is green: comment `/ready` and the `ready to merge` check carries it over (`docs/merge-lock.md`).
- [ ] The `tests` run for the FINAL head **concluded `success`** — `gh pr checks <n>` shows every `tests` job pass ON THAT SHA. `verify-pr-checks.sh` does not prove CI ran or passed: it exits 0 with no run at all, and on a run that is still in progress or that failed/was cancelled/skipped. Nothing else in this checklist requires a green conclusion, so without this box an operator can satisfy every item and merge on red CI.

## Codex gate (all, on the FINAL commit)
- [ ] Codex completed on the final HEAD: either the clean issue comment (Reviewed-commit SHA == final HEAD), a carried-over clean verdict (waves-ship §4: every commit since the reviewed one is a conflict-free automatic merge of the base, no open findings, CI green on the final HEAD), a qualifying 40-line `TAIL_OK` pass (`waves-ship §4`, unless `TAIL_RULE=off`), or a review whose findings anchor to the final HEAD
- [ ] PR reviews + inline comments polled with `--paginate`; `codex-status --watch` settles in 30 s (`SETTLE=30`) once all expected inline comments land
- [ ] Severity read on the GitHub P0–P3 badge scale (the pre-push schema's P0–P2 is a different scale; its P2 = GitHub P2+P3)
- [ ] Zero unresolved P0/P1 on the current head (`original_commit_id` checked for staleness): each one FIXED, or rebutted inline with file:line evidence AND that rebuttal accepted — by Adam in-session, or by a later Codex round on this same head that did not re-dispute it. A rebuttal Codex has not yet evaluated is unresolved (post `@codex review` and wait); one Codex re-disputed is unresolved and listed under `Open for Adam` in the PR body — it blocks every merge path until Adam decides
- [ ] The final HEAD passes `codex-status` as `CLEAN`, `CLEAN_EQUIV`, or qualifying `TAIL_OK` (40-line size-gated tail rule, waves-ship §4, unless `TAIL_RULE=off` restores strict clean-only mode); all P2 threads are fixed or declined in one line on the thread and resolved (`0` open threads). A `Deferred P2s` list is not a resolution. P3s are advisory. A per-PR owner stopping rule (memory `open-stopping-rules`) or an in-session owner acceptance recorded in the PR body can relax this for that PR only.
- [ ] Round history checked: if round 5 or later produced a NEW P0/P1, this PR is a split proposal for Adam, not a merge

## Merge authorization
- [ ] Blast-radius diff? Check the diff against the FULL CLAUDE.md rule-18 list (money, customer comms, schema/CHECK values, public token routes, every webhook payload, admin auth, iOS/Android-consumed endpoints, astro spoke-fleet form posts and feeds, retained V1 exports, persisted identifiers) plus AGENTS.md P0 domains → merge on judgment (waves-ship §5): ships dark or reverts cleanly → merge; goes live on merge (charges, refunds, customer messages, irreversible migration) → ask Adam. Money diffs: also check pre-existing rows and cron/job ordering
- [ ] The task authorizes shipping and does not restrict merging — merge when clean is the standing default under waves-ship §5, with no separate merge prompt. Both the final-HEAD CI and Codex gates above passed (an unevaluated or re-disputed P0/P1 rebuttal still blocks)
- [ ] If the PR was just un-drafted: the deeper un-draft review has completed on the final HEAD
- [ ] Squash commit message checked — it comes from the commit message (written from a file), not the PR title
- [ ] **Last box before `gh pr merge`, after every wait above** — diff adds or changes a repo-scanning gate (`scripts/check-*.js`, an `npm run check:*` step in the `gates` job) → `git fetch origin && git merge origin/main` in the worktree and re-run that gate NOW. Fast-forward/no-op → merge. Anything changed → push it, then loop back through **Post-push** (remote tip, hijack recheck, `verify-pr-checks.sh`, re-tag), the CI green gate and the Codex gate for the NEW head (after a conflict-free automatic merge of main, comment `/ready`: both halves carry over; otherwise request a `tests` run for the new head, and Codex must complete on the new SHA), and repeat this box. A green run proves the gate only against main as of that run, and the Codex review wait is itself a window in which main can take the very sites or patterns the gate rejects.

## Post-merge
- [ ] Final commit landed: `gh pr view <n> --json headRefOid` == final push SHA (squash rewrites SHAs — ancestry check only valid for true merge commits)
- [ ] Railway deploy green (portal) / Pages builds green (astro)
- [ ] Stacked children retargeted to main (should have happened BEFORE merge)
- [ ] Gate/kill-switch documented; prod behavior spot-checked if a gate was flipped
- [ ] Next already-authorized PR in this lane started after verification and scope/ownership checks under waves-ship §5, or lane completion / specific blocker recorded
- [ ] If the lane is closed, task-created worktree removed only after the
  ownership/state/dependency checks in waves-ship §5; otherwise retained
  with the reason recorded. Reused worktrees require explicit removal authorization.
