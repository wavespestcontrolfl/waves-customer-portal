# 2026-12-26: "Look for" is split into lawn, palms, and shrubs, from the owner's own list

**Decision:** A stop's "Look for in December" starts with the owner's scouting list for that service, in his order. A lawn stop shows one list. A tree & shrub stop shows Palms, then Shrubs and hedges, each with its own first five and its own "Show all". The rest of the approved Pest ID problems that peak that month follow.

**Context:** The owner sent a list of lawn, palm and shrub problems with priorities and seasons, and asked for them in "Look for", divided by service, with pictures. Most were already approved in Pest ID, but a December tree & shrub stop showed two. The list left out nutrient shortages, diseases referred to a specialist (Ganoderma, lethal bronzing, Fusarium wilt), and pests with no peak month (mealybug, tea scale).

**Reasoning:**
- The list is `server/data/stop-look-for.json`. It only names approved entries, so a draft on it stays hidden until it is approved.
- An item with no months shows all year. One with months shows then and in its own peak.
- Ganoderma and lethal bronzing sit in the first five for palms, above iron and boron, because missing them costs a palm and can be a safety risk.
- The priority percentages are training weights, not measured rates, so the screen uses their order and never shows the numbers.

**Changes:** the ordering in `2026-12-23-stop-shows-what-to-look-for.md`. The field-check order still applies to the problems after the owner's list.

**Revisit if:** technicians skip the palm list on properties with no palms, or 100 recorded cases per service show a different order.
