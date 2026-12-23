# 2026-12-23: the Ledger is off the menu

**Decision:** The Ledger is in no menu and no page search. Its address (`/admin/accounting`), code and records stay.
The owner turns the rest off with `GATE_ACCOUNTING_GL`.

**Context:** The owner asked "Do we even need the ledger anymore then?"

**Reasoning:** Waves is set up as a single-member LLC that files Schedule C, and Taxes covers income, expenses, profit
and loss, sales tax and the CPA package. The Ledger is a nightly copy of invoices, payments, bank import and payroll.

**Given up:** the balance sheet, bank reconciliation, month locks and, once the gate is off, the Ledger files in the CPA
package.

**Revisit if:** a CPA, a lender or a buyer asks for a balance sheet. Put the menu item back and set the gate.
