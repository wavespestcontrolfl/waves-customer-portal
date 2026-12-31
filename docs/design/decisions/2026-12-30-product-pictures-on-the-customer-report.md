# December 30, 2026: The customer's report shows our own product pictures

**Decision:** On the customer's service report, a product's picture sits beside its name. The picture has no white box: the card's own color shows behind the product.

- Only our own pictures, never a shop photo ([staff screens](2026-12-23-product-pictures-throughout.md) keep those). There are seven: Taurus SC, Tekko Pro, Scion, Celsius WG, Arena 50 WDG, the Trelona station and the LESCO turf fertilizer bag.
- A product without one shows its name alone, as before. It never borrows another product's picture. The LESCO bag stands for LESCO granular turf fertilizers only, not a palm or liquid one, or one with a weed killer in it.
- The products come from Complete service. Nobody taps anything more.

**Context:** The owner saw the report with and without pictures and said "yes, that's fine", then asked for the white behind the product to be the page's background instead.

**How:** `client/src/lib/reportProductPictures.js` matches the product's name. The pictures in `client/src/assets/report-products` are cut from `server/assets/product-images`, 216px, with a clear background.

**Revisit if:** we make pictures of more products. Add the cut-out and its name there.
