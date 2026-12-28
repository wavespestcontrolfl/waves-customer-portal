# 2026-12-26 — A new home German roach quote is one price, two visits

**Decision:** Every new home German roach cleanout is $350 for two visits. The $450 (3 visits) and $550 (4 visits) levels and the "Infestation Severity" question are gone. This reverses the 2026-05-29 severity levels in `DECISIONS.md`.

**Context:** The owner reviewed the margin check of every service and said "Yes, change them both". A cockroach job had already been two treatments since 2026-09-03; the German cleanout was the one that still sold three and four.

**Reasoning:** One price needs no judgment call over the phone, so a quote is never parked waiting for someone to say how bad it is. What the caller said about the infestation still reaches the technician as evidence in the notes. A saved quote keeps the price and visits it was sold with, read from its own stored row (`estimate-german-roach-replay.js`), because every view and accept re-prices it under today's code. Restaurants keep their own program. Visit 2 is booked automatically at $0 when the job was sold as two visits, and only then.

**Revisit if:** homes regularly need a third visit, or the owner sets a different home price.
