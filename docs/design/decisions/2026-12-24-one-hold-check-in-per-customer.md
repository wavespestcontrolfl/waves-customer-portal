# 2026-12-24 — One hold check-in text per customer

**Decision:** A customer with several visits on hold gets one check-in draft, not one per visit. A draft that waits, was sent or was turned down by a person covers every visit the customer had on hold by then. The daily sweep retires waiting extras and keeps the oldest.

The day-14 "call to rebook" alert follows the same rule: one per customer while the visit it names is still on hold.

**Context:** The owner's Between stops list showed the same text to the same customer again and again. Each held visit wrote its own draft, and the words do not name the visit's date, so the drafts read the same.

**Reasoning:** The text asks the customer to call. Asking once is enough, and each extra card was one more tap that could text the customer twice. Every text still waits for the owner's yes.

**Revisit if:** the check-in starts to name one visit and its date.
