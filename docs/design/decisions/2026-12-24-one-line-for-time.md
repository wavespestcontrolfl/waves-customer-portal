# One line for time, and one headline for report charts

**Date:** 2026-12-24. **Follows:** [Charts open with a headline](2026-12-24-charts-open-with-a-headline.md).

**Decision:** Anything measured over days, weeks or months is one smooth line (`SmoothLine`). Bars compare things with each other. `Exhibit` opens with a headline and one gray line, the same as Agents.

**Why:** The owner found many time bars together messy and wants every chart to read the same way.

- The line on Agents moved to `components/dashboard/SmoothLine.jsx`, so Google clicks, newsletter open rates and weekly posts share it. `BarColumns` is gone.
- The words still come from fixed rules, with the same fallbacks for small numbers and ties. A close rate names a leader only among rows with five or more visits.

**Revisit if:** a chart needs two things compared over time, which one line cannot show.
