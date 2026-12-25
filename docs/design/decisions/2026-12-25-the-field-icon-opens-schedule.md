# 2026-12-25 — The field icon opens Schedule, not Today

**Decision:** A technician who opens Waves lands on Schedule from every door: the saved phone icon, an old `/tech` icon, a spoken alert, and an office page they may not open. With no signal it opens Schedule too, with the stops saved on the phone. This ends "With no signal the app still opens on Today" (2026-12-23-technicians-open-on-their-route.md).

**Context:** The owner moved a technician's landing page to Schedule on December 23, and alerts on December 24 (2026-12-24-alerts-open-schedule.md). The iPhone app follows that. An icon saved from Safari, the spoken alert and the setup sheet for new hires still opened the older Today page, with the "Up next" card the owner took off Schedule. That record and 2026-12-24-time-clock-on-schedule.md name opening with no signal as a step before Today can go.

**Reasoning:**
- The icons start at `/admin/`, which already decides where a login lands. There is no second rule to keep in step.
- Schedule saves the day's stops each time it opens on today or tomorrow. Today saves its own route only when Today itself is opened, so with no signal it said "Your route could not be loaded".
- An admin who drives a route gets Schedule with no signal as well. Before, the app only said to refresh.
- Schedule sends what waits on the phone once the signal is back: arrivals marked on Today, and an emergency alert.
- The evening text about visits still open leads to the alert cards on Schedule, as its banner already did. `/tech` now leaves an admin's login on the page it had open last.
- An iPhone keeps the address an icon was saved with. An icon saved from `/admin/today` before this change still opens Today until it is removed and saved again from `/admin`.

**Not covered:** Today still opens from its own address, for what 2026-12-24-show-more-is-the-whole-brief.md lists as only there.

**Revisit if:** the Today page is removed.
