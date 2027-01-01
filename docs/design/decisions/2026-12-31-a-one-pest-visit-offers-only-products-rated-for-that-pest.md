# 2026-12-31: A one-pest visit offers only products rated for that pest

**Decision:** On a cockroach, flea, bed bug, bee and wasp or fire ant visit, and on a re-service for German roaches, ants or spiders, the Complete sheet's cards are the visit card's own products plus the counted pest products whose label names that pest. Every other product stays in the search. On these visits a tab with no product in it does not show. A general pest visit keeps the whole shelf.

- **German roaches are inside work.** A label that puts cockroaches only outside, under slabs or in crawl spaces (Bifen XTS, Cyper TC), or names only the big outdoor roaches (Taurus, Navigator), is offered on an American or palmetto roach visit and not on a German roach visit.
- **A label that leaves fire ants out** (Onslaught, Gentrol Complete, Dominion, DominAnt) is not offered for fire ants.
- **In a vehicle,** only the card's own products: a label's directions for a home do not cover a car.
- **An add-on for another pest** brings that pest's products too. A general pest add-on brings the whole shelf back.

**Context:** Owner, 2026-12-31, on a Cockroach Treatment: "The solutions we're listing need to be rated for the specific insects." Asked which visits, he chose "Yes, all one-pest visits".

**Reasoning:** The ratings are in `server/config/product-label-facts.js` (`TREATS`), by EPA number, read from each label on 2027-01-01. EPA's own pest index is not enough: it has no pests at all for Antapex. They are not in the catalog's `target_pests`, because that field also fills in the Targets a customer reads on the report.

**Adds to:** [the product cards](2026-12-30-works-on-and-mix-with.md). The rule that only pest products somebody has counted get a card still stands.

**Revisit if:** a pest product is added to Inventory. Until its label is read into `TREATS`, one-pest visits show it in the search only.
