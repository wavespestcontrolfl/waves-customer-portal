# 2027-01-02: Margins opens with each service against its target, by month

**Decided:** the first chart on Pricing > Margins is one line: how many points a service was over or under its target margin in each closed month, with the target as a dashed line at zero. The owner sent a sports chart with a line over and under zero ("one line is the margins and the other line is how far above or below we are"), saw pictures of this and of two separate lines, and said "Do whatever you recommend."

- **Gap, not two lines.** Every service reads the same way, although lawn is held to about 45% and pest to about 71%.
- **Same figures as the rows.** A month is the rows of the screen for that month alone, at today's targets, over the visits that have one (`server/services/margin-trend.js`). A callback counts in the month of the visit it corrects.
- **Which services.** Each recurring service with three or more months to draw has its own line. All one-time work is one line, because no one-time service has five visits in most months. The one the most dollars short in its last month shows first.
- **Gaps.** A month is left out with under five visits, with nothing billed, with no products on any visit, or when most of its time was not recorded, as before the truck had GPS. The line never guesses.
- **Closed months only.** The running month is not drawn. The chart does not follow the 3 or 12 months picked for the rows.
- **Missing products.** When a third or more of the last month's visits have no products logged, the chart says so in red, as the rows do: that margin reads too high.

**Revisit if:** a one-time service has enough visits for a line of its own, or targets are saved by date, so an old month could be held to the target of its day.
