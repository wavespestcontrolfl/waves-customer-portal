# Keeping the docs true

Three scheduled jobs keep the .md files matching the code. A script finds what to look at, so the agent reads little. Each job follows its section here.

## Rules for every job

1. Work in a fresh worktree of `origin/main`. Follow `CLAUDE.md`, `AGENTS.md` and the `waves-ship` skill.
2. **Facts may be corrected**: a moved file, a retired feature, a changed route, a wrong number that the code settles.
3. **Adam's rules, rulings and decisions may not be changed, softened or dropped.** Moving one keeps its words and its date. One edit inside such a passage is allowed (Adam said yes 2026-12-28): the name of a file that was moved or renamed, replaced by the name it has now, proven from the merge that moved it. Every other word stays, gate names, routes, numbers and dates too. A file that was deleted with no successor is listed for Adam, not edited. When a ruling and the code disagree, change neither. First look for a later ruling or a policy doc that settles it (the merge that changed the code often cites one); list it for Adam in the PR only when none does. If what a ruling describes is gone, leave its text and add a separate paragraph after it that starts `Retired <date>` and names the merge, nothing more. The check reads that as settled.
4. Prove each correction from live code: open the file, and name `file:line` or the merge in the PR. If you cannot prove it, leave the text alone and list it as not settled.
5. A gate's real state is only in production. Write what the code does, never "on" or "off" from a doc.
6. Change docs only (`.md` files and `scripts/doc-references-baseline.json`). No code, prices, customer messages, live records, gates or Railway changes. No secrets or customer details.
7. If an open PR already changes the same lines, leave them and note the PR.
8. Say a thing is retired, with its date and merge, where a reader could still act on it. Otherwise shorten: remove the dead sentence. Never add a second copy of a fact; point to the one place that holds it.
9. Name the branch `docs/upkeep-<date>` and run `node scripts/doc-audit.js check` before each push. It fails when the branch changed a file that is not a doc, or a passage that cites a ruling and is no longer there word for word. Put that text back; never word around the check. CI runs it too on these branches.
10. One draft PR for each run. If the last run's PR is still open, add to it instead of opening another. It needs Codex and the full tests, like any PR. Once Codex passes the final commit, mark the PR ready (`gh pr ready <number>`) and only then add or remove `run-ci`: the shared test runs skip drafts. Then merge it yourself, without Adam's yes (Adam, 2026-12-30: "Yes to all"), when all of this holds:
    - The branch is `docs/upkeep-<date>`, and `node scripts/doc-audit.js check` passes on the final commit.
    - `ready to merge` is green on that commit and no Codex note is open.
    - It is not 3:50 to 4:45 AM, or 6:40 to 7:15 AM on a Monday, Eastern time.

    Squash-merge exactly that commit (`gh pr merge <number> --squash --match-head-commit <sha>`). If anything is missing, or GitHub refuses, leave the PR open and say why. Never use `owner-exception` or `--admin`. A question for Adam goes in the final message and does not hold the merge, because the line it is about was left alone. This covers these jobs' PRs only.
11. Nothing to fix is a good result. Say so in one line and open no PR.

## Daily: did yesterday's merges make a doc untrue?

Run `node scripts/doc-audit.js daily` (add the hours, such as `daily 50`, when a day was missed). It prints three lists:

1. **Something named is gone.** Correct each line, or say there that it is retired. The newest removals come first; take up to 15 a day.
2. **Names these merges removed.** Correct all of them.
3. **Merges that may have changed a rule.** Read the titles. Open only a merge that retires, replaces or changes how something works, and check the docs listed after it. Skip plain repairs.

Then:

- Read `docs/whats-true-now.md`. Correct any line these merges changed, and add a line only for a retirement or a ruling an agent would get wrong without it. Keep it under 12 KB.
- Run `node scripts/doc-references.js --trim`, then `npm run check:domain-rules`.

Work alone, without helper agents. The PR body lists each correction with its proof.

## Weekly: one area, every claim

Run `node scripts/doc-audit.js area`. It names this week's area and lists its docs. The calendar picks the area, and all eleven come round in eleven weeks.

- Read those docs and check each claim about how the system works against live code.
- In `docs/gates-and-env.md` and `docs/public-route-contracts.md`, search for this area's words. Do not read them whole.
- A finished plan, or an audit nobody uses now, is a candidate for `docs/archive/`. List it. Move it only after checking every script, test, check and skill that reads it, and never when it cites a ruling: that one waits for Adam.
- Use at most three helper agents, then check each correction yourself.
- The PR body says which docs were checked, which were not, and what waits on Adam.

## Monday: the score

1. Run `node scripts/doc-audit.js score`.
2. Count the comments of the last 7 days on issue #11888 that start with `Outdated:`, and those that start with `Mistake:`, by kind. The kind ends at the bracket: `(chat 63% full)` after it is how full the chat was, and older lines have none.
3. Tell Adam in at most four short sentences: the three numbers with last week's, the most common kind of mistake, what caused any new outdated case, and whether he needs to do anything. The target for each is zero.
4. Say that the mistakes are "at least" that many: a chat logs its own, and chats without this repository log none. Never call a lower number an improvement by itself.

It changes nothing and opens no PR.

## When Adam corrects an agent

`scripts/agent-mistake-reminder.js` reminds the agent on each message Adam types. If he is correcting something, the agent fixes it, then adds one comment to issue #11888 with one line: `Mistake: <kind> (chat 63% full)`. The reminder gives the percentage when it is known ([why](chats-move-in-time.md#do-fuller-chats-make-more-mistakes)). The issue is public, so no quote, name, amount or link. The same reminder names the checks to make before a problem goes to Adam ([the rule](sweep-notes.md#findings-expire-after-14-days)).

The kinds: did not look first; did not know another chat's work; said done too early; hard to follow or asked again; misheard; other.

One case gets one comment, even when Adam corrects the same mistake twice. Comments made by the Monday run do not count. If what the agent brought was outdated, use the `Outdated:` line below instead.

## When an agent brings something outdated

Any session, any day: if Adam or a check shows that what you brought no longer applies, add one comment to issue #11888 (its text shows the shape) and correct the doc that misled you in the same job. No customer details.
