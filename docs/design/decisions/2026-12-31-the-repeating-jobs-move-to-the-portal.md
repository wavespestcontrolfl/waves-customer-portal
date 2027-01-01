# December 31, 2026: The repeating jobs move to the portal's list

**Decision:** The other eleven repeating Claude jobs join the weekly flaky test job on the portal's list, at the same Eastern times. A job with no weekday runs every day. The list is `JOBS` in `server/services/claude-jobs.js`, and each job has its page in `docs/claude-jobs/`.

**Context:** The jobs lived as scheduled tasks on one Claude account, which was at 99% of its week, so none would run until it reset. The owner: "I thought we were running these scheduled runs or checks, etc. on the portal because we might run into usage issues on a session and it won't run. We need to make sure these run within the portal or within terminal or within accounts that have usage or as a backup API."

**Reasoning:** This comes before the first job has worked on both accounts, which [the first decision](2026-12-30-the-portal-starts-repeating-claude-jobs.md) asked for, because the old way had stopped. The late checks move here too, as [their decision](2026-12-30-late-checks-are-done-each-morning.md) foresaw. The two watches on single pull requests and the alert for a red main stay where they are: they follow an event, not a clock.

**Limits:** Nothing starts until the owner has made the start key. Each old scheduled task stays on until its job has had one good run from the portal, so a job can run twice that once. There is no backup through a paid API: the owner has not seen a price.

**Revisit if:** both accounts run out in the same week.
