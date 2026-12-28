# 2026-12-28 — Screens reload by themselves instead of a Refresh button

**Decision:** The Refresh buttons on the cash forecast, email suppressions and Compliance Scoring are gone. Each screen reads again when you come back to it, with the shared `useVisiblePageRefresh`. On the map pin review the button only ever appeared beside an error, so it now says Retry. A Dashboard tab whose charts cannot be read shows its one red line with Retry and no empty cards.

**Context:** The owner approved the cleanup after a check of every admin screen (2026-12-28). It follows the Messages decision of 2026-12-24.

**Reasoning:** A Refresh button asks staff to do what the page can do. The forecast and Scoring have no timer, because the forecast reads the bank feed and Stripe each time.

**Revisit if:** staff leave one of these open all day and find it out of date. Add a timer before bringing back a button.
