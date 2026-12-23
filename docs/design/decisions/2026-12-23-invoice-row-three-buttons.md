# 2026-12-23: An open invoice shows three buttons

**Decision:** An open invoice's bar holds its next step and two lists, instead of up to twelve yellow buttons in one swipe row.

| Invoice | Bar |
|---|---|
| Draft or scheduled | Send, Payment, More |
| Sent, viewed or overdue | Resend, Payment, More |
| Paid | Receipt, PDF, More |

Payment lists every way to take or apply money: charge card on file, charge in person, add payment, apply credit, payment plan. More lists the rest, with Void and the other take-backs last. A list with nothing in it is not shown. When there is nothing to collect, PDF takes the place of Payment. An invoice on a payer statement shows Statement, which opens the payer. A void invoice keeps Unvoid and Archive on the bar.

**Context:** On a phone three of the twelve showed, and the rest took about four screens of swiping. The owner approved this on 2026-12-23.

**Reasoning:** Twelve equal buttons hide the next step and spread the ways to take money among Edit, Copy link and Download PDF. Who may use each action, and what each one asks before it charges, sends or voids, did not change.

**Exception:** This row does not follow "three or more actions in one swipe row, all directly reachable" in the consistency contract. Other rows still do.

**Shared part:** `client/src/components/admin/RowActionsMenu.jsx` is the menu Quotes already used, moved to its own file.

**Revisit if:** staff open More for the same action on most invoices.
