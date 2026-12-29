# 2026-12-29: The lawn Complete sheets warn about the summer fertilizer ban

**Decision** On a lawn visit and a lawn re-service, a product with nitrogen or phosphorus shows one red line under the products: "Fertilizer ban June 1 to September 30: no nitrogen or phosphorus on lawns." In the City of North Port it starts April 1. It never blocks: the product stays on and the visit completes.
**Why** Owner, asked whether the lawn sheet should warn the technician: "Yes, a warning that doesn't block them." Chelated Iron Plus is 12-0-0 and its name does not say so.
**Changes** Product warnings are off on the technician's screens (owner 2026-12-28, "Product warnings would be only admin"). This one shows anyway; the rest stay off.
**How** `server/services/lawn-nitrogen-ban.js` decides from the visit's address and date. An address with no county on file is warned for the county dates.
**Revisit if** A county changes its dates, or a new fertilizer has nitrogen its name does not show.
