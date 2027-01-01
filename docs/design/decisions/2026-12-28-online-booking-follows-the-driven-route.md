# 2026-12-28 — Online booking follows the driven route

**Decision:** The estimate page offers an hour when the technician's driven route keeps every told arrival window, even if a nearby customer already has that hour. It hides an hour that adds 20 or more drive minutes over the best hour of the same day. The booking move may use a told customer's 2-hour window (`GATE_BOOKING_ROUTE_OFFERS`, dark).

**Context:** A new customer was offered only the hours around the booked ones, so the technician drove to one town, away and back again. The best place was beside a stop already booked at that hour.

**Reasoning:** The owner said yes to two nearby customers in one hour for online booking. This overrides the 2026-12-24 rule for online booking only: the night jobs still never create such a pair. He defined the promise: a customer who was told an arrival window may move only later, by at most 2 hours from the first told start; a customer who knows only the day may move anywhere in it. We did not turn capacity mode back on. It went off on 2026-10-05 because it saved the planned 30 minutes as the visit's length (PR 7190); here planned minutes are used for the drive only and the visit stays a 60-minute row. The pair limits (2 stops, 4 miles, 60 minutes) are the night tools' own, so they do not undo the pair. Hours are compared inside one day only: an empty day looks costly today but fills up later.

**After the audit (2026-12-29):** An adviser (Fable) read the code. A route-proven hour now leaves 15 minutes for the new visit and for each stop it makes later. An added hour must share or touch a booked stop's hour. Until a new text goes out, every screen shows the window the customer was told, not the moved hour. A told stop may still slide later. The 15 minutes mean it mostly slides 1 hour: a 2-hour slide leaves no part of the told window.

**After the second audit (2027-01-01):** Two advisers (Fable and Astra) found that a stop moved for a booking was left out of the 15-minute rule, so a told stop could still slide 2 hours and arrive at the last minute. The rule now covers every stop a booking moves, so a told stop slides 1 hour at most. And a route check that could not run no longer deletes the time a customer is holding.

**Revisit if:** arrivals in shared hours run late, or a day's list gets too short for customers to find a time.
