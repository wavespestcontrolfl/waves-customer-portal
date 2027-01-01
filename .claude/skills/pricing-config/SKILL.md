---
name: pricing-config
description: Use for ANY change to pricing values, brackets, fees, or discounts — pricing is DB-authoritative, so editing constants.js alone silently ships nothing.
---

# Pricing changes are DB-authoritative

`server/services/pricing-engine/db-bridge.js` (`syncConstantsFromDB`) loads
`pricing_config` rows OVER the in-code constants at runtime. In any
environment that carries the row (prod does), **editing
`server/services/pricing-engine/constants.js` alone changes nothing.**

## Checklist for a pricing change

1. **constants.js** — update the in-code default (keeps fresh envs correct).
2. **Migration** — update the `pricing_config` row. Read-modify-write so
   admin edits to other keys in the same row survive; insert a
   `pricing_config_audit` row with reason + changelog identity. Exemplar:
   `server/models/migrations/20260611000003_pest_footprint_1750_bracket.js`.
3. **Admin seed** — if the value is admin-editable, make sure the admin
   seed/panel (`client/src/components/admin/PricingLogicPanel.jsx`) reflects
   the new shape.
4. **Client mirrors** — search for static copies in the client estimators and
   update them manually; they do NOT read pricing_config. Known offender
   class: `client/src/lib/estimateEngine.js` keeps static price mirrors
   (e.g. `oneTimeMosquitoLadderPrice`).
   Use ripgrep (recursive `grep` is banned in this monorepo):

   ```
   rg -n "<the old value or constant name>" client/src server/services
   ```

5. **Verify after deploy** — confirm the migration ran and the live
   estimator (`/pest-control-calculator/` flow or admin estimate builder)
   shows the new value.

## Migration / engine traps

- `pricing_changelog.version_from/to` is varchar(10) and holds ENGINE
  versions only; `category` has a CHECK constraint
  (bug/leak/rule/cost/architecture/documentation/infrastructure).
- Engine input is FLAT — `generateEstimate({ homeSqFt, ... })`, never
  `{ property: { ... } }`; the sqft adapter key is `attachedGarage`
  (not `hasAttachedGarage`).
- A pricing migration's `down()` keys off its OWN audit row, never a
  blanket revert. Direct prod `pricing_config` UPDATEs are blocked —
  always ship via migration.
- Regression baselines regenerate via
  `cd server && CAPTURE_BASELINE=1 npx jest tests/pricing-engine.regression.test.js`
  (the suite lives in the `server` workspace), then hand-apply the delta
  to `pricing-engine.baseline.json`.
- Known client-mirror sites:
  `client/src/lib/estimateEngine.js` (recurring mosquito anchors and the
  one-time ladder) and a mosquito `basePrice` in `PortalPage.jsx` that no
  screen shows. Mosquito price changes must sync both in the SAME PR, and the
  pre-push suite set must include `client-estimate-engine-pricing-drift`
  + `mosquito-estimator-adapter`.

## Standing owner rulings (dated — don't relitigate)

