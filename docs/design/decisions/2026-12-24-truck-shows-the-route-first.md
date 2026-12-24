# 2026-12-24: Truck shows the route first, then what to buy

**Decision:** The Truck tab opens on the route. With one truck out, the office sees its Load list at once instead of a list
of one. When today's visits are done it moves to the next day with visits, within a week, and says which day. What to buy
sits under it in two groups, there and in the cart: "Needed for visits" (booked visits take more than there is and what is
on order) and "Running low" (everything else). Products are added one at a time (owner 2026-12-24). A product in Inventory can be marked "Don't
restock": it leaves Running low and the weekly alert, and is still listed when a booked visit needs it.

Every product on the tab, and every one the cart offers, is one row: a 64px picture, its name at 16px, what is left and what to
buy, then its one action across the full width (owner: "the add needs to be the full width"). Section titles are all 18px.
Gas is a line in the truck's header, not a card of its own. A product with its own Add under Load is not offered again below
when it is the same one container.

**Context:** The owner saw Aloft, a lawn product, listed as low above a route with no lawn visit and asked whether the list
came from the next day's services.

**Reasoning:** One list mixed two questions, what the visits need and what the shelf is short of, with no way to tell them
apart. "Needed" is the weekly buy list's own demand. That demand covers lawn plans, the pest house mix and per-visit
supplies; a product no plan names, or a visit type it does not plan (cockroach, rodent, tree and shrub), is not counted there.
The route's own Load list does cover those visits.

**Revisit if:** trucks get their own stock counts, or a visit can be marked ahead of time with a product its plan leaves out.
