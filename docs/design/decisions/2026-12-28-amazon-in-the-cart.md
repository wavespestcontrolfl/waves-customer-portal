# 2026-12-28: Amazon is shopped from the cart, and bought in it

**Decision:** With `GATE_AMAZON_PUNCHOUT` on, the office's cart has Shop on Amazon. It opens Amazon's own store in the same tab. The filled cart comes back as an Amazon group with its items, shipping and tax, and Buy with the total. While a cart can be bought or an order has to be checked, Shop on Amazon is left out. The Cart button then also shows with an empty cart, because Amazon is opened from it. An order says Ordering, Sent, Check on Amazon or Not ordered.

**Context:** The owner, 2026-12-27: "yes, i want amazon". A person picks the items each time.

**Reasoning:** It is the same cart and the same Buy as SiteOne, so there is nothing new to learn. The word is Sent, not Ordered: Amazon's answer only says it received the order, and it confirms or refuses by email. Buy says "+ tax" when Amazon gives no tax, because the charge is then more than the total. The most Amazon may charge is said above it. In test mode it says "A test, as long as Amazon's own page says Test" and still gives the most Amazon may charge, because only Amazon's page decides it and the portal cannot read it. An order without a clear answer asks what Amazon shows and has no Buy, so it is never bought twice.

**Technician view:** none. Only the office opens Amazon and buys.

**Revisit if:** Amazon's confirmation emails are read, so Sent can become Ordered.
