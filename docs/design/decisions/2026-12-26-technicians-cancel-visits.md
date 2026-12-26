# Technicians cancel and skip visits, and end plans

2026-12-26, owner: "give him availability to cancel or skip a visit and just get an admin notification". On the details:
the customer should "get the same as when the office canceled", "he can decide on the fee", and "he should be able to
cancel a plan with a customer on his route".

**Cancel appointment** is in the stop menu and the visit details of a technician's own open visit, with the office's own
cancel screen: this visit, this and later ones, or the whole plan, the text choice, the skip, and the late-cancel fee
question. Ending a plan also cancels its visits that another technician has.

The admins get a bell each time, with who did it, the fee choice and the text choice. A no-show is still only reported to
the office. A plan with a paid or billed visit on it is still ended by the office. It texts customers and can charge a
card, so it has a switch (`GATE_TECH_CANCEL_VISITS`).
