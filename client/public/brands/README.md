# Vendor logos

Each file comes from the vendor's own website, or its own YouTube channel where the site refuses automated downloads (SiteOne, DoMyOwn), unaltered. `client/src/lib/brandLogos.js` maps a vendor to its file, and `BrandLogo` shows it on a white tile. A vendor with no file shows its first letter. Integration logos stay in `../integrations`.

Fetched: 2026-12-22.

| File | Vendor | Source URL |
| --- | --- | --- |
| `amazon.ico` | Amazon | `https://www.amazon.com/favicon.ico` |
| `bwi.ico` | BWI Companies | `https://www.bwicompanies.com/favicon.ico` |
| `chemical-warehouse.png` | Chemical Warehouse | `https://chemicalwarehouse.com/cdn/shop/files/Chemical_Warehouse_logo_final_0318-removebg-preview_with_white_CW_logo_letters_180x180.png?v=1765489984` |
| `diy-pest-control.png` | DIY Pest Control | `https://diypestcontrol.com/media/favicon/stores/1/favicon.png` |
| `domyown.jpg` | DoMyOwn | `https://www.youtube.com/@domyown` (channel picture) |
| `ewing.ico` | Ewing | `https://www.ewingoutdoorsupply.com/favicon.ico` |
| `forestry-distributing.ico` | Forestry Distributing | `https://www.forestrydistributing.com/favicon.ico` |
| `gci-turf-academy.png` | GCI Turf Academy | `https://gciturfacademy.com/cdn/shop/files/gciturfacademy-logo-400_180x.png?v=1614030323` |
| `gemplers.png` | Gemplers | `https://gemplers.com/cdn/shop/files/Favicon-Retail_updated_2_180x180.png?v=1795557579` |
| `geoponics.ico` | Geoponics | `https://geoponicscorp.com/wp-content/themes/geoponicscorp/favicon.ico` |
| `golf-course-lawn-store.png` | Golf Course Lawn Store | `https://golfcourselawn.store/cdn/shop/files/favicon_1_180x180.png?v=1614349360` |
| `helena.png` | Helena | `https://www.helenaagri.com/apple-touch-icon.png` |
| `intermountain-turf.jpg` | Intermountain Turf | `https://www.intermountainturf.com/cdn/shop/files/favicon_96x96.jpg?v=1723524966` |
| `keystone-pest-solutions.ico` | Keystone Pest Solutions | `https://www.keystonepestsolutions.com/favicon.ico` |
| `mypestwarehouse.jpg` | MyPestWarehouse | `https://mypestwarehouse.com/cdn/shop/files/mypestwarehouse-shield.png?v=1792185759&width=180` (fetched 2026-12-26) |
| `reinders.png` | Reinders | `https://www.reinders.com/media/favicon/stores/1/favicon.ico` |
| `seed-world-usa.png` | Seed World USA | `https://www.seedworldusa.com/cdn/shop/files/SeedWorld-Logo_180x180.png?v=1614302276` |
| `seedbarn.png` | SeedBarn | `https://seedbarn.com/cdn/shop/files/seed_barn_favicon_180x180.png?v=1796939610` |
| `siteone.jpg` | SiteOne | `https://www.youtube.com/@SiteOneLandscapeSupply` (channel picture) |
| `solutions-pest-lawn.ico` | Solutions Pest & Lawn | `https://www.solutionsstores.com/static/version1797642359/frontend/Akeans/dermava/en_US/Magento_Theme/favicon.ico` |
| `sprinklerjet.png` | SprinklerJet | `https://www.sprinklerjet.com/wp-content/uploads/cropped-icon-192x192.png` |
| `sticker-mule.png` | Sticker Mule | `https://www.stickermule.com/home/_next/static/shared/frontend/static/apple-touch-icon-152x152.3fd5e445ca882c76.png` |
| `target-specialty.png` | Target Specialty Products | `https://www.target-specialty.com/media/favicon/stores/1/favicon-48x48.png` |
| `veseris.png` | Veseris | `https://veseris.com/media/favicon/stores/1/apple-icon-57x57.png` |
| `walmart.ico` | Walmart | `https://www.walmart.com/favicon.ico` |

# Payee logos (money screens)

`client/src/lib/moneyBrands.js` maps a payee to its file, and `PayeeName` shows it. Unknown payees and people have no logo. Costco and The Home Depot are also vendors, so `brandLogos.js` uses their files too.

From the company's own website, unaltered. Fetched: 2026-12-22.

| File | Company | Source URL |
| --- | --- | --- |
| `7-eleven.ico` | 7-Eleven | `https://www.7-eleven.com/favicon/favicon-us.ico` |
| `ace-hardware.ico` | Ace Hardware | `https://www.acehardware.com/favicon.ico` |
| `capital-one.png` | Capital One | `https://www.capitalone.com/assets/shell/apple-touch-icon.png` |
| `circle-k.ico` | Circle K | `https://www.circlek.com/profiles/custom/ck/themes/circlek/favicon.ico` |
| `costco.svg` | Costco | `https://www.costco.com/favicon.ico` |
| `fpl.ico` | FPL | `https://www.fpl.com/etc.clientlibs/fplgp/clientlibs/clientlib-base/resources/favicon.ico` |
| `harbor-freight.ico` | Harbor Freight | `https://www.harborfreight.com/favicon.ico` |
| `home-depot.ico` | The Home Depot | `https://www.homedepot.com/favicon.ico` |
| `lowes.ico` | Lowe's | `https://www.lowes.com/favicon.ico` |
| `office-depot.ico` | Office Depot | `https://www.officedepot.com/images/us/od/favicon.ico` |
| `racetrac.ico` | RaceTrac | `https://www.racetrac.com/favicon.ico` |
| `staples.ico` | Staples | `https://www.staples.com/favicon.ico` |
| `t-mobile.ico` | T-Mobile | `https://www.t-mobile.com/favicon.ico` |
| `wawa.ico` | Wawa | `https://www.wawa.com/favicon.ico` |

