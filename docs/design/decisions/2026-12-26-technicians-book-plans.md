# Technicians book a plan and set the price

2026-12-26, owner: "He should be able to move a whole recurring series or booking one", and on prices, "No, I think he
should be able to do at his prices", with an admin notification each time.

**Book** in a technician's stop menu gains two fields: **How often** (it starts on Once) and **Price per visit**, which
starts on the usual price for this customer. A plan runs on the office's own dates and rules. When a monthly membership
pays for the plan, the screen says so and has no price. A new customer's first plan gets the usual welcome text.

The admins get a bell for each plan and for each price the technician typed, with the usual price beside it. One visit at
the usual price stays quiet, as before.

It sets prices and texts customers, so it has a switch (`GATE_TECH_BOOK_SERIES`).
