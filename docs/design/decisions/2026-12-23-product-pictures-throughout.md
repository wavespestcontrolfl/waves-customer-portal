# 2026-12-23: Product pictures beside product names, on every staff screen that lists products by id

**Decision:** Truck Load, Inventory's Add to the list, the Job Card, tank sheets, the lawn and tree & shrub mix sheets,
Complete Service's product editors and the label picker show the product's picture (40 to 44px), for the office and technicians.

**Why:** The owner: "the pictures need to be throughout" and "we need all images for all products" (2026-12-23).

**How:** `ProductPhotoById` reads every picture once from `GET /api/admin/inventory/photos` and shares it. The office's own
photo wins over the starter picture. A product with neither shows nothing: never another product's picture, a logo or a drawing.
Customer pages keep the in-house renders.

**Later the same day:** "every place they are not." The shopping list, price approvals, vendor price updates, products to map, Forecast, Limits, Units, Facts, Usage, the mosquito
sheet, the full completion form, the protocol mix card and the stops on the Truck page show it too. `BesideProductPhoto` keeps
the picture's space when a product has none, so names line up. The WDO and pretreatment form, selects, dialogs, customer
pages and compliance records stay without pictures.
