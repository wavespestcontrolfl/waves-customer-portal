# 2026-12-23 — The office's cart buys from the store

**Decision:** Order in the office's cart buys one store's priced lines through the portal. The button carries the total. A line then shows as Ordering, Ordered (with the store's order number and total), Not ordered (with the reason), Test run, or Check with the store. Bought and Open stay for everything else. Ships off behind `GATE_OFFICE_CART_ORDERS`.

**Context:** The owner: "this doesn't really make sense for us just to add it to the cart", and "we need to pick up orders that you tap". The 2026-12-23 order cart decision said Order would need its own limit and approval.

**Reasoning:** The tap on a button that shows the total is the approval. The server refuses it when the price moved, and checkout stops above 1.2 times that total. The office has no weekly limit; the shared order and monthly caps apply. An approval lasts 36 hours, so a tap made during test runs is never bought later. Once the office is told to buy a line by hand, the portal never buys it too.

**Technician view:** unchanged, except that a cost for several containers now says how many (office only; technicians see no cost).

**Revisit if:** the owner wants a separate limit for the office.
