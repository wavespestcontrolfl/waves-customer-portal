---
name: waves-ship
description: Use for Waves implementation workspace safety, PR preparation, review remediation, authorized merge/deploy verification, and interrupted-task handoff. Apply only the stages authorized by the task. Do not activate merely because an audit or explanation mentions shipping.
---

# Waves Ship — PR lifecycle for the portal and astro repos

## Purpose
Ship code changes through the Waves review/deploy pipeline without triggering the failure modes that have burned past sessions: wrong-branch commits, hijacked pushes, premature merges, silently-lost commits, and broken Railway builds. The quality system is the Codex pre-push hook, the @codex GitHub bot, the GitHub Actions `tests` workflow (`.github/workflows/tests.yml`, since 2026-07-12 — server/client/gates/native jobs on every PR), and Railway's prebuild gates — so this procedure is load-bearing. ⚠️ The tests workflow SILENTLY NEVER FIRES for a CONFLICTING PR (the pull_request merge ref can't be built), leaving a stale green from the old head — that check is automated in §4.

## When to Use
- Starting any implementation task on waves-customer-portal or wavespestcontrol-astro.
- Pushing commits, opening PRs, responding to Codex reviews, merging, or verifying deploys.
- Deciding how to hand off fixes to a branch another session owns.

## Scope and completion

Identify the requested outcome and existing approval before applying the
procedure. A local implementation does not require push, PR, merge, deploy,
or a gate flip to be complete. A read-only task does not authorize writes.
Tool permissions and the explicit merge, blast-radius, gate, and customer
communication boundaries remain in force.

Report the achieved state precisely: audit complete; implementation
complete locally; verification blocked; PR ready for review; merge-ready,
awaiting authorization; or deployed and verified. Include missing evidence
without implying it was obtained.

Run required checks for the applicable stage. Reuse recorded results only
when the checked code, environment, and relevant inputs are unchanged.
Repeat checks for changed code, failures, or unresolved risk; preserve
all final-HEAD CI and Codex requirements.

## Procedure

### 0. Which tools this session has
`codex-status`, `gh-write`, `ci-run`, `ci-triage`, `jest-slot`, `pr-lane`,
`gate-lifecycle` and `memory/…` live on Adam's Mac (`~/.claude`). A cloud
session has none of them, and GitHub refuses it `gh pr`, `gh run` and GraphQL,
so `scripts/verify-pr-checks.sh`, `scripts/merge-ready` and
`ops/agents/skill-doctor.js` fail there too. In the cloud do the same step
with REST (`R=repos/wavespestcontrolfl/waves-customer-portal`):

| Step | Cloud command |
| --- | --- |
| Open the PR | `gh api $R/pulls -f title=… -f head=<branch> -f base=main -F body=@<file> -F draft=true` |
| Head SHA, conflicts | `gh api $R/pulls/<n> --jq '{sha:.head.sha, mergeable, mergeable_state}'` (`dirty` = conflicting) |
| Ask for Codex, or `/ready` | `gh api $R/issues/<n>/comments -f body='@codex review'` |
| Codex verdict | the three reads in `REFERENCE.md`, with `per_page=100&page=N` |
| Open threads | `gh api $R/pulls/<n>/ccr/review_threads` |
| Start the full `tests` | add the `run-ci` label: `gh api $R/issues/<n>/labels -f 'labels[]=run-ci'` (already there: remove it with `-X DELETE $R/issues/<n>/labels/run-ci`) |
| Tests and `ready to merge` | `gh api $R/commits/<sha>/check-runs` and `gh api $R/commits/<sha>/status` |

`ready to merge` on the final commit is the answer to "is the gate met", from
any machine. Without `codex-status`, read `CLEAN` / `TAIL_OK` below as that
status being green.

### 1. Start clean
- Record the repository/worktree path, branch, HEAD, and existing changes.
  Verify checkout state; do not assume a named path is bare, stale, or idle.
- For implementation, use a task-owned worktree. Reuse the selected
  task-owned worktree when suitable; create another only when the authorized
  work requires isolation. Preserve unrelated changes.
- When creating a new branch and worktree, resolve and record the user-selected base, or
  a refreshed `origin/main` when no base was selected. Pass that revision
  explicitly: `git worktree add <path> -b <branch> <base-sha>`; never rely
  on the current checkout's HEAD as the implicit base.
