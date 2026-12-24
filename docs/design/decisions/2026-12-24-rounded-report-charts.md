# 2026-12-24: Report charts use rounded bars under one big number

**Decision:** Nine report charts share one card (`components/dashboard/exhibits.jsx`): a short name, one big number, one short gray line that finishes its sentence, then rounded bars. Categories lie flat (`BarRows`); weeks and sends stand up (`BarColumns`). There is no other text.

**Context:** The owner turned down plain bars, then a consulting style with a serif sentence and a different mark for each chart. They picked this look from the Agents screens they are designing, and want these reports to match. The gray line is part of the look they picked, so it is an exception to [no explanatory text](2026-12-24-no-explanatory-text.md): it states a result and explains nothing.

**Reasoning:**
- Two marks cover all nine charts, so a person learns the look once.
- Each headline is picked from fixed ones by rule (`lib/chartHeadlines.js` and the `*Headlines.js` files beside it) and filled with the chart's own numbers. No model writes them, so one cannot state something the chart does not show. Problems come before results, a change under 5% reads as level, a tie names no one, and too little data gives a plain line.
- Type, colors and track are the same as the Dashboard's [slider cards](2026-12-24-rounded-slider-cards.md): blue is data, its pale shade is the comparison or the rest, and red is a failure or a loss. Each number sits beside its bar, and columns stop at eight so the numbers fit on a phone.
- A chart is left out when its data would mislead: a visits comparison with a missing day, a week of Google clicks that is not complete, a newsletter sent under two days ago.
- Charts that belong together swipe on a phone (`ChartSlides`, owner 2026-12-24): Google clicks with Google rankings, and the four Consultations breakdowns. The next chart's edge shows there is more, and it draws when it is swiped in. Charts of very different heights stay stacked, because the short one would leave a gap. A slide holds no table, since two sideways scrolls fight each other, so close rates by technician and by source became bars with the same numbers.
- Bars draw once within 700ms, staggered, and hold still for reduced motion.

**Revisit if:** a headline repeats so often that people stop reading it, or a chart needs more than eight columns.
