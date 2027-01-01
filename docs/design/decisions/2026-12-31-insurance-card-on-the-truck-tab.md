# 2026-12-31: The truck's insurance card opens from the Truck tab

**Decision:** Schedule, Truck has an Insurance button. It opens the insurance card of the signed-in person's own truck, for a technician and for an admin who has a truck.

**Context:** Owner, 2026-12-31: "if we get pull over and when they want to see our ID card, can we go in the portal and see these?" Uploaded company files are admin only, and that list also holds private staff files.

**How it works:**
- The office picks the vehicle on an insurance file, in Staff, Documents.
- The truck comes from the login. The newest insurance file on that truck that is not archived opens, through a link that works for five minutes (`server/services/truck-insurance.js`).
- The list of company files stays admin only. No other truck's card and no other kind of file can be reached this way.

**Revisit if:** a truck needs more papers than its insurance card, such as its registration.
