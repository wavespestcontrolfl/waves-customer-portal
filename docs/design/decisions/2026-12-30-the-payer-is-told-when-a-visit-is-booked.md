# The payer is told when a visit is booked

**Ruling (owner 2026-12-30):** when someone else gets the bill, they and the customer both hear about the booking. The payer gets an email and a text when the visit is booked, and the invoice by email and text when it is done.

- New Appointment has one switch under the payer: "Email and text payer", or "Email payer" / "Text payer" when they have only one. It is on for every booking and can be turned off for that one. Nothing is written under it. No email and no phone: no switch.
- "Who pays?" is now "Bill to", the words the customer's page uses (Default Bill-To).
- One notice a booking, for its first visit. It names the service (only by a name from our own list), day, street and city, and the arrival time only when the customer is told one too: further out than a day, that is the day alone. Never the price, the customer's name or number, the unit, notes, codes or a link.
- Booked between 8 PM and 8 AM, the email goes at once and the text at 8 AM.
- A visit that will not bill them, a service name that is not on our list, or an address that may hold a code or unit: nothing goes out, and the office is told why.
- A visit that is moved or canceled sends nothing: the office tells the payer.
- Behind `GATE_PAYER_VISIT_NOTICE`.
