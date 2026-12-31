# 2026-12-30: The month planner shows its picks before it may move anything

**Decision:** The nightly auto-dispatch email lists the visits the month planner would move, by name, with the old day, the new day and how many other stops are within 5 miles on each. Nothing moves. The planner also follows two new rules:

- It never puts two services at one home on the same day. Two that already share a day may still move together.
- A far zone's route day (Fridays for Venice / North Port, `zone-route-days.js`) takes only that zone's visits, and that zone's visits stay on it.

**Owner:** Asked "Do you want me to make that list?", for a week of suggestions with no visit moved, the owner answered "Sure."

**Reasoning:** The planner already ran each night as a test, but the email only gave a total. A person who knows the customers can judge a list. The list uses the planner's own locks, so a visit with a promised day, a sent reminder or a staff lock is never on it. The nightly run that does move visits is unchanged, and may still pair a customer's two visits (2026-11-28).

**Revisit if:** the week of picks looks right to the owner. Letting it move visits needs a new yes.
