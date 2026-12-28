# Staff, checked with full data (2026-12-28)

Follows `2026-12-27-staff-payroll-pages.md`. Every Staff tab was looked at with sample data at 390px, not only failed loads.

- Rewards: sentences that explained the rings, the pace bar, the ladder and the levels are gone. Warnings about money stay.
- Audit sits in `UiSurface`. Without it a phone showed each product's amount and targets with no labels.
- Timesheets, By day: a phone leaves out days with no time. Someone with no time that week reads "No time", not "Pending".
- Entries: a phone leaves out an empty Notes row.
- Territories: the columns say which weeks they cover, a failed load has Retry, and one area has no separate total.
- `OnboardingCard.jsx` keeps its link and its read. The card itself was no longer shown anywhere and was removed.
