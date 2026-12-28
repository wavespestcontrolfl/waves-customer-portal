# December 28, 2026: a Diagnose answer shows our equipment, and orders what we do not have

**Decision:** Under where a product goes, each Diagnose answer shows the tool that puts it down, with its picture. Where either of two tools does it, both show; if we have only one, that one shows. A tool that is not in Equipment says so in red and has Order, which puts it on the Order list by its name. A product with no stock unit is ordered the same way. Use is the one yellow button on an answer; Order is white. The office can also add an item that is not listed on the Order screen, with + Item. Its own line rings nobody; a technician's still rings the office. Nothing is bought until a person buys it.

**Context:** The owner, 2026-12-28: "with a list of product and or a piece of equipment that we don't have, we should be able to order it", and "see what professionals do for all these". Before this only a technician could put an unlisted item on the list, and two better products, Kieserite and Extinguish Plus, could not be ordered at all.

**Reasoning:** The pairings are the owner's, checked against labels, universities and pro suppliers. They sit in `server/services/diagnose-gear.js`, not in the answers, because an approval holds an answer's words and changing them would send all of his approvals back to him. A failed Equipment read calls nothing missing, so nobody orders what is on the truck.

- The Advion insect granule goes on by hand spreader. Its 1 lb shaker bottle may not be refilled. The lawn program's mole cricket step says hand spreader too.
- Silverfish bait goes in with the bulb duster: its label names a bulb applicator for cracks.
- Iron goes on from a bucket because it stains, and root rot product is poured on top of the soil. Scale and whitefly products may go by soil injector or bucket.
- Lawn spots show the FlowZone first: chinch bugs need at least 2 gallons per 1,000 sq ft and the B&G holds 1.

**Revisit if:** we buy a hand shaker, or a mist blower is checked against the shrub and palm labels.
