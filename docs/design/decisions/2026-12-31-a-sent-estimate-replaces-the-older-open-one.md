# 2026-12-31 — A sent estimate replaces the older open one for the same address

**Decision:** When an estimate reaches a customer, their older open estimate for the same address is archived, and its link opens the new one. Restoring the old estimate undoes it.

**Context:** A customer was sent an estimate, then a second one with a discount. Both stayed open, both links worked, and the customer had two prices for one job (owner 2026-12-31: "Yes" to "a new sent estimate replaces the older open one for the same address, and the old link opens the new one").

**Reasoning:** The customer keeps one live price, and a link they already saved still lands somewhere useful. The Archive button's own code does the archiving, so an estimate holding a deposit is refused the same way. There is no time window: an open estimate is replaced whenever a newer one for that address is sent. Accepted, price-locked, grouped, commercial, new-home and plan-restart estimates are never replaced. The new estimate must price every service the old one priced, so a lawn estimate does not close a pest estimate.

**Revisit if:** staff want a different label than Archived for a replaced estimate, or two open estimates for one address on purpose.
