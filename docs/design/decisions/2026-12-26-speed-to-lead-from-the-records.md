# Speed to lead comes from the contact records, for everyone who asked

**Date:** 2026-12-26. **Changes:** the time to first contact card in [Quotes charts sit on their own Dashboard tab](2026-12-25-quotes-charts-on-their-own-tab.md).

**Decision:** How fast we answer is one figure, `server/services/speed-to-lead.js`, read by the Quotes dashboard, the lead overview, the main dashboard's saved figures and the Intelligence Bar. The owner asked on 2026-12-26 to restart the count and make sure it works.

- An answer is the first contact a person made and the lead could get: a call we picked up, a connected call out, a voicemail with a message, a typed text or email that was sent, or a sent estimate. Automatic texts, drips, status changes, notes, drafts and calls that hit a greeting are not answers. It is never read from `leads.response_time_minutes`.
- The share is of everyone who asked, so the people nobody answered are in it. Someone who asks twice is one person, from the first time.
- Two cards: real time, and time the office is open (8 AM to 8 PM, open days). A third keeps the usual wait over time, a fourth names who still waits.
- The count starts at `SPEED_TO_LEAD_FRESH_START`, medians too. Someone who asked in the week before it and has no answer stays on the waiting list.
- Someone who booked with no contact on record has a row of their own: they were served, but nothing shows we answered.

**Known gap:** a call from a personal phone is in no record, so the card says so.

**Left alone:** the per-source averages and `GET /admin/leads/analytics/response`, which no screen shows, still read the stamp.

**Revisit if:** calls from personal phones start being logged.
