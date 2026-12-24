# 2026-12-24 — The time clock is on Schedule

**Decision:** A technician's time clock is one line at the top of Schedule, above the score: the time on shift, one Start or End button, and My hours when tapped. No menu lists the Today page any more. This does what 2026-12-23-today-off-the-menu.md said to do once the clock moved.

**Context:** The owner approved the picture. The clock was the only daily thing left on Today, and technicians are paid from it.

**Reasoning:**
- The line and the card on Today share one set of rules and one punch (`TechTimeTrackingCard.jsx`), so they cannot disagree about pay.
- Truck GPS still starts and ends the shift where it did. Then the line has no button, and the clock by hand stays in My hours.
- End asks "End your day?" first, because the button now sits near the route.
- The line follows the stops Schedule already reads. It shows no button until they are known, and works without them if they cannot be read.

**Revisit if:** visit links, arrival alerts, alert settings and opening with no signal move to Schedule. The Today page can then go.
