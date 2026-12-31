# 2026-12-29: No fertilizer ban warning on the lawn Complete sheets

**Decision** The lawn visit and the lawn re-service no longer show "Fertilizer ban June 1 to September 30: no nitrogen or phosphorus on lawns." Like the other product warnings, nothing about the ban shows on the technician's Complete sheet.

**Context** The owner, 2026-12-29, the day the line went live: "We don't need this on the fertilizer ban." It reverses [the same day's decision](2026-12-29-lawn-fertilizer-ban-warning.md) and leaves "Product warnings would be only admin" (2026-12-28) with no exception.

**Reasoning** The line, its server check and their tests are removed, so nothing is left half on. What plans the visit is unchanged: a plan with nitrogen or phosphorus inside a ban is still blocked (`nitrogen_blackout`, `phosphorus_blackout`).

**Revisit if** a product with nitrogen or phosphorus is recorded on a lawn between June and September.
