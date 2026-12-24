# 2026-12-24 — Work done is recorded on the Complete service sheet

**Decision:** The visit's details card on the short sheet has a "Work done" row, filled from the technician's note and changed by hand. Work that applies no product can finish there. Six more services open the sheet: mosquito misting service and install, dethatching, plugging, top dressing and the lawn soil test. Bed bug, tick, bee and wasp and mud dauber visits gain the same row, so heat, steam and nest removal no longer need the Full form.

**Context:** The owner asked for every service still on the Full form to move off it. These had no product to add, and the sheet could not say what was done. The choices for top dressing, soil tests and misting follow the field checklists already in use.

**Limits:** Inspection-only and deferred visits still use the Full form, because they end the visit a different way. A misting refill is still entered in the misting records, not here. Termite pre-treatments and WDO inspections keep their own forms (owner, same day).

**Also fixed:** The server refused the Full form's own dethatching and plugging findings. A lawn-line visit may now send the findings its service offers.

**Undo:** `GATE_LANE_VOICE_FILL` off sends every one of these visits back to the Full form; a revert sends back only the six and removes the row.
