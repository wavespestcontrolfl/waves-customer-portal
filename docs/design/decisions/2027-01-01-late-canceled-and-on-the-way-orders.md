# 2027-01-01: The office hears once about a late order, and a product below zero says when more is on the way

**Decision:** Three notices follow orders that are not here yet.

- **Below zero with an order out:** the alert says "Taurus SC is on the way" and which store it comes from, not "restock". An order counts when
  the portal placed it or staff marked it as ordered in the last 30 days, or when the SiteOne account lists it as open.
  The standing alert follows the order: one placed later makes it "on the way" without ringing, and one that came and was not enough makes it
  "restock" again, which rings. When the orders cannot be read, it stays as it is.
- **Late:** one notice for each order, which closes itself once the order is ready, ships, comes or is canceled, and never for being old. One nobody settles is followed for 30
  days after it was placed (SiteOne) or 60 days after Amazon's last delay email. SiteOne: past the day it was
  asked for and more than 3 days after it was placed, with no ready email. Amazon: when Amazon emails that it is late. A new day from Amazon
  changes the words of the notice and does not ring again.
- **Amazon canceled it:** what staff had marked as ordered goes back in the cart, with one notice. When only part was
  canceled, only that part goes back and the rest is still on its way. That part
  can be ordered again while the rest is out; every other request for the product still stops a second order. SiteOne's canceled orders are in
  [the order reader](2027-01-01-siteone-orders-read-from-the-account.md).
- Amazon's emails count only for products we stock. The office buys other things there too.

**Context:** Owner: "if we order something during the day, but the order doesn't show up, but then the tech uses inventory that's at 0 ... Does
it go minus", and "what happens to canceled orders or orders that have delays in shipping", then "Yes" to building it.

**Reasoning:** Stock goes below zero and the invoice brings it back, so the count was right and only the alert was wrong: it asked for an order
already made. The slowest SiteOne order in a year was ready on the third day. SiteOne gives no new day for a late order, so its notice says
when it was ordered.

**Revisit if:** SiteOne orders start taking longer than 3 days, or Amazon changes the words in its emails.