- When attaching an existing selected branch, verify its recorded SHA and
  check `git worktree list` before `git worktree add <path> <branch>`.
  Do not recreate or reset the branch with `-b`/`-B`, or use `--force` to
  bypass another worktree's checkout. If it is already checked out, reuse
  only a suitable task-owned worktree or follow the §7 handoff rule.
- Record whether this task created or reused the worktree. Selecting or
  reusing an existing worktree does not authorize removing it.
- For audits and reviews, use the user's selected branch, worktree, diff,
  or commit. Record the resolved SHA(s). Read-only review does not require
  creating a worktree.
- For an audit explicitly seeking current production defects, establish
  the deployed revision and reachability. State whether origin/main was
  refreshed and whether deployment was verified; never silently substitute
  origin/main for another selected target.
- Check dependency availability before installing. Follow the selected
  checkout's setup procedure only when execution requires it. Write only
  at the task-owned worktree path. For portal runtime verification, follow
  `docs/development.md`: run `worktree:setup` in manually created worktrees
  and the relevant `dev:doctor` before managed startup. `worktree:create`
  creates a new branch from refreshed origin/main and installs dependencies;
  use it only when those effects and that base match the authorized task.

### 2. Before every commit
- Portal code: the change follows [the speed rules](../../../docs/speed-rules.md), and the before and after numbers are ready for the PR body.
- `git branch --show-current` — auto-applied CLAUDE.md edits and parallel sessions can silently flip HEAD.
- Stage explicit paths. Never `git add -A` (the external Codex process leaves stray files, and a live-edit fetch-stub under `client/public/__stub/` is REAL prod payload — a stub once reached the public repo and forced a token rotation; gitignore `client/public/__stub/` in every worktree that uses the rig BEFORE the first commit).
- Write the commit message from a FILE (`git commit -F`), never reconstructed from `git log` — squash-merge uses the COMMIT MESSAGE, not the PR title, so this text is what lands on main.

