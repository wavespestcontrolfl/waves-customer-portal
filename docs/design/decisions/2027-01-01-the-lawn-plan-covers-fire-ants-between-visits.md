# 2027-01-01 — The lawn plan covers fire ants between visits

**Decision:** A fire ant report in the lawn or yard from a customer with an active lawn plan is a covered lawn re-service, handled like chinch bugs. It no longer waits for the office to decide. A customer with no lawn plan keeps the earlier rule: a pest plan covers mounds near the home, and the open lawn goes to a person.

**Context:** Asked if these reports should keep going to the office, the owner said on 2027-01-01: "I just think we include fire ants. It doesn't have to go back to the office."

**How it reads a report:**

- In the yard or lawn: the lawn re-service, with or without a pest plan beside it. However many mounds: no covered lawn pest is checked for how far it has spread. The technician's card says what to do.
- Near or inside the home: the pest plan's, as before.
- No place named ("the fire ants are back"): the pest plan's if there is one, else the lawn plan's.
- On the phone the agent still writes the request down for the office to book, as it does for every re-service. It now files it as a lawn problem.

**Reasoning:** The customer's words and the live plan decide, in one place (`fireAntLine` in `server/services/reservice-scheduler.js`). A plan that cannot be read counts as no lawn plan. No price changes, and the separate fire ant services stay off sale.

**Revisit if:** lawn re-services for fire ants become common, or customers with only a lawn plan report mounds against the house.
