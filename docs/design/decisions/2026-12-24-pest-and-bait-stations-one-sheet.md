# 2026-12-24 — One Complete service sheet finishes the pest visit and the bait station visit

**Decision:** When a stop has an open pest visit and an open rodent bait station visit for the same technician, the pest sheet finishes both. It shows both visits, the bait stations and their findings, and the bait used. The button reads "Send and finish both".

**Context:** The owner approved a mockup of this sheet. Opening two sheets for one stop meant saying the same things twice.

**Rules:**
- "Leave open" takes the bait station visit off the sheet, and it is finished on its own as before.
- The bait station visit has its own outcome: completed, inspection only or customer declined.
- The pest visit is sent first. If the bait station visit then fails, the sheet says so and offers Retry, and the visit stays open on the schedule until it is saved.
- One-tap finishing and undoing a send are off while the sheet is finishing both.
- The report heading names both services and says they "are complete".

**Undo:** `GATE_FINISH_PEST_AND_BAIT` off, the same gate as the one report (2026-12-24-pest-and-bait-stations-one-report.md).
