# 2027-01-01 — On the way goes by text and email

**Decision:** A customer who never picked how they get "on the way" gets it by text and by email. "Arrived" can do the same and is built, but stays off: arrived is a text by default. Each has its own switch (`GATE_EN_ROUTE_TEXT_AND_EMAIL`, `GATE_TECH_ARRIVED_TEXT_AND_EMAIL`).

**Context:** Some customers said they were not getting our notices. The day-before reminder already goes both ways. The owner: "I think we build them both, but we only put live on the way."

**Reasoning:** The saved setting does not change, only what an untouched Text means, so switching off puts everything back. A customer who picked Text, Email or App keeps it, and so does one who turned texts, emails or the notice off. Picks of Text made before November 5, 2026 were not recorded as picks, so those customers get the email too until they tap Text again. The settings page shows Text & Email for the same customers the sender emails.

**Revisit if:** customers call the email too much, or the owner wants arrived by email too.