- **The prices in this table are code rules, each with its own stamp.** Every
  other price, the `pest_footprint` brackets included, follows the checklist
  above (constants.js plus a `pricing_config` migration).
  The table's rules are CODE constants, not Settings rows, so no Settings edit
  can move a link already sent. Quotes made before a rule replay the old price
  through the stamp in `pricingMetadata`; a priced estimate with no stamp reads
  as made before. The numbers and the owner's words are in the comment at each
  constant: read them there. To change one of these numbers, add a new constant
  and a new stamp. The matching Settings row, where one exists, prices only the
  older quotes, with two exceptions: `onetime_pest` still prices apartment and
  condo (bedroom-priced) quotes, and `onetime_lawn.floor` ($115) is live for all.
  A browser-priced save naming a rodent guarantee, lawn care, one-time lawn or
  lawn pest row is refused (409): only the server follows the live price.

  | Rule (new quotes only) | Constant | Stamp |
  | --- | --- | --- |
  | One-time pest: 1.8x quarterly, first visit + 10%, $199 minimum (owner 2026-11-26) | `ONE_TIME.pest.newRule` | `legacyOneTimePestBuffer` |
  | Pest above 5,500 sq ft: +$8 a visit per 1,000 sq ft (owner 2026-11-26) | `PEST.aboveTablePer1000`, `PEST.aboveTableStartSqFt` | `legacyPestAboveTable` |
  | Bed bug and rodent guarantee sized on the whole home; first-visit roach fee, one-time pest and recurring pest stay on the ground floor (owner 2026-11-26, 2026-11-27) | `estimate-engine.js` | `legacyWholeHomeSizing` |
  | One lawn price lane: Bermuda, Zoysia and (owner 2026-12-30) Bahia read the St. Augustine rows; one-time lawn 1.8x (owner 2026-11-26) | `LAWN_ONE_LANE`, `ONE_TIME.lawn.newRule` | `legacyLawnOneLane`; Bahia rows: `legacyBahiaLawnPrice` (a Bahia quote from 2026-11-26 to 2026-12-30 carries `legacyLawnOneLane: false`) |
  | Bed bug added room $349, mosquito above 2 acres, stinging insect level 2 $275 (owner 2026-11-26) | `BED_BUG.chemical.addedRoomPrice`, `SPECIALTY.wasp.tiers` | `legacySpecialty1126` |
  | Bed bug heat by size, first chemical room $549, powderpost beetles (owner 2026-12-28) | `BED_BUG.newPrices`, `POWDERPOST_BEETLE` | `legacyBedBugPrices1228` |
  | Plan customer's one-time pest or mosquito minimum $149 (owner 2026-12-28) | `one-time-minimum.js` | `legacyOneTimePestMin199`, `legacyOneTimeMosquitoMin199` |
  | Bird boxes $225, $295 and $395 (owner 2027-01-01) | `bird-box-prices.js` | `legacyBirdBoxPrices` |

  A stand-alone cockroach treatment is $350 for 2 visits on every new home
  quote (owner 2026-12-27, `SPECIALTY.germanRoach.price`).
- **Pricing floors** (2026-07-17 disarmed every margin/program floor): the lawn
  35% margin is a review line only and discounts apply in full (owner
  2026-11-02). **Lawn $55 minimum after discounts** (owner 2026-11-06,
  `lawn_pricing_v2.minimumPerVisitAfterDiscount`; 0 turns it off with no
  deploy): every 9x/12x lawn customer pays at least $55 an application after
  the WaveGuard tier % and a typed discount, and the LIST price is raised so
  the full discount still shows. New quotes only: a saved quote replays the
  value stamped in `pricingMetadata` (0 when unstamped). The owner ruled a 35% floor for T&S; it is
  not built (it waits on the T&S protocol). Every other margin/program floor
  stays disarmed and report-only: do not flag "below floor" outside lawn, and
  do not add a floor without an owner ruling. The owner-set one-time list
  minimums stay live and re-apply after the 15% recurring-customer perk
  (mosquito $199, `ONE_TIME.mosquito.floor`, owner 2026-10-25).

  Retired 2026-11-29 (#8920): raising the lawn LIST price to reach the $55
  minimum, for new quotes.

- **One-time mosquito ladder** (owner 2026-10-25): starts at $199 and each
  extra 5,000 sq ft adds a little less than the one before. Keep the
  per-segment slope non-increasing, over-acre step included, when repricing.
- **Lawn IS WaveGuard-tier-discountable** (2026-07-28): the old
  "lawn non-discountable" rule is DEAD — never re-flag
  `discount-engine.js` lawn eligibility.
- **Lawn 12x/app never exceeds 9x/app**: runtime cap
  `min(prev, floor(enh × 12/9))` (`LAWN_PRICING_V2_LADDER_CAP` + client
  lawnLookup mirror).
- **Quarterly lawn and the basic/4-app tier are retired for NEW sales**
  (accept-time 409 `retired_lawn_cadence_selection`); legacy plans keep
  billing as sold.
- **Pest cadence curve** (quarterly 1.00 / bi-monthly 0.88 / monthly 0.78)
  applies to RECURRING pest only — one-time pest anchors on the
  undiscounted quarterly base. The curve is code-only; the old
  `pricing_config.pest_frequency` row is inert/removed — never rewire it
  or add an admin editor for it.
- **Mosquito recurring rate is settled** (2026-07-26, +10% ≈ 60% margin) —
  never re-cut it.
- **≥5-unit condo/association stacks price as Multifamily COMMERCIAL**;
  don't lower `AGGREGATE_MIN_UNITS` (5).

## Related guardrails

- Marketing pages never hardcode dollar amounts — link to
  `/pest-control-calculator/` instead.
- Services without a catalog price stay blank — never default to $0.00.
- The $99 WaveGuard membership fee applies to SOLO recurring pest or SOLO
  recurring mosquito only (bundle = no fee; never on lawn/T&S/termite) —
  see waves-billing invariant 9 for the code authority.
