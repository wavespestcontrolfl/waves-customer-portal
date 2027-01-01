# 2026-12-24: A technician can add gas or SiteOne to the day from Truck

**Changed 2026-12-31:** the best station shows by itself, for the gallons the tank needs ([decision](2026-12-31-gas-comes-by-itself.md)).

**Decision:** On the Truck tab, the SiteOne card has Add stop and the gas card has Find gas. The technician chooses; nothing is added by
itself. A stop is a calendar reminder with a time and a place, so the schedule and every route reader already plan around it. Once
added, the card says when, with Directions and Remove.

**Where it goes:** the place in the day that adds the least driving and makes no visit later than it already was
(`server/services/truck-stop-plan.js`), inside SiteOne's hours. If none fits, it says so and adds nothing. No visit moves and no
customer is told.

**Which gas:** regular, up to three stations along the route. The order is the price of a 20 gallon fill (a Ford Transit holds about 25) plus 50 cents for each minute
added, so a cheaper station out of the way loses. A price a week old or more counts as no price.

**Cost:** gas prices are a paid Google lookup, only on a tap, behind `GATE_GAS_STATIONS` and refused past 900 a month (1,000 are
free). Adding SiteOne costs nothing.

**What is kept:** Google does not let its names and prices be stored. A gas stop keeps Google's place id, and its map point for 28 days.

**SiteOne branches:** Lakewood Ranch and Sarasota (owner). The branch is the one the order was sent to, else Lakewood Ranch.
Both are open Monday to Friday, 7 to 4. Saturday hours are seasonal and off now (owner).

**Revisit if:** a branch moves or changes its hours (Saturdays come back in season), or stops should be put before the visit that needs the product.
