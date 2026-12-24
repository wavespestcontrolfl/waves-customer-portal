# 2026-12-24: Dates and times start filled in

**Decision.** A staff date or time box starts at the answer we already have. First visit on "Send annual prepay invoice" takes the date and time of the customer's booked visit for the same service. The custom picker in Reschedule starts at the visit's own slot. "Custom time" for a text, an invoice or a review request starts at tomorrow 8 AM Eastern, and a custom invoice due date starts at the due date showing.

**Context.** The owner, on the prepay form: "they should be pre-populated for annual prepay, and then we should pre-populate them for everything else that we know. And then the time should also be pre-populated, wherever time is."

**Reasoning.** Staff should correct a date, not look it up. Nothing is sent or moved until they press the button, and Reschedule refuses the slot the visit already has.

**Limits.** A box stays blank when we do not know the answer (a birth date, a document's expiry) or when a filled one could move many visits at once (bulk reschedule). First visit stays blank with no matching booked visit, because a made-up date would become a promise to the customer.

**Revisit if** staff send with a filled-in time they did not mean.
