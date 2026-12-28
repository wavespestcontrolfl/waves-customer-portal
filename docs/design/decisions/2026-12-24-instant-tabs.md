# 2026-12-24 — Phone tabs open on the last list

**Decision:** On a phone, Schedule, Messages, Quotes and Customers open on the last list that came from the server, at once. The list is readable but locked, and the screen says "Updating…", until fresh rows arrive (owner 2026-12-24, "Yes." to the pictures).

**Context:** Each tab used to show a loading card, or a preview of up to six names, while it asked the server again. Moving between tabs all day meant waiting every time.

**Reasoning:** The rows people want are usually the ones they just saw. An old row must never move a visit, text a customer or open a record, so `HoldUntilFresh` blocks every tap in the list, links included, until the server answers. If it does not answer, the screen shows its error and the old rows never unlock. The rows (names, addresses, text messages) are held in memory only, never on the device: for one login and role, for up to an hour, 20 lists at most (60 since [2026-12-28](2026-12-28-schedule-holds-still.md)), and gone at sign-out. The other tabs' first lists load in the background once the phone is idle, and not on a slow or data-saving connection. Estimates is not loaded ahead because it makes five large requests. This replaces the name-only previews.

**Revisit if:** people act on a held row out of habit and find the lock annoying, or the background loading shows up in server load.