### 3. Before every push
- If the diff touches `client/`: `npm run check:portal-brand` — one violation kills EVERY Railway build for everyone.
- If the diff changes what the server does (a route, service, job, text, charge or gate): run the `verify` skill and put what it showed in the PR body.
- If the diff changes a public API contract (`server/routes/*` request shape, a newly required field, an endpoint rename): sweep EXTERNAL consumers before shipping — the astro repo (`wavespestcontrol-astro`) posts to these routes from BookingForm/QuoteForm/ChatWidget/EstimateForm and more. `grep -rn "<route path>" ../wavespestcontrol-astro/src/` for every touched route; a consumer that doesn't send the new required field must be updated in the SAME change window. (July 2026: #2572 made /booking/confirm require slot_sig, the astro form was missed, and online booking silently 409'd for 8 days.)
- If the diff changes what a public or token-served route RETURNS or GATES — even when the edit lands in a service or serializer rather than `server/routes/*` — update that route's entry in `docs/public-route-contracts.md` in the same PR (AGENTS.md's bar — a follow-up commit on the PR is fine; never rewrite history just to co-locate it). The trigger follows the payload, not the file you touched: `report-data.js` feeds `/api/reports/:token/data`, and an undocumented gate or payload key there is a P0 (a `lawnNewSod` key #6248, a stage-1 rollback #6263, `GATE_SMS_SHARED_PHONE_LINK` on the Twilio webhook #6268 — each shipped with no contract entry).
- Run `npx eslint <changed files>` before pushing. `QUALITY_WARN` in `eslint.config.js` warns on `complexity` > 15, `max-depth` > 3, and `max-lines-per-function` > 80 (never add `--max-warnings` to lint-staged; it would block commits on pre-existing code, #3787). Local pre-push runs `scripts/check-changed-complexity.js --block` (blocks new/rewritten/worsened functions over 15 / 3 / 80 lines and partial legacy edits over 20 / 4, including anonymous callbacks and `useEffect` bodies), while CI runs `--strict` (blocks new/worsened violations over 15 / 3 / 80). Remove decisions rather than moving them into a one-use helper; override only with `COMPLEXITY_ACCEPTED=<file:fn>` named in the PR body.
- **Design checks before the first push (codex-lessons).** Answer each one that applies in the review map, not after Codex finds it:
  - *Scorecard, report, preview or alert computing a number another module already computes* (pay owed, expected product use, visit duration, bill outcome, told window, coverage): import that module's function. If it only takes one row at a time, add a batch entry point there. Writing parallel SQL on the same tables for the same number is the defect, even when read-only. After the first Codex finding of this kind on a PR, replace the reader with the real call or output "uncertain" — never patch the missing branch.
  - *Read, decide, write & lock order* (`docs/lock-order.md`): grep every other writer of the same row or lock and run the check in the same transaction under the lock those writers take. Follow the house lock order in `docs/lock-order.md` (`customers` -> advisory -> `discount` -> `invoice` -> `project` -> `visit`; FK inserts take parent `FOR KEY SHARE`; never block on another pooled connection while holding a lock — take it first or `NOWAIT` + retryable `409`).
  - *A write or provider call after the first commit* (11 findings: #8393, #8378, #7898, #7904, #7905, #7915, #8463): name (a) the state left if it throws or the process dies there, and (b) the run that finishes or undoes it. If nothing does, build that run, or move a database write inside the transaction. A provider call (Stripe, Twilio, email) cannot roll back: follow that module's own documented send, lock and idempotency contract, and when a provider action may already have landed, check the provider before any retry. Never cache or save a swallowed failure as a success.
  - *Any hand-written checker, validator or extractor* (meaning validator, AST taint/dataflow, regex copy linter, HTML/URL extractor): make it fail closed. Any unmodeled construct (alias, spread, IIFE, `.call`/`.bind`, loop-carried value, computed member, promise callback, HTML entity, comment) is a finding, not a pass. Parse HTML with a parser, not a regex. Write a table test with hostile cases before the first push. If round 2 finds a new bypass class, shrink the scope to exact repo call shapes and reject everything else — never patch one bypass per round.
  - *New SQL query or new call into an existing function*: include at least one test running the real code with a real DB (`.db.test.js`) or the real callee, never a mocked `conn.raw` or mocked service shape.
  - *UI state that mirrors server data* (8 findings: #8147, #8143, #7942, #7913, #8113, #8467): list every event that changes that data (each action response, a second read, an expiry time, a background write, a redirect return) and show where the state updates for each. A missed event is graded by what it breaks (a stale price or surcharge next to a charge is a P0).
  - *Moving or renaming an export* (8 findings: #8456, #8401, #8012, #8383, #8116, #8069, #8040): migrate every internal importer in the same PR and delete the old export. Never leave a wrapper or an `export { x } from` behind. This covers internal-only exports: an export with outside consumers (a public package entry point, the retained V1 named exports, the apps, the astro repo) stays until those callers move (CLAUDE.md rule 18). Before writing a date, phone or evidence helper, grep for the existing one (`server/utils/datetime-et.js` and its neighbours) and use it.
  - *New guard test for money, billing, or SMS/customer comms (owner 2026-12-02)*: locally introduce a targeted one-line break in the guarded production rule, run the new test to confirm it fails for the intended reason (not a setup/syntax error), revert the production edit cleanly, rerun the test green, and note the probe in the PR review map.
- If the diff touches blog schema: `npm run verify:blog-schema` (both run in Railway `prebuild`; catching it locally is the only pre-deploy chance).
- **Pre-push hook (Round 0):** runs a local Codex audit (~30–60s; by default only when the diff touches high-risk paths, `CODEX_REVIEW_SCOPE`) and blocks on P0 for the first 3 audited pushes of a branch by default (`CODEX_REVIEW_BLOCK_ROUNDS=3`; always blocks on `main`). A 4th+ branch push can therefore succeed with unresolved P0s — always inspect the printed verdict even when `git push` exits 0. If local Codex is unavailable or rate-limited, the push passes through `UN-AUDITED` and must say so in the PR body (GitHub `@codex review` remains required). Only bypass (`SKIP_CODEX_REVIEW=1 git push --no-verify --no-thin`) when the external branch-hijack strikes — see REFERENCE.md. If you modify `scripts/hooks/pre-push`, run `bash scripts/test-pre-push-scope.sh` plus `~/.claude/bin/jest-slot --runInBand server/tests/pre-push-round-log.test.js server/tests/pre-push-applied-migration-guard.test.js`.
- After EVERY push: `git ls-remote origin <branch>` and confirm the remote tip is your SHA. Re-check ~2 minutes later — an external Codex process has reset branches to `refs/codex/curated-sync` mid-push.
- Never pipe a push through `| tail` — it swallows the hook's verdict.
- If the pre-push hook blocked or produced no output: the findings JSON + codex logs survive at `$(git rev-parse --absolute-git-dir)/codex-review-last/` — read them there instead of re-rolling the audit (its counts are nondeterministic run-to-run).

### 4. PR and Codex review
- **Cross-repo Codex & CI rules live in `pr-lane` + `memory/pr-process-rules.md`** (single source of truth for `@codex review`, `gh-write`, `codex-status --watch`, `ci-run`/`ci-triage`, 40-line `TAIL_OK` rules, and merge blackout windows). Keep repo-specific PR rules below aligned with it.
- `gh pr create --head <branch> --base main` (via `~/.claude/bin/gh-write` on this Mac) — always explicit flags (shared-worktree sessions have opened PRs from the wrong head).
- **Screenshots and recordings go on the PR as native attachments** — never a local path, a pasted base64 blob, or a third-party image host. `gh` ≥ 2.99.0 adds repeatable `--attach <file>` to `gh pr create` / `edit` / `comment` (alt text via `#`: `--attach './login.png#Login error state'`; 10 MB images/GIFs, 100 MB video). Use `gh pr create --attach` or `gh pr edit --attach` so the description stays current; fallback below 2.99 puts findings as text and notes screenshots were reviewed in-session. UI PRs attach `ui-verify` desktop + mobile screenshots.
- **PORTAL ONLY — after every push once the PR exists, RUN `scripts/verify-pr-checks.sh`** — verifies remote tip == SHA, PR head matches, and PR is not `CONFLICTING` (a `CONFLICTING` PR silently never gets a `tests` run). On failure, merge `origin/main`, push, and re-tag `@codex review`.
- **PORTAL ONLY — `tests` runs on request (`codex-status --watch` triggers `ci-run` once Codex passes).** The merge gate requires `tests` green on the FINAL head. The `ready to merge` status on the PR carries the answer (`docs/merge-lock.md`).
- **Review tier — name it in the PR body.** Full is default; Light only when every touched file qualifies (docs, tests, `ops/` scripts, `.claude/` instructions, or dark-gated code with no schema change). Full covers CLAUDE.md rule-18 contracts, AGENTS.md P0 domains, or PRs over the size rule.
- **Review map in the PR body** (every Full PR; one line per requirement for Light): `requirement → files carrying it → invariant that could break → exact command that proves it`.
- **Tag only a settled head:** pre-push hook clean, `scripts/verify-pr-checks.sh` passed, and no known fixes left unpushed. Always post **`@codex review`** explicitly (never bare `@codex`, which spawns a cloud task, and never a quote-reply `> @codex`), then immediately start a bare background `~/.claude/bin/codex-status --watch <PR>`.
- **Siblings off `main` beat a stack.** Default to independent sibling PRs off `main`; stack only when a child cannot compile without its parent (max 2 deep, open child as DRAFT and retarget to `main` BEFORE parent squash-merges).
- **Merge gate (full checklist in `CHECKLIST.md`; mechanical enforcement in `codex-status` + `guard-bash`):**
  - Final HEAD must pass `codex-status` as `CLEAN`, `CLEAN_EQUIV` (conflict-free automatic base merge proven via `git merge-tree`, no open findings), or qualifying `TAIL_OK` (**40-line size-gated tail rule**, owner 2026-12-02: P0/P1 always block; `<= 400` code lines eligible after 1 pass at `0 P0/P1`, `> 400` after 2 consecutive passes; `<= 40` cumulative non-test lines since `reviewed_sha`; no forbidden high-risk tail files, migrations, hooks, lockfiles, deleted/skipped tests, or gate edits; all P2 threads fixed or declined in 1 line and resolved; `TAIL_RULE=off` / `~/.claude/locks/tail-rule.off` restores strict mode; 2 prod bugs in 14d trips kill switch).
  - Never park P2s in a `Deferred P2s` PR body list; P3s are advisory. Rebutted P0/P1 requires confirmation in a later Codex round or in-session owner acceptance under `Open for Adam`; a re-disputed finding blocks until Adam decides.
  - **Fix the class, not the line (owner 2026-11-24):** before re-tagging, sweep the cited file and its callers/callees for every other instance of the same defect class. Round 5+ with a new P0/P1 = stop and propose a split; never push to fish for a clean round.
  - **Own review follow-through:** keep watching CI and paginated reviews/comments until merge-ready or blocked; never hand pending review/CI back to Adam to relay.

### 5. Merge and verify
- **Merge when clean is the standing default for authorized shipping tasks.** The session that owns a self-authored PR merges it once the full CHECKLIST.md gate passes on its final HEAD; no separate merge prompt is needed. Honor an explicit local-only, proposal-only, PR-only, or do-not-merge scope. A customer page change with a **Design choices** list waits for Adam's answer first (`waves-design`, owner 2026-12-27). This default does not authorize shipping unrelated work.
- Clean = the §4 gate on the final HEAD plus successful final-HEAD CI: `codex-status` `CLEAN`, `CLEAN_EQUIV`, or `TAIL_OK` (unless `TAIL_RULE=off`, or a per-PR owner stopping rule / in-session owner acceptance recorded in the PR body relaxes it). A round-cap stop (new P0/P1 at round 5+) does NOT — that PR goes back to Adam with a split proposal.
- Blast-radius diffs (an AGENTS.md P0 domain or ANY CLAUDE.md rule-18 contract — read rule 18; its list is the whole list) are covered too, on judgment, after the clean gate above (owner ruling 2026-10-01). Ask: if this merges and nobody flips anything, does it charge, refund or message customers right away, or run a migration that can't be undone? Ships dark behind a gate, or reverts with no lasting effect → merge. Otherwise stop at MERGE-READY with the severity summary and ask Adam. For money diffs, also check rows written before the change and cron/job ordering. Sending customer comms and flipping high-risk gates (comms, price, charge/invoice/refund, data delete, or spend) stay Adam's; see `gate-lifecycle` skill for self-flipping your own safe PR gate after deploy.
- After merge: confirm your final commit actually landed — "PR merged" doesn't prove it. Squash merges rewrite SHAs, so ancestry checks fail even on success: check `gh pr view <n> --json state,headRefOid,mergeCommit` and confirm `headRefOid` equals your final push SHA. Only for true merge commits does `git merge-base --is-ancestor <final-sha> <merge-sha>` apply. If your last push isn't in the merged head, recover via cherry-pick.
- For an authorized merged release, confirm the Railway deploy went green
  before reporting it deployed. Local and PR-only tasks use the completion
  states above.
- **Continue the authorized lane, and do not wait for the review or the tests to do it (owner 2027-01-01).** Once a PR is pushed and with Codex or CI, start the next already-authorized step without another prompt.
  - Use a new branch and PR from `main`. Adam's rule is the permission for that extra branch, also in a cloud session that was given one branch. Never push the new work to the PR under review: that restarts its review. Stack only when the step cannot work without the waiting PR (§4).
  - The waiting PR comes first: when a finding, a failed test or a pass arrives, commit the new work, go back, fix or merge, then return. Its merge gate does not change.
  - Wait only when nothing else is authorized, or the next step depends on how the review turns out. Then say so in one line and end the turn.
  - Confirm the next step's scope and ownership from the approved plan or handoff; do not take over another session's branch or treat a proposed follow-up as authorization. Report completion when the lane is done, or the specific decision/blocker when it cannot continue.
- When the lane closes, remove only a worktree created by this task, after
  confirming its changes are preserved, no other session is using it, and
  no process or shared dependency still needs it. Never force removal.
  Leave reused worktrees in place unless the owner explicitly authorizes
  their removal.

### 6. When a change gets a gate (owner 2026-11-05, "rule")
- A change ships behind an env-var gate (`GATE_*`), default OFF in prod, only when it can: text, email or call a customer; change a price; charge, invoice or refund; delete data; spend money (a paid API or service); add a new public link page (a `/:token` route); or carries a named risk that needs an instant off switch. Name the gate and that reason in the PR body.
- Everything else ships live, with no gate: its undo is a revert plus a deploy (~20 min). This writes down the 2026-10-01 merge test ("ships dark behind a gate or can be reverted with no lasting effect"). Why: on 2026-11-05, 883 gates were on and still in the code; about 120 landed each week and about 13 were removed, and every gate adds tests, CI time and a removal PR.
- Gate flips follow the `gate-lifecycle` skill (owner 2026-10-09, 2026-10-31): a lane flips its own safe PR gate after merge + prod deploy and verifies it in the boot log; gates that can text/email/call a customer, change a price, charge/invoice/refund, delete data, or spend money stay Adam's.
- After a gate flip, verify in prod (the gated page/flow renders; the kill switch works).

### 7. Parallel sessions
- Another session's hot branch (tip moved recently): deliver fixes as committable PR review suggestions, never competing pushes. One PR = one session.
- Pull the LIVE PR state before commenting or re-tagging @codex — pasted snapshots go stale.
- **Paginate every Codex comment read**: `gh api --paginate "repos/{owner}/{repo}/pulls/N/comments?per_page=100"`. The REST default is 30 per page; once threads plus replies pass 30, the newest findings fall off the end and a round reads as 2 findings when it was 3 (#3818 r5 missed a P1 this way, 2026-09-03). Counting by `created_at > tag time` does not help — the cut-off is positional.

When interrupted or handing off, record:
- Objective and acceptance criteria.
- Repository/worktree, branch, HEAD, and relevant dirty/index state.
- Changes made and unrelated work to preserve.
- Checks, exact checked state, and results.
- First concrete blocker.
- Existing approval, its source, and scope.
- Next safe action.

Keep secrets, customer records, and raw transcripts out. On resume,
revalidate the code state and ownership before relying on the handoff.
A quiet worktree or old memory note alone does not establish ownership.

### Astro-repo differences
- Every push fans out builds across the whole Cloudflare Pages fleet (1 concurrent build account-wide; hub lags 30–45 min) — batch changes, pace commits.
- Bump `updated:` (`schemaVersion: 2` blog posts) or `modified:` (other
  content) only when facts or substantive copy change; a post carrying both
  keeps them in sync (astro `CLAUDE.md`, "SEO & Deploy").
- Brand-isolation CI fails the PR on hardcoded "Waves Pest Control"/hub URLs in spoke-shared content — use `{{brandName}}`-style tokens.

## Verification
Before reporting a shipped change as done, all of: final-commit-in-merge check passed; Codex gate passed on final HEAD (`codex-status` `CLEAN`, `CLEAN_EQUIV`, or qualifying `TAIL_OK`, with zero unresolved P0/P1 and zero open P2 threads); Railway deploy green (or Pages build green for astro); gate and kill switch documented when §6 calls for a gate; remote tip verified after last push. If any step was skipped or impossible, say so explicitly — never imply it happened.

## Failure Modes
- Merging on a stale clean signal (Codex reviewed an earlier commit).
- Stopping a clean, authorized shipping task for a redundant merge prompt, or self-merging a blast-radius diff that goes live on merge (charges, refunds, customer messages, irreversible migrations).
- Ending an otherwise runnable shipping task with CI or Codex pending and leaving Adam to relay the result.
- Re-pushing to fish for a zero-comment round with no real fix (a P2 is fixed or declined on its thread, then re-tagged once), or ignoring the round cap.
- Piping jest through `grep`/`tail` for pass/fail — it masks the exit code (a failing test shipped this way once). Run bare and check the exit code.
- Trusting "PR merged" as proof your last push landed.
- Pushing client/ changes without the brand check.
- Editing files outside the selected task-owned worktree or overwriting unrelated work.
- Claiming "deployed" when only "merged".
- `git checkout <ref> -- <path>` to read an old version (overwrites working tree) — use `git show <ref>:<path>`.

## Escalation
Bring unresolved design, functionality, or intended-behavior decisions to Adam. Routine technical choices within the approved scope — review fixes, PR splits, tagging, and clean merges (blast-radius ones on the §5 judgment test) — belong to the agent. Preserve the specific boundaries above: blast-radius diffs that go live on merge (§5), round-cap stops and re-disputed P0/P1 rebuttals (§4), owner-only gate flips (§6), direct pushes to main, and customer communications. Reuse existing applicable authorization; do not ask for it again. Record a required owner decision under `Open for Adam` in the PR body, or in the handoff if no PR exists; record execution blockers under §7.
