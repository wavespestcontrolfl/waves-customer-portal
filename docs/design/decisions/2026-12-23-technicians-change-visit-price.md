# Technicians change a visit's price

2026-12-23, owner: "You might need to edit prices, etc. I think we need to show them prices collectively." Approved with
a short reason each time, a notification to the admins each time, no limit on the amount, and an off switch.

Edit on the visit, and the service line at checkout, open a price sheet for a technician: the price and the reason. No
new button. The office keeps its full Edit appointment.

- **Which visits:** an open visit on their own route. A finished visit, or one already invoiced or paid, stays with the office.
- **One visit:** the rest of the series keeps its price.
- **What the admins get:** one Billing bell per change, with who, the old and new price, and the reason. The change is
  also kept in the audit log.
- **What stays with the office:** the date, technician, services and discounts on the visit.

Dark until the owner sets `GATE_TECH_PRICE_CHANGES=true`.
