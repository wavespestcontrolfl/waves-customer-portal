# 2026-12-28: The termite pre-treat is a step-by-step card

The owner found the written pre-treat steps too long for a technician at a job site, went through four mockups, and said to build the card.

- One card (`client/src/components/protocols/PretreatCard.jsx`) on the booked visit and in the SOP library, the same for office and technician.
- First the job: Footers, Slab or Outside. Then Bring, Check, Mix, Spray and Finish.
- Only the boxes that job needs. The slab size and the product come from the estimate when it has them.
- 10 gallons or less goes in the FlowZone backpack, more goes in Tank #2.
- Mix amounts round up to a tenth of an ounce, so a fill is never weaker than the label. A last fill under a quarter of the sprayer is shared with the one before it, so it is never much stronger either.
- Label facts per product are in `server/services/pretreat-card.js`. The mix is `client/src/lib/termitePretreatRates.js`, the certificate's own.
- LESCO Crosscheck Plus is in it but off (`GATE_PRETREAT_CROSSCHECK`) until the office confirms it is on Florida's new-construction list. A job sold with it shows no amounts and says to call the office.
- Left open: the low-pressure tip, and how to treat the thick edge of a one-pour slab.
- A finished visit keeps the words saved that day. The PDF keeps the full written steps.
