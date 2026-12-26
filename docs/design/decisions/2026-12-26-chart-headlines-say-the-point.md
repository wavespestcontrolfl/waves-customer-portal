# Chart headlines say the point, not the total

**Date:** 2026-12-26. **Adds to:** [Charts open with a headline](2026-12-24-charts-open-with-a-headline.md).

**Decision:** Every admin chart opens with the point it makes, as a full thought: "You lost more quotes than you won, 202 to 147", never "147 won, 202 lost". The owner asked for this style on all charts.

- The reports in the Dashboard's Business tab used to open with their names ("Revenue by city"). They now open with the point, and the name moves to the gray line. The words come from `section-headlines.js`.
- Fixed rules write the words from the chart's own numbers. A tie, or too few to judge, names nobody: a card falls back to its plain total, and a report to its name.
- "The most" needs at least two that have any.
- A report keeps its name as the title while it loads or when it cannot be read.
