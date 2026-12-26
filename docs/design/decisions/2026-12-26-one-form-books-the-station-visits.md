# 2026-12-26 — New Appointment books the station visits, and says less

**Decision:** A termite or rodent bait station service added to a pest visit on New Appointment is saved as its own appointment on the same day, at the same time, with the same technician. The Services section lost its repeated labels and empty-state sentences: each service is a title with its × in the corner, two fields to a line, and the next visits once. "+ Add service" is "+ Service" and "+ Add on-site contact (this visit only)" is "+ Contact".

**Context:** The pest sheet finishes a stop's bait station visits (`GATE_FINISH_PEST_AND_TERMITE`, `GATE_FINISH_PEST_AND_BAIT`), but only when they are visits of their own, and this form saved every service as one. The owner asked for the screen to follow the current admin rules.

**Reasoning:** Each kind splits only while its gate is on, so the office never books two visits that need two sheets. Auto looks for a technician free at that time, which the pest visit has just taken, so the station visits take the pest visit's technician. A booking from an estimate stays one appointment: its price, deposit and annual prepay are for the whole quote.

**Revisit if:** estimates should split the same way.
