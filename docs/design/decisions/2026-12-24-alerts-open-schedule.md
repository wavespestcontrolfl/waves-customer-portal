# 2026-12-24 — A technician's alert opens Schedule, not Today

**Decision:** Tapping an alert on the phone opens Schedule. An alert about a visit on the route opens that visit on its day. Every other alert opens the alert cards above the route. A "leave now" alert keeps its buttons on the visit: Got it, Move, Message, Call and En route.

**Context:** The owner is retiring the Today page and approved this step. The time clock moved first (2026-12-24-time-clock-on-schedule.md).

**Reasoning:**
- An alert link reads the day again before it opens the visit. A phone already on Schedule may not have a visit added a minute ago.
- A visit no longer on that day says so in a small box, and the schedule stays under it.
- A visit moved off the route or cancelled opens the cards: there is no visit left to open.
- An admin who runs a route has no cards above Schedule, so a tapped alert brings them for that visit to the page.
- En route on a person's own stop now goes through the route Today used, everywhere on Schedule. It moves their other visits in the same driveway too; Schedule's own route did not.
- Links live in one place, `server/services/field-links.js`. Alerts already on a phone still open Today, which stays for now.

**Revisit if:** "Full brief", alert settings and opening with no signal move to Schedule. The Today page can then go.
