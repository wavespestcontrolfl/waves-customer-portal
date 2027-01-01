# 2027-01-01: Made counts the truck's own time at each stop

**Decision:** On Pricing > Margins, the time of a real visit is the truck's GPS minutes at the stop. A time the office corrected wins over it. A visit with no usable GPS stop keeps the time it was costed at, and the opened service says how many of its visits are estimated. A new daily number check holds the money each visit counts against its own bill.

**Context:** The owner, 2027-01-01: "We need to make sure that every number is right and being rendered correctly for margins, or why even do margins?" Then: "Yes, fix the numbers first." Made used the owner's standard minutes for nearly every visit, so it compared the goal with itself. Time at the stop is on GPS for most visits (`visit_gps_legs`).

**Reasoning:**
- The stored costs of a visit keep the standard minutes (owner ruling 2026-10-31), so the dashboard does not move. Only the figures read from `real-margins.js` use the GPS: Margins, its findings, Price check, the check of a quote's margin and margins by customer.
- A stop under 5 minutes is a drive past the house. One over 2 hours, and over twice the job's costed and booked length, is a parked truck. Both keep the costed time and count as estimated. They are never cut down to the limit.
- Two visits at one stop share its minutes, as the trip link stores them. Services done as one visit each carry the whole stop there, so Margins splits it by the minutes they were costed at, after any the office corrected.
- The daily check reads a bill as job costing does, without the setup fee, or the visit's share of a paid year. A finished visit with no bill stays on the Recovery list.
- Fable advised on the limits and on leaving the stored costs alone.

**Revisit if:** two people work one stop. The GPS times the truck, not each person.
