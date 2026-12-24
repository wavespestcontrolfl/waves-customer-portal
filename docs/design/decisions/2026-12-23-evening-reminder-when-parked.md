# 2026-12-23 — The evening "visits still open" reminder waits until the technician is parked

**Decision:** One reminder per technician per evening, from 6 PM, sent once the truck is parked, no service is under way and no stop is left to run. Parked means 2 minutes at the technician's own home or the shop, or 10 minutes anywhere else.

**Context:** Owner, 2026-12-23: it "should only send out at appropriate times", not while the technician is still driving. It went out at 6:05 PM and again at 7 PM, whatever the truck was doing.

**Reasoning:**
- Home is the place most of the truck's days begin, which the GPS checks already work out, so nobody types in an address.
- The engine state comes from the tracker's trip events. The saved technician status can stay on "en route" or "on site" after the truck parks.
- A stop not begun, or on the way, counts as still to run until its 2-hour arrival window ends.
- Parked within 400 m of a stop still marked On site is working there. "Finish Dana P.?" asks when the truck leaves, and the evening reminder stays quiet for 30 minutes after it.
- With no tracker, or nothing readable from it, the reminder goes out from 7 PM, as before.
- From 9:30 PM a technician who is still not free gets the card with nothing on the phone.
- A refused send is not tried again that day: the job runs every 2 minutes.

**Revisit if:** reminders come late because technicians park near an open stop, or a truck is not kept at home.
