# 2026-12-30: An order SiteOne has ready shows on Truck until it is picked up

**Decision:** The portal reads SiteOne's "is ready to go" email. The SiteOne card on Truck then says "SiteOne order ready (Lakewood Ranch)"
and "Pick up by Wed, Jan 6". A tap shows the number the counter asks for, what is in the order, and Picked up.

- **Who is told:** the Truck tab shows how many wait, to technicians and the office. The office also gets one notice in the bell. No alert goes
  to a technician's phone ("techs get nothing, only alerts are admin alerts for now", 2026-12-26, `server/services/tech-alerts.js`).
- **What ends it:** Picked up, Done on the stop at that branch, or SiteOne's invoice email. Each counts only after the newest ready email,
  because the rest of an order can be ready on another day. The stop on the route goes too, once nothing else waits at that branch.
- **Until when:** SiteOne keeps an order 7 days. The card names the last open day in them, and Add stop goes no later than that.
- **The cart** says Ready, then Picked up, with SiteOne's number, until the invoice brings the products in. When only part of an order is
  ready it stays Ordered: the email does not say which part.
- **Orders placed on siteone.com** show too, with their number alone.

**Context:** Owner: "when we order something from Site 1, they usually send us an email that says pickup is ready. Are we logging these in
the portal to let the tech know or office know that an order is ready?", then "Yes" to the pictures of these screens.

**Reasoning:** The number in the email is SiteOne's own, not ours. An email is matched to our order when it carries our PO, or when only one
order can be out. A wrong guess would send a technician home without half the order, so in any doubt the card shows the number alone, which is
all the counter needs. Only the tap is saved. The rest is worked out from the emails on each read, so it cannot drift from what SiteOne sent.

**Revisit if:** SiteOne's emails turn out to list the products, it keeps orders for another number of days, or another store sends such emails.
