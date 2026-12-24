# 2026-12-24 — Swipe between days on the phone Schedule

**Decision:** On the phone's Day view, a sideways swipe on the visits opens the next day (left) or the day before (right). The next day's list follows the finger, and a short swipe slides back. The day picker stays where it is and still takes taps. Office and technicians get the same (owner 2026-12-24, "Yes." to the pictures).

**Context:** Changing days meant reaching for the day picker, then waiting for the day to load.

**Reasoning:** No new button, icon or bar: the day picker already shows which day is open. The days on both sides load once the open day is fresh, not on a slow or data-saving connection, and open under the instant-tab rule: the last copy, locked until the server answers (`2026-12-24-instant-tabs.md`). A day that is not here yet shows the loading card. Rows that already slide sideways (a stop's buttons, the day picker), fields, and the screen's edges, where an iPhone swipes back, keep their own touch. The current visit's card is only on today, so the page holds the list where the finger left it. From deep in a long day, the next one opens at its start with the day picker in view.

**Revisit if:** people change days by accident while scrolling, or the two extra day requests show up in server load.
