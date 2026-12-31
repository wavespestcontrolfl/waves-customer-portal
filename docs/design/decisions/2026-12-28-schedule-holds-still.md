# 2026-12-28 — Schedule holds still

**Decision:** On Schedule, what is on screen stays where it is while newer rows load. The date controls are drawn from the first moment. The day waits for the strips above it (reminders, "Needs someone", recurring plans), half a second at most, and appears together with them. A refresh keeps the rows and the readiness lines instead of taking them away and putting them back. On the computer, the grid stays during a refresh, locked, instead of dropping to the loading card.

**Context:** The owner said Schedule "kind of jumps up or renders up and down and then settles". Measured on a 390 px phone with made-up data, the first stop went from 978 px to 734 and back on every day tap, and every stop moved again when its readiness line came back.

**Reasoning:** The strips were read only after the day had been drawn, so they pushed it down each time. The loading screen also had different controls from the day itself. Reading them side by side costs no extra requests. A row that is not yet confirmed by the server stays locked (`HoldUntilFresh`), as on the other phone tabs. Mine/Everyone moved from above the search box to below the days, so that the controls that never change come first.

The phone's memory of last lists went from 20 to 60, because each day now keeps its strips as well. It is still in memory only, for one login, for an hour.

**Revisit if:** the half-second wait is felt on a slow connection, or the strips regularly answer later than that.

## Other sections

A part of a page that is read after the page opens keeps the room it took last time on that device (`components/KeptRoom.jsx`),
so what is under it does not move when it is drawn. Section charts, the technician's time clock and Settings > costs use it.
The first visit on a new device has no size to keep, so a card can still grow once there. Price match shows its lower half
once this week is above it, and Referrals shows its tabs while it loads.
