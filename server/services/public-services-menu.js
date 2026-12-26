/**
 * Public services menu — the ONE product list every customer-facing surface
 * renders from (quote-to-estimate alignment C2). Built from the catalog:
 * active, non-archived rows with public_quote_selectable = true.
 *
 * Contract (stable, consumed by the astro site): service_key, name (the
 * catalog name verbatim), family, mode, cadence (recurring rows only),
 * public_instant_quote. Engine keys are NEVER exposed — the portal
 * translates service_key → engine path internally. The admin-maintained
 * services.description is NOT exposed either: it is internal copy that has
 * never passed the customer-facing copy rules (AGENTS.md) — the site keeps
 * its own reviewed product copy keyed by service_key (pre-push codex P1).
 */
const db = require('../models/db');
const { LAWN_TIERS, TREE_SHRUB } = require('./pricing-engine/constants');
const { NEW_TERMITE_BAIT_OFFER, NEW_TERMITE_BAIT_CADENCE } = require('./pricing-engine/new-termite-bait-offer');

const FAMILY_LABELS = {
  pest_control: 'Pest Control',
  lawn_care: 'Lawn Care',
  mosquito: 'Mosquito Control',
  tree_shrub: 'Tree & Shrub',
  termite: 'Termite',
  rodent: 'Rodent',
  inspection: 'Inspections',
  specialty: 'Specialty',
};

const CADENCE_LABELS = {
  semiannual: 'Semiannual',
  quarterly: 'Quarterly',
  bimonthly: 'Bi-Monthly',
  every_6_weeks: 'Every 6 Weeks',
  monthly: 'Monthly',
  seasonal_feb_oct: 'Seasonal',
  annual: 'Annual',
};

