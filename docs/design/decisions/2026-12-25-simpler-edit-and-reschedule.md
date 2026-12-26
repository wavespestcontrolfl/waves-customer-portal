# 2026-12-25 — Edit and Reschedule: one lock switch, two text buttons

**Decision:** Edit appointment, the phone edit sheet and Reschedule use the same "Lock from auto-dispatch" switch as New Appointment. A move adds two buttons: "Text customer" and "Don't text". The three long choices, the text previews, the phone-script lines and the second auto-dispatch checkbox are gone.

**Context:** The owner simplified New Appointment on 2026-12-24 ("Less is more here") and asked for the same here. Edit had two controls for one fact: a staff lock and "customer asked for this time".

**Reasoning:** One switch reads On when either fact holds and Off clears both, so pressing it always does what it says. On a move, On is recorded as the agreed time, so the text names it; Off leaves the existing day-only rule to decide. The text choice still starts empty while GATE_SAVE_TIME_PROMISE_GUARD is on, so nobody moves a visit and forgets to tell the customer. The drag-and-drop confirm window is unchanged.

**Revisit if:** staff need to lock a day without the move text naming the time.
