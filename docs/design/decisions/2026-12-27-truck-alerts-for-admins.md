# 2026-12-27 — The admins hear when a truck has not started, or is used for something else

**The morning list is replaced** by [2026-12-27-truck-stops-same-day.md](2026-12-27-truck-stops-same-day.md). The rest stands.

**Decision:** Three admin notifications about a technician's truck (`server/services/truck-watch.js`), all "Route and clock changes" in the
notification settings. Owner: "Yes" to the plan, "Just alert the admin notifications", and "Personal use is not allowed."

- **"Mike's truck hasn't moved"**: once a day, when it is time to leave for the first stop and the truck has made no trip. It clears
  itself when the truck moves. With no word from the tracker it says "no signal from Mike's truck" instead.
- **"Mike drove the truck on a day off"** or **"outside work hours"**: when the drive ends, once per outing, with the times and the town.
- **"Mike made 2 stops not on the route"**: one list the next morning, stops of 15 minutes or more.

**Context:** For a technician, "Leave now" goes only to the technician, and the office's late alert comes 2½ hours after the promised start.

**Reasoning:**
- The first stop is timed to its start, not to the end of its 2-hour window: this is the warning that leaves time to move the route.
- The drive in (90 minutes before the day) and the drive home (60 minutes after it, or any drive that ends at home) are not personal use.
- A day off with a visit on it was worked. Hours nobody has set, a home not yet known, and a tracker changed that day ring nothing.
- Stops are a morning list, not live: lunch is a stop too, and only a person can tell.
- No email or text, no model call, nothing to the technician or a customer. It changes no visit and no pay.

**Revisit if:** the morning list is mostly lunches, or a technician's truck is allowed for personal use.
