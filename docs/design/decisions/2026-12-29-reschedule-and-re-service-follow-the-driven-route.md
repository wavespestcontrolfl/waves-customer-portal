# 2026-12-29: reschedule and re-service times follow the driven route

**Decision:** The reschedule and re-service pages judge their times the way the estimate page does (2026-12-28): an hour is offered when the technician's driven route keeps every told arrival window, even beside another nearby stop, and an hour that adds 20 or more drive minutes over the best hour of its day is not shown.

**Owner:** Asked "Do you want me to add that same test to the reschedule and re-service pickers, and turn it on once it passes review and the full tests?", the owner answered "yes, add the route test to reschedule and re-service pickers".

- It has its own switch, `GATE_PICKER_ROUTE_OFFERS`.
- A moved visit keeps its own technician (2026-10-25).
- An hour the customer already picked is not refused because a cheaper hour appeared.
- When a plan visit moves its later visits with it, only the picked visit may share an hour.
- Phone and text booking are unchanged.
