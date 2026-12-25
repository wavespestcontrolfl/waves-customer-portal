# 2026-12-25 — Schedule looks the same with no signal

**Decision:** With no signal, Schedule shows the stops saved on the phone in the visit cards it always uses, under one line: "No signal", and when they were saved. The days stay on screen when the day tapped was not saved. The page comes back by itself once Waves answers.

**Context:** A phone with no signal now opens on Schedule (2026-12-25-the-field-icon-opens-schedule.md). It showed an older kind of row there, a paragraph about "Offline mode", "Failed to fetch" under the clock, and an error in place of the reminders. Tapping another day replaced the whole page with "Failed to load schedule: Failed to fetch", days included, so today's saved stops were gone as well.

**Reasoning:**
- A technician in a dead spot needs the next address, not a second layout to learn. The owner asked for the same look on every page, and for less to look at.
- One line says it once. The reminders and the day's numbers stay away until there is signal, because the copy does not have them. So do a clock and a cart that were not read; one that was read stays as it was. "No connection" takes the line's place when the phone has signal and nothing answers.
- Buttons stay in the visit's row. One that needs signal says so when it is tapped (En route, Call, Send), and a text keeps its words. Move, Block, open hours and the technician change are off on the saved copy, and More has no Photos, Zone, Flag or Estimate: nothing can be saved, and the copy does not know the day's blocks.
- The copy can be older than a visit. A link to a visit that is not in it says "Could not load this visit" over the stops. Before, it replaced them.
- What was done on the copy stays until the day itself loads. A read that fails again does not put the older copy back.
- A day that did not load has Retry under the same date controls, on a phone and on the computer. The computer has the same line over the saved day, without Block Time, Rain-Out or the totals. Its week, list and month still need the server.
- The saved time names the weekday when it was another day: tomorrow's stops can have been saved last night.
- A tab that cannot open keeps the tabs above it, so the others stay a tap away.

**Not covered:** Truck, SOPs, Reports, Board, Gates and Follow-ups still need signal to open. Their files are not kept on the phone.

**Revisit if:** technicians need Truck or SOPs where there is no signal.
