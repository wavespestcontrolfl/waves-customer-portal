# 2027-01-01: A free return visit is a cost of the service that caused it

**Decided:** on Pricing > Margins, a free return visit's cost is in the service whose visit it corrects (owner approved).

- The cause is the visit saved on the return (`scheduled_services.corrects_visit_id`). With none saved it is the newest finished visit that fits, by the same rule the callback count uses (`corrects-visit.js` `causesOf`).
- A return is not a visit of that service. The service keeps its own count, minutes, drive and products, so they still compare with the goal. The returns are one more line, "3 free returns", with their cost spread over the service's visits.
- A return stays in "Returns, cause unknown" when the office said it corrects none of the visits, when nothing fits, or when the service has no visit in the time shown, so no cost leaves the screen. Every service has a row ([one row a service](2027-01-01-margins-one-row-a-service.md)), so one with no goal carries its returns too.
- "What to check", Customers, and the price tools still list free returns by themselves.

**Supersedes:** "free returns in a row of their own" in [2026-12-28](2026-12-28-real-margins-by-service.md).
