# 2026-12-30: A product in Program says what it works on and what may share its tank

**Decision:** The pop-up of a product in Program has two more cards. **Works on** lists its pests, weeds or diseases. **Mix with** answers for every other spray of that visit: Never, Caution, No rule or Yes with a jar test, the strictest first, with why for a Never and a Caution. Any other product can be picked, in the program or not (owner: "go beyond our protocols"). The Mix pop-up and the tank sheets give the same answers.

**Context:** Owner: "can we mix Arena and Celsius, or Arena and surfactant, or Taurus and cross-checks, like based on their labels", to "expedite our sprays", then "we need to look at all inventory products, not just these. But start with our protocols."

**How an answer is made:**
- `server/config/product-label-facts.js` holds what each product's own label says, read from the EPA copy, by EPA number.
- Yes needs both labels to allow it, a place both may go, and watering that agrees. It always asks for a jar test.
- One watered in and one kept dry is a Caution, from the watering rules already in the catalog.
- Two of one kind is "Use one": the same active, two pyrethroids, two neonics, two growth regulators or two non-repellents (owner 2026-12-30: "we'd never use two IGRs together, I don't think, or two non-repellents").
- A repellent (pyrethroid) with a non-repellent (fipronil, dinotefuran) around the home is "Use two tanks". Labels allow it; trade advice is that the repellent undoes the non-repellent.
- A home product with a lawn or tree product is "different places", even when a label is silent.
- A label that says nothing leaves "No rule". It never reads as a yes.
- The label decides: where both labels allow it, the answer is not a house rule against it (owner 2026-12-30: "if the label allows mixing, you should be able to mix it"). So Tetrino is no longer "apply alone", here or in the lawn plan. Two of one kind and two tanks for a repellent stay, as the owner asked for them.
- A rule the office writes on Services, Mixing, Safety comes first. Only what a label forbids is added to it.
- Five pest pairs are written there as Never, from the pest program: Taurus or Navigator with Crosscheck, and any two of Onslaught, Demand and Crosscheck.

Every answer is a warning and blocks nothing (owner 2026-11-27).

**Reasoning:** A rule for every pair of 155 products could not be kept right. Facts for each product answer every pair, and a new product needs one line. The EPA copy is the approved label; the one on the jug can be older or newer, and it is the one to follow.

**Revisit if:** technicians see "No rule" often for a mix they use, or a jar test fails for a pair that says Yes.