From the CC0 icon packages `simple-icons` 16.41.0 (one shape in the brand's listed color) and `@iconify-json/logos` 1.2.21 (`adobe`, `microsoft`, `slack`):
`adobe`, `american-express`, `att`, `autozone`, `bank-of-america`, `chase`, `cursor`, `dropbox`, `elevenlabs`, `fedex`, `fiverr`, `godaddy`, `mailchimp`, `microsoft`, `namecheap`, `paypal`, `quickbooks`, `sams-club`, `semrush`, `shell`, `slack`, `target`, `thumbtack`, `uber`, `ups`, `upwork`, `usps`, `verizon`, `wells-fargo`, `yelp`, `zoom` (all `.svg`).

# Maker logos (equipment, products, sprinkler timers)

`client/src/lib/makerBrands.js` maps a maker to its file, and `MakerName` shows it. LESCO is SiteOne's own brand and uses `siteone.jpg`.

From the maker's own website, or its own YouTube channel where the site could not be read, unaltered unless noted. Fetched: 2026-12-22. A maker without a file here gets its first letter.

| File | Maker | Source URL |
| --- | --- | --- |
| `arborjet.png` | Arborjet | `https://arborjet.com/wp-content/uploads/2024/10/ae_ic2-150x150.png` |
| `atticus.png` | Atticus | `https://atticusllc.com/wp-content/uploads/2020/06/favicon.png` |
| `basf.png` | BASF | `https://www.basf.com/assets/favicons.v1/apple-touch-icon-180x180.png` |
| `brandt.png` | BRANDT | `https://brandt.co/favicon.ico` |
| `control-solutions.ico` | Control Solutions | `https://www.controlsolutionsinc.com/hubfs/Controlsolutions%20November2017/image/favicon.ico` |
| `ecolawn.jpg` | Ecolawn Applicator | `https://www.youtube.com/@EcolawnApplicator` (channel picture) |
| `envu.png` | Envu | `https://www.envu.com/favicon.ico` |
| `flowzone.jpg` | FlowZone | `https://www.youtube.com/@FlowZoneSprayer` (channel picture) |
| `fmc.png` | FMC | `https://www.fmc.com/themes/custom/fmc_corp/images/favicons/apple-touch-icon.png` |
| `mgk.png` | MGK | `https://www.mgk.com/wp-content/uploads/2019/03/cropped-cropped-MGK-2011_Logo_4C-01-180x180.png` |
| `nufarm.jpg` | Nufarm | `https://www.youtube.com/@NufarmAmericas` (channel picture) |
| `rachio.png` | Rachio | `https://rachio.com/favicon.png` |
| `rain-bird.ico` | Rain Bird | `https://www.rainbird.com/favicon.ico` |
| `syngenta.png` | Syngenta | `https://www.syngenta-us.com/favicons/apple-touch-icon.png` |
| `bg-equipment.jpg` | B&G Equipment | `https://www.target-specialty.com/media/wysiwyg/bg2.jpg` (from distributor Target Specialty) |
| `classen.jpg` | Classen | `https://www.youtube.com/@ClassenTurfSolutions` (channel picture, margin cropped) |
| `hannay.jpg` | Hannay Reels | `https://www.youtube.com/@HannayReels1933` (channel picture) |
| `hunter.jpg` | Hunter | `https://www.youtube.com/@Hunter_Landscape_Irrigation` (channel picture) |
| `orbit.jpg` | Orbit | `https://www.youtube.com/@orbitsprinklers` (channel picture) |
| `quali-pro.png` | Quali-Pro | `https://www.controlsolutionsinc.com/hubfs/Quali-Pro-logo-green.png` |
| `southern-ag.png` | Southern Ag | `https://southernag.com/wp-content/uploads/2020/02/souther-ag-new-logo-2023.png` (cropped to the symbol) |
| `udor.jpg` | Udor | `https://www.youtube.com/@udorspa1130` (channel picture, margin cropped) |
| `aquatrols.jpg` | Aquatrols | `https://www.youtube.com/@Aquatrols` (channel picture, resized; fetched 2026-12-23) |
| `espoma.jpg` | Espoma | `https://www.espoma.com/wp-content/uploads/2026/01/cropped-icon-180x180.jpg` (fetched 2026-12-23) |
| `gowan.jpg` | Gowan | `https://www.youtube.com/@GowanCompany` (channel picture, resized; fetched 2026-12-23) |
| `hydretain.jpg` | Hydretain | `https://www.youtube.com/@Hydretain` (channel picture, resized; fetched 2026-12-23) |
| `ohp.ico` | OHP | `https://www.ohp.com/ohp_favicon.ico` (fetched 2026-12-23) |
| `valent.png` | Valent | `https://www.valent.com/wp-content/uploads/2026/04/cropped-favicon-180x180.png` (fetched 2026-12-23) |

From `simple-icons` 16.41.0 (CC0), in the brand's listed color: `ford.svg`, `honda.svg`.
