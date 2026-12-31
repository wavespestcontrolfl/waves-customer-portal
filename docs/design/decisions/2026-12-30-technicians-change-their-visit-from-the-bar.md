# Technicians change their own visit from the Intelligence Bar

2026-12-30, owner: "they should be able to cancel or skip a visit. Yeah, they can change a visit price. They can take payment.
And so for sensitive stuff, we just get admin notifications."

Three actions join the technician's bar, each a card first and then the app's own save with the technician's sign-in:

- **Cancel or skip** one visit of theirs. When a late-cancel fee can apply, the bar asks to charge or waive it before it shows
  a card. The card says if the customer is texted, and names what goes with the visit: a linked visit, an unpaid bill or an
  inspection credit of either, a make-up visit the plan may add. If any of that or the fee changed by the tap, nothing is canceled. Ending a plan stays on Schedule.
- **Change the price** of one open visit of theirs, with a reason. The rest of a plan keeps its price.
- **Take a payment** for the whole amount owed: cash or a check (needs Can handle billing on Team), or the saved card for a
  visit of theirs finished today. When cash or a check also finishes the visit (`GATE_INVOICE_ISSUED_CLOSES_VISIT`), the card says
  so. It promises a receipt only when the app sends one: not when other money is on the bill. A bill for a year paid ahead goes to the office. Tap to Pay stays on the visit.

**No new permission and no new switch.** Each works only while the same button works in the app: `GATE_TECH_CANCEL_VISITS`,
`GATE_TECH_PRICE_CHANGES`, `GATE_TECH_BILLING`, `GATE_TECH_CARD_ON_FILE`. The admins get the bell each of those already rings.

**A charge that may have gone through is never called failed.** The card says to check before trying again.
