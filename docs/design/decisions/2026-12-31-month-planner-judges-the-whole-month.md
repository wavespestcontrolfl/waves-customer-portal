# The month planner judges the whole month

Owner, 2026-12-31: "I'm going to remove the all restrictions to give us the best possible route, most optimized route."

**Before.** The test-only planner took the single best move, then the next, and stopped when no one step helped. Each move had to save 6 minutes by itself, a day 15 or more days out held 9 visits, and a far-south Friday took only far-south visits.

**Now**

- It moves and trades visits across all 30 days at once, and keeps the best month it finds. The same schedule always gives the same plan.
- A day holds up to 12 visits. Two nearby customers may share an hour.
- Any visit may join a far-south Friday. A far-south visit already on its Friday stays on one.
- A moved visit counts as 5 minutes of drive, so a customer's day does not change for nearly nothing. On January 2027 that gave 60 moves instead of 85 for 27 minutes more drive over the month.
- Every changed day is planned hour by hour (`day-replan/planner.js`). A visit that does not fit is kept off that day and the month is planned again. The saving it reports compares those hours with the best hours for the days as they are now. A plan that saves less at real hours than its moves count for (5 minutes each) is not shown.
- Without set work hours, the van is home by 8 PM and the last job starts at 5 PM. Set work hours still hold.

**Added January 1, 2027.** A visit the night run moved in the last 30 days may move again, only not back to the day it left. The planner had kept those visits fixed, 49 of the next month's 123, while the 4:10 AM run never did. On a copy of January that held the saving to 310 minutes; it is 654 without it.

**Not changed.** It still only reports: the nightly email lists its picks and nothing moves. Every lock and promise it read before, it still reads. It never picks a Sunday.
