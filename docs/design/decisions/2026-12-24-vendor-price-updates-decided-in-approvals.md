# 2026-12-24 — Vendor price updates are decided in Approvals, and counted there

**Decision:** Each vendor price update has Reject and Approve on the same card as every other price change, and the pending count covers both lists.

**Context:** The updates were view only. The server could already approve or reject one, but no screen had the buttons, so nothing in the portal could clear the list, and the Vendors count left it out.

**Reasoning:** One screen and one number for every price change waiting on the owner. Approving an update applies its pack size as well as its price, so the card shows the pack and the price page. The tables stay separate because each has its own safe approve route. If either count cannot be read, the total shows as unknown.

**Revisit if:** the list grows enough to need deciding several at once, which only the first list has.
