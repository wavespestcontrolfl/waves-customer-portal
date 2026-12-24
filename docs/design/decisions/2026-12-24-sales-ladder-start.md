# 2026-12-24 — The sales ladder's start date is entered in the portal

**Decision:** A Sales ladder card on Staff > Pay > Rewards takes the ladder's start date, the letter's name and the day it was given. The start is January 11, 2027. Yearly prepaid plans pay the same two halves as any other plan.

**Context:** The ladder does nothing until this start and notice are saved, and only a direct database change could save them.

**Reasoning:**
- Saving never turns the ladder on. `GATE_DYNAMIC_SALES_LADDER` stays the owner's switch, and the card says which way it is set.
- The letter must already have been given, on or before the start date.
- The start date cannot move across a sale already checked or on the payroll ledger, because that sale's rate is final. The letter's name can still be corrected.
- Only the owner account can save, and each save leaves an audit record.

**Revisit if:** technicians get different start dates.
