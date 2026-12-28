# 2026-12-28: The Brief shows the price

**Owner (2026-12-28):** "I think the SOP and brief are combined. [...] And I think they should show pricing." and, on the drawing, "Go ahead and build the price section".

- A stop's Brief has a **Price** card right under Know, open, the same for the office and technicians.
- Each visit shows what it bills, by the billing rule (a callback with a price bills it; monthly dues are never a visit's price). What makes it up shows only when it adds up to that price to the cent.
- A visit booked with no price shows its accepted quote. A quote with a package discount shows none, as the discount belongs to the whole quote.
- A Rodent Inspection lists every rodent price. Trapping, exclusion, sanitation, wire mesh and roof cover visits list their own. All are read from the live price settings.
- What to collect moved from Know into Price.
- The SOP, on screen and printed, lists the same prices. They are not part of the SOP's revision, and a finished visit's saved SOP has none.
- Customer prices only: never a product cost, margin or labor cost.

Code: `server/services/visit-price.js`, `client/src/components/schedule/StopPrice.jsx`.
