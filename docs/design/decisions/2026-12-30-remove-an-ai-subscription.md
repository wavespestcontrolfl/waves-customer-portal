# 2026-12-30: The owner can remove an AI subscription, and credit runs from most to least

**Decision:** Agents > Subscriptions has Remove on each plan. It asks first, takes the plan off the list and the total, and deletes the API credit that came with it. The charges stay in the books. Bought credit stays. A charge dated after that day shows the plan again. API credit left runs from the most credit to the least, with credit past its day last.

**Owner:** the credits should "reorder based on how much credit they have left", and "Do I have the option to remove account manually if I delete the subscription?" (2026-12-30).

**Reasoning:** A cancelled plan stayed on the list and in the total until 4 days after its next bill was missed. A new charge after he removed it means the plan is still being paid, so he should see it.

**Changes:** `docs/design/decisions/2026-12-30-ai-subscriptions-in-agents.md`, where a plan left the list only by itself.