// Lossless service_key → /api/public/quote/calculate request. A product is
// public_instant_quote ONLY when this map carries the COMPLETE engine
// options that select exactly that product (cadence / tier), so a consumer
// can never pick one catalog product and receive another's price (pre-push
// codex P1). Keys use the vocabularies the engine actually prices:
//   pest.frequency  quarterly | bimonthly | monthly     (no semiannual)
//   lawn.tier       standard | enhanced | premium      (no 4-app basic)
//   mosquito.tier   seasonal9 | monthly12
//   treeShrub.tier  light | standard | enhanced (light hidden 2026-09-24,
//                   enhanced 2026-12-24: never instant; instantForRow gates them below)
//   sanitation.tier light | standard | heavy
// Everything absent here is quote-on-request (a keyed lead the office
// estimates). This is a pricing-engine capability, kept in code, and MUST
// stay in step with routes/public-quote.js PUBLIC_QUOTE_SERVICE_KEYS
// (asserted by public-services-menu.test.js). Rodent Inspection is a flat
// $75 (owner ruling 2026-08-29).
const PUBLIC_QUOTE_REQUESTS = Object.freeze({
  pest_general_quarterly: { pest: { frequency: 'quarterly' } },
  pest_general_bimonthly: { pest: { frequency: 'bimonthly' } },
  pest_general_monthly: { pest: { frequency: 'monthly' } },
  one_time_pest_control: { oneTimePest: {} },
  pest_initial_cleanout: { oneTimePest: {} },
  lawn_care_recurring: { lawn: { tier: 'standard' } },
  lawn_care_6week: { lawn: { tier: 'enhanced' } },
  lawn_care_monthly: { lawn: { tier: 'premium' } },
  mosquito_seasonal: { mosquito: { tier: 'seasonal9' } },
  mosquito_monthly: { mosquito: { tier: 'monthly12' } },
  tree_shrub_quarterly: { treeShrub: { tier: 'light' } },
  tree_shrub_program: { treeShrub: { tier: 'standard' } },
  tree_shrub_6week: { treeShrub: { tier: 'enhanced' } },
  rodent_bait_quarterly: { rodentBait: {} },
  rodent_trapping: { rodentTrapping: {} },
  // Catalog flea_tick prices the two-visit Flea Elimination Package (engine
  // key flea_package) — the engine's only flea offer since the owner ruling
  // 2026-09-03 ("flea should be two visits"; migration 20260903000060).
  flea_tick: { flea: {} },
  // The yearly plan (owner 2026-12-23). The catalog row stays quarterly because
  // existing customers are scheduled from it, so the cadence check below keeps
  // this key priced by our team, not instant.
  termite_bait: { termite: { ...NEW_TERMITE_BAIT_OFFER } },
  rodent_inspection: { rodentInspection: {} },
  // Service-menu phase 2 (2026-09-03): one-time products the engine already
  // prices from the lookup alone. Mosquito prices by treatable lot area;
  // station / dunk add-ons are staff-scoped, never site-selected. Lawn pest
  // knockdown is the engine's lawnPestControl line (turf-priced, so a
  // lot-only lookup routes it to review like the lawn programs); the
  // site-collected grass track rides along (mergeKeyedRequestOptions).
  mosquito_one_time: { oneTimeMosquito: {} },
  lawn_pest_knockdown: { lawnPestControl: {} },
  // Owner ruling 2026-09-03: cockroach_control is the two-treatment package
  // priced as ONE standalone knockdown (engine pestInitialRoach on the
  // regular_standalone footprint scale); the included second visit is booked
  // at completion at no charge (typed-followup-obligation
  // TWO_TREATMENT_PACKAGE_KEYS). Species / severity / price override are
  // staff-scoped — the site prices the native (regular) scale. Instant
  // price only: the self-book funnel cannot carry the catalog identity the
  // second visit needs (public-quote NO_SELF_BOOK_LINE_SERVICES).
  cockroach_control: { pestInitialRoach: { roachType: 'regular' } },
  // Turf Pricing V2 (GATE_TURF_PRICING_V2, owner 2026-12-02): Fire Ant Yard Treatment
  // ($129 standalone min / $99 same-visit lawn member, L&O lawn lane) and Web Sweep
  // ($89 standalone / $59 same-visit, Tech #2 pest lane). Instant only while gate is ON.
  area_addon_fire_ant_yard: { fireAnt: {} },
  area_addon_web_sweep: { areaAddOns: [{ key: 'web_sweep' }] },
});
// Selectable but NOT instant (quote-on-request), because the public engine
// needs inputs the website does not collect or returns a manual line:
//   palm_injection (palm count) · bed_bug_treatment (method) ·
//   dethatching / termite_trenching / termite_slab_pretreat (quote-required
//   lines) · lawn_care_quarterly ·
//   lawn_care_one_time (manually scoped: fert / weed / insect — the keyed
//   request carries no treatment type) · rodent_sanitation_light/standard/heavy
//   (one engine key covers three rows, so acceptance could stamp no service_id).
//   bee_wasp_removal (species / tier / removal inputs decide $75–$450 of
//   removal the site does not collect) · plugging / top_dressing (spacing /
//   depth options move the price ~4× and the site does not collect them) ·
//   rodent_exclusion_only (per-entry-point pricing; with no counts the
//   engine returns the floor) — all pre-push / GH codex findings.
//   Office-only rows (cadence variants, termite riders, the rodent job
//   decomposition, species tiers) are no longer selectable at all — see
//   migration 20260903000020 (owner rulings 2026-09-03).
// The contract test runs every instant key through the engine and requires
// a positive, non-manual line.
const PUBLIC_INSTANT_QUOTE_KEYS = new Set(Object.keys(PUBLIC_QUOTE_REQUESTS));

// Deep copy so a caller can never mutate the canonical request.
function quoteServicesForKey(serviceKey) {
  const req = PUBLIC_QUOTE_REQUESTS[serviceKey];
  return req ? JSON.parse(JSON.stringify(req)) : null;
}

