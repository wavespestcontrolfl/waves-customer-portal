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
- `git branch --show-current` — auto-applied CLAUDE.md edits and parallel sessions can silently flip HEAD.
- Stage explicit paths. Never `git add -A` (the external Codex process leaves stray files, and a live-edit fetch-stub under `client/public/__stub/` is REAL prod payload — a stub once reached the public repo and forced a token rotation; gitignore `client/public/__stub/` in every worktree that uses the rig BEFORE the first commit).
- Write the commit message from a FILE (`git commit -F`), never reconstructed from `git log` — squash-merge uses the COMMIT MESSAGE, not the PR title, so this text is what lands on main.

### 3. Before every push
- If the diff touches `client/`: `npm run check:portal-brand` — one violation kills EVERY Railway build for everyone.
- If the diff changes a public API contract (`server/routes/*` request shape, a newly required field, an endpoint rename): sweep EXTERNAL consumers before shipping — the astro repo (`wavespestcontrol-astro`) posts to these routes from BookingForm/QuoteForm/ChatWidget/EstimateForm and more. `grep -rn "<route path>" ../wavespestcontrol-astro/src/` for every touched route; a consumer that doesn't send the new required field must be updated in the SAME change window. (July 2026: #2572 made /booking/confirm require slot_sig, the astro form was missed, and online booking silently 409'd for 8 days.)
- If the diff changes what a public or token-served route RETURNS or GATES — even when the edit lands in a service or serializer rather than `server/routes/*` — update that route's entry in `docs/public-route-contracts.md` in the same PR (AGENTS.md's bar — a follow-up commit on the PR is fine; never rewrite history just to co-locate it). The trigger follows the payload, not the file you touched: `report-data.js` feeds `/api/reports/:token/data`, and an undocumented gate or payload key there is a P0 (a `lawnNewSod` key #6248, a stage-1 rollback #6263, `GATE_SMS_SHARED_PHONE_LINK` on the Twilio webhook #6268 — each shipped with no contract entry).
- Run `npx eslint <changed files>` before pushing. `complexity` > 20 and `max-depth` > 4 only WARN and the repo has no `lint` script, so lint-staged at commit time is the one other place they surface — and `--max-warnings` must never be added there (it would block commits on pre-existing code, #3787). The pre-push hook runs `scripts/check-changed-complexity.js --block` and fails the push on ANY touched function (including anonymous `db.transaction` callbacks, router handlers, and `useEffect` bodies) still over complexity 20 or depth 4, even if the diff lowered it (#8140, #8485, #7997). Remove decisions rather than moving them into a one-use helper; override only with `COMPLEXITY_ACCEPTED=<file:fn>` named in the PR body.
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
- **Pre-push hook (Round 0):** runs a local Codex audit (~30–60s) and blocks on P0 for the first 3 audited pushes of a branch by default (`CODEX_REVIEW_BLOCK_ROUNDS=3`; always blocks on `main`). A 4th+ branch push can therefore succeed with unresolved P0s — always inspect the printed verdict even when `git push` exits 0. If local Codex is unavailable or rate-limited, the push passes through `UN-AUDITED` and must say so in the PR body (GitHub `@codex review` remains required). Only bypass (`SKIP_CODEX_REVIEW=1 git push --no-verify --no-thin`) when the external branch-hijack strikes — see REFERENCE.md. If you modify `scripts/hooks/pre-push`, run `bash scripts/test-pre-push-scope.sh` plus `~/.claude/bin/jest-slot --runInBand server/tests/pre-push-round-log.test.js server/tests/pre-push-applied-migration-guard.test.js`.
- **Split cap (owner 2026-12-02):** `scripts/hooks/pre-push` warns over 400 non-test changed code lines (`SPLIT_WARN_LINES=400`, or >25 files / >120 KB) and **blocks** branch pushes over 600 non-test changed code lines (`SPLIT_BLOCK_LINES=600`; never blocks `main`). Split large work into independent `<=400`-line sibling PRs off `main` BEFORE pushing; only override genuinely indivisible changes with `SPLIT_ACCEPTED="<reason>" git push` named in the PR body.
- After EVERY push: `git ls-remote origin <branch>` and confirm the remote tip is your SHA. Re-check ~2 minutes later — an external Codex process has reset branches to `refs/codex/curated-sync` mid-push.
- Never pipe a push through `| tail` — it swallows the hook's verdict.
- If the pre-push hook blocked or produced no output: the findings JSON + codex logs survive at `$(git rev-parse --absolute-git-dir)/codex-review-last/` — read them there instead of re-rolling the audit (its counts are nondeterministic run-to-run).

### 4. PR and Codex review
- `gh pr create --head <branch> --base main` — always explicit flags (shared-worktree sessions have opened PRs from the wrong head).
- **Screenshots and recordings go on the PR as native attachments** — never a local path, a pasted base64 blob, or a third-party image host. `gh` ≥ 2.99.0 (2026-09-01) adds a repeatable `--attach <file>` to `gh pr create` / `gh pr edit` / `gh pr comment` (and `gh issue create` / `edit` / `comment`). Alt text via a `#` suffix: `--attach './login.png#Login error state'`. Formats: PNG, JPEG, GIF, WebP, SVG, MP4, MOV, WebM; 10 MB for images/GIFs, 100 MB for video on a paid plan. A Markdown image reference in the body to an attached file is rewritten in place; unreferenced attachments append at the end. Needs write access and an OAuth or classic PAT token; GitHub Enterprise Server is unsupported. Use `gh pr create --attach` on a new PR and `gh pr edit --attach` to update an existing PR's description (`gh pr comment --attach` adds a separate comment and leaves the description stale). Check `gh --version` first — older builds reject the flag. **Fallback below 2.99** (Codex environments, machines where the Homebrew bottle has not caught up): put the vision findings in the PR body as text, state that the screenshots were reviewed in-session but not attached, and upgrade `gh` at the next opportunity; still never paste base64 or link an external image host. UI PRs attach the ui-verify desktop + mobile screenshots this way. Source: https://github.blog/changelog/2026-09-01-github-cli-media-in-issues-pull-requests-and-comments/
- **PORTAL ONLY — after every push once the PR exists, RUN `scripts/verify-pr-checks.sh` (don't just remember the rule)** — it verifies the remote tip is your SHA, the PR head matches and the PR is not CONFLICTING, then reports the `tests` run for your head SHA or that there is none. The script lives in the portal repo and hardcodes that repo + `tests.yml`; **the astro repo has no equivalent — there, check mergeable and the Pages build by hand** (see Astro-repo differences below). A CONFLICTING PR can never get a `tests` run (bit #3251 and #3253 the same night). On failure it prints the fix (merge origin/main, push, re-tag `@codex review`).
- **PORTAL ONLY — `tests` runs on request, not on every push (2026-10-03).** A PR gets one run when it opens. After that a push starts nothing: 56% of PR runs were on heads a Codex round then replaced, and jobs queued 8 to 20 minutes behind them. Request a run by changing the PR's `run-ci` label (add it, or remove it if it is already on; either change starts a run on the current head merged into the current base) once the head is the one you mean to merge: when Codex is clean on it, or earlier when the change touches something only CI can test (the DATABASE_URL suites). The merge gate is unchanged: `tests` green on the FINAL head. A head with no `tests` checks has not been tested, and the green on an older head is not CI for it.
- **Review tier — pick it before the PR opens and name it in the PR body.** Full is the default; Light only when every touched file qualifies, and a single touched file on the Full list makes the whole PR Full.
  - *Light*: docs, tests, `ops/` scripts, `.claude/` instructions, and code that ships dark behind an unset `GATE_*` flag with no schema change. Local pre-push Codex (`CODEX_REVIEW_SCOPE=high-risk`) skips low-risk doc/test/UI diffs while deterministic pre-push guards still run; GitHub `@codex review` still enforces the merge bar below.
  - *Full*: anything on the CLAUDE.md rule-18 list or an AGENTS.md P0 domain (money, customer comms, schema/CHECK values, public token routes, webhook payloads, admin auth, app-consumed endpoints, spoke-fleet posts and feeds, persisted identifiers), plus any PR over the size rule. Full ladder below.
- **Size rule: over ~600 changed lines → split BEFORE opening the PR.** Every PR that needed 5+ rounds in the 2026-09-04..07 window was over 600 lines, and the round cap only catches it after four rounds are spent. Mechanical bulk (fixtures, generated files, lockfiles) does not count toward the line total.
- **Review map in the PR body** (every Full PR; one line per requirement is enough for Light): `requirement → files carrying it → invariant that could break → exact command that proves it`. Codex reads the body before the diff; a round spent on misread intent is the commonest wasted round.
- **Tag only a settled head**: pre-push hook clean, `scripts/verify-pr-checks.sh` passed (portal; astro = the manual mergeable + Pages-build check below), and every fix you already know about is pushed. Never tag mid-fix or on a head you expect to replace — that round is spent on a stale SHA. Tag bare `@codex` on a fresh PR; after each subsequent push, post `@codex review` (a bare re-tag is a no-op; a quote-reply "> @codex" spawns a cloud code-editing task, not a review).
- **Session supervisor retired:** do not enroll new PRs with the retired local session supervisor. If an older machine still has `~/Library/LaunchAgents/com.waves.session-supervisor.plist` loaded, run `python3 ~/.local/share/waves-session-supervisor/session-supervisor.py stop --execute` (checking/draining any active jobs in `~/.local/share/waves-session-supervisor/jobs.json` first) before removing the plist and `~/.local/share/waves-session-supervisor/`.
- **Own review follow-through.** For an authorized shipping task, tagging Codex starts a wait, not a handoff to Adam. Keep checking CI, paginated reviews, issue comments, and inline comments until the round is fully delivered under the gate below; then fix, rebut, or defer findings and re-tag as required. Use available waits or scheduled wakeups and keep progress updates flowing. Pending review or CI alone is never a reason to end the task or ask Adam to relay comments. If a quota, permission, or infrastructure failure prevents continuing, record the concrete blocker and resumable state under §7; never treat silence as clean or retry a denied action indefinitely.
- **Siblings off `main` beat a stack. Default to siblings.** A stack re-reviews every level as fixes propagate upward, serialises the merges bottom-up, and pays a rebase on each one — a chain like #4029 → #4260 → #4254 reviews the same code several times over. Cut independent PRs against `main` instead and let them converge in parallel; the re-cut of #4249 into five siblings (#4357–#4361) is the worked example. Stack only when a child genuinely cannot compile or be reviewed without its parent, and then keep it two deep at most.
- Stacked PRs, when you do stack: open children as DRAFT and retarget them to `main` BEFORE the parent squash-merges — squash merges strand children (recurred 4×; GitHub only auto-retargets on head-branch deletion, which squash-merge flows don't guarantee).
- Run the full merge gate in CHECKLIST.md. Core rules:
  - Codex-complete on a HEAD = either the clean ISSUE comment whose Reviewed-commit SHA matches your final HEAD, or a review whose inline threads anchor to it (Codex never emits both — REFERENCE.md). A clean top-level with unresolved inline threads on the current head is NOT complete — check `original_commit_id`.
  - Carried-over clean verdict: a clean issue comment on an earlier commit `R` also completes the final HEAD `H` when no Codex finding is open and every commit on the first-parent chain from `R` to `H` is a clean automatic merge of the base branch. Each one has exactly two parents, its first parent is the previous commit on the chain (`R` for the first), its second parent is on the base branch, and its tree equals `git merge-tree --write-tree <parent1> <parent2>` with no conflicts. Any hand edit, conflict resolution, rebase, or ordinary commit after `R` fails this and needs a fresh round. CI must still pass on `H`. Owner ruling 2026-09-26: changes on the base branch that the PR depends on are not re-reviewed under this rule; final-head CI is the backstop. Locally, `~/.claude/bin/codex-status` reports this as `CLEAN_EQUIV`; anything it cannot prove stays `STALE`.
  - Inline findings lag the top-level wrapper briefly; `~/.claude/bin/codex-status --watch` compares GitHub's expected vs landed comment counts and settles in 30 seconds (`SETTLE=30`) once all inline comments land.
  - **Severity scales.** Two exist: the GitHub `@codex` review badges findings P0–P3 (P3 = lightgrey advisory badge); the pre-push hook's schema (`.github/codex-review-schema.json`) has only P0–P2, where its P2 covers what GitHub splits into P2 and P3. Findings are read on the GitHub scale: P0 = security/money/data loss, P1 = correctness/footgun, P2 = should-fix quality (AGENTS.md flags speculative abstraction and leftover compat shims here), P3 = advisory. The autonomous blog lane's own code bar (`server/services/content/codex-remediation.js`) is separate and governs only that lane.
  - **Merge-ready (owner 2026-12-02 — 40-line size-gated tail rule):** Either a clean Codex round on the final HEAD (`CLEAN` / `CLEAN_EQUIV`), **or** a passing tail-merge (`TAIL_OK`, enforced mechanically by `codex-status` and `guard-bash`) plus green CI on the exact final HEAD:
    - **P0/P1 always block** (including unreadable severity badges). Any P0/P1 round resets the zero-P0/P1 streak and requires another GitHub Codex round. A P0/P1 rebuttal is resolved only when fixed or confirmed by a later Codex round (or accepted by Adam in-session).
    - **Size-gated P2 tail eligibility** (non-test code lines of the PR diff vs merge-base at the reviewed SHA): PRs `<= 400` code lines are tail-eligible after **1** GitHub round with `0 P0 / 0 P1`; PRs `> 400` code lines require **2 consecutive** GitHub rounds with `0 P0 / 0 P1` (or any clean round).
    - **Tail limits (`reviewed_sha..HEAD`, cumulative):** Fix or decline (in one line on the thread) and resolve every open P2 thread (`0` open unresolved threads). Sum of added + deleted non-test code lines across non-merge first-parent commits since `reviewed_sha` must be `<= 40` (clean automatic `main` merges verified by `merge-tree` count `0`; any conflict edit or rebase/force-push dropping `reviewed_sha` voids the tail and forces a re-tag).
    - **Forbidden tail content (forces a normal re-tag):** Any tail file matching the `#9061` high-risk classifier (money/billing/Stripe/tax, outbound SMS/email/voice/call/webhook, auth/middleware/token/security, migrations, feature-gates, closeout/scheduler/auto-dispatch, public routes, hooks, `.github/**`), `deploy/**`, `railway.*`, `package.json`, `package-lock.json`, `docs/gate-index.md`, any deleted/renamed test file, any added `.skip`/`.only`/`xit`/`xdescribe`/`test.todo`, or any changed gate default.
    - **Kill switch & tripwire:** `TAIL_RULE=off` (or `~/.claude/locks/tail-rule.off`) immediately restores strict zero-P2 clean-only review. Every `TAIL_OK` merge logs to `~/.claude/logs/tail-merges.jsonl`. Two production bugs in 14 days traced to tail-merged PRs trip the rule: set `TAIL_RULE=off` / create `~/.claude/locks/tail-rule.off` immediately and alert Adam.
  - Carry earlier findings forward until the fixing diff or accepted rebuttal is verified. A later clean summary or a stale inline anchor does not resolve an unchanged defect; reconcile the paginated review history against the final code before merging.
  - P2s are never parked as a `Deferred P2s` PR body list: fix each one in the tail commit or decline it on its thread with the reason (needs a schema change or owner decision) and resolve the thread. P3s are advisory: no action or listing required. A per-PR owner stopping rule (memory `open-stopping-rules`) can relax further for that PR only.
  - A rebutted or declined P0/P1 is not resolved until confirmed by a later round on the head or accepted by Adam in-session (recorded under `Open for Adam` → resolved in the PR body). If Codex re-disputes a P0/P1 rebuttal, stop re-arguing and do not push again for it: it stays UNRESOLVED and needs Adam's decision before any merge (standing authorization included) — record it under an `Open for Adam` heading in the PR body. A re-disputed P2 is handled the same way.
  - **Fix the class, not the line (owner 2026-11-24).** Before any re-tag, take each finding's kind (a missing lock, a gate checked after a limiter, an unguarded caller, an edge case of a text rule) and find every other case of it in the cited file and in the files that call it or that it calls. Fix or test each one in the same push. A second batch of findings in a file Codex already cited means the design is wrong: stop patching and change the structure, then re-tag. Why: 11-16..23, 31 of 44 later-round findings on the 41 PRs that needed 3+ verdicts landed in an already-cited file (#8301: 12 findings over 4 rounds).
  - Round cap: if round 5 or later still surfaces a NEW P0/P1, the PR is too large to converge — stop, report the round history, and propose a split. Never push to fish for a zero-comment round: Codex's counts are nondeterministic run-to-run (REFERENCE.md), so a zero is a lucky draw, not evidence.
  - NEVER merge until Codex has completed on the final commit — directly (`CLEAN`), through the carried-over clean verdict (`CLEAN_EQUIV`), or through a qualifying 40-line tail pass (`TAIL_OK`) above. Green CI + COMMENTED is not enough.
  - During Codex usage limits, a bounced re-tag is not queued — post a fresh one after reset. >15–20 min of silence on a heavy day usually means limits, not clean.
  - Where `codex-status` exists (the owner's Mac), `codex-status --watch` owns the limit wait, the wait for late comments and the re-tag; do not re-tag by hand while it runs.

### 5. Merge and verify
- **Merge when clean is the standing default for authorized shipping tasks.** The session that owns a self-authored PR merges it once the full CHECKLIST.md gate passes on its final HEAD; no separate merge prompt is needed. Honor an explicit local-only, proposal-only, PR-only, or do-not-merge scope. This default does not authorize shipping unrelated work.
- Clean = the §4 gate on the final HEAD plus successful final-HEAD CI: `codex-status` `CLEAN`, `CLEAN_EQUIV`, or `TAIL_OK` (unless `TAIL_RULE=off`, or a per-PR owner stopping rule / in-session owner acceptance recorded in the PR body relaxes it). A round-cap stop (new P0/P1 at round 5+) does NOT — that PR goes back to Adam with a split proposal.
- Blast-radius diffs (an AGENTS.md P0 domain or ANY CLAUDE.md rule-18 contract — read rule 18; its list is the whole list) are covered too, on judgment, after the clean gate above (owner ruling 2026-10-01). Ask: if this merges and nobody flips anything, does it charge, refund or message customers right away, or run a migration that can't be undone? Ships dark behind a gate, or reverts with no lasting effect → merge. Otherwise stop at MERGE-READY with the severity summary and ask Adam. For money diffs, also check rows written before the change and cron/job ordering. Sending customer comms and flipping high-risk gates (comms, price, charge/invoice/refund, data delete, or spend) stay Adam's; see `gate-lifecycle` skill for self-flipping your own safe PR gate after deploy.
- After merge: confirm your final commit actually landed — "PR merged" doesn't prove it. Squash merges rewrite SHAs, so ancestry checks fail even on success: check `gh pr view <n> --json state,headRefOid,mergeCommit` and confirm `headRefOid` equals your final push SHA. Only for true merge commits does `git merge-base --is-ancestor <final-sha> <merge-sha>` apply. If your last push isn't in the merged head, recover via cherry-pick.
- For an authorized merged release, confirm the Railway deploy went green
  before reporting it deployed. Local and PR-only tasks use the completion
  states above.
- **Continue the authorized lane.** After verifying the merge and applicable deployment, start the next already-authorized PR in the same lane without waiting for another prompt. Confirm its scope and ownership from the approved plan or handoff; do not take over another session's branch or treat a proposed follow-up as authorization. Report completion when the lane is done, or the specific decision/blocker when it cannot continue.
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
- On any content edit bump `updated:` on `schemaVersion: 2` blog posts and `modified:` on other content; a post carrying both keeps them in sync (drives sitemap lastmod — astro `CLAUDE.md` § SEO / deploy).
- Brand-isolation CI fails the PR on hardcoded "Waves Pest Control"/hub URLs in spoke-shared content — use `{{brandName}}`-style tokens.

## Verification
Before reporting a shipped change as done, all of: final-commit-in-merge check passed; Codex gate passed on final HEAD (zero unresolved P0/P1 — every P0/P1 rebuttal confirmed by a later Codex round or accepted by Adam, none re-disputed and awaiting Adam; zero findings on the final head's round, P2 included, unless a per-PR stopping rule relaxes it); Railway deploy green (or Pages build green for astro); gate and kill switch documented when §6 calls for a gate; remote tip verified after last push. If any step was skipped or impossible, say so explicitly — never imply it happened.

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
