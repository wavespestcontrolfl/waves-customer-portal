# 2026-12-28: Costs and EBITDA come from the books

**Decision:** Settings > Financials > Costs fills itself from the booked expenses, and the Dashboard's EBITDA is made of the same lines. The six typed monthly costs and the estimated overhead behind the old "Adjusted EBITDA" are gone.

**Context:** The owner does not want to type costs in again and again, and asked where each number came from. He chose the EBITDA the books already produce, "just make sure it's accurate", and wants the screens editable.

**Reasoning:**
- Every expense category is in exactly one line (`server/services/book-costs.js`), so the lines add up to revenue less EBITDA and nothing counts twice. The van's cost cards feed job margins only.
- Editing a number means moving the charge behind it to the right category. That fixes the books, both screens and the buyer view at once. Filed tax years, closed months and payroll cannot be moved.
- The owner's home rent and home bills (Home Office) are his, not the business's, so they are left out of EBITDA and of the office cost per stop. So is his home share of the phone and internet bills, the part the books mark as not deductible. Interest, the van loan payment and depreciation are left out as well. All of them stay visible in their own card. The tax reports are unchanged.
- The twelve closed months the buyer view reads are refreshed each day, not three, so an older charge that moves still reaches it.
- Each line names the jobs that feed it, once they have run, and turns red when one is failing.

**Revisit if:** a second person's costs or a second truck needs its own lines.
