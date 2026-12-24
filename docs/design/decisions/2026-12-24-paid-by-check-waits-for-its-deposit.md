# 2026-12-24 — A bill paid by check waits for its bank deposit

**Decision:** Marking a bill paid by check, in full or in part, also writes the check record that the hourly bank matcher looks for. The office adds no photo and no check number, and the customer gets no second receipt. When a deposit fits more than one waiting check, the Invoices page asks "Which check is this?" with nothing chosen.

**Context:** Checks are marked paid on the bill, not in the Record check window, so the matcher had nothing to match and rang an alert that named another customer's open bill. The bank line says only "Mobile Deposit". The owner approved the fix on 2026-12-24: "fix checks".

**Reasoning:** `check_deposits.source` tells the two kinds of record apart, because they differ in three ways. A bill's own check can be undone while it waits, never sends a receipt, and looks 14 days back as well as forward. Looking back 21 days doubled the questions in a replay of October to December and matched fewer deposits. A check payment with no record (an older one, a payer statement, an account credit) still competes for deposits, so its deposit is never offered to an open bill.

**Revisit if:** the bank feed starts carrying check numbers, or the question comes up more than about once a week.
