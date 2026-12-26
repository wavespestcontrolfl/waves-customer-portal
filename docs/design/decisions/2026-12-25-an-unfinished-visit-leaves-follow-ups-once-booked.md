# December 25, 2026 — An unfinished visit leaves Follow-ups once its new visit is booked

**Decision:** In "Follow-ups to book", a visit that could not be finished goes off the list by itself when its new visit is booked. The new visit is one made after the visit was left unfinished: booked from it, or a one-time visit of the same program for the same customer at the same property. If that visit is cancelled, the row comes back. Book also opens the New appointment form at the property of the visit, not at the customer's main one.

**Context:** Owner, December 24: "They have to have a way to trigger that they're done." A flagged follow-up already left the list once it was booked. An unfinished visit stayed until someone also tapped Done.

**Reasoning:** The customer is still owed this visit, so the rule is stricter than the one for a flagged follow-up. The plan's own next visit does not count, because it comes anyway and finishes nothing. Neither does a visit that was planned before, one of another program or property, or a customer who left: those rows wait for a person. A later report on the same visit does not count either, because it can be written without the work being done.

**Revisit if:** the office finishes these visits by moving the plan's next one forward, or one-time visits take rows off that were still owed.
