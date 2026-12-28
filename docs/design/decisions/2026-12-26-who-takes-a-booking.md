# 2026-12-26 — Bookings name a technician and warn about a long drive

**Decision:** The Intelligence Bar and the lead's Add appointment form pick a technician when nobody is named, and both show who it is and what the visit adds to their driving before anyone confirms. More than 30 added minutes is a red warning with up to two closer times. A call-booked visit over 30 minutes files a review card. On the phone schedule, a visit nobody has yet shows under Mine, labeled "Unassigned".

**Context:** A visit booked through the bar saved with no technician, and the phone's Mine list hid it. Being free is also not enough: a Venice stop on a Lakewood Ranch and Bradenton day fits the clock and wastes an hour and a half.

**Reasoning:** One module answers for every path (`server/services/scheduling/booking-drive-check.js`): the existing office pick, then the added drive at the exact booked time. Find-time alone cannot measure it, because it only reports times that fit the day. It warns and never blocks or moves the time (staff saves never block, owner 2026-08-25), and a time agreed on the phone is kept. It uses saved map points and the drive model, so it costs nothing; an address with no map point shows no number, never a zero.

**Revisit if:** the 30 minutes flags too many ordinary visits, or too few.
