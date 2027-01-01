# 2027-01-01: Margins has one row for every service

**Changed the same day:** the headings, order, names, words and which visits Actual counts are in [Recurring and One-time](2027-01-01-margins-recurring-and-one-time.md).

**Decided:** Pricing > Margins is one flat list with a row for every service by its plain name (owner: "just be real granular with it and have every service. WDO, pre-treat, everything"). There are no groups and no "Specialty". Only the plans of one service share a row: Pest has quarterly, bi-monthly, monthly and semiannual ("should just be pest"), Lawn has 9 and 12 visits. "Bi-monthly" replaces "Every other month".

- The rows come from the live service list and the names visits were booked under (`server/services/margin-rows.js`). A new service has its own row by itself, and a goal as soon as `planned-margins.js` has one.
- Two names of one job share a row only where that file says so: a rename, a setup, a follow-up visit or an extra trap check. Every join is typed there.
- Every finished visit is on one row, or in the free visits. The rows add up to the total.
- Order: most dollars short of the goal first, then those that met it, then those with no goal by what they kept. Dollars short is what the goal would have kept on the visits done, less what they kept.
- "No goal" is never a guess. In a row of several plans, Made counts every visit. Should and the shortfall count only the visits whose plan has a goal. When a plan lacks the goal it should have, the row has none and says why. The same goes for a lawn visit with no lawn size or plan on file: it is in Made, it is in neither Should nor the shortfall, and the opened plan counts it.
- Made shows however few the visits are. Under 30 it says "Few visits", and the service leads no chart. There is no percent when nothing was billed, or when no visit has its products or its time: the row says which.
- Services nobody had in the time shown are in the last row, "No visits". A retired service (`retired-sale-catalog.js`) is not in it, and has a row only while it has visits.
- An opened service starts with where its shortfall comes from, in dollars over the visits shown. What went better than planned has a minus, so the parts add up. "Other costs" is all that is not labor, driving or products: bills, the free returns it caused and payment fees.
- The screen opens on 3 months.

**Changes:** the list in [2026-12-30](2026-12-30-margins-should-beside-made.md). What Should and Made count stays as it was.
