# 2026-12-26: Customers can pick Saturday or Sunday as their best day

Owner: "Yes", to "Should customers be able to pick Saturday or Sunday as a best day?"

- My Property, the cancel flow's day choice and the staff customer page's Preferred Day list all seven days. The database CHECK takes the two new values.
- The customer's pick wins over a plan that skips weekends, for the day they picked only. A Saturday pick never opens Sunday. The staff "skip weekends" setting is not changed.
- A Sunday pick is searched on Sundays whether or not `GATE_AUTO_DISPATCH_DAY_RULES` is on. The nightly limit on moves to a Sunday still applies.
- A Monday to Friday pick still means no weekend visits.
