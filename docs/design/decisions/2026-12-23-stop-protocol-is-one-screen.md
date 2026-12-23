# 2026-12-23 — A stop's Service Protocol is one screen

**Decision:** Job, Plan and Protocol are one screen with no tabs, the same for the office and technicians (owner 2026-12-23). In order: how to reach the customer, grass and size, notes, "Check these first", the amounts, nitrogen this year, "Good to know", then SOP and Tank. A product's name, SOP and Tank open over it.

**Context:** The owner asked for the three tabs to become one in the current admin look, quick to read at the truck, with each product on one line and more to look up without leaving the screen.

**Reasoning:**
- The Plan tab repeated the Job tab, except for the plan's warnings and the yearly nitrogen. Those two moved. A failed read says so: no warnings must mean there are none.
- Any plan warning shows unless it is an office record, a stock count (the row says Short or Out), or a condition its product's row already says in red. An unknown code shows.
- Rows use short product names (`client/src/lib/field-names.js`), by exact catalog name, never cut with dots. The product's own sheet shows the full name. A product with no short name shows its full one, and an amount moves to the next line whole.
- The tank size is said once, above a mix, not on each row.
- The "Limits, labels, stock and other mixes" link is gone: each product's sheet holds its own, and Tank holds the mixing order and other mixes.
- One SOP button opens the procedure in place. The link that left the stop for the protocol page is gone.

**Superseded:** the tabs in `2026-12-23-lawn-job-tab-one-amount`, `2026-12-23-protocol-tab-steps-not-amounts`, `2026-12-22-tree-shrub-job-tab-tells-what-to-do` and `2026-12-23-pest-job-tab-two-tanks`. Their rules on amounts still hold.

**Still tabs:** when the job card is off or did not load, the older Plan and Lawn or service views show as before.

**Revisit if:** technicians scroll past the amounts to reach something they need first.
