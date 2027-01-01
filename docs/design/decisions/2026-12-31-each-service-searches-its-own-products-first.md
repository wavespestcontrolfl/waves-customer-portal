# 2026-12-31: Each service searches its own products first, and a trench job opens on Taurus SC

**Decision:** The product search on a Complete sheet lists that service's own products. Any other product that matches waits behind More.

| Service | Its products |
| --- | --- |
| Mosquito | Those tagged mosquito in Inventory, Suspend Polyzone and, since 2027-01-01, Adjourn SC among them |
| Termite treatment, and a WDO inspection that treated | Those tagged termite, without stations and cartridges |
| Termite stations | The stations, cartridges and HexPro |
| Before a slab | Taurus SC, Navigator SC, Termidor SC, Bora-Care. Not Crosscheck Plus |
| Rodent bait | The bait blocks. Traps and glue boards stay off |
| Tree and shrub | Those tagged tree and shrub, now with the palm feeds, 13-0-13, the T&O micronutrients, Imidacloprid 2F T&O and NutriRoot |
| Palm injection | Arborjet's trunk injections |
| Lawn | As before, without the palm feeds and the injections |
| Pest | Pest products. One tagged only for lawn, trees or palms waits behind More |

- **A trench or rod job opens on Taurus SC.** Termidor SC is the next card, off. A tap on it takes the place of Taurus. Both mix at 0.8 fl oz per gallon, so the amounts do not change.
- **A lawn re-service** still searches every product: it can put down an ant bait.
- **The WDO form and the slab certificate** have no More button: when nothing of the service's own matches what is typed, the other products show. A typed name still works.

**Context:** Owner, 2026-12-31: products "need to be specific to the service itself, so we're not putting products from lawn into pest". He asked to see each list, then answered "all good on the products, open trench jobs on Taurus".

**Reasoning:** The lists follow the Service lines set in Inventory, so a new product joins its service when the office tags it. `fast-complete-products.js` (`LANES`) holds only what that tag cannot tell.

**Replaces:** "Termidor SC for trench and rod" in [the termite gallons decision](2026-12-26-termite-products-gallons-from-the-estimate.md), and Crosscheck Plus as a suggested slab product on the certificate.

**Revisit if:** a product is missing from its service. Check its Service lines in Inventory first.
