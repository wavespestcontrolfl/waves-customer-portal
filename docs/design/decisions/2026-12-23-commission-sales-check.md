# 2026-12-23 — Checking technician sales from the portal

**Decision:** Technicians are paid on the 5-15% sales ladder, not a flat 5%. The owner checks each sale, and records its later steps, in a Sales card on Staff > Pay > Rewards. The card is hidden when nothing needs the office.

**Context:** The rate locks when a sale is checked, and an unchecked recurring sale pays nothing. Until now a check meant running a command on the server, so nobody could do it in the portal.

**Reasoning:**
- `verified-commission-plan.js` stays the only writer and decides every rule. The card lists, previews and passes on refusals in plain words.
- Rates and dates never change once saved, so there is always a review first. It shows the exact rate, and the save is refused if that rate has moved since.
- While the ladder is off, the review says what the ladder would have paid, because the lower rate would be permanent.
- Checking a newer plan first locks an older plan out. The card warns before that happens. One-time sales can be checked in any order.
- Visit dates on record are filled in as a suggestion. The first-year value is not, because it sets the pay: the estimate's yearly total is shown beside it.
- Refunds are not entered here. Payroll reads them from the payments.
- Only the owner account can check a sale. The ladder's start date has [its own card](2026-12-24-sales-ladder-start.md).

**Update 2026-12-28 (offer letter v15):** every one-time sale needs a check too, and a checked one stays listed until its job is finished. "First two visits done and paid" replaces "second visit done and paid". The form asks how much of the first-year value is lawn or tree and shrub, because that part pays 5%. Since letter v16 a one-time job on the same quote goes in both numbers: it pays 5% with the plan's two halves, and nothing if it is left out.

**Revisit if:** sales arrive faster than one person can check them by hand.
