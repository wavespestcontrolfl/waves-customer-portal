# December 30, 2026 — AI subscriptions show in Agents

**Decision:** Agents has a Subscriptions tab, on the owner's login only. It lists each Claude, ChatGPT and Google AI plan with its price and next renewal day, worked out from the charges in the books, then the plans that were not charged again and other AI charges from the last 30 days. Two charts on top show the cost a month and the API cost by company. The owner fills in each plan's account and plan name once, and it carries to later charges.

**Context:** The owner was not sure which subscriptions he has: "we would need to add my current subscriptions within the agent portal and maybe add obviously add the API usage". He then said: "build it out right now. Let me see the UI for it."

**Reasoning:** A charge names the company, day and amount, never the account, so two plans at one price are told apart by the day of the month they bill. A plan with no charge leaves the total 4 days past its day and the screen 7 days past it: the owner found a longer wait too long, and a bank can post a charge a few days late. A charge booked from both its email receipt and the bank counts once. When a plan changes in the middle of the month, the owner gives the new charge the same account and it replaces the old one. Two plans on one account that are both still charged stay two. A new price drops the old plan name and keeps the account. Credit left is not shown: no company reports it to the portal, and a guess would read as a fact.

**Revisit if:** the owner gives the size of each free credit, so what is left can be worked out, or pays for a plan yearly.
