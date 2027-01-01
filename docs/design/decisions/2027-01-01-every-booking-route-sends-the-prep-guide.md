# 2027-01-01 — A roach, flea or bed bug visit sends the prep guide wherever staff book it

**Decision:** A first cockroach, flea or bed bug visit sends the same prep guide, automatically, when it is booked from the Leads page, by the portal assistant, or already sits on a quote staff mark accepted. A second service the Schedule saves as its own visit sends it too.

**Context:** The Schedule, the customer's own accept and, since earlier the same day, phone bookings ran the prep step. These did not. Owner, 2027-01-01, asked whether those three should send it automatically too: "Yes."

**Reasoning:** One prep step, `appointment-tagger.js`, with its own once-only rules and the same words. The assistant's card says the guide goes out, because staff approve the booking from that card.

**Left alone:** on an accepted quote, a visit a call booked follows that call's own holds, and a slot still on hold gets none.

**Kill switch:** `GATE_TREATMENT_AUTOMATION_ENROLL`, as for every other booking.

**Revisit if:** customers say they got the steps twice.
