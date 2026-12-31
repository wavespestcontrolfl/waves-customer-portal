# 2026-12-29 — The "Leave now" alert starts with Map

**Decision:** On the visit, the alert is a white card with red words, the customer, the address and "Arrive by 2:00 PM". Its actions are one row: Map, En route, Message, Call, Move. An X takes the place of Got it: it dismisses the alert and leaves the visit open. This replaces the button list in [2026-12-24](2026-12-24-alerts-open-schedule.md).

**Context:** The owner asked what Got it did, and whether it should be directions to the house instead. The Map button was far down the visit, under billing and date.

**Reasoning:**
- Someone told to leave needs directions first. Map uses the same link as the Location card, so it goes to a saved visitor gate.
- Map and En route stay separate: En route tells the customer, and looking at the map must not.
- Complete service and Review & checkout wait while it says "Leave now" and the visit is not en route. They are back once the alert is dismissed or the window has passed.
- The Customer card's own Message is left out while the alert shows one.

**Revisit if:** technicians finish visits without marking En route and miss Complete service, or the drive time reaches this screen.
