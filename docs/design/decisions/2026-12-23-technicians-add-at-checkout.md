# Technicians add an item or discount at checkout

2026-12-23, owner: "You might need to edit prices, etc." Approved with a short reason each time, a notification to the
admins each time, no limit on the amount, and an off switch. This replaces the 2026-11-27 rule that a technician adds
nothing at checkout.

Checkout shows a technician the office's own Add Service and Add Item or Discount, with the same saved discounts and
custom amounts. When they have added something, a Reason box shows under the lines. The office has no Reason box.

- **Which visits:** today's visit on their own route, before it has an invoice.
- **What the admins get:** one Billing bell per invoice, with who, how much was added or taken off, each line, and the
  reason. The change is also kept in the audit log.
- **What stays with the office:** promo codes, and changing an invoice that already exists.

Same switch as the price change: dark until the owner sets `GATE_TECH_PRICE_CHANGES=true`.
