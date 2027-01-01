# Vendor Codes

Stable integer codes for referencing vendors in seed migrations. The UUID `vendors.id` is the FK; the `code` is the stable human-readable handle. If a vendor is renamed or replaced, edit the vendor row — the code stays.

Codes assigned in original insertion order from `20260401000019_inventory.js:50-73`. Do not reorder. Append new vendors with `code = 36, 37, ...` (24 = Gemplers, seeded by `20260903000020_supplies_auto_reorder.js`; 25 = Sticker Mule, seeded by `20260903000030_vendor_orders.js`; 26 = Walmart Business, seeded by `20261214233000_seed_walmart_business_vendor.js`).

| Code | Vendor                    | Type                  |
|------|---------------------------|-----------------------|
| 1    | SiteOne                   | primary               |
| 2    | Amazon                    | online                |
| 3    | Solutions Pest & Lawn     | online                |
| 4    | DoMyOwn                   | online                |
| 5    | Forestry Distributing     | online                |
| 6    | Chemical Warehouse        | online                |
| 7    | Seed World USA            | online                |
| 8    | Intermountain Turf        | online                |
| 9    | Keystone Pest Solutions   | online                |
| 10   | Veseris                   | distributor           |
| 11   | Ewing Outdoor Supply      | distributor           |
| 12   | GCI Turf Academy          | online                |
| 13   | DIY Pest Control          | online                |
| 14   | SprinklerJet              | online                |
| 15   | SeedBarn                  | online                |
| 16   | Reinders                  | distributor           |
| 17   | Sun Spot Supply           | removed 2026-12-22, do not reuse |
| 18   | Golf Course Lawn Store    | online                |
| 19   | Geoponics                 | manufacturer_direct   |
| 20   | Target Specialty Products | distributor           |
| 21   | BWI Companies             | distributor           |
| 22   | Helena Agri-Enterprises   | distributor           |
| 23   | TruGreen                  | removed (a competitor), do not reuse |
| 24   | Gemplers                  | online                |
| 25   | Sticker Mule              | online                |
| 26   | Walmart Business          | online                |
| 27   | Costco                    | online                |
| 28   | MyPestWarehouse           | online                |
| 29   | Jiffy                     | online                |
| 30   | WebstaurantStore          | online                |
| 31   | A to Z Lawn Supply        | online                |
| 32   | Pest Control Superstore   | online                |
| 33   | Great Lakes Marking Products | online             |
| 34   | A.G.E. Graphics           | online                |
| 35   | RND Signs                 | online                |

---

**Future parallel:** `products_catalog` uses name-based lookup (stable enough for branded chemicals like Bora-Care, Termidor SC). Revisit a `product_code` column if the catalog grows past ~50 products or rename churn begins.
