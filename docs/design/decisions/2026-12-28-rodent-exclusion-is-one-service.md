# 2026-12-28 — Rodent Exclusion is one service

**Decision:** Owner, 2026-12-27: "Like rodent trapping, just one, rodent exclusion, one, rodent sanitation, one."

- "Rodent Exclusion & Trapping" leaves the list. Rodent Exclusion and Rodent Trapping are each sold on their own, and a quote can carry both.
- It joins `REMOVED_SERVICES`, under the same rules as the [first ones](2026-12-28-services-taken-off-the-list.md). Prices, sent quotes and booked visits stay.
- Its key, `rodent_exclusion`, is also the estimate engine's name for exclusion work. That work already books as `rodent_exclusion_only`, and typing "Rodent Exclusion" means the one that is sold.
- The website may still send the old key. It stays a request for a price.
