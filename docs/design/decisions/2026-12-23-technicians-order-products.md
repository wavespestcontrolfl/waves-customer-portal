# 2026-12-23 — Technicians order their own products, up to $500 a week

**Decision:** A technician fills a cart on Schedule and taps Order. Up to $500 a week each, from a store the portal can order from, it is ordered without the office. Over the limit, with no price, or from another store the button says Ask, and the office gets one Approve or Decline. The office's cart shows what each technician spent this week.

**Context:** The owner: "I think we need to enable them to buy their own products and pick it up. This is babysitting." The owner set the $500 limit, kept every store open, and left fertilizer blackout and restricted-use rules out of this for now.

**Reasoning:** The office should hear about exceptions only. There is no Picked up button: the store's invoice already adds the stock and closes the line, so a second tap would add nothing. A technician sees no price, total or money left, because the admin UI contract keeps costs with the office; a store over the limit says so. The word on the button changes before the tap, so nobody learns afterwards that it needed approval.

**Revisit if:** more stores can be ordered from, or stock counts are reliable enough for ordering without a tap.
