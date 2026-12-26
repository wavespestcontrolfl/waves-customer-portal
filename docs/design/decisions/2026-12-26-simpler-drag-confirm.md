# 2026-12-26 — Drag to move: the same lock switch and text buttons

**Decision:** The window that confirms a dragged visit (day, week and month) uses the shared dialog, the "Lock from auto-dispatch" switch and the "Text customer" / "Don't text" buttons of Reschedule. The confirmation sentence, the notification menu and its caption are gone; the old and new times show as two lines. A drop that only changes the technician shows neither control, because it texts nobody.

**Context:** The owner asked for the drag window to match on 2026-12-26, after New Appointment, Edit and Reschedule.

**Reasoning:** A drag used to send no lock choice, so it silently cleared "customer asked for this time". The switch now opens on the stored value. The month feed does not carry that value, so the window reads it first and saves nothing until it is known. GATE_SAVE_TIME_PROMISE_GUARD applies here as it does on Reschedule.

**Revisit if:** staff need a drag to save without a text choice.
