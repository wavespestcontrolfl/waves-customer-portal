# 2026-12-30 — A lawn spray is entered by any one of three numbers

**Decision:** On the lawn Complete sheet the technician enters the amount, the gallons or the square feet, and the other two fill in. The last one entered wins, for every product in the tank, each at its own rate. A granule has pounds and square feet.

**Context:** Owner, 2026-12-30: yes to the whole job. At 1 fl oz and 2 gallons per 1,000 sq ft, 1.5 fl oz, 3 gallons and 1,500 sq ft are the same answer. Before this, picking gallons cleared the square feet and the visit was saved as the whole lawn.

- **Worked-out square feet** read "about 1,500" and can be typed over. They come from the water rate or the product rate on file. With neither, the box stays empty: the usual 2 gallons per 1,000 is never used for an area.
- **Different mix** is a switch on each tank: amounts and gallons are entered apart, and no square feet are worked out. The amounts start at what was showing; gallons and square feet nobody entered do not come along. A granule has the same switch, named **Different rate**.
- **More than the lawn** warns and never blocks. The record holds the lawn's own size, so the rate reads as high as it was.
- **On the record:** what was typed and what was worked out are beside the visit (`structured_notes.lawnSprayEntries`), with no new column. A whole-lawn spray's or a granule's worked-out feet are its `area_value`; a spot spray's are only in the notes. Gallons worked out from an amount or square feet are not saved as sprayed; the ones a spot spray opens with still are, as before.
- **Who reads an estimate:** never the customer, on the report or in its wording. The protocol check does not count it as proof of the right rate, the re-service sheet does not start from it, and the state export says "Area Estimated".

**Replaces:** "Picking gallons clears it" in [seven sections](2026-12-30-lawn-products-in-seven-sections.md), and the exact amount being only behind "Other".

**Revisit if:** technicians turn on Different mix on most visits.

## Lawn re-services and the bed feed

- The lawn re-service sheet works the same way. Each product is its own tank, and a weed mix is one tank. Last visit's square feet and the lawn's own size are only a start: any entry replaces them.
- The 13-0-13 bed feed goes by its pounds or its square feet, at 0.75 lb per 100 sq ft. That is also the county limit, so worked-out square feet never count as checked. The pounds are judged over the home's beds, and with no bed size on file the office gets the "not checked" review.

## Pest, mosquito and tree & shrub sprays: two numbers

The same day's yes covers these sheets. Each spray shows its gallons and its amount, and the last one entered works out the other at the
strength the line shows (`client/src/lib/amount-gallons.js`).

- **One tank, one answer.** Products mixed in one tank follow the number entered for any of them.
- **No strength on file:** nothing is worked out. More Taurus than the house tank takes may be a stronger mix, so it gives no gallons.
- **Worked-out gallons are not sprayed gallons.** Only gallons someone entered are recorded as `sprayedGallons` (#10854). Worked-out ones
  go in the visit notes (`lawnSprayEntries`) as worked out.
- **Different mix** keeps the two numbers apart. The strength recorded is then the amount over the gallons, so label warnings still show.
- **No square feet** on these sheets.
- **Left out:** termite soil treatments, Bora-Care, baits, dusts, stations and the full form.
