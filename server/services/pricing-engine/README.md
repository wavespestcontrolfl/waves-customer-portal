# Pricing Engine — Logic Inventory

Single source of truth for what this engine prices, how, and with what constants. All values are pulled from `constants.js` unless noted. Update this file when constants shift.

**Engine entrypoint:** `generateEstimate(input)` in `estimate-engine.js` → orchestrates per-service pricing in `service-pricing.js` → applies discounts via `discount-engine.js`.

**Public callers:**
- `server/routes/public-quote.js` — wavespestcontrol.com estimate and quote forms
- `client/src/pages/admin/EstimateToolViewV2.jsx` — admin estimate tool (full coverage), through `server/routes/property-lookup-v2.js`

---

## 1. Global Constants

| Constant | Value | Purpose |
|---|---|---|
| `LABOR_RATE` | $35.00/hr | Loaded wages + benefits + WC + vehicle + insurance |
| `DRIVE_TIME` | 12 min | Per-visit drive allowance baked into labor cost |
| `ADMIN_ANNUAL` | $51 | Per-service/yr admin overhead (billing, scheduling, CRM) |
| `MARGIN_FLOOR` | 35% | Margin REPORTING threshold for recurring lines (enforcement removed 2026-07-17 — owner ruling "forget all floors"; lawn enforced it again from 2026-10-26 until the owner removed it on 2026-11-02, "remove this") |
| `MARGIN_TARGET_TS` | 40% | Tree & Shrub admin-inclusive margin target (45% until the 2026-10-21 owner audit; DB-authoritative via `global_margin_target_ts`); `(annualDirectCost + ADMIN_ANNUAL) / (1 − target)` |
| `CONDITIONAL_CEILING` | $60 | Max conditional material/yr before reprice |
| `PROCESSING_ADJUSTMENT` | 1.00 | Retained no-op wrapper; checkout uses `computeChargeAmount` to add 2.90% only for confirmed credit funding |

**Service zones** (routing/metadata only; no pricing effect):

| Zone | Area | Pricing multiplier |
|---|---|---|
| A | Manatee/Sarasota core | 1.00 |
| B | Extended service area | 1.00 |
| C | Charlotte outskirts | 1.00 |
| D | Far reach | 1.00 |
| UNKNOWN | default | 1.00 |

**Urgency multipliers** (Routine is no-op):

| Urgency | Standard Hours | After Hours |
|---|---|---|
| SOON | 1.25 | 1.50 |
| URGENT | 1.50 | 2.00 |

**Property-type per-visit adjustments:** single_family $0, townhome_end −$8, townhome_interior −$12, duplex −$10, condo_ground −$18, condo_upper −$22.

---

## 2. Services Priced

Priced here does not mean sold. The engine keeps prices for services taken off sale so saved quotes replay. The list of those is `REMOVED_SERVICES` and `RETIRED_SALE_SERVICE_KEYS` in `retired-sale-catalog.js`.

| Service | Recurring? | One-Time? | Tier qualifier (WG)? |
|---|---|---|---|
| Pest Control | ✅ quarterly / bimonthly / monthly | ✅ | ✅ |
| Lawn Care | ✅ enhanced 9x / premium 12x (standard 6x is a hidden internal anchor; basic 4x retired) | ✅ per-treatment | ✅ |
| Tree & Shrub | ✅ standard 6x and 4x `four_x`, both on every new home quote for the customer to pick (`new-tree-shrub-offer.js`); instant prices show 6x (light retired 2026-09-24, 9x 2026-12-24) | — | ✅ |
| Palm Injection | ✅ (see the treatment table in §6; public quote is assessment-only) | — | ❌ flat credit in V1 only; $0 under `GATE_PALM_PRICING_V2` |
| Mosquito | ✅ Seasonal/Monthly | ✅ treatable area | ✅ |
| Termite Bait | ✅ new home quotes: the yearly plan (station setup, one yearly fee); businesses and saved quotes: quarterly monitoring billed per application (§8) | install or station setup | ✅ |
| Rodent | ✅ quarterly bait program + one-time trapping | — | ✅ bait program; trapping is separate |
| WDO Inspection | — | ✅ $150 to $275 by size and construction (§13) | — |
| Dead Rodent Removal (`GATE_DEAD_ANIMAL_REMOVAL`; see §9) | — | ✅ one fixed price per tier: easy reach $199, attic search $299, inside a wall or ceiling = custom quote; other rodent work does not lower it | — (no tier credit; takes the one-time recurring-customer perk like other rodent one-time lines) |
| Specialty (plugging, trenching, BoraCare, pre-slab Termidor, foam-drill, German roach, bed bug, flea, wasp, exclusion) | varies | mostly one-time | varies |

---

## 3. Pest Control

**Formula:** `max(floor, base + footprintAdj + additionalAdj + propAdj + ageAdj) × freqMult`

- `base` $112 (the $117 v4.3 anchor minus the light-tree-density $5 fold, owner ruling 2026-08-03), `floor` $89
- `initialFee` $99 WaveGuard setup/membership fee. Estimate acceptance waives it when the customer selects annual prepay.

**Footprint anchors (linear interpolation; code defaults):** 800 −$15 · 1200 −$10 · 1500 −$5 · 1750 −$5 · 2000 $0 · 2500 +$3 · 3000 +$6 · 4000 +$10 · 5500 +$16

**Above the table (new quotes only, owner 2026-11-26):** a footprint over 5,500 sq ft keeps rising: +$8 per visit at quarterly for each 1,000 sq ft above 5,500, pro-rated to the square foot and rounded like the table (`footprintAdj = 16 + 8 x (footprint - 5500) / 1000`), no cap: 6,000 sq ft = $132, 8,000 = $148, 10,000 = $164, 15,000 = $204 at quarterly with no other adjustment. The premium is added to the live table price: `8 x max(0, footprint - 5500) / 1000`. Both the $8 (`PEST.aboveTablePer1000`) and the 5,500 start point (`PEST.aboveTableStartSqFt`) are code constants, not Settings rows, and there is no migration; a Settings edit of the table moves the table price as on main and never the premium. Bi-monthly, monthly and the one-time pest price follow through the quarterly price (one-time anchors on it). A quote saved before the rule keeps the flat last bracket (the old $128 top): the engine stamps `pricingMetadata.legacyPestAboveTable` on every run (false on a fresh run), and a priced estimate with no stamp, or one that kept only inputs requesting pest, reads as saved before (`estimate-floor-signal-replay.js savedLegacyPestAboveTableSignal`). The stamp is plan-wide: a pest service added to a legacy estimate stays on the old rule. Bedroom-band (unit) pest is a separate path and is untouched.

**Additional adjustments:** indoor +$15 · shrubs light −$5 / moderate $0 / heavy +$6 · pool no-cage $0 · pool cage small +$5 / medium +$8 / large +$12 / oversized +$18 · complexity simple −$5 / complex +$3 · nearWater +$3 · attached garage +$5

Tree density is excluded from pest control entirely: prices since 2026-07-16, and the production-diagnostics minutes model plus the heavy-vegetation review flag since 2026-07-30 (owner directive — shrubs alone trigger `complex_heavy_vegetation` now). The observation remains property context and still feeds non-pest models (lawn complexity score, tree & shrub count fallback, and mosquito pressure). Large driveway is retired from the estimator entirely (owner directive 2026-07-30): it no longer affects any engine output — hardscape/turf estimation, complexity score, termite trenching, lawn cost-floor minutes, or production diagnostics — and survives only as property context outside the estimator (satellite/property-lookup detection).

**Roach handling:** recurring roach multiplier is retired (`german`, `regular`, and `none` are all 0%). Recurring pest with regular/German roach auto-adds a fixed, non-waivable, non-discounted first-visit cockroach line item (`pest_initial_roach`). The customer-facing name and the number of treatment visits it covers are admin-editable via `pest_base.initial_roach.display` (code defaults: "Cockroach Treatment Service" / "German Cockroach Treatment", 1 visit); the treatment count is display metadata and never multiplies the price. Recurring native roach is $119/$139/$169 by footprint; recurring German is $169/$199/$249. The vehicle choice inside Cockroach Treatment (`services.vehicleRoach`, line `vehicle_german_roach`, owner 2026-12-28) is $199 for two visits, a code constant (`SPECIALTY.vehicleRoach`). A standalone cockroach treatment is $350 for two visits on every new home quote (owner 2026-12-27, `SPECIALTY.germanRoach.price`); a quote saved before keeps its own price (`estimate-german-roach-replay.js`), and the old size scale ($202.50 / $239 / $289) prices only a saved quote that stored no price.

