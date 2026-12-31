# 2026-12-30: A new home's size comes from its building permit first

**Decision** When the county has no size for a home, quotes use the first of these that exists:
1. The home's own building permit. If the web gives a different size, the permit wins and the flag names both.
2. A real listing or the builder's page for that address, marked to confirm.
3. Nothing. The office asks the customer for the size on their builder's floor plan.

**Context** Owner, asked whether new-home quotes should use the building permit's size before anything found on the web: "This is the best way to do it." The live permit check had been on since mid-December and had never run on a real quote, because any size found on the web stopped it.

**Reasoning**
- A county size, or one a technician checked, is never replaced.
- The median of nearby homes stays the last resort, only when the lot is sure.
- The permit check covers Manatee County and North Port. Other places start at step 2.
- It is free. Quotes already sent keep their price.
- Customer pages do not run the permit check and show what they showed before.

**Switch** `GATE_LOOKUP_PERMIT_FACTS` (already on). Unset it and lookups go back to the web size.

**Revisit if** permits can be read for the rest of Sarasota County or Charlotte County.
