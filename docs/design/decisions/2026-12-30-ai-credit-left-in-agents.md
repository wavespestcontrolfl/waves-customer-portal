# 2026-12-30: The owner's API credit is on the Subscriptions tab

**Decision:** Agents > Subscriptions has a list, API credit left. The owner types what the company's page shows: the account, the credit left, the full amount and the day it expires. A credit that comes with a plan also has the plan and its price. Each row says the day it was read. After its day the amount goes and the row says Renewed or Expired, because the typed amount is no longer true.

A saved credit with a plan price also counts as proof that the plan is paid. The plan shows with that price and renewal day when its charge is missing from the books, until the next charge says more. A plan nobody named takes the credit's account when it has the same price and renews within 3 days of it.

**Owner:** asked for the credits left to be added beside his subscriptions (2026-12-30).

**Reasoning:** No company reports credit left to the portal, so the amount is typed and dated, never worked out. A plan whose last charge was not in the books looked cancelled while its credit had just been renewed. An upgrade is charged at a part price under another name, so the books alone cannot show it.

**Changes:** `docs/design/decisions/2026-12-30-ai-subscriptions-in-agents.md`, where credit left was not shown.
