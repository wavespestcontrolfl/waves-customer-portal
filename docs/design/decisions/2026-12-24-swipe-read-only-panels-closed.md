# 2026-12-24 — Swipe read-only panels closed

**Decision:** Pulling these panels down closes them, the same way as the stop menu: the protocol and service SOPs, the account register, agent details, integration details, and a customer's quote history. Their Close and Back buttons stay.

**Context:** The owner asked to take the stop menu swipe further so the phone is faster to get around.

**Reasoning:**
- `Sheet` has a `swipeToClose` option, off by default. A panel turns it on only when closing it loses nothing.
- Panels with a form, a message or a visit being closed out stay off, and so does an SOP opened from a stop, because it holds the step report and photos. So does technician details, because it holds the mark-out form.
- On phones, a panel that pulls down shows the stop menu's small gray bar at the top (owner 2026-12-24: "Looks good"). The bar appears only where the pull works.
- A panel that is scrolled down scrolls first. Pulling its header closes it at any time.

**Revisit if:** a panel closes by accident, or the owner wants the swipe on forms (it would need to ask before losing typed work).
