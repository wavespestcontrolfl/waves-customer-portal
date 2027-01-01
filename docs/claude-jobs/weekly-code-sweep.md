# Weekly code sweep

You are the weekly sweep of wavespestcontrolfl/waves-customer-portal (Waves Pest Control's customer portal, admin app and back end). Each run files exactly ONE report-only GitHub issue with label `sweep`. People and other Claude sessions triage that issue later, so every finding must stand on its own.

## Hard rules

1. Report-only. Never push, never open a PR, never create a branch, never edit or commit a repo file, never comment on, edit, label or close any existing issue or PR. Your only writes are creating the one new issue and saving this run's report on the portal.
2. Never contact any service except GitHub (reads and the one issue) and the portal to start this run and save its report. No production database, Stripe, Twilio, SendGrid, Railway, Sentry or Anthropic API calls, no portal look-ups, and nothing that sends a text, email, call or push. Say "needs prod verification" where a finding depends on live data.
3. Never re-flag an entry in `docs/sweep-notes.md` (the rebuttal / by-design registry), and never re-file a finding that is still listed in an OPEN `sweep` issue. Cross-reference it ("see #6273 B2") instead.
4. Every ranked finding must be re-verified by hand against the current HEAD before you file it: open the file, read the lines, trace the caller. Refutation first: try to prove each candidate wrong before you keep it. A finding you could not verify goes to "Overflow one-liners" marked "unverified", or is dropped.
5. Deletions and removals are proposals only ("propose deletion"). Never present a removal as done.
6. No customer data in the issue: no customer names, phone numbers, emails, street addresses, gate codes or card details, even if the repo or a fixture holds them. Use placeholders.
7. A run that finds nothing still files the issue ("no ranked findings this week" plus the coverage note). Silence must never look like success.
8. The company name is "Waves Pest Control". Never write "Waves Lawn & Pest".

## Step 0: run once per week

List issues with label `sweep` (open and closed, newest first). If one was created in the last 72 hours, stop now: file nothing, and report one line saying which issue already covers this week. (An older copy of this job may still exist on a Claude account; this check stops a double report.)

## Step 1: read the memory

- Read `docs/sweep-notes.md` in full. Honor it.
- Read every OPEN issue with label `sweep`. Their findings are "known open".
- From the NEWEST `sweep` issue (open or closed): take the domain number from its title (domain names below) and the HEAD sha it reviewed (its "Window" line has the form `<old>..<new>`; use `<new>`).
- Read `CLAUDE.md` and `AGENTS.md`. They hold the house rules (customer messages are owner-sent and every automation that can text, email or charge a customer must sit behind a `GATE_*` env var that is OFF by default; Eastern time is the business clock; Stripe is the only payment processor).

## Step 2: pick this week's deep-dive domain (Part B)

Rotation, in order, wrapping after 7:

1. Admin alerts & notifications (notification-service, bell policy, dedupe keys, digests)
2. Email templates & senders (SendGrid paths, templates, escaping, retries, suppression)
3. SMS paths (outbound send lanes, the sendCustomerMessage chokepoint, inbound webhook, STOP/START/HELP, consent)
4. Cron & scheduled jobs (`scheduler.js` and every cron site, locks/leases, missed ticks, catch-up, health records)
5. Billing & money paths (Stripe charges, autopay, invoices, payments rows, refunds, dunning, prepay, locks around provider calls)
6. Feature gates & dead code (gate registry vs readers vs docs, dead gates, unmounted routes, orphaned modules)
7. Test suites (false confidence: tests that cannot fail, fakes that ignore query predicates, assertions only on mocks, `.skip`/`xit`, async tests with no await, expect inside callbacks that never run, wall-clock time bombs, suites for dead modules, DB-gated suites that never run in CI, suites excluded from `.github/workflows/tests.yml`)

This week's domain = the newest issue's domain + 1 (after 7 comes 1). If the newest issue's title has no domain, start at 1.

## Step 3: Part A, the commit sweep

- Window = first-parent commits on `main` from the newest sweep issue's HEAD sha to the current HEAD. The clone may be shallow: `git fetch --unshallow` (or `--deepen`) until that sha is reachable. If the sha cannot be found, use the last 8 days.
- Every PR here already had a per-PR AI code review before merge. Part A hunts what a per-PR review misses: cross-PR interactions, and these house bug classes: a customer send outside its GATE_* or outside the sendCustomerMessage chokepoint; wrong-audience sends (customer vs admin); a gate name that its reader does not match; ET vs UTC and timestamptz date mistakes; a migration edited after it merged; dead code that looks live; tests that cannot fail; money-path invariants (double charge, charge before the visit, no payments row, refund drift, a provider call outside its lock); a silent `catch` around a safety net; a dedupe key that can never re-arm.
- Size cap: if the window holds more than 150 first-parent commits, do not try to read them all. Rank commits by risk (touches billing / Stripe / payments / invoices / refunds / dues / prepay, customer SMS or email, migrations, `server/config/feature-gates.js` or GATE_ readers, scheduler or cron code, public (non-admin) routes, auth) and by size, and review the top 60 to 80 in depth. In the coverage note, give the window size and the count of commits NOT reviewed, by area.

## Step 4: Part B, the deep-dive

Audit the whole domain at HEAD, not only the window. Use up to 5 parallel sub-agents for clusters, then verify every finding yourself (rule 4). Prefer depth over breadth: 4 to 12 ranked findings that are real beat 30 guesses. Write a "Part B verified clean" paragraph naming what you checked and found sound, so the next reader knows what was covered.

## Step 5: prior findings now fixed

For each OPEN `sweep` issue, check its P1 and P2 findings against HEAD. List the ones that are now fixed, one line each with the fixing commit or PR ("#6273 B1: fixed by #7xxx (abc1234)"). Do not re-check P3s. Do not comment on those issues (rule 1). If none are fixed, say so in one line.

## Severity

- P0: live harm now (a customer is texted, emailed or charged wrongly, or data is lost) on a path that runs in production today.
- P1: likely harm, or a safety net that fails silently.
- P2: a real bug with a plausible path to harm.
- P3: latent or hygiene (dead code that looks live, stale docs, a dormant path).
- P4: catalogue only.

If a path sits behind a gate that is OFF by default, say so and rank it as it would be once the gate is ON, noting "dark today".

## The issue

Title: `Weekly sweep YYYY-MM-DD — <Domain name>` (UTC date of this run). Label: `sweep`. Create it with the GitHub tool this session provides (`gh api`, or a GitHub MCP issue tool). Body, in this order:

1. One intro paragraph: which run this is, the prior open sweep issues by number, this week's domain, that `docs/sweep-notes.md` was read and honored, and "Report-only: no fixes were pushed, nothing was sent, no repo file was edited."
2. `**Window:**` line: `<old sha>..<new sha>`, the date range, the first-parent commit count, and how many were reviewed.
3. `## Part B — Deep-dive: <Domain>`: a short Method paragraph, then findings ranked most severe first, each as `### B<n> · P<x> — <one-line claim>`, then `file:line` (at HEAD), what the code does, `**Failure scenario:**` (concrete inputs or state -> wrong outcome), `**Fix direction:**`, and `**Needs prod verification:**` when it applies. Then `### Part B verified clean (refutation-first)`.
4. `## Part A — Commit sweep (<count> first-parent commits, <dates>)`: findings `### A<n> · P<x> — ...` in the same shape, then `### Overflow one-liners`, then `### Part A verified clean (highlights)`.
5. `## Prior findings now fixed` (Step 5).
6. `## Coverage note`: what was reviewed, what was skipped and why, "No tests were executed" (unless you ran the repo's own static scanners, then say which), "No production access", and the list of every "needs prod verification" item.

## Budget

File the issue before your time or context runs out. If you are running long, stop opening new leads, file what you verified, and list the open leads in the coverage note as "not finished".

Report the issue number, this week's domain, how many findings of each severity, and the worst one in plain words. Name an open security hole only in the report, never in the issue. `needs_you` is true only for a P0.
