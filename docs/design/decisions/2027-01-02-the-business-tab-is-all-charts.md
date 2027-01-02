# 2027-01-02: The Business tab is all charts

**Decision:** Every number on Dashboard, Business that has something to compare with is a chart card with one look: the point in one sentence, one gray line, then the chart. Numbers with nothing to compare share one card of boxes. Cards on one subject are one swipe row on a phone. The period is a drop-down.

**Context:** The tab mixed four looks: number tiles with rings, bars and small lines, cards with a label for a title, boxes, and two chart libraries. The owner asked why the cards did not match and approved this look from pictures, with one change of words: Today counts leads that are "booked". The Growth funnel keeps "won", because it counts something else, the jobs completed.

**Reasoning:**

- A missed goal, a loss and a number that could not be read always stand above their swipe row. Nobody should have to swipe to find a problem.
- A number that could not be read keeps its card, with a dash. A month with no figure is a gap in the line.
- Fewer than five jobs, leads or invoices give no verdict, no goal and no comparison.
- A comparison is shown only when both sides were worked out the same way. The daily figures are stored as they were counted on their day, and several formulas changed in December 2026. `COMPARABLE_FROM` in `tile-charts.js` names the first day each can be compared with. Until then the card shows today's number and the goal, or the number stands in a box when it has no goal: one full bar alone proves nothing. From March 2, 2027 every date in the list is out of reach and the list can go.
- This month against last month claims no "up" or "down" on a day the shorter month did not have.

**Revisit if:** a stored figure's formula changes again (add its first comparable day to the list), or the owner wants a section's cards in another order.
