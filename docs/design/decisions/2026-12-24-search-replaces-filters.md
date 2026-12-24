# 2026-12-24: Search replaces filter and period buttons

**Decision:** An admin screen gets one way to narrow a list or chart: the search box. Staff type the period, measure or state, such as "tokens 30 days" or "failed 7 days". Where search cannot do that yet, one Filters button holds every filter, period included. A screen never shows a row of choices beside a Filters button.

**Context:** The Agents mockup had a search box, a Filters button, a row for Today, 7 days and 30 days, and a row for Tokens, Cost and Lanes. The owner said it needs to be one or the other, asked to search "tokens at 7 days" instead, and asked for this as a rule across the admin UI.

**Reasoning:** The rows took up the top of the phone screen and did what one typed line can do. The period in use still shows beside the numbers, so nobody has to guess what a total covers.

**Applying it:** Existing screens change when they are next worked on, not all at once. Prove that search finds the same records before removing a filter. Date fields on a form and section tabs are not filters.

**Revisit if:** staff cannot find a period or state by typing it.
