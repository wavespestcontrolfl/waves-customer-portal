# 2026-12-24 — Work rings by name and clears itself

**Decision:** Late invoices, overdue visits, unsent and expiring estimates, callers with no estimate, low stock and customers who may cancel each ring one notification per record. Each one is marked done when its record is settled.

**Context:** This work sat as counts on the Alerts page and the Dashboard, which overlapped and named nobody. The owner retired the Alerts page: "Everything's going to admin notifications", and "They have to have a way to trigger that they're done." This reverses the 2026-09-30 rule that a standing condition is only ever a count, for these kinds.

**Reasoning:** A named record can be acted on from the notification. Reading the record itself, instead of trusting a tap, is what makes the notification go away when an estimate is accepted or a bill is paid. Work that was already waiting is counted in one notification, so the first day does not ring for the whole backlog.

**Revisit if:** one kind rings so often that it gets switched off.
