# 2026-12-23: "How" lists only the ways a product goes down

**Decision:** Every completion screen (pest, lawn, lawn re-service, tree and shrub, the full form) and voice fill list only the application methods that fit the product. One rule reads the catalog: `methodsForProduct` in `shared/application-method.cjs`. Taurus: spot or perimeter. Weed killers and fungicides: spot or broadcast spray. Granules: granular only. Liquid fertilizer: broadcast spray. Baits, gels and stations: bait placement (and station check where the screen has it).

- The visit adds its own work: lawn insecticides broadcast, tree and shrub foliar and drench, mosquito fog and foliar, termite and other specialty visits drench and broadcast.
- Granular baits keep both bait placement and granular.
- A fertilizer the catalog calls neither granular nor liquid keeps both, Granular first.
- A method set on the product in the catalog, and the one already on the row, always show.
- Dusts, foams, injections, wood treatments and anything the catalog does not describe keep the full list.
- Voice fill does not fill a way that does not fit; it adds a "check this".

**Context:** The owner saw Bait placement and Granular offered on Taurus SC and asked for the list to match how each product is used, "collectively throughout for all products".

**Revisit if:** technicians need a way that is not listed. Set it on the product in the catalog first.