**Whole-home sizing (new quotes only, owner 2026-11-26):** the bed bug size step and the rodent guarantee tier read the home's TOTAL living area (`resolveWholeHomeSize`, the resolver flea uses), not the ground-floor footprint. The plan-added `pest_initial_roach` bracket stays on the ground-floor footprint (`resolvePestFootprint`; owner 2026-11-27 reversed the cockroach part of #8666, and no quote was priced on its whole-home basis, so it reads no stamp): a two-story 2,800 sq ft home pays $119 beside a plan. Order of evidence: `homeSqFt` / `livingAreaSqFt`, then `buildingSqFt` (read as a living area, never multiplied; on a multi-story home the line goes to review, `home_size_source_unclear`), then a supplied footprint x stories, else the 2,000 fallback with review. One-time pest, the cockroach treatment and the recurring pest plan stay on the footprint. A quote saved before the rule keeps the footprint: the engine stamps `pricingMetadata.legacyWholeHomeSizing` on every run (false on a fresh run) and on the bed bug and guarantee lines, and a priced estimate with no stamp, or one that kept only inputs asking for one of the two, reads as saved before (`estimate-floor-signal-replay.js savedLegacyWholeHomeSizingSignal`). The stamp is plan-wide: one of the two added to a legacy estimate stays on the footprint. The rodent guarantee reads a caller's own `services.rodentGuarantee.homeSqFt` first, as before (except a copy of the placeholder a lookup-measured home replaced); only its fallback changed (total living area, was `property.footprint`): a story count in its own options scales a footprint, and an unclear size puts `home_size_source_unclear` on its line too. Its row records the size it tiered on (`homeSizeBasis`, `footprintUsed`, `footprintSource`, `fleaPostedHomeSqFt`), so the replay restores a measured home from a guarantee row as it does from a bed bug row. Whole-home bed bug heat with no heat area of its own heats the same resolved size the modifier steps on. A website quote that kept the wizard's 2,000 sq ft placeholder prices the two on the server lookup's measured home (`fleaMeasuredHomeSqFt` + `homeSqFtIsDefault`, route-set, restored on replay from the stored row: `estimate-flea-size-replay.js`). A browser-priced save (`CLIENT_FALLBACK`) that names a rodent guarantee row is refused (409), whatever stamp it posts and whether or not a stored estimate exists (`admin-estimate-persistence.js guardWholeHomeSizingOnClientFallbackSave`, the same rule as the specialty rows): the browser has no guarantee price, so the server must price it. A cockroach row is not refused: the browser prices it on the footprint, as the server does. A save with none of the rows gets the server's stamp (the stored estimate's on a revision, new on a first save). Homes only: on a COMMERCIAL property (the engine's own verdict, `wholeHomeSizingCommercial`) the two keep the footprint path exactly, because a commercial caller sends a measured building footprint beside a placeholder `homeSqFt`. A held bed bug row (severe infestation, prep refused) carries the same size evidence a priced row does, so a held website draft keeps its measured home. An unmeasured rodent guarantee (the 2,000 fallback) carries the resolver's review reason on its line. The public route applies its 20,000 sq ft ceiling to a measured home a line priced on. The replay reads each whole-home service's stored row on its own, so a measurement on a guarantee row in one result container is found beside a bed bug row in the other.

**Lot size:** recurring pest price currently has no lot-size dollar adder. Lot size feeds `productionDiagnostics.breakdown.lot` only, so it is visible for calibration/manual review but does not change `basePrice`, `perApp`, annual, or monthly price until the production-minute model is explicitly cut over.

**Annual prepay:** acceptance/conversion invoices annual prepay as `estimate.monthly_total × 12`, rounded to cents. This intentionally preserves the selected frequency, WaveGuard bundle discount, and any recurring price adjustments already reflected in the accepted quote; it is not `basePrice × 4`.

**Production diagnostics:** pest results include `productionDiagnostics` with estimated minutes, minute breakdown, `pricingConfidence` (`high`/`medium`/`low`), and `reviewReasons`. This is shadow-only and does not drive price until calibrated against Bouncie/on-site actuals.

**Frequency discounts (v2 — current code default):** quarterly 1.00, bimonthly 0.88, monthly 0.78
**v1 (historical explicit-version replay only):** quarterly 1.00, bimonthly 0.85, monthly 0.70

**Margin report (post-discount):** since the 2026-07-17 owner ruling ("forget all floors") the guard is REPORT-ONLY by default for Tree & Shrub and recurring pest. Discounts apply exactly as configured; the line reports displayed margin `(annual − costs.annualCost) / annual` as `finalMargin` plus `belowMarginFloor` / `belowProgramFloor` flags for the owner/estimator to judge — the signals compute UNCONDITIONALLY (the pest floor reference `programFloorAnnual` is always emitted), and the admin estimator renders them in its Pricing Review Notes panel. **Manual** owner discounts emit warn-only entries in `summary.marginWarnings` (`manual_discount_below_margin_floor`, `manual_discount_below_pest_program_floor`) and set `manualMarginWarning`/`manualFinalMargin` on the line — also unconditional, never capped. The pest post-discount program floor is DISARMED by default (`PEST.enforceFloorPostDiscount` false via migration 20260717120000); re-arming the DB flag (`pricing_config` `pest_base.enforce_floor_post_discount=true`) restores FULL enforcement end to end: `applyMarginGuard` lifts the saved WaveGuard-discounted pest total to the cadence floor, `service-pricing` stamps `programFloor*` tier metadata, and `estimate-public` clamps the public view/accept reprice to the same floor — save and accept always agree. The margin floor itself has no re-arm key and stays report-only.

---

## 4. Lawn Care

**Formula:** bracket lookup by `(track, tier, sqft)` → linear interpolation between rows.

**Source columns:** standard 6x · enhanced 9x · premium 12x. Each code-default
track has 20 size rows. Basic 4x is retired. Standard 6x is retained as a
hidden internal anchor; new residential offers expose Enhanced 9x and Premium
12x by default. See `constants.js:LAWN_BRACKETS` for tunable code defaults.

**Tracks:** `st_augustine` · `bermuda` · `zoysia` · `bahia` (bracket tables in `constants.js:LAWN_BRACKETS`)

**One lawn price lane (new quotes only, owner 2026-11-26; `bahia` added 2026-12-30):** a `bermuda`, `zoysia` or `bahia` plan reads the `st_augustine` rows of the market table (`LAWN_ONE_LANE`, `lawnMarketTrack` in `service-pricing.js`), at every size and cadence, so every grass quotes one price. A new `bahia` plan needs no review (owner 2026-12-30). Only the market rows move: the line's `track` and `grassType`, the program, the Bermuda add-ons, the cost floor and the cost-plus list still read the real grass. A quote saved before the rule runs the existing code on its own grass's rows (estimate stamp `pricingMetadata.legacyLawnOneLane`; a priced estimate with no stamp, or inputs that ask for lawn, read as saved before). A bahia quote made before 2026-12-30 replays on the bahia rows by its own stamp, `pricingMetadata.legacyBahiaLawnPrice`. The `bermuda`, `zoysia` and `bahia` tables stay for those quotes.

**Reported cost and margin:** `computeLawnReportedCost` (`@waves/lawn-cost-floor`): today's program material, one figure for every grass (`LAWN_REPORTED_MATERIAL`, owner 2026-12-30: whole-lawn products by size plus a flat spot-spray amount a visit) + the owner's minutes for that lawn (`lawnPlanVisitMinutes`: 4 spreader visits a year, the rest with the sprayer; 5,000 sq ft = 25 / 29) + 12 minutes drive at the loaded labor rate + admin, with no allowance for return visits. It never sets a price. The cost floor (`minimumCollectedAnnualPrice`) and saved cost-plus quotes keep their own material budgets (`LAWN_MATERIAL_BUDGETS`, frozen: armed saved quotes price from them), minutes and callback adders, described below.

**St. Augustine shade handling (PROTOCOL ONLY — not a pricing input):** sun/shade
affects the agronomic protocol (nitrogen rate / product selection) but NOT price —
every lawn prices on its track's full-sun material budget. Do not re-wire shade
into `priceLawnCare`.
- FULL_SUN: 0.75 lb N/1K, 3 N-apps, PGR + SpeedZone
- MODERATE_SHADE: 0.625 lb N, 2 N-apps, Pillar
- HEAVY_SHADE: 0.50 lb N, 2 N-apps, Pillar

**Cost-plus list price (saved-quote replay only; live env gate retired after owner 2026-11-06 ruled cost-plus list OFF for new quotes):**
residential recurring lawn care only. New quotes always price off the market table above. When replaying a saved cost-plus quote (`options.costPlusList: true` / stamped `pricingMetadata.lawnCostPlusList: true`):

- `annualCost` = v13 whole-lawn product (`LAWN_PRICING_V2.costPlusList.materialPer1000SqftPerYear`
  by cadence, one program for every grass) + labor with `spotMinutesPerVisit` more
  minutes a visit + the usual drive, callback and admin costs.
- List annual = `max(market table, ceil(annualCost / (1 - listMargin) / visits) * visits, minimumPerVisit * visits)`.
  Defaults: `listMargin` 0.45, `minimumPerVisit` $0 (off), `spotMinutesPerVisit` 10. The lawn size is not rounded.
- The program minimum, the cadence-ladder lift and the Bermuda adder then apply as before.
- The mode no longer arms the cost floor (owner 2026-11-02, "remove this"): WaveGuard and manual
  discounts on the lawn line apply in full. A discounted line under `minimumCollectedAnnualPrice` =
  `annualCost / 0.65` (a 35% margin) reports `belowMarginFloor` + a Pricing Review Note. The floor stays a
  list-price candidate, so a `listMargin` under 35% never lists below it. A quote saved while the mode
  armed the floor replays with its stamped `lawnCostFloorArmed`; `lawn_pricing_v2.useLawnCostFloor=true`
  re-arms it with no deploy.
- Tier rows read `pricingSource` `COST_PLUS_LIST` or `MINIMUM_PER_VISIT` (else the usual
  labels) and carry `costPlusListApplied`, `listMargin` and `costPlusListAnnual`.
- Cost basis: `lawn-cost-plus-knobs.js` `resolveLawnCostPlusBasis(snapshot)` returns one validated object
  (`version` 1) with every non-property number behind the cost, list price and floor: `costPlusList`,
  collected-margin floor, labor minutes (base and per 1,000 sq ft), loaded labor rate, drive minutes per
  route density, callback and equipment reserves, admin cost. In this mode `priceLawnCare` takes tuning
  numbers ONLY from the basis. The caller options `targetLawnGrossMargin`, `lawnMaterialCostPerK`,
  `lawnLaborMinutesBase`, `lawnLaborMinutesPerK`, `routeDriveMinutes`, `adminAnnual` and
  `annualMaterialBudget` are IGNORED, whoever sends them (an earlier "explicit caller override still wins"
  rule is withdrawn). Property facts stay live: lawn size, complexity minutes, maintenance and pest-pressure
  callback adders, property route density. Off mode keeps its overrides bit for bit.
- Bounds (one table, one validator for the pricer, the replay snapshot and the admin save): `listMargin`
  0.05 to 0.75; `minimumPerVisit` 0 to 500, 2 decimals; `spotMinutesPerVisit` 0 to 120; material above 0
  to 500 per 1,000 sq ft a year, 2 decimals; loaded labor rate above 0 to 500; minutes 0 to 240; reserves
  and admin 0 to 1,000.
- Resolution: `services.lawn.costPlusList ?? input.lawnCostPlusList ?? false` (server-set saved-quote replay only; new quotes always default to `false`), stamped as
  `pricingMetadata.lawnCostPlusList` plus the full basis (`lawnCostPlusListBasis`). A saved estimate replays as
  stamped on that basis; an ON stamp with no basis uses the live one; a priced lawn with no stamp means OFF;
  no priced lawn pins nothing (a lawn added later prices off the market table). Posted values are stripped.
  The one-time lawn anchor stays on the market table; commercial lawn is untouched.
- An invalid basis or `costPlusList` fails the calculation closed (400 `LAWN_COST_PLUS_LIST_KNOBS_INVALID`).

---

## 5. Tree & Shrub

**Formula:** `annualDirectCost = materialCost + laborAnnual`, then
`annualPrice = (annualDirectCost + ADMIN_ANNUAL) / (1 − marginTarget)`, subject
to the tier's existing monthly list-price floor.

The code-default `marginTarget` is 40% (45% until the owner audit of 2026-10-21; lawn and pest price to the 35% floor and T&S was the outlier), measured after the annual admin
allocation and before final discounts. Database pricing config (`global_margin_target_ts`) can tune it. The post-discount guard is report-only, so the cut reaches bundled customers in full; `belowMarginFloor` now flags more WaveGuard-discounted T&S lines (Silver collects ~33%, Gold ~29%, Platinum ~25%).

| Tier (sold) | Freq | Floor (monthly, pre-discount) |
|---|---|---|
| Standard (default) | 6x | $35 |
| Beside 6x on every new home quote (`four_x`) | 4x | $22 |

A new staff quote saves both programs and the customer picks one, the way lawn offers 9 and 12 (owner 2026-12-28). 6x is picked first unless staff pick 4x. The staff tool asks with `options.treeShrubOfferFourAndSix`; without it a quote carries the one program it named, so an older quote replays as it was sold. Every other new home quote offers both too (owner 2026-12-29): the website, the Intelligence Bar, calls, texts and field flags ask with `services.treeShrub.offerFourAndSix`. Commercial jobs, and a quote already sent with one program, quote one.

Material is a bottom-up model (`TREE_SHRUB.materialModel` in `constants.js`), not a flat $/sqft rate. Light (4x, $22 floor) and Enhanced (9x, $48 floor) remain in `constants.js` only to replay saved data; neither is a sales tier.

The 6-visit Standard program is the mandated default and the pre-selected/auto-recommended tier (matches the protocol `six_x` cadence). Light (4x/Quarterly; the protocol's `four_x` text was removed 2026-10-09) is RETIRED for new sales (owner directive 2026-09-24: "remove quarterly tree and shrub care from the estimates and services") — `TREE_SHRUB.tiers.light.hidden` drops it from every offering surface, mirroring lawn's 6x/bi-monthly retirement; it stays priceable only for the one grandfathered existing quarterly customer's plan. `tier: "premium"` (12x) is likewise retired and normalizes to Standard with a warning. Enhanced (9x) is RETIRED for new sales the same way (owner 2026-12-24, replacing the 2026-07-23 upsell order).

**Standard positioning:** six core seasonal applications across the year.

**Access minutes:** easy 0, moderate 8, difficult 15.

**Bed area confidence:**
- `explicit` → high confidence, auto-price.
- `estimated` → medium confidence, from the estimate / aerial fields.
- `lot_based` → medium confidence, `openArea × basePct + complexAdd` (heavy 25%, moderate 18%, light 10%) where openArea = lot − building footprint − hardscape (pool/cage included) via `property-calculator.js#treeShrubBedBasisSqFt` (owner audit 2026-10-21; the percentage used to run on the GROSS lot and billed beds under the house, drive and cage). A bare `{ lotSqFt }` caller with no footprint still prices on the gross lot.

**Tree count when none is given:** `treeDensityCounts` maps the aerial `treeDensity` enum to light 2 / moderate 4 / heavy 6 ornamental trees (owner audit 2026-10-21; was 3/6/10, which billed shade canopy as sprayed plants). The aerial prompt now asks for ORNAMENTAL trees only (palms separate, mature oaks/pines excluded) and defines bed area as the planted bed footprint (no turf, hardscape, or cage interior).
- `fallback` → low confidence, uses 1,200 sqft (owner ruling 2026-10-05; 2,000 sqft before) and requires manual review. The size is DB-authoritative (`pricing_config` `ts_material_rates.fallback_bed_sqft`, 100-20000, in-code default 1,200) and is stamped as `pricingKnobs.fallbackBedSqFt`, so a replayed quote keeps the size it was sent with (an unstamped or pre-change line replays 2,000).

Estimated bed area is priced in full. Manual review is required for fallback
bed area, bed area at or above 8,000 sqft, tree count 15+, or difficult access
with bed area 4,000 sqft+; the 8,000-sqft threshold does not clamp priced area.
The call pipeline (`estimator-engine/draft-builder.js`) puts a trusted lookup palm count on the T&S service line only (never on `property.palmCount`, which palm injection reads). Density-estimated trees stay, net of those palms, for a lookup-sourced count (`palmCountFromLookup`). With no trusted count it sets `services.treeShrub.palmCountUnverified`, and a line that priced zero palms then carries the `palm_count_unverified` review reason (count the palms on the aerial photo before sending). A trusted lookup count that prices (satellite read, which can over-count) is kept for the draft's price, and the draft pipeline (`estimator-engine/lookup-palm-review.js`, applied to the fresh draft result only, never the pricer, so replays of sent quotes are unchanged) adds the same `palm_count_unverified` reason: the draft lands yellow and the admin counts the palms on the aerial photo and confirms in AI Draft Review before sending. That confirmation is not enough: the first send of any estimate whose stored T&S line still prices a satellite count (`satellitePalmCountToConfirm`) needs the admin's typed count, and a count other than the priced one is refused until the quote is rebuilt with it (`routes/admin-estimates.js` `assertEstimateSendable`).

**Recommendation logic:** The 6-visit Standard plan is the mandated default and is always the recommended tier. Light (4x) is RETIRED for new sales (owner directive 2026-09-24) — legacy/grandfathered-only, priceable but never offered or auto-recommended to a new customer. `recommendationReasons` (bed area 2,000 sqft+, heavy shrub density, moderate/complex landscaping, tree count 8+, difficult access, known pest/disease pressure) are advisory signals that the property warrants the full 6-visit program (originally: reasons not to downsell to the now-retired Light tier); they no longer change the recommended tier.

**Post-discount report:** after zone modifiers and WaveGuard discounts, Tree & Shrub reports true margin after direct cost and admin (`finalAnnual`, `finalMonthly`, `requestedDiscountPct`, `actualDiscountPct`, `finalMargin`, `belowMarginFloor`) — since the 2026-07-17 owner ruling nothing caps the discount; margins below 35% are surfaced for the owner to raise in the estimator.

---


## 5a. Area Add-On Treatments

`priceAreaAddOn(addOnKey, { areaSqFt, visitContext, carriesDrive, carriesAdmin })` — one-time treatments sold on top of a base program (owner rulings 2026-10-08). **Version 1 sells ONE application per add-on per estimate**: the price is for one visit and bills once, exactly like plugging; a second application is a new estimate, and recurring add-ons are a later PR. There is no application count in the pricer, the list pricer or the mapper, and a caller that sends `applications` is refused (400), never priced as one. The yearly limit (`maxPerYear`, `minDaysApart`, `limitProduct`) is stated once in `AREA_ADDONS` and read by the pricer, the catalog payload (`areaAddOnCatalog()`), the job card and the accept recheck (below).

Retired 2026-12-28 (#11653): all six area add-ons are off new sales (`REMOVED_SERVICES` in `retired-sale-catalog.js`). Bed weeds are sold again since 2027-01-01 (`GATE_BED_WEEDS`).

**Estimate input (dark, `GATE_AREA_ADDONS`):** `generateEstimate({ services: { areaAddOns: [{ key, areaSqFt }, ...], areaAddOnVisit } })` prices one `area_addon` line per entry; several add-ons can share an estimate and each stays its own line (a repeated key is refused). **The visit is a property of the GROUP** (`areaAddOnVisit`: `'standalone'` default | `'sameTripAddOn'`), not of each add-on: several add-ons are one visit and one trip. On their own visit the group carries exactly ONE drive allowance, on the FIRST listed add-on that is priced (a custom-quote or commercial manual-quote add-on never carries it); every other add-on prices with no drive. On a same visit no add-on carries a drive. A per-entry `visitContext` is refused (400, `metadata.reason` `AREA_ADDON_VISIT_PER_ENTRY`) so an old client cannot double-charge. Each line keeps the `visitContext` it was priced as, `carriesVisitDrive` (the one line that carries the drive) and `carriesJobAdmin` (the one priced line that carries the visit's $8 admin; on a same visit it is the only overhead any add-on carries). A grass of `null` on a label-bound entry means "not chosen" (a custom quote, like the client's `unknown`); only an ABSENT grass takes the estimate's. The gate is read at call time inside the pricer, so with it off `priceAreaAddOn` and any non-empty `areaAddOns` throw a 400 `AREA_ADDONS_GATED` (`failClosed`). A non-array `areaAddOns`, an entry that is not a plain object, an unknown or differently cased `key`, a bad `visitContext`/`areaSqFt`, or the same `key` listed twice throws a 400 `PricingError`; nothing is skipped (one shared normaliser, `normalizeAreaAddOnInput`, validates for both `priceAreaAddOn` and the engine, and it runs before the commercial manual-quote branch). **Same-visit add-ons need a ONE-TIME host (Codex round 9):** `areaAddOnVisit: 'sameTripAddOn'` is valid in `generateEstimate` only when the same estimate has a priced ONE-TIME service line that is not an area add-on (`one_time_pest`, another specialty). The add-ons are booked by the one-time accept (a recurring accept of an estimate that carries an add-on is refused, `AREA_ADDONS_ONE_TIME_ACCEPT_ONLY`), so a recurring service (`RECURRING_SERVICES` in `v1-legacy-mapper.js`), the first-visit roach fee that rides a recurring plan (`pest_initial_roach` with `standalone: false`; the Cockroach Treatment sold ALONE, `standalone: true`, is priced field work booked as its own visit and DOES host (Codex round 18)), a fee, bond, rental, rider, surcharge or setup (`rodent_bait_setup`, `termite_bond`, `termite_station_rental`, `rodent_guarantee`, `rodent_trapping_emergency_surcharge`, the trap-only retainer, setup and callback lines, `waveguard_setup`), a discount row, an add-on, and a custom-quote or commercial manual-quote line are never a host. A pest estimate that only OFFERS the one-time choice (`show_one_time_option` is a flag on the saved row, not a priced line) has no host either, so the customer's choice can never change which price applies. With no host it throws a 400 `AREA_ADDON_HOST_MISSING` with the staff message "Same visit needs a one-time service on this estimate. Sell the add-on on its own visit, or on its own estimate." (list order does not matter; the check runs on the final line list). A recurring-host booking path would lift this; until it exists the add-on is sold on its own visit or its own estimate. Selling a same-visit add-on to an EXISTING customer against an already booked visit is not supported yet (it needs scheduling evidence), so `priorQualifyingServices` is not a host. A direct `priceAreaAddOn` call still prices same-trip; the engine owns the host check. With the gate off, a SAVED estimate that carries an add-on is refused at send, accept, manual accept, linked booking, slots/card intents and re-price (`estimateDataCarriesAreaAddOns` / `estimateAreaAddOnsGated` in `v1-legacy-mapper.js`; see `docs/gates-and-env.md`). Add-on lines never count toward the WaveGuard tier.

**Identity:** each add-on has its own catalog service (`services.service_key` `area_addon_<addOnKey>`, migration `20261008200000`; `AREA_ADDONS.items[key].serviceKey`) and a family (`category`: web sweep = pest control, the other five lawn care). The engine line and the mapped row carry `catalogServiceKey`, `addOnCategory`, `addOnKey`, `areaSqFt`, `tierSqFt`, `visitContext`, `carriesVisitDrive`, `carriesJobAdmin` and `onSiteMinutes` (the engine on-site minutes, no drive), so the estimate page, the converter and the booking path never guess a service from the display name (`areaAddOnConfig(row)` in `constants.js`). `v1-legacy-mapper.js` emits each priced line as its own one-time row named from the line's `name` (equal to the catalog name); an unpriced custom-quote line becomes an unpriced `oneTime.specItems` row. A commercial property gets the commercial manual-quote line (`commercial_pest` for `web_sweep`, `commercial_lawn` for the rest) instead of a price.

**Unit and scope on the row:** each add-on row is one application and carries `priceUnit: 'application'` (customer surfaces read "$X per application"); the priced line also carries `areaSqFt`, `tierSqFt` and, for a grass-bound add-on, `grassType`, which the accept writes onto the booked visit (`area_addon_scope`).

**Estimator and booking:** the admin estimate tool posts `options.areaAddOns` and one `options.areaAddOnVisit`; `translateV2CallToV1Input` (`routes/property-lookup-v2.js`) turns them into `services.areaAddOns` and `services.areaAddOnVisit` behind the gate (a per-entry `visitContext` is a 400 `AREA_ADDON_VISIT_PER_ENTRY`, a bad group visit a 400 `AREA_ADDON_VISIT_INVALID`), and `GET /api/admin/pricing-config/lawn_pricing_v2` serves `areaAddOns: { enabled, visitContexts, items }` from `areaAddOnCatalog()` (`visitContexts` are the two values of the group's `areaAddOnVisit`). The one-time accept books one appointment carrying the one-time service mix; every sold add-on beyond the one the appointment is stamped with is a `scheduled_service_addons` row on it (see `docs/gates-and-env.md`); a recurring-mode accept of an estimate with add-ons is refused (409 `AREA_ADDONS_ONE_TIME_ACCEPT_ONLY`). An add-on-only request needs no home or lot size (the estimator sends `homeSqFt: 0, lotSqFt: 0` and no selected service). A grass-bound add-on (`requiresGrassTrack`) takes the entry's own `grassType`; an empty or `unknown` one is a custom quote even when the estimate names a grass. The technician's job card shows each chemical add-on through the governed `area_addon` program in `server/config/protocols.json` (one one-time visit per add-on, routed by the catalog service key through `protocol-matcher.js` `MATCH_RULES` and `job-card.js` `ADDON_PROGRAMS`; its label facts repeat the table below: change both with the label in hand), plus what the estimate sold (`area_addon_scope` on the visit or add-on row).

**Formula:** `cost = material at the tier's top area + labor + drive + $8 admin`; `price = cost / (1 − 0.60)`, rounded up to a price ending in 9. Bed weeds use the owner's own prices instead (`ownVisitPrices`, `addedPrices`, one per tier, owner 2027-01-01), and its costs still report the margin. **The knobs are DB-authoritative (Codex round 9):** the target margin, the admin charge and, per add-on, the material cost per 1,000 sq ft, the setup minutes, the minutes per 1,000 sq ft and the area tiers live in `pricing_config` key `area_addon_pricing` (category `one_time`, seeded by migration `20261010110000` with the values in `constants.js AREA_ADDONS`, which stay the code defaults). `db-bridge` rebases `AREA_ADDONS` onto the frozen defaults (`AREA_ADDON_PRICING_DEFAULTS`) on every sync and applies the row only when the WHOLE row passes `normalizeAreaAddOnPricingConfig` (`area-addon-config.js`: margin 0.25 to 0.85, admin 0 to 100, material 0 to 200, setup 0 to 240, minutes 0 to 120, 1 to 6 whole ascending tiers of 100 to 100,000 sq ft; plain JSON numbers only); a malformed row leaves the code defaults and logs, a deleted row restores them. The admin PUT refuses the same and also any label-bound field. `maxPerYear`, `minDaysApart`, `requiresGrassTrack`, `limitProduct`, `serviceKey`, `name`, `category` and `areaLabel` stay in code and no row reaches them. **Replay:** every priced line stamps `pricingKnobs` (the margin, admin, the loaded labor rate and the drive minutes from `global_labor_rate` / `global_drive_time` (Codex round 11), and its own cost knobs and tiers) and the mapped row keeps them (stripped at the public boundary); `estimate-area-addon-knob-replay.js` returns them for the public replay and the server recompute (`areaAddOnPricingKnobs`, a server-owned input a posted copy cannot set), and a stored add-on row with no stamp replays the code defaults (the labor rate and the drive minutes, which were never in the defaults, replay as current at replay), so editing the row or either global never re-prices a stamped sent estimate. Which add-on carries the group's one drive and one admin charge is not stamped: it follows the list being priced, so a revise that removes the carrier moves them to the next add-on. The 60% target is therefore the lowest margin in each tier. **One visit pays its overhead once** (Codex round 7): the 20-minute drive (own visit only) and the $8 booking-and-invoicing cost (`AREA_ADDONS.adminPerJob`, the cost of ONE job) ride on the FIRST priced add-on of the group, which says so with `carriesVisitDrive` and `carriesJobAdmin`. On an own visit the first priced add-on carries both; on a same visit it carries the admin only (the host's price does not include the add-on work's admin); every other add-on prices with neither. A custom-quote add-on never carries them. No recurring-customer perk and no WaveGuard percentage (`discountable: false`). The `price_range_min` / `price_range_max` on the six catalog rows (frozen migration `20261008200000`) are display metadata for the services catalog, not the price: the estimate price comes from this table only.

**Bed Weed Control, the plan** (`bed-weed-plan.js`, `GATE_BED_WEEDS`, owner 2027-01-01): 6 visits a year at `planPrices` ($79, $89, $119 for beds up to 1,000, 2,000 and 3,500 sq ft), in the same settings row as the one-time prices. It takes the WaveGuard 10/15/20% and does not count toward a tier. Never under $79 a visit after discounts. Both are taken in this file, once; the line then is a fixed price that takes no other percent off, the yearly prepay one included. A size nobody entered, or above 3,500 sq ft, is a quote by hand. A saved quote keeps its numbers (`bedWeedPlanKnobs`).

The own-visit carrier prices below are at 20 minutes of driving. At today's 12 (owner 2027-01-01) each is $10 less, or $20 less for fire ant at 8,000 sq ft. Bed weeds are the owner's own prices and do not move with driving.

Price table, "carrier" = the first priced add-on of the group, "other" = every further add-on on that visit:

| Key | Product basis | Area tiers (sq ft) | Own visit, carrier | Own visit, other | Same visit, carrier | Same visit, other | Yearly limit (see below) |
|---|---|---|---|---|---|---|---|
| `bed_pre_emergent` | Stonewall 0.43% 0-0-8, 4 lb/1K | 1,000 / 2,000 / 3,500 | $149 / $179 / $219 | $99 / $129 / $169 | $99 / $129 / $169 | $99 / $129 / $169 | 2 in 12 months, 112 days apart |
| `lawn_insect_spot` | Arena 50 WDG, 6.2 g/1K (St. Augustine only, any other or unknown grass is a custom quote; treated area) | 1,000 / 2,000 / 3,500 | $79 / $89 / $109 | $29 / $39 / $59 | $49 / $59 / $79 | $29 / $39 / $59 | 1 in 12 months |
| `fire_ant_yard` | Topchoice, 2 lb/1K | 3,000 / 5,000 / 8,000 / 12,000 / 16,000 / 20,000 | $99 / $129 / $169 / $219 / $269 / $319 | $49 / $79 / $119 / $169 / $219 / $269 | $69 / $99 / $139 / $189 / $239 / $289 | $49 / $79 / $119 / $169 / $219 / $269 | 1 in 12 months |
| `lawn_insect_preventive` | Acelepryn, 0.184 fl oz/1K | 3,000 / 5,000 / 8,000 | $99 / $119 / $149 | $49 / $69 / $99 | $69 / $89 / $119 | $49 / $69 / $99 | 1 in 12 months |
| `hardscape_weed` | Roundup QuikPro SC Total, 16 fl oz/1K (label rate; hard surfaces and bare ground only) | 1,000 / 2,000 / 3,500 | $119 / $179 / $259 | $69 / $129 / $209 | $89 / $149 / $229 | $69 / $129 / $209 | 2 in 12 months |
| `web_sweep` | labor only, flat | — | $89 | $39 | $59 | $39 | none |

**The add-on's product and its card (Codex round 12).** The governed product of each chemical add-on is found once, by catalog identity (names and aliases, active or not; `resolveGovernedProducts` in `area-addon-governed-rate.js`), and every reader uses that answer: the job card line, the schedule feed (it sends `governed.productId`; the form filters and prefills by ID, never by name), the completion's wrong-product and over-rate checks, and the yearly-limit history (which counts every row of the product, including inactive and duplicate-named rows). A product with no active catalog row leaves the add-on with no selectable product, and the card and the form say so in one sentence. On the job card a host's line and an add-on's line of the same product are two cards (`rowId` = product, plus the add-on key for a hosted add-on).

**Yearly limits (owner ruling 2026-10-08, add-on-only).** The pure rule is `area-addon-limits.js` (`areaAddOnLimitVerdict`): applications of the add-on's product at the treatment place in any 12 months, program applications and add-on visits already booked counting together, and `minDaysApart` between two. The place is the property, not the customer record (Codex round 18): every `customer_properties` row of the property's `address_key`, so a booking or application made under another customer record (or another phone's estimate) at the same address counts; with no property id the estimate's address is parsed to that key. It only holds the add-on, never a program visit, and the engine never queries: the route injects `services.areaAddOnHistory` (`{ available, asOf, byKey: { key: { dates } } }`, built by `server/services/area-addon-limits.js`), a posted copy is dropped, a missing one (new lead) means no limit, and an unreadable one makes a chemical add-on a custom quote (`area_addon_history_unavailable`). A reached limit is `area_addon_yearly_limit_reached` with a staff `detail` (last application, next allowed day).

**Reading a stored estimate (Codex round 17).** The add-on rows of a stored estimate come from one helper, `storedAreaAddOnRows` (`server/services/estimate-result-container.js`): the authoritative result container (the Bermuda evidence detector's pick) and no other, so a revision that dropped an add-on is not kept gated, rechecked or booked by the raw `engineResult` it left behind. The gate boundaries (send, accept, reserve / slots / card intents / extend, Mark Won, deposit, prepay suggestion, schedule booking, re-price) also fail closed on the replayable INPUTS, as the Bermuda data detector does on its request options. An unowned hold (a live hold of another estimate, no customer yet) counts at a property only when the property ids agree or, with an id missing on either side, the normalized treatment address agrees; a phone alone never places a hold. An add-on-only estimate saves `service_interest` from the add-on names and carries the add-on's family as its service line (`estimate-service-lines.js`); a recurring plan keeps its own interest.

| Key | Product | Limit |
|---|---|---|
| `bed_pre_emergent` | Stonewall 0.43% 0-0-8 | 2 in 12 months (8 lb per 1,000 sq ft at 4 lb), at least 112 days apart |
| `lawn_insect_spot` | Arena 50 WDG | 1 in 12 months (the v13 lawn program's own cap) |
| `fire_ant_yard` | Topchoice | 1 in 12 months |
| `lawn_insect_preventive` | Acelepryn | 1 in 12 months |
| `hardscape_weed` | Roundup QuikPro SC | 2 in 12 months |
| `web_sweep` | none | no limit |

An area above the largest tier returns an unpriced custom-quote line. Labor minutes in `AREA_ADDONS` are estimates, not measured times.

**The yearly limit is the only schedule rule the system enforces, and "April" is not part of it (Codex round 8).** `lawn_insect_preventive` is sold when the customer asks, in any month: the label ties Acelepryn to no month, so the governed limit text is "Once in 12 months." (the enforced `maxPerYear: 1`), and April is an advisory timing note on the visit ("Best timing: April, before mole cricket nymphs and caterpillars build. Any month is allowed."). The catalog note on the `area_addon_lawn_insect_preventive` services row (`internal_notes`, frozen migration `20261008200000`) still reads "once a year (April)": it is advisory staff text, not a rule, and nothing reads it. What each add-on's governed text declares, and where it is enforced:

| Key | Declared in the governed text | Where it holds |
|---|---|---|
| `bed_pre_emergent` | 2 in 12 months, 112 days apart | Enforced: `AREA_ADDONS` `maxPerYear` / `minDaysApart` at quote, accept, reserve, Mark Won and booking (`area-addon-limits.js`); not at completion |
| `bed_pre_emergent` | "Technician instruction: spot spray weeds already up before you apply" | Technician instruction on the job card; not checked. The sprays the card allows (`spotSprayProducts`) are plain rows: not held to the granules' rate, and not the record of them |
| `lawn_insect_spot` | 1 in 12 months | Enforced at the same points (and the v13 lawn program's own Arena cap at completion) |
| `lawn_insect_spot` | St. Augustine only | Enforced: custom quote for any other or unknown grass; the job card withholds the rate unless the grass on the estimate is St. Augustine; the completion form prefills no rate then |
| `fire_ant_yard` | 1 in 12 months | Enforced at the same points |
| `fire_ant_yard` | "Restricted-use product: only a certified applicator applies it" | Shown to the technician; closeout checks the technician's license and category after the visit (`requires_license`, `L&O`); nothing blocks the visit |
| `lawn_insect_preventive` | 1 in 12 months | Enforced at the same points |
| `lawn_insect_preventive` | Best timing April | Advisory only (any month is allowed) |
| `hardscape_weed` | 2 in 12 months (32 fl oz per 1,000) | Enforced at the same points |
| `hardscape_weed` | "Technician instruction: apply to hard surfaces and bare ground only" | Technician instruction; not checked |
| every chemical add-on | The governed rate per 1,000 sq ft | The completion form prefills it and treats it as the ceiling; a row recorded above it is flagged on the completion and sent to the office (never blocked) |

**The governed rate as numbers.** `config/protocols.json` `area_addon` `labelFacts` holds each rate as text for the card (`rate`) and as numbers for the form (`ratePer1000`, `rateUnit`: lb, oz or fl_oz, all per 1,000 sq ft). `area-addon-governed-rate.js` reads them by the add-on's catalog key; the schedule feed carries them on each add-on of the visit (`areaAddOns[].governed`, and `areaAddOnOwn` for the add-on that is the visit); the completion form prefills them instead of the product's catalog default (Arena 0.29 oz, Acelepryn 0.05 fl oz per 1,000 sq ft). A test pins each number to the rate text and to the unit cost and material assumption in this table's comments.

## 6. Palm Injection

Palm injection pricing requires explicit `treatmentType` and positive integer `palmCount`; the service no longer silently defaults to combo or one palm. Property-level `palmCount` fallbacks set `requiresManualReview: true` with `palm_count_property_fallback`. Public website quote requests route `services.palm` to an unpriced manual assessment (`assessmentOnly: true`, `quoteRequired: true`, reason `palm_injection_assessment_required`) instead of defaulting to trunk nutrition.

**Live V1 baseline (default when `GATE_PALM_PRICING_V2` is unset):**
- **Minimum per visit:** $75 (`annual = max(rawPerVisit, 75) x appsPerYear`). Palm services are not WaveGuard tier qualifiers and are excluded from percentage discounts. Gold+ members get a capped $10/palm/year flat credit after gross annual pricing is calculated.
- **Treatments:** Palm Nutrition ($35/palm, 1x or 2x/yr), Preventive Palm Insecticide ($45/$55/$75, 1x/yr per the IMA-jet label), Palm Fungal Treatment (quote-based, `PHOSPHO-Jet` or `Propizol`), Lethal Bronzing Preventive OTC ($125+/palm/app, 4x/yr, 24-month minimum), Tree-Age G-4 (DBH <=10 $65, <=15 $85, <=20 $110, >20 custom, 1x/yr; a saved 24-month quote replays as sold). Nutrition + Insecticide `combo` is retired on new quotes (preserved only on legacy replay).

**Gated V2 rules (`GATE_PALM_PRICING_V2=true`, owner flips):**
- Retires trunk `nutrition` on fresh quotes (saved pre-V2 nutrition quotes replay cleanly via `palmPricingV2` / `palmLegacyNutritionReplay`).
- Enforces **$150/visit standalone** minimum and **$95/visit stacked** minimum (when another scheduled service visit is stacked on the property/estimate).
- Removes the Gold+ $10/palm flat credit on fresh V2 quotes (`flatCredit: 0`; membership tier-upgrade emails suppress the palm-credit bullet when the gate is live). Saved pre-V2 quotes retain their credit on replay.
- Marks `insecticide` and `treeAge` as assessment-only (`quoteBased: true`, `requiresManualReview: true`, `customQuoteReason: 'palm_injection_assessment_required'`).
- Supports optional UF IFAS Lethal Bronzing lab test pass-through (`labTestMode: 'pool'` $100 flat / `'individual'` $60/palm, non-multiplied).

---

## 7. Mosquito

**Area basis:** `mosquitoTreatableSqFt = lotSqFt - footprint - hardscape`. This is separate from lawn square footage because mosquito treatment includes beds, shrubs, fence lines, trees, shaded areas, and outdoor living edges. The bucket guardrail prevents moving more than one category below the gross-lot bucket until revenue impact is backtested.

**Formula:** interpolate the selected program's area anchors in 500-sqft
steps, then apply the pressure multiplier (capped at 2.0x). The values below
are code defaults; live database pricing can override them.

**Code-default source category prices:** these values build the interpolation
anchors; they are not flat prices across area buckets. Finite categories
anchor at their top edge. The terminal ACRE anchor location is derived by
`mosquitoRecurringAnchors` to preserve a non-steepening slope.

| Source category | seasonal9 | monthly12 |
|---|---|---|
| SMALL | $77 | $69 |
| QUARTER | $80 | $72 |
| THIRD | $83 | $77 |
| HALF | $90 | $81 |
| ACRE | $102 | $90 |

**Visits/yr:** seasonal9 = 9 · monthly12 = 12

**New quotes (`GATE_MOSQUITO_PLAN_PRICES`, owner 2026-12-25):** priced from the frozen table by LOT size in `mosquito-plan-prices.js` (monthly $76 at 3,000 sq ft, $98 at 10,000, $148 at 20,000, $250 at an acre, $436 at two acres; seasonal is $6 to $15 more), a straight line between rows, times the yard factors below without the lot-size ones. Past two acres it is that price plus $85 an acre. At any size a visit is never above the one-time price for the same lot. The yard factors and the one-time limit read Settings, as they do for every quote. The table and factors above it keep pricing quotes made before (`legacyMosquitoPlanPrices`). Settings does not edit the new table.

**Reported material:** 20% of the lot is sprayed (owner standard, moderate landscaping). The year is the plan (`MOSQUITO.productUsage.mixes`, owner 2026-12-31): visit 1 is Adjourn SC 1.1 fl oz + Tekko Pro 1 fl oz a gallon at 1,500 sq ft a gallon; the rest are LESCO Crosscheck Plus 1 fl oz a gallon at 1,000 sq ft a gallon. 12 visits = 1 / 11, 9 = 1 / 8. The figure is the average visit. **Reported visit (`MOSQUITO.visitCost`, owner 2026-12-25):** 10 min + 15 min per 1,600 sprayed sq ft + 5 min per refill of the 14 L tank, rounded up to 5 min, plus the drive (`GLOBAL.REPORTING_DRIVE_MINUTES`, 12 min) at `GLOBAL.LABOR_RATE`, $5 vehicle and equipment, $3 callback reserve. Scheduling minutes are separate. Report only: a low margin sets `marginFloorOk` and never holds the quote for review.

**Pressure factors (add % to base):** trees heavy +15%, trees moderate +5%, complexity complex +10%, complexity moderate +5%, pool +5%, nearWater +10%, irrigation +8%, lot acre +15%, lot half +5%.

---

## 8. Termite Bait

**Install formula:** `stationCount × (stationCost + laborMaterial + misc) × installMultiplier` (code-default 1.45x) × `perimeterMultiplier`

- Standard perimeter 1.25, complex 1.35
- Station count: new Trelona quotes `ceil((perimeter + 12) / 20)` (owner 2026-12-24, every length source; 12 ft because stations stand 1 to 2 ft off the wall), min 8. Both numbers are stamped in `pricingKnobs`; a Trelona quote saved without them keeps `ceil(perimeter / 15)`, and Advance replays at 10 ft
- **Advance compatibility default:** $13.16/station, $5.25 labor/material, $0.75 misc
- **Trelona config fallback:** $24/station, same labor/misc. Fresh quotes may use an approved catalog-linked cost, and saved estimates may replay a stamped pricing snapshot.

**New home quotes sell the yearly plan** (`annual_monitoring`, `new-termite-bait-offer.js`, #10857): a one-time setup per station, one yearly fee and one yearly inspection. The install and quarterly prices here still price saved quotes, and a new quote only when the office names the quarterly plan. Business bait has its own pricer.

**Quarterly monitoring:** the legacy Basic/Premier price distinction is
retired. The code-default monthly equivalent is
`$19 + $5 × max(0, ceil(stations / 5) − 2)` (≤10 stations $19; 11–15 $24;
16–20 $29; 21–25 $34; and so on). The customer-facing amount is displayed
and billed per quarterly application: monthly equivalent × 12 ÷ 4.

The gated annual protection plan (`annual_protection`) is a third model. See
[`docs/TERMITE-PRICING.md`](../../../docs/TERMITE-PRICING.md); do not infer
that its gate is enabled from the presence of engine support.

---

## 9. Rodent

**Bait program (code defaults):** footprint brackets price each quarterly
application and include the listed station allowance.

| Footprint up to | Stations | Per application |
|---:|---:|---:|
| 1,750 sqft | 4 | $79 |
| 2,750 sqft | 5 | $89 |
| 3,750 sqft | 6 | $99 |
| 4,750 sqft | 7 | $109 |
| 5,750 sqft | 8 | $119 |
| 6,750 sqft | 9 | $129 |

Above 6,750 sqft the ladder extends by one station and $10 per application
for each additional 1,000 sqft. Annual/12 is reporting only. A standalone
rodent-bait customer pays the code-default $99 one-time setup; it is waived
when another qualifying recurring service supplies WaveGuard membership.

**Trapping:** flat $350 Standard plan covering the setup visit plus 1 trap
check for the same active trapping job (owner ruling 2026-09-26). Visit 3+ is
not priced on the estimate: the office books the `rodent_trap_check_additional`
catalog row ($95, billed at completion, members included, never
bundle-discounted). Jobs sold before 2026-09-27 keep unlimited included checks.
An emergency request adds the greater of 20% or $75.
The active pricer does not apply the legacy footprint/lot adjustment arrays.

**Dead Rodent Removal** (owner approved 2026-10-26, prices 2026-10-29; behind
`GATE_DEAD_ANIMAL_REMOVAL`, on since 2026-10-29; one-time; line key `rodent_dead_animal_removal`;
`generateEstimate({ services: { deadAnimalRemoval: { tier } } })`).
`tier` is `reachable` (easy reach: garage, crawl-space opening, under a cabinet,
attic floor near the hatch), `attic` (attic search, found by smell, insulation
moved as needed) or `in_wall` (inside a wall or ceiling, needs an opening). There
is no default tier: an unchosen tier or `in_wall` is a custom-quote line
(`quoteRequired` and `requiresCustomQuote`, manual-review reason
`dead_animal_access_not_chosen` or `dead_animal_in_wall_custom_quote`). An unknown
tier string throws a 400 `PricingError`. There is ONE fixed price per tier in
`constants.js` `RODENT.deadAnimalRemoval` (owner 2026-10-29: "make easy reach 199,
and attic search 299" after a second market check, then "think we just have the 3
options, and can discount if they have other work"). Other rodent work on the same
estimate does not lower it; staff give a discount on the estimate itself
(`manualDiscount`, percent or dollars), which reaches this line. The tier's price key
is `alone` (it predates the one-price rule; the stored row keeps it). The owner's
add-on cost formula is the floor under each price; it is not evaluated at quote time:

    floor = ((on-site min + drive min) x $35/h / 60 + material + $8 admin) / 0.40,
            rounded UP to the next price ending in 9
            (drive = GLOBAL.DRIVE_TIME 12 min; admin = AREA_ADDONS.adminPerJob $8)

| Tier | On site | Material | Floor -> price |
|---|---:|---:|---:|
| `reachable` | 45 min | $12 | (45 + 12) min: $33.25 + $12 + $8 = $53.25 / 0.40 = $133.13 -> $139 -> **$199** |
| `attic` | 90 min | $15 | (90 + 12) min: $59.50 + $15 + $8 = $82.50 / 0.40 = $206.25 -> $209 -> **$299** |

**Dead Rodent Removal & Sanitation** (owner 2026-12-24; line key `rodent_dead_animal_sanitation`, same gate and pricer):
`deadAnimalRemoval: { tier, sanitation: 'light' }` sells the removal plus a light sanitation as ONE line: `reachable`
$199 + $395 = **$594** (165 min), `attic` $299 + $395 = **$694** (210 min), no bundle discount; `in_wall` or no tier =
custom quote. Both parts come from the prices staff already edit (`rodent_dead_animal_removal`, `rodent_sanitation`
light), so there is no separate price row. It covers the light tier's 300 sq ft only: any other `sanitation` value, or a
separate `services.sanitation` on the same estimate, is a 400. For a larger area sell the plain removal and Rodent
Sanitation separately. Staff-sold only (not self-bookable, not in the public price ranges).

Until 2026-10-29 a second, lower "riding" price applied when the estimate had other
priced rodent work; the owner retired it the same day. Only `tier` is read from the
request. The line carries its stated cost in `costs` so the pricing audit costs it
without an inventory mapping.
A commercial property gets a commercial manual-quote line (no auto price). The line is
discountable exactly like the other rodent one-time lines (the 15% recurring-customer
perk; no bundle). The two prices and the two on-site minutes are DB-editable as
`pricing_config.rodent_dead_animal_removal` (`dead-animal-removal-config.js` is the one
validator for the admin PUT and the db-bridge sync: plain JSON numbers, prices $1 to
$2,000, whole minutes 1 to 480, the whole row or nothing; the retired `riding` key never
prices anything: a row may still carry an in-bounds value (ignored, so an earlier admin
edit keeps its prices and minutes and the panel's inline edits save), and a Pricing Logic
save strips it; a malformed or deleted row leaves the code defaults on the next sync). Migration `20261029160100` brings a row
still holding the 10-29 seed, and the catalog's three price cells, to the one price.

**Could not find it (owner 2026-10-30): the customer pays the full price.** The price
covers the search. The estimate says so before the customer accepts
(`estimate-one-time-copy.json`): if the rodent can't be found, the odor is treated
where it is strongest, the smell usually fades in two to four weeks, and one free
recheck comes within 14 days if flies or a stronger smell show where it is (the
assurance bullet). No wall or ceiling is opened without the customer's OK. The tech
records `Rodent not found after search` (and `Odor treated where strongest`) on the
rodent sanitation form the removal uses; that report says the search happened, never
claims a cleanup, and carries the recheck offer, and the form refuses it beside
`Removed dead rodent`. The office books the recheck as a $0 visit. **Rain:** the key is
on the scheduler's rain-OK list (`rain-fit.js`), like rodent sanitation (owner
2026-10-30: indoor work).

**Gate rule: NEW QUOTES ONLY.** With the gate off the estimator does not offer the
service and the engine refuses a `services.deadAnimalRemoval` input with a 400
`failClosed` `PricingError` (`DEAD_ANIMAL_REMOVAL_GATED`, thrown before the commercial
hand-off), so nothing is dropped silently. An estimate already saved with the line
stays a normal estimate: send, accept, booking and completion read the stored row, not
this pricer, and work like any rodent line. Only a re-price (a new engine run) of that
estimate with the gate off is refused.

**WaveGuard:** `rodent_bait` is a tier qualifier and is eligible for the
recurring tier percentage. The separate `rodent_guarantee` and
`rodent_bait_setup` keys remain excluded from percentage discounts.

---

## 10. One-Time Services

Standalone prices are applied via `priceOneTimePest` / `priceOneTimeLawn` /
`priceOneTimeMosquito` in `service-pricing.js`.

**One-time minimum:** $199 after every discount, or $149 for a customer already on a plan (owner 2026-12-28, new quotes; `one-time-minimum.js`, a code constant; stamps `legacyOneTimePestMin199` / `legacyOneTimeMosquitoMin199` keep older quotes at $199).

**Pest one-time:** `max($199, quarterlyPerApp × 2.2 multiplier)` — a straight multiple of the **quarterly** per-app rate (== pest line `basePrice`), never a discounted monthly/bimonthly per-app. Anchoring on the quarterly rate is the point: that rate already includes footprint and the current explicit pest adjustments described in §3, so one-time scales proportionally with real job difficulty — no separate sq-ft curve, no flat add-on. Lot size, tree density, and driveway do not add to the active pest price. The multiple keeps a one-off visit strictly **above** what a recurring customer pays on visit 1 ($99 setup + quarterly rate), preserving the incentive to commit. Urgency applies. Active recurring customers get the flat 15% one-time perk, with the $199 floor re-applied. Constants: `ONE_TIME.pest.{multiplier: 2.2, floor: $199}` (admin-editable via `onetime_pest` config keys `multiplier` / `floor`). `multiplier` is validated **`>= 2`** — combined with the $199 floor and the $89 pest quarterly floor, that guarantees one-time exceeds recurring visit-1 for every property; a lower value is rejected on sync. **New quotes only (owner 2026-11-26):** `max($199, round(quarterlyPerApp × 1.8), round((quarterlyPerApp + $99) × 1.10))` (`one-time-pest-price.js`; the 1.8 and 10% are code constants `ONE_TIME.pest.newRule`, not Settings), then the existing urgency, 15% perk and strictly-above-visit-1 clamp; the 10% is a list-price rule the perk does not take back. Home age adds nothing to a new pest price. A quote saved before the rule is stamped `legacyOneTimePestBuffer` (an unstamped priced estimate, or one that kept only inputs requesting pest, reads the same) and runs the paragraph above unchanged: the `multiplier` 2.2 and the plan's age step. A bedroom-band home keeps the band path.

**Lawn one-time (per treatment):** `round(max($115, round(anchor × multiple)) × treatment factor)`, floor $115, then urgency and the flat 15% one-time perk for active recurring customers, with the $115 floor re-applied. The anchor is the 6-visit per-application market price (with the flat-stretch rise), never a discounted cadence.

| Treatment | Factor, new quotes | Factor, quotes saved before the rule |
|---|---|---|
| Fertilization | 1.00 | 1.00 |
| Weed | 1.00 | 1.12 |
| Insect (`pest`, the Lawn Pest Knockdown) | 1.20 | 1.30 |
| Fungicide | 1.20 | 1.38 |

**New quotes (one lawn price lane, owner 2026-11-26):** the anchor is the St. Augustine price for EVERY grass and the multiple is 1.8. The 1.8 and the factors are code constants (`ONE_TIME.lawn.newRule`), not Settings. A quote saved before the rule (estimate stamp `legacyLawnOneLane`; an unstamped priced estimate, or one that kept only inputs asking for lawn, reads the same) keeps its own grass's anchor, the Settings multiple (`onetime_lawn.recurringPerAppMultiplier`, 2.2) and the Settings factors.

**Mosquito one-time:** based on mosquito treatable area, not gross lot. The
code-default anchor prices (owner 2026-10-25) are SMALL at 7,500 sqft $199 ·
STANDARD at 11,000 $212 · LARGE at 16,000 $230 · XL at 24,000 $255 · ESTATE at
32,000 $278 · ACRE_CLASS at 43,560 $309. Prices interpolate between anchors in
500-sqft steps, and each extra 5,000 sqft adds a little less than the one
before ($18 tapering to $13). OVER_ACRE starts at $309, adds $26 per additional
10,000-sqft increment, and requires manual review. The curve is sized on spray
volume: the Bifen I/T label sprays 1 gal per 1,000 sqft, so one 4-gal backpack
tank covers ~4,000 sqft of foliage, about a 7,500 sqft yard, and bigger yards
need more tanks but not in proportion. Add-ons remain stations × $75 and Bti
dunks × $15. Urgency and WaveGuard tier discounts do not apply; active
recurring customers receive the 15% one-time perk, with the $199 minimum
(`ONE_TIME.mosquito.floor`, admin-editable as `onetime_mosquito.floor`, 0 = off)
re-applied after it ($149 for a customer already on a plan, on a new estimate
and on a visit booked straight on the schedule). The hand-scheduled no-lot fallback
(`services.mosquito_one_time` base price) gets the same minimum for members but
never above the catalog price. Live database pricing can override these
defaults.

**Operator price override (per line):** `input.linePriceOverrides` —
`{ [service]: { price, reason } }` (a bare number is accepted as `price`) —
replaces the engine price of any priced one-time or specialty line
(`one_time_pest`, `stinging_insect`, `wdo_inspection`, `flea_package`, …) with
the typed amount. Owner ask 2026-10-09 (a $240 engine quote on a carpenter-ant
job worth $400). Applied in `estimate-engine.js` right after the pricers run
(`applyLinePriceOverrides`): the typed amount is the line's final price — the
automatic one-time perk is not re-applied on top of it; an estimate-level
manual discount still is. The line keeps the engine number as `enginePrice` /
`engineTotal` and carries `priceOverridden: true` + `priceOverrideReason`
(mapped through to the stored one-time / specialty item). Recurring (annual)
lines, retainer programs (`trap_only_retainer`, billed yearly), quote-required
lines and `pest_initial_roach` (which has its own `priceOverride` input) are
never overridden; an invalid amount surfaces as a line warning and the engine
price stands. The admin builder sends it as `options.linePriceOverrides`, so a
persisted `engineRequest` replays the override on every server reprice. Agent
estimate tools cannot set it: the forbidden-input wall refuses any `*override*`
key.

> **Public quote mapping:** `public-quote.js` maps supported website selections
> to recurring services and to one-time pest, lawn, mosquito, and specialty
> engine inputs. Cases marked quote-required or requiring unsupported/custom
> measurements still divert for human review; one-time frequency alone is not
> a recurring-only diversion rule.

---

## 11. Bed Bug Specialty

Bed bug pricing now lives in `server/services/pricing-engine/` as `priceBedBugTreatment(property, options)` and `constants.BED_BUG`. The old client `client/src/lib/estimateEngine.js` branch is deprecated and is not the source of truth.

Valid methods are `CHEMICAL`, `HEAT`, and `HYBRID`. Invalid values throw; `BOTH` is intentionally invalid. `HYBRID` must be explicitly selected and means heat plus targeted residual protection, not full heat plus a duplicate full chemical program.

Required inputs: positive integer `rooms`, `method`, `severity` (`light`, `moderate`, `heavy`, `severe`), `prepStatus` (`ready`, `partial`, `poor`, `refused`), and `occupancyType` (`singleFamily`, `apartment`, `hotel`, `studentHousing`). `stories` is optional but must be a positive integer if present. `footprint` is optional for chemical and room-only heat, but whole-home heat requires it.

Heat and hybrid require `equipment` (`INHOUSE` or `SUBCONTRACT`) and `heatScope` (`ROOMS_ONLY` or `WHOLE_HOME`). Subcontract heat requires positive `subcontractCost`.

**Prices of 2026-12-28 (new quotes only, `BED_BUG.newPrices`, code constants, estimate stamp `legacyBedBugPrices1228`):** our own heat is priced by the sq ft heated (`heatAreaSqFt`; whole-home heat falls back to the home's size): up to 200 $1,295, 300 $1,395, 400 $1,495, 500 $1,595, 600 $1,695; over 600, or no size entered, is a custom quote. Hybrid is that price + $250. The home-size modifier does not apply to it; the other modifiers do. The first chemical room is the higher of the cost-ratio price and $549, before the modifiers. Heat by a vendor is unchanged (cost x 1.25). Powderpost beetle heat reads the same sizes. Quotes made before keep the room prices below.

Chemical is a 35% cost-ratio model: `price = directCost / 0.35`, which produces roughly 65% gross margin before modifiers. Light chemical infestations include 2 visits; moderate and heavy include 3 visits. Severe infestations require quote/inspection. Since 2026-11-26 (new quotes only, estimate stamp `legacySpecialty1126`) the price is the one-room price (with the modifiers below) plus `BED_BUG.chemical.addedRoomPrice` ($349, flat, no modifier) for each room after the first.

Modifiers apply after base price: footprint, severity, prep, occupancy, stories, then urgency. Since 2026-11-26 (new quotes only, estimate stamp `legacyWholeHomeSizing`) the footprint modifier steps on the home's total living area, not the ground-floor footprint; the story modifier is a separate labor factor and is unchanged. Whole-home heat with no separate heat area uses the same total. Prep refused requires quote/inspection. Poor prep adds a callback-risk warning.

Heat includes one treatment event plus post-inspection/monitoring. Protocol output includes target ambient temperature, required minimum temperature, hold time, sensor count, active monitoring, prep checklist, and heat-sensitive item plan. Heat has no residual effect.

Bed bug services are not eligible for the blanket recurring-customer one-time add-on discount. `recurringDiscountEligible` is false and `recurringDiscountApplied` is 0.

Product cost basis is internal-only and not customer-facing. PT Alpine WSG and Distance IGR metadata are stored for audit; product labels must be verified before adding specific products to customer-facing treatment plans. Distance IGR is disabled until internal label verification confirms valid indoor bed bug structural use.

Customer-facing notes: bed bug treatment requires customer preparation, follow-up monitoring is required, chemical treatment is part of an IPM program, heat has no residual effect, additional follow-up may be required if activity persists, and severe/cluttered/unprepared/multi-unit cases may require inspection and custom quote.

---

## 12. WaveGuard Tiers

Qualifies off count of **qualifying recurring services** bundled together:

| Tier | Min services | Discount |
|---|---|---|
| Bronze | 1 | 0% |
| Silver | 2 | 10% |
| Gold | 3 | 15% |
| Platinum | 4 | 20% |

**Qualifying services:** `lawn_care`, `pest_control`, `tree_shrub`, `mosquito`,
`termite_bait`, `rodent_bait`
**Non-qualifier (still priced but doesn't count):** `palm_injection`

**Excluded from % discount (flat credits instead where noted):**
- `termite_bait` — owner ruling 2026-11-28 (new quotes only): still counts toward the WaveGuard tier (`qualifyingServices`), but receives 0% tier/bundle percentage discount itself (saved quotes replay frozen via `legacyTermiteBaitPercentDiscount`)
- `palm_injection` — $10/palm/year credit (Gold+ only), applied after billable annual pricing and capped at net $0
- `bed_bug`, `bed_bug_chemical`, `bed_bug_heat` — excluded from all blanket recurring-customer bed bug discounts; no flat credit
- `bora_care`, `pre_slab_termiticide`, `pre_slab_termidor` — fully excluded, no discount
- `german_roach_initial` — excluded to avoid double-dip with baked urgency/rc

**Recurring customer perk on one-time services:** flat 15% off. Does NOT stack with tier discount (recurring lines get tier; one-time lines get this perk; no line sees both). Bora-Care and pre-slab Termidor excluded from this perk too.

---

## 13. Specialty Services (summary)

Several cost-based specialty pricers use `price = cost / marginDivisor`; for
those pricers, a `marginDivisor` of 0.45 means a 55% target margin (margin is a
share of **price**, not markup over cost). Other services use fixed severity
tiers, bracket tables, or fixed floors as identified below.

| Service | Margin target | Floor | Notes |
|---|---|---|---|
| Plugging | 45% | $250 | 6in/9in/12in spacing rates; $1.715/plug (Home Depot SodPods Floratam 64-count, 2026-10-31) |
| Trenching | — | $600 | dirt $10/LF, concrete $14/LF; renewal $325 |
| BoraCare | 55% | — | gal $91.98, coverage 275 sqft |
| Pre-slab Termidor | 55% | — | bottle $152.10, 1250 sqft; volume disc 10+ 15% / 5+ 10% |
| Foam-drill | 55% | none (default floor 0) | cost/margin formula; tiered by treatment points (5/10/15/20) |
| German roach cleanout (`german_roach`) | fixed | $350 all-in | homes, 2 visits; saved quotes keep their own price and visits; no setup or footprint factor |
| Bed bug chemical/IPM | 65% gross margin from 35% cost ratio | room 1: cost-ratio price or $400 minimum, with the modifiers; +$349 flat per extra room on that final price (new quotes from 2026-11-26; older quotes: $400 + $250/extra room curve); the room 1 minimum is $549 on new quotes from 2026-12-28 | 2 visits light; 3 visits moderate/heavy; severe quote |
| Bed bug heat | — | $1,295 to $1,695 by sq ft heated, up to 600 (quotes before 2026-12-28: $1000/$850/$750 by room count) | requires equipment and heat scope; post-inspection included |
| Bed bug hybrid | — | heat + $250 (quotes before 2026-12-28: heat base + $175 + $75/room) | explicit method only; not full heat + full chemical |
| Flea initial | — | floor $185 (base $225) | follow-up floor $95 |
| Wasp / hornet / yellow jacket | — | tiered $150/$275/$435/$775 (level 2 was $250 before 2026-11-26) | free with recurring pest (tier-1 paper wasp / mud dauber only) |
| Rodent exclusion V2 | fixed item/bracket model | $195 point-only; $295 with linear mesh | mesh points, bird boxes, and linear feet from `RODENT.exclusionV2`; new spot repairs charge $175 a spot with `GATE_SEAL_SPOT_PRICE_175` on (`seal-spot-price.js`; two-story or tile roof spots keep their higher rate, whole-home seals keep $75 / $150); new bird boxes are $225 / $295 / $395 with `GATE_BIRD_BOX_PRICES` on (`bird-box-prices.js`); $75 inspection subject to waiver rules |
| Legacy exclusion V1 | fixed item/bracket model | home-size minimums from $395 | $50/$95/$195 simple/moderate/advanced points from `SPECIALTY.exclusion`; $75 inspection subject to waiver rules |
| WDO inspection | table | $150 to $275 | new quotes (2026-11-26): by footprint and construction, `SPECIALTY.wdo.sizeTable`; quotes saved before keep the $250 flat default (`legacyWdoFlat` stamp), which database pricing may override |

The recurring first-visit cockroach line uses the separate
`pest_initial_roach` scales in §3. The legacy explicit
`german_roach_initial` pricer starts at $100 before its urgency and
recurring-customer modifiers and represents a three-visit compatibility path;
it is not the active flat-price cleanout above. Retired from sale
2026-10-25 (owner): the public price feed and the Intelligence Bar estimate
tool no longer offer it; the engine keeps it only so stored estimates replay
as sent.

---

## 14. Payment Adjustments

**ACH discount:** retired (0%). Kept as a constant for legacy-caller safety.
**Card surcharge:** `computeChargeAmount` adds 2.90% only when card funding is
positively confirmed as credit. ACH, debit, prepaid, and unknown funding pay
the quoted base amount with no surcharge.

---

## TODOs in the engine (for v4.4 documentation)

`constants.js` flags these policy values as deserving written rationale. What is written so far is in [`docs/pricing/POLICY.md`](../../../docs/pricing/POLICY.md):
- MARGIN_FLOOR 35% threshold justification
- URGENCY multiplier values (why 1.25/1.50/2.00)
- PEST base/floor anchor (market analysis vs historical)
