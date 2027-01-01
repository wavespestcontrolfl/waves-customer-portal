# 2027-01-01: Alerts are checked each day

**Decision:** A daily portal job, `alerts-daily-audit`, reads the admin alerts at 8:11 AM Eastern and reports the ones that are wrong: false, stuck, doubled, without a name, unclear, too loud, too quiet or missing. It changes nothing.

**Context:** Owner, 2027-01-01: "We might need to set up a scheduled audit on the app notifications at a certain time every day to make sure there's not more fixes we have to do. It seems like we're always fixing things here". The 5:30 AM email already counts alerts, and the alert agent already closes finished ones. Neither says that an alert is wrong, so each round of fixes began with a check by hand.

**How:** It runs like the other [repeating jobs](../../claude-jobs.md), after both of those. Its page is [Alerts: daily check](../../claude-jobs/alerts-daily-audit.md). It keeps a note of the faults by kind, so the same one is asked about once and a falling count can be seen.

**Revisit if:** two weeks pass with no new kind of fault. Once a week is then enough.
