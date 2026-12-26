# Technicians change a customer's plan

2026-12-26, owner: "He should be able to add a customer, changing a name, address, or plan", and on prices, "No, I think he
should be able to do at his prices", with an admin notification each time.

**Plan** in a technician's stop menu, on a visit that repeats. It has two boxes: **How often** and **Price per visit**.

- A new price starts with the plan's next visit and holds for every later one. Finished visits keep their price.
- How often can change on a general pest plan: every month, every 2 months or every 3 months. The screen shows which visits
  leave and which dates come before it saves. Other plans show the price alone; the office changes how often.
- A plan with a paid or billed coming visit, and a plan that a monthly membership pays for, stay with the office.

The admins get a bell with the old and new price each time. The customer is sent nothing.

It changes prices, so it has a switch (`GATE_TECH_CHANGE_PLAN`).
