# December 24, 2026 — Uncounted stock reads 0

**Decision:** On the Inventory product list and the opened product, stock that was never counted reads 0 with a unit, not a dash or "not set".

**Context:** The list showed a dash for a product nobody had counted and 0 for one counted at zero. The owner asked for 0 with the unit on every product.

**Reasoning:** Both mean there is none to use. The unit is the product's stock unit, else the one in its package size ("25 lb"), else "each" for a count; with no size it is a plain 0. Only the text changes: the saved stock stays empty until someone counts, so the In Stock and Low Stock counts and automatic ordering do not move.

**Revisit if:** staff need to tell uncounted products from empty ones on this list.
