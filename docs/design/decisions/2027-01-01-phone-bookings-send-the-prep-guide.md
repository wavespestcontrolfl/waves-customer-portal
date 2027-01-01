# 2027-01-01 — A roach, flea or bed bug visit booked on a call sends the prep guide

**Decision:** A first cockroach, flea or bed bug visit booked from a phone call sends the same prep guide as one booked on the Schedule or from a quote, automatically, same-day visits included. This covers a visit the call booked by itself, one the office confirmed after the call, and one linked to its customer after the call.

**Context:** The Schedule and quote routes ran the prep step when they saved a visit. The phone routes never did. Owner, 2027-01-01, on building it: "Yes, bro. Yes."

**Reasoning:** One prep step, `appointment-tagger.js`, with its own once-only rules. It follows the holds the call's confirmation already follows: nothing while the visit waits on the office or an address, nothing for a caller who asked for no contact, and no text to a number the caller did not agree to. An email heard on the call and still waiting for its spelling check is not written to, so the steps go by text.

**Left alone:** a technician's confirm at the door sends none, and no prep goes once the technician is on the way.

**Kill switch:** `GATE_TREATMENT_AUTOMATION_ENROLL`, as for every other booking.

**Revisit if:** customers booked on a call say they got the steps twice, or too late to use them.
