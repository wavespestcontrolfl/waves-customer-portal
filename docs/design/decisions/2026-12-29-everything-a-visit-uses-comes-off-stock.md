# 2026-12-29: Everything a visit uses comes off stock, on every form

**Decision:** Owner, shown what still did not come off: "Okay, we need to fix the ones that doesn't come off." This closes what [yesterday's decision](2026-12-28-what-a-visit-uses-comes-off-stock.md) left open.

- **Gallons on the full form:** a lawn spot spray has "Gallons sprayed", as the short sheet does. The total is the rate, over the water it goes in, times the gallons. Celsius goes in 1 gal per 1,000 sq ft alone and 2 with Certainty, so 1 gallon is 0.085 oz alone and 0.0425 oz in the mix. A total typed by hand replaces the gallons.
- **A gallon of a powder:** a dry product's total is in oz, g or lb only. If gallons of one are still sent, nothing comes off and Inventory's Missed tab lists it. Before, 1 gallon took off 128 oz.
- **Full form materials:** the short sheet's lines, with the Victor traps used or put back on a trap check first in the list.
- **More visits have lines:** glue boards on regular pest visits and pest re-services; screws and washers on trapping with no sealing.
- **Zip ties are gone, screws and washers are two lines:** owner, "We don't use zip ties" and "Screws, washers need to be on separate sections." The zip ties had been listed to tie a trap down by its screw hole. They are off the gear line, the rodent kit checklist and the two trapping steps too, which now say to screw every trap down. ASI 502 is now called "Silicone, on metal" (it was "Metal sealant").
- **Yard sign, stake and sticker:** they come off every visit they are set for. They had shared `GATE_AUTO_REORDER` with the restock requests, and that is off. The gate now covers the requests only. One with none on hand is skipped, so its count stops at zero. What they cost now counts in each visit's job cost.
- **Slab pre-treat:** closing the certificate takes off the concentrate in its gallons, from the ounces per gallon in `shared/termite-pretreat-rates.json`. Another strength is in proportion.

**Reasoning:** The sheets share one list, one gallon rule and one writer of stock, so a visit takes off the same amount whichever form closes it.

**Not covered:** Bora-Care, Trelona and Premise 2 on a certificate have no ounces per gallon on file, so they are listed as missed. A General Appointment and a WaveGuard setup record no product. A product never counted, or a blank amount, is still listed as missed. Past visits are not changed.

**Revisit if:** restock requests are turned on, or glue boards are used on another service.
