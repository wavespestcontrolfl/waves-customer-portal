# December 24, 2026 — Rodent bait is counted in blocks

**Decision:** Tomcat and Contrac read, count and record in blocks: the Inventory list, the opened product, a stock count, its history, the Order screen's "left", and the amount on both visit completion screens.

**Context:** Stock was kept in pounds and Fast Complete offered g, oz or lb, while technicians place blocks. The owner asked to switch to blocks.

**Reasoning:** The stock itself stays in pounds, with the catalog's weight for one block (1 oz) turning it into blocks. Bait is bought and invoiced by the pound, so a delivery keeps adding itself to stock and costs do not move; 1/16 lb is exact, so no block is lost to rounding. A visit records blocks as "each", which the server already takes off by weight. Buying lists and the forecast stay in pounds, the way pails are sold.

**Revisit if:** a bait is bought by the block, or a block is not 1 oz.
