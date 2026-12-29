# 2026-12-29: Every Complete service sheet keeps what was entered

**Decision:** The pest, tree and shrub, lawn re-service, mosquito, termite, rodent trapping and assessment sheets keep what the technician enters, as the lawn sheet does. A phone call, a reload or another screen no longer starts the visit over.

- One line at the top of the sheet says "Draft saved on this device", or "Draft restored" when the sheet opens on one. It is the lawn sheet's line.
- The draft goes when the visit is completed, when the technician taps "Discard & close", and after 48 hours.
- It belongs to one staff member and one visit. Another technician on the same phone, or the same appointment moved to another customer, address, day or service, opens a blank sheet.
- Only the technician's changes are kept. Labels, stock and the day's plan are read fresh, and the changes go on top.
- A written report comes back with its edits. If anything it was written from has changed, the sheet asks for it again, as it does today.
- Bait station checks come back only while the property's stations are the same ones.
- A nest count comes back only when the visit already has it. Opening a sheet never sets a price.

**Context:** The owner, 2026-12-28, asked whether a Complete service screen keeps its work through a phone call or a stray tap, "if we reopen up the complete service", for all sections. Only lawn and the full form did. He said yes to the lawn-style save and restore for the others.

**What does not come back:** the AI photo read on tree and shrub (the photos do; tap Analyze again), and an open trace or a recording cut off by the call.

**Mechanism:** `client/src/hooks/useSheetDraft.js`. A sheet passes `draft` to `FastCompleteFrame` and keeps a new answer with `useDraftState(name, initial)` in place of `useState`. The lawn sheet keeps its own (`useLawnFastDraft.js`).

**Revisit if:** technicians start a visit on one phone and finish it on another. The draft stays on the phone it was typed on.