// Visits/year the mapped request selects, for recurring products — the
// catalog row's visits_per_year is admin-editable, so a row whose cadence
// no longer matches its request is NOT advertised or priced as instant
// (pre-push codex P1: the menu and the request must agree).
// [visits/year, catalog frequency] the mapped request selects. Both are
// admin-editable on the row, so both must still agree.
const REQUEST_CADENCE = {
  pest: { quarterly: [4, 'quarterly'], bimonthly: [6, 'bimonthly'], monthly: [12, 'monthly'] },
  lawn: { standard: [6, 'bimonthly'], enhanced: [9, 'every_6_weeks'], premium: [12, 'monthly'] },
  mosquito: { seasonal9: [9, 'seasonal_feb_oct'], monthly12: [12, 'monthly'] },
  treeShrub: { light: [4, 'quarterly'], standard: [6, 'bimonthly'], enhanced: [9, 'every_6_weeks'] },
  rodentBait: [4, 'quarterly'],
  termite: [NEW_TERMITE_BAIT_CADENCE.visitsPerYear, NEW_TERMITE_BAIT_CADENCE.frequency],
};
function expectedCadenceForRequest(request) {
  if (!request) return null;
  if (request.pest) return REQUEST_CADENCE.pest[request.pest.frequency] ?? null;
  if (request.lawn) return REQUEST_CADENCE.lawn[request.lawn.tier] ?? null;
  if (request.mosquito) return REQUEST_CADENCE.mosquito[request.mosquito.tier] ?? null;
  if (request.treeShrub) return REQUEST_CADENCE.treeShrub[request.treeShrub.tier] ?? null;
  if (request.rodentBait) return REQUEST_CADENCE.rodentBait;
  if (request.termite) return REQUEST_CADENCE.termite;
  return null; // one-time products carry no cadence
}
// True when the catalog row (as it is NOW) still describes the product the
// mapped request prices: recurring rows must match visits/year AND
// frequency; one-time rows must not have become recurring.
// The standalone cockroach request prices ONE knockdown and presents the
// two-treatment package typed-followup-obligation schedules (visit 2 at
// completion, then stops). Two independently admin-editable authorities
// describe the package to the customer — the catalog row's visits_per_year
// and the live pest_base.initial_roach.display.regular_standalone.treatments
// the estimate line renders ("Includes N treatment visits.") — and BOTH must
// still say two, or the instant quote advertises a package the obligation
// does not deliver (pre-push codex P1; codex #3842 r1 P1).
const COCKROACH_PACKAGE_VISITS = 2;
// The count the customer is promised is FROZEN into the engine input at
// quote time (public-quote); this gate only decides whether the package is
// advertised instant. Its second authority is the persisted
// pricing_config row itself — read directly, never this process's engine
// constants (which only the admin save's own worker resyncs, and which a
// full resync per public request would be too expensive to refresh —
// codex #3842 r3–r5). Absent / unreadable ⇒ unverified ⇒ not instant.
async function cockroachPackageCountVerified(conn = db) {
  try {
    if (!(await conn.schema.hasTable('pricing_config'))) return false;
    const row = await conn('pricing_config').where({ config_key: 'pest_base' }).first('data');
    if (!row) return false;
    const data = typeof row.data === 'string' ? JSON.parse(row.data) : row.data;
    return Number(data?.initial_roach?.display?.regular_standalone?.treatments) === COCKROACH_PACKAGE_VISITS;
  } catch {
    return false;
  }
}
function requestMatchesCatalogRow(serviceKey, row) {
  const request = PUBLIC_QUOTE_REQUESTS[serviceKey];
  if (!request || !row) return false;
  if (request.pestInitialRoach) {
    return row.billing_type !== 'recurring' && Number(row.visits_per_year) === COCKROACH_PACKAGE_VISITS;
  }
  const expected = expectedCadenceForRequest(request);
  if (expected == null) return row.billing_type !== 'recurring';
  return Number(row.visits_per_year) === expected[0] && String(row.frequency || '') === expected[1];
}

