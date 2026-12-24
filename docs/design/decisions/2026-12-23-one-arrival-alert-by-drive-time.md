# 2026-12-23 — One arrival alert, timed by the drive, none en route

**Decision:** A technician gets one "Arrival window passed" alert per visit, sent when the 2-hour window's end less the drive there is reached (a 14-minute drive: 1:46 into the window). A technician marked en route gets none, and marking en route clears an open one.

**Context:** There were two: "ending soon" at 1:45 and "passed" at 2:30. The second also reached a technician who was already driving there (owner 2026-12-23).

**Reasoning:**
- The alert has to come while leaving still makes the window, so a far stop alerts earlier than a near one.
- The drive is the schedule's own estimate from the truck's last position. It is free, and a parked truck's last position still counts for a day. With no position or no pin, the alert comes at 1:45 as before.
- The check runs every 5 minutes, so it alerts on the last run before the leave-by time, up to 4 minutes early and never late.
- Once sent, it stands until the technician sets off, arrives or closes it. A drive time that changes as the truck moves does not send it again.
- The office's late alert at 2:30 is unchanged, en route or not, so a missed arrival is still seen.

**Revisit if:** the straight-line estimate is often far from the real drive, or technicians say the title reads wrong before the window has ended.
