# 2026-12-24: Products to buy say which services use them

**Decision:** Every product under "Needed for visits" and "Running low" names the services that use it, such as "For lawn care". A product no protocol names is in a list of its own under them, "Not in a protocol", with the visits it was recorded on in the last year when there are any.

**Context:** A lawn insecticide in no protocol showed as low, and nothing on the screen said why it was there or what it was for. The owner asked for products to be linked to specific services before anything else.

**Reasoning:** The link is read from the protocols each time (`server/services/product-services.js`), by the same matching the Job Card uses, so nobody keeps a second list. The typed "Service lines" on a product stay as they are: they decide which sheets list it, and many name a line no protocol backs up.

A supply every visit leaves (a yard sign) belongs to no protocol by nature, so it stays under "Running low". Rat traps and the attractant count as rodent products: the visit's gear list names them (`server/services/visit-gear.js`).

**Revisit if:** the owner wants products outside every protocol not offered at all.

Later the same day the owner asked for Add all full width under the products (2026-12-24-estimate-filters-all-in-view.md). The cart has
it once, under the three lists. The Truck page shows one product at a time and has none.
