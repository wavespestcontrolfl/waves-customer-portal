# 2026-12-30 — What clears a promise Waves made

**Decision:** Each kind of promise has its own finish line. This finishes the [dates and endings decision](2026-12-30-every-promise-has-a-date-and-an-ending.md) of the same day.

| Promise | What clears it by itself |
| --- | --- |
| Come out or re-treat | The visit is done. Booking it only moves the due date to the end of that day. A cancelled visit gives the promise its own date back. |
| Technician follow-up | We reached them, or the visit made for it is done |
| Quote | That quote was sent. A drafted quote no longer expires while the promise is open |
| Money, damage or a complaint | Nothing. Due in one day, and only the owner clears it. The office can still move it and confirm it |

**Context:** The owner saw the table on 2026-12-30 and said "Just go ahead and do it."

**Reasoning:** A booking used to close the promise, so a visit that was missed or cancelled was nobody's work. Money, damage and complaints are read from the promise's own words, or from a call marked as a complaint, and only on "other" and technician follow-up promises: the rest have a finish line of their own. On live data that day it matched 2 of 55 open promises, and both were damage. The rules live in `promise-visit-done.js` and `promise-owner-only.js`.

**What stays as it was:** a promise a booking closed before this stays closed. A promise made by text or email still closes on the booking. A row a person confirmed or edited is never closed by the portal.

**Revisit if:** the owner's list fills with promises that are not about money, damage or a complaint, or misses one that is.
