# 2026-12-28 — Truck care is 15% of the monthly score, once the technician signs for it

**Decision:** The score is return visits 28, arrival 23, product use 23, truck care 15 and close-out 11. Truck care is the share of the month's weekly truck checks and two photo sets done on time. It starts for each technician in the first full month after they sign the letter that says so. Until then the old weights (33, 27, 27, 0, 13) stand.

**Context:** Truck was 15% in the November 27 plan and went to 0% when the code was matched to Offer Letter v11. The owner chose 15% again on 2026-12-28. A score under 80 lowers the next month's commission rate.

**Reasoning:**
- What a check finds never moves the score, so nobody loses by reporting a problem.
- A task counts only if the technician was asked for it: a shift that week, the check due before a day they worked, and a truck. A week belongs to the month its Sunday is in.
- The owner can excuse a missed task (truck in the shop, app down). Each excuse leaves an audit record.
- The signed day cannot move once truck care counts.
- Overdue oil changes are not scored. Nothing records that the technician was given time to do one, and the letter only counts those.
- The photo check that a model reads (`GATE_TECH_TRUCK_PHOTO_CHECK`) no longer feeds the score. It stays off.

**Revisit if:** technicians change trucks often. The portal does not keep who had which truck on past days.
