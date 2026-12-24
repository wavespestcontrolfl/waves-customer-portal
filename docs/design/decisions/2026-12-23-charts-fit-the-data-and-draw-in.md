# 2026-12-23: Charts fit their data and draw themselves in

**Decision:** Each admin chart takes the form its data needs, uses the Waves blues, and may draw itself once when it scrolls into view. Social Analytics is the first screen built this way.

**Context:** 2026-12-23-show-data-as-charts.md turned numbers into charts, and most became bars. The owner pointed to animated charts in a published article and asked for motion, Waves brand colors, and "each chart needs to be specific to the data we're looking at".

**Reasoning:**
- Weekly posts are change over time, so a line. Under it, a row of weekly tiles for every place we post (owner: "everywhere we post"), so a quiet platform shows as empty. YouTube and TikTok have rows before they start. Platform results are parts of a whole, so one split bar. Top posts are a ranking, so bars.
- `ChartCard` owns the motion, so a screen opts in with `animate` and all charts move the same way.
- Only the marks move. Totals show at once, and reduced motion, print and older browsers get the finished chart.

**Revisit if:** the motion slows someone down on a screen they open many times a day.