// Site-supplied options a keyed request may carry — ONLY those the engine
// needs and the website actually collects (grass type for the lawn family:
// the recurring program and the one-time pest knockdown are both priced on
// the track's bracket table). Everything else is fixed by the canonical
// request.
const LAWN_TRACKS = new Set(['st_augustine', 'bahia', 'bermuda', 'zoysia']);
const FLEA_COMPLEXITIES = new Set(['light', 'moderate', 'heavy']);
function mergeKeyedRequestOptions(request, bodyServices) {
  if (!request) return null;
  const out = JSON.parse(JSON.stringify(request));
  const track = String(bodyServices?.lawn?.track || '').toLowerCase();
  if (LAWN_TRACKS.has(track)) {
    if (out.lawn) out.lawn.track = track;
    if (out.lawnPestControl) out.lawnPestControl.track = track;
  }
  // Flea infestation complexity (light / moderate / heavy) when the site
  // collected it; absent, the package prices at the base (light) rate.
  const fleaComplexity = String(bodyServices?.flea?.fleaComplexity || '').toLowerCase();
  if (out.flea && FLEA_COMPLEXITIES.has(fleaComplexity)) out.flea.fleaComplexity = fleaComplexity;
  return out;
}
function turfPricingV2GateOn() {
  const { turfPricingV2Live } = require('../config/feature-gates');
  return Boolean(turfPricingV2Live && turfPricingV2Live());
}
const INSTANT_KEY_GATES = Object.freeze({
  area_addon_fire_ant_yard: turfPricingV2GateOn,
  area_addon_web_sweep: turfPricingV2GateOn,
});
function hiddenTierForRequest(req) {
  return Boolean((req?.lawn?.tier && LAWN_TIERS[req.lawn.tier]?.hidden)
    || (req?.treeShrub?.tier && TREE_SHRUB.tiers[req.treeShrub.tier]?.hidden));
}
// `packageCountVerified` = cockroachPackageCountVerified() as read by the
// caller for this request/menu build; false (or omitted) keeps the cockroach
// package quote-on-request (fail closed) — every other row ignores it.
function instantForRow(row, { packageCountVerified = false } = {}) {
  if (!PUBLIC_INSTANT_QUOTE_KEYS.has(row.service_key) || !requestMatchesCatalogRow(row.service_key, row)) return false;
  const req = PUBLIC_QUOTE_REQUESTS[row.service_key];
  if (req?.pestInitialRoach && packageCountVerified !== true) return false;
  const gateCheck = INSTANT_KEY_GATES[row.service_key];
  if (gateCheck && !gateCheck()) return false;
  return !hiddenTierForRequest(req);
}

function modeFor(row) {
  if (row.category === 'inspection') return 'inspection';
  return row.billing_type === 'recurring' ? 'recurring' : 'one_time';
}

function menuItem(row, opts = {}) {
  const mode = modeFor(row);
  const item = {
    service_key: row.service_key,
    name: row.name,
    family: FAMILY_LABELS[row.category] || row.category,
    family_key: row.category,
    mode,
    public_instant_quote: instantForRow(row, opts),
  };
  if (mode === 'recurring') {
    // A new customer is sold the yearly bait plan, whatever cadence the row schedules existing ones at.
    const sold = PUBLIC_QUOTE_REQUESTS[row.service_key]?.termite
      ? { frequency: NEW_TERMITE_BAIT_CADENCE.frequency, visits_per_year: NEW_TERMITE_BAIT_CADENCE.visitsPerYear }
      : row;
    item.cadence = {
      key: sold.frequency || null,
      label: CADENCE_LABELS[sold.frequency] || null,
      visits_per_year: sold.visits_per_year == null ? null : Number(sold.visits_per_year),
    };
  }
  return item;
}

const TURF_PRICING_V2_MENU_KEYS = ['area_addon_fire_ant_yard', 'area_addon_web_sweep'];

async function loadPublicServicesMenu(conn = db) {
  if (!(await conn.schema.hasColumn('services', 'public_quote_selectable'))) return [];
  // A retired-for-sale row is never advertised, even if an admin re-selects
  // it in the Service Library (codex r19 P1): RETIRED_SALE_SERVICE_KEYS is
  // the authority for "never offered as a new sale"; FORMERLY_PUBLIC_KEYS
  // below is only cached-form compatibility for keys already posted.
  const { retiredSaleServiceKeys } = require('./pricing-engine/retired-sale-catalog');
  const turfV2On = turfPricingV2GateOn();
  const query = conn('services')
    .where({ is_active: true, is_archived: false })
    .whereNotIn('service_key', [...retiredSaleServiceKeys()]);
  if (turfV2On) {
    query.where(function selectableOrTurfV2() {
      this.where('public_quote_selectable', true).orWhereIn('service_key', TURF_PRICING_V2_MENU_KEYS);
    });
  } else {
    query.where({ public_quote_selectable: true });
  }
  const rows = await query
    .orderBy([{ column: 'category' }, { column: 'sort_order' }, { column: 'name' }])
    .select('service_key', 'name', 'category', 'billing_type', 'frequency', 'visits_per_year');
  // One targeted read of the persisted count per menu build (only when the
  // catalog carries the package row).
  const packageCountVerified = rows.some((r) => PUBLIC_QUOTE_REQUESTS[r.service_key]?.pestInitialRoach)
    ? await cockroachPackageCountVerified(conn)
    : false;
  return rows.map((row) => menuItem(row, { packageCountVerified }));
}

