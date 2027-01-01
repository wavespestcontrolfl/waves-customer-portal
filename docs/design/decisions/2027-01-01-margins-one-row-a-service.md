# 2027-01-01: Margins has one row for every service

**Decided:** Pricing > Margins is one list with a row for every service by its plain name (owner: "just be real granular with it and have every service. WDO, pre-treat, everything"). The rows stand under the heading of their group: Lawn, Mosquito, Pest, Rodent, Termite, Tree and shrub, A to Z, and "Other" last. There is no "Specialty". Only the plans of one service share a row: Pest has quarterly, bi-monthly, monthly and semiannual ("should just be pest"), Lawn has 9 and 12 a year. "Bi-monthly" replaces "Every other month".

- The rows come from the live service list and the names visits were booked under (`server/services/margin-rows.js`). A new service has its own row by itself, and a target as soon as `planned-margins.js` has one.
- Two names of one job share a row only where that file says so: a rename, a setup, a follow-up visit or an extra trap check. Every join is typed there.
- Every finished visit is counted on one row, or in the free visits.
- Order in a group: recurring work, then the one-time job, then A to Z. The chart ranks services by dollars below target: what the target would have kept on the visits done, less what they kept. A heading has a total only when every visit in the group has a target.
- "No target" is never a guess. Target, Actual, the shortfall and the visit count are always of the same visits: those with a target. The visits of a plan with no target are on that plan's own line, and a lawn visit with no lawn size or plan on file is counted in its opened plan ("6 more without a lawn size or plan"). A row with no target shows Actual for all its visits. When a plan lacks the target it should have, the row has none and says why.
- Actual shows however few the visits are. Under 30 the opened row says "Visits, low volume", and the service leads no chart. There is no percent when nothing was billed, or when no visit has its products or its time: the row says which.
- Services nobody had in the time shown are in the last row, "No visits". A retired service (`retired-sale-catalog.js`) is not in it, and has a row only while it has visits.
- An opened service starts with where its shortfall comes from, in dollars over the visits shown. What went better than the target is green and named as saved, so the parts add up. Payment fees, callbacks and other bills are parts of their own.
- The screen opens on 3 months.

**Changes:** the list in [2026-12-30](2026-12-30-margins-should-beside-made.md). On the screen Should is Target and Made is Actual.
