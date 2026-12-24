# 2026-12-24: Reports are drawn as exhibits

**Decision:** Ten report charts share one form (`components/dashboard/exhibits.jsx`): a sentence that says what the chart shows, then the chart, with no subheader or note. The sentence is set in Source Serif 4, the one serif line in the admin.

**Context:** The owner turned down plain bars, asked for charts like those of large consulting firms in Waves colors, picked this set from drawn versions, and asked for motion on all of them and no subheader text.

**Reasoning:**
- Each sentence is picked from fixed ones by rule (`lib/chartHeadlines.js` and the `*Headlines.js` files beside it) and filled with the chart's own numbers. No model writes them, so a title cannot state something the chart does not show. Problems come before results, a change under 5% reads as steady, a tie names no one, and too little data gives a plain title.
- One blue marks the point, gray is the background, navy is a total and red is a failure. Each number sits beside its mark.
- A chart is left out, or falls back to the plain figure, when its data would mislead: a visits comparison with a missing day, a week of Google clicks that is not complete, a newsletter sent under two days ago.
- Consultations shows no earlier close rate. Recent visits still have open quotes, so the older period would always look better.
- Marks draw once within 700ms, staggered, and hold still for reduced motion.

**Revisit if:** a title repeats so often that people stop reading it, or a chart needs a unit its title cannot carry.