// The catalog row a lead-supplied key names — ONLY when it is a product a
// NEW customer may choose; null otherwise. Callers derive the lead's display
// label from `name` so key and label can never disagree (pre-push codex P1:
// serviceKey and serviceInterest are independently attacker-controlled).
// Keys the menu advertised until migration 20260903000020 (and, for
// lawn_care_recurring, 20260924000010 — 6x lawn retired; and, for
// tree_shrub_quarterly, 20260924020000 — 4x/quarterly T&S retired; and, for
// tree_shrub_6week, 20261224220000 — 9x T&S retired) hid them. A visitor
// on a cached quote page, or on the astro fallback snapshot until it is
// refreshed, can still post one; it must keep resolving (AGENTS.md: astro
// form posts are an external contract, breaking them is P0) — as a
// quote-on-request lead, never instant. Kept in step with the migration's
// HIDE_KEYS by public-quote-menu-tier-c-hide.test.js. Drop entries once the
// snapshot has shipped without them for a release.
const FORMERLY_PUBLIC_KEYS = new Set([
  'pest_general_semiannual', 'palm_injection_semiannual', 'palm_injection', 'lawn_care_quarterly',
  'german_roach_initial', 'tick_control', 'mud_dauber_removal',
  'termite_bond_10yr', 'termite_bond_5yr', 'termite_bond_1yr', 'termite_monitoring', 'foam_recurring',
  'foam_drill', 'termite_pretreatment', 'termite_spot_treatment',
  'rodent_exclusion_only', 'rodent_trapping_exclusion', 'rodent_trapping_sanitation',
  'rodent_trapping_exclusion_sanitation', 'rodent_wire_mesh', 'rodent_bird_box', 'rodent_general_one_time',
  'rodent_sanitation_light', 'rodent_sanitation_standard', 'rodent_sanitation_heavy',
  'lawn_care_recurring', 'tree_shrub_quarterly', 'tree_shrub_6week', 'wildlife_trapping',
]);

async function publicSelectableService(serviceKey, conn = db) {
  if (!serviceKey) return null;
  try {
    if (!(await conn.schema.hasColumn('services', 'public_quote_selectable'))) return null;
    const row = await conn('services')
      .where({ service_key: serviceKey, is_active: true, is_archived: false })
      .first('id', 'service_key', 'name', 'billing_type', 'visits_per_year', 'frequency', 'booking_enabled', 'public_quote_selectable');
    if (!row) return null;
    const selectable = row.public_quote_selectable === true
      || (turfPricingV2GateOn() && TURF_PRICING_V2_MENU_KEYS.includes(row.service_key));
    if (!selectable && !FORMERLY_PUBLIC_KEYS.has(serviceKey)) return null;
    // booking_enabled rides along so /calculate never mints a self-book slot
    // for a product the Service Library has turned off (GH codex #3585).
    // The cockroach package's persisted count is read HERE, so the route's
    // pre-engine re-call of this function re-verifies both authorities.
    const packageCountVerified = PUBLIC_QUOTE_REQUESTS[serviceKey]?.pestInitialRoach ? await cockroachPackageCountVerified(conn) : false;
    return { service_key: row.service_key, name: row.name, instant: selectable && instantForRow(row, { packageCountVerified }), booking_enabled: row.booking_enabled !== false };
  } catch {
    // Fail closed to a prose-only lead: a keyed lead must never be created
    // from an unverified key, and a catalog read failure must not fail intake.
    return null;
  }
}

async function isPublicSelectableServiceKey(serviceKey, conn = db) {
  return !!(await publicSelectableService(serviceKey, conn));
}

module.exports = {
  COCKROACH_PACKAGE_VISITS, cockroachPackageCountVerified, LAWN_TRACKS, loadPublicServicesMenu, publicSelectableService, isPublicSelectableServiceKey, quoteServicesForKey, mergeKeyedRequestOptions, requestMatchesCatalogRow, menuItem, PUBLIC_QUOTE_REQUESTS, PUBLIC_INSTANT_QUOTE_KEYS, FORMERLY_PUBLIC_KEYS, FAMILY_LABELS, CADENCE_LABELS, REQUEST_CADENCE };
