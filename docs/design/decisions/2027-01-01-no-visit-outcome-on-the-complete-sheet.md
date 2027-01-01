# January 1, 2027: The Complete sheet no longer asks how the visit ended

**Decision:** Bait station and rodent trapping sheets lose Completed, Inspection only and Customer declined. A visit finished on its sheet is completed: every station or trap on the map was checked, except one marked No access. On every sheet with product tabs, the tabs stand in the middle when they fit the screen. On a phone, the surfactant switch is in the top right corner of its product card.

**Context:** Owner, looking at the pest and rodent bait sheet: "I don't know why we still have completed inspection only customer decline. Let's remove that." On the tabs: "All these in every line have to be centered." On the surfactant: "this needs to be a slider in the top right corner".

**Reasoning:** Every other sheet already ends one way, and nearly every visit is completed, so the three buttons were a tap nobody needed. A visit that was not done is cancelled or skipped on the schedule, or left open.

**What changes with it:** An inspection only on a bait station was not billed. A station visit finished on the sheet now always bills as completed.

**What stays:** The full form keeps its Visit outcome, and the server still takes all three, so a visit a phone saved before this change is sent as the technician left it. Tabs that overflow still start at the left edge.

**Replaces:** The visit outcome parts of [trap map and visit outcomes](2026-12-24-trap-map-and-visit-outcomes-on-the-sheet.md), [pest and bait stations on one sheet](2026-12-24-pest-and-bait-stations-one-sheet.md) and [the trapping form asks less](2026-12-24-trapping-form-asks-less.md), and where the surfactant switch stands in [products are cards that slide](2026-12-30-products-are-cards-that-slide.md).

**Revisit if:** Technicians need to record a station visit that was only looked at, without billing it.
