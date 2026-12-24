# 2026-12-24 — Inventory lists products that did not come off stock

**Decision:** Inventory has a "Missed" tab for the owner. It lists each product logged on a finished visit in the last 30 days that did not come off stock, with the visit and the reason: no amount entered, never counted, a unit that does not convert, or an amount that looks too large. Counting the product clears it.

**Context:** The owner: "A lot of these don't have tie-ins ... We need to scope this out", then "go ahead" to this list. The reason was already saved on every visit, but only the customer's page showed it.

**Reasoning:** The list reads the saved result of each completion, so it cannot disagree with what stock did. A count clears a visit by the rule the deduction itself follows (`inventory-count-guard.js`). It sends no alert. Services that never log a product, such as slab pre-treats, do not appear.

**Revisit if:** The list is rarely empty after a full shelf count, which would mean a form needs its own fix.
