/**
 * Every production caller of performPropertyLookup, and its ONE scope
 * decision (address-match round 1, PR 7). The lookup's commercial-suite leg
 * — the suite / whole-building question (GATE_LOOKUP_BUSINESS_IDENTITY), the
 * suite size from a license or a listing (GATE_COMMERCIAL_SUITE_SIZING,
 * GATE_LOOKUP_LISTING_SIZE) — is OPT-IN per caller (`commercialSuiteSizing:
 * true`, the #4840 rule): a caller that does not opt in gets the ordinary
 * lookup, no business identity, no suite candidate, no scope question, and
 * its response is stripped of the parent-parcel context.
 *
 * The decision lives HERE, once, so a reader can see every surface at a
 * glance and a new caller has to declare itself: lookup-callers-guard.test.js
 * fails when a performPropertyLookup call site in server/ does not pass
 * through lookupOptionsFor(). Direct callers of lookupPropertyFromAITrio
 * (the record trio, no profile) are listed too, for the same reason.
 *
 *   suiteSizing: true   the surface can ASK and ANSWER the scope question
 *                       (buttons, or the engine's own composer verdict)
 *   suiteSizing: false  everything else: no way to answer, a public or
 *                       customer surface (never priced on a Places listing),
 *                       or a cache warm whose consumer decides for itself
 */

// `termiteBaitWalls: true`: the caller prices (or feeds) a new termite bait quote, so its lookup may read the county's
// wall drawing (GATE_TERMITE_COUNTY_WALLS, termite-bait-walls.js). A call that is not for bait may decline it; none may
// ask for it. `termiteBaitBackfill: true`: a cache-only read may ask too, for the walls or the first floor, because it would otherwise never measure.
//
// `countyFirstFloor: true`: the caller prices a home (or feeds one that does), so its lookup may read the first floor's size from
// the same drawing (GATE_COUNTY_FIRST_FLOOR). A call about one unit declines it.
//
// `file`: the ONE production file that may use this id (relative to server/),
// and `calls`: how many times that file uses it. The guard test fails when
// an id is used anywhere else, or more times than declared, so a new
// surface, even one added inside the same file, cannot borrow another
// caller's decision without its own entry (or a reviewed count bump).
// Each entry is frozen too (`freezeEntries` below): a consumer that loads
// first cannot flip `CALLERS.public_quote.suiteSizing` and opt a customer
// surface in for every later caller.
const CALLERS = freezeEntries({
  // Staff, can answer: the admin estimate tool's own lookup route (occupancy
  // buttons on the panel; wholeProperty for an association job).
  admin_estimate_tool: { surface: 'staff', suiteSizing: true, livePermitLookup: true, termiteBaitWalls: true, countyFirstFloor: true, calls: 1, file: 'routes/property-lookup-v2.js', why: 'the panel asks and answers the scope question' },
  // The county wall length a staff quote counts termite bait stations on: a free cache-only re-read when the estimate
  // tool prices or saves, so a length posted by a browser is never used.
  staff_bait_length: { surface: 'staff', suiteSizing: false, livePermitLookup: false, termiteBaitWalls: true, calls: 1, file: 'services/termite-bait-length-source.js', why: 'cache-only; reads the measured walls and nothing else' },
  // Automation that drafts a priced estimate from a call: the composer's own
  // commercial verdict answers for it, and an unresolved scope goes red.
  estimator_engine: { surface: 'automation', suiteSizing: true, livePermitLookup: true, termiteBaitWalls: true, countyFirstFloor: true, calls: 1, file: 'services/estimator-engine/index.js', why: 'the engine answers scope from the call and refuses to price an unresolved one' },
  // Staff, but no answer surface: the legacy GET lookup route (no client
  // reads it today) and the Intelligence Bar's lookup tool. A suite question
  // raised here could not be answered, and its 409 at pricing would block
  // the bar. Suite sizing stays with the admin estimate tool.
  admin_lookup_get: { surface: 'staff', suiteSizing: false, livePermitLookup: true, calls: 1, file: 'routes/admin-property-lookup.js', why: 'no answer surface' },
  intelligence_bar_lookup: { surface: 'staff', suiteSizing: false, livePermitLookup: true, calls: 1, file: 'services/intelligence-bar/estimate-tools.js', why: 'no answer surface; suite sizing is the estimate tool\'s' },
  // Staff editor for lawn / bed / tree areas: the building is not what it
  // measures.
  property_service_areas: { surface: 'staff', suiteSizing: false, livePermitLookup: false, calls: 1, file: 'services/property-service-areas.js', why: 'area editor; building size is not read' },
  // Cache warm after a call: the engine opts in itself when it runs.
  call_cache_warm: { surface: 'automation', suiteSizing: false, livePermitLookup: true, countyFirstFloor: true, calls: 1, file: 'services/call-property-lookup.js', why: 'warms the shared cache; the consumer decides' },
  // Customer-facing: the website quote and lookup, the portal / chat pricing,
  // the service report cross-sell and its warm. Never a Places listing, never
  // a suite size (#4840: public surfaces keep the ordinary lookup).
  public_property_lookup: { surface: 'public', suiteSizing: false, livePermitLookup: false, termiteBaitWalls: true, countyFirstFloor: true, calls: 1, file: 'routes/public-property-lookup.js', why: 'customer surface' },
  public_quote: { surface: 'public', suiteSizing: false, livePermitLookup: false, termiteBaitWalls: true, countyFirstFloor: true, calls: 1, file: 'routes/public-quote.js', why: 'customer surface, cache-only' },
  customer_pricing_ai: { surface: 'customer', suiteSizing: false, livePermitLookup: false, countyFirstFloor: true, calls: 1, file: 'services/customer-pricing-ai.js', why: 'customer self-quote' },
  report_cross_sell: { surface: 'customer', suiteSizing: false, livePermitLookup: false, countyFirstFloor: true, calls: 1, file: 'services/service-report/cross-sell.js', why: 'customer report, cache-only' },
  report_cross_sell_prewarm: { surface: 'automation', suiteSizing: false, livePermitLookup: false, countyFirstFloor: true, calls: 1, file: 'services/service-report/evidence-prewarm.js', why: 'warms the cross-sell cache for a customer report' },
  // The one-time job to plan offer's price (buildStartOffer in cross-sell.js): a job computes it with nobody
  // watching, and it goes to the customer in an offer email. Its own file and entry, so it never runs under the
  // report card's decision. Cache-only, with strict cache reads; a customer surface, so never a suite size.
  plan_start_offer: { surface: 'customer', suiteSizing: false, livePermitLookup: false, countyFirstFloor: true, calls: 1, file: 'services/service-report/start-offer-lookup.js', why: 'customer offer price that a job computes: cache-only, strict cache reads' },
  // Website lead drafts (GATE_LEAD_DRAFT_PROPERTY_LOOKUP): a free cache read
  // when the draft is built, and one live lookup in the background for a
  // draft priced on the default size. Only a county-assessed single-family
  // home and lot at an address with no unit is used; no answer surface.
  lead_draft: { surface: 'automation', suiteSizing: false, livePermitLookup: true, countyFirstFloor: true, calls: 2, file: 'services/lead-draft-measurements.js', why: 'a cache-only read when the draft is built, then one background lookup for a draft still on the default size; county home and lot only' },
  // The app-made new-home estimate for a customer's move (GATE_MOVING_AUTO_ESTIMATE): one
  // lookup of the new address per move, priced only on the county-assessed home and lot of
  // a single-family house; no answer surface, the office prices anything else.
  moving_auto_estimate: { surface: 'automation', suiteSizing: false, livePermitLookup: true, countyFirstFloor: true, calls: 1, file: 'services/moving-auto-estimate.js', why: 'one lookup per move; county home and lot only; the office prices anything else' },
  // The technician estimate tool's price preview (GATE_TECH_ESTIMATES): a free cache-only read of the visit's or the
  // typed address, then at most one live lookup on a miss (counted against the technician's daily budget), priced
  // at list price. A technician cannot answer a suite or whole-building question.
  tech_estimate_tool: { surface: 'staff', suiteSizing: false, livePermitLookup: true, termiteBaitWalls: true, termiteBaitBackfill: true, countyFirstFloor: true, calls: 2, file: 'services/tech-estimate-price.js', why: 'technician price preview: a cache-only read, then one live lookup on a miss; no way to answer the scope question' },
});

function freezeEntries(registry) {
  for (const entry of Object.values(registry)) Object.freeze(entry);
  return Object.freeze(registry);
}

// Direct callers of lookupPropertyFromAITrio (the raw record trio, no
// enriched profile, no suite leg): WDO intelligence prompts that read home
// facts only. Listed with the number of direct calls each file makes, so
// the guard can tell a declared bypass from a new one, a stale entry from a
// live one, and a second call (a second purpose) from the declared one.
const TRIO_CALLERS = freezeEntries({
  'routes/admin-projects.js': { calls: 1, why: 'WDO project intelligence prompt: home facts only, no price' },
  'services/appointment-tagger.js': { calls: 1, why: 'WDO appointment tagger: home facts only, no price' },
});

/**
 * The lookup options for a declared caller. `extra` carries the caller's
 * own flags (refresh, cacheOnly, persist, prioritizeAccuracy, occupancy…);
 * the scope decision is never overridable from a call site.
 */
function lookupOptionsFor(callerId, extra = {}) {
  const caller = CALLERS[callerId];
  if (!caller) throw new Error(`unknown property-lookup caller: ${callerId}`);
  const { commercialSuiteSizing: _ignoredSuite, livePermitLookup: _ignoredLivePermit, termiteBaitWalls: forBait, termiteBaitBackfill: _ignoredBackfill, countyFirstFloor: forFloor, ...rest } = extra;
  return {
    ...rest,
    ...(caller.suiteSizing ? { commercialSuiteSizing: true } : {}),
    ...(caller.livePermitLookup ? { livePermitLookup: true } : {}),
    ...(caller.termiteBaitWalls && forBait !== false ? { termiteBaitWalls: true } : {}),
    ...(caller.countyFirstFloor && forFloor !== false ? { countyFirstFloor: true } : {}),
    ...(caller.termiteBaitBackfill ? { termiteBaitBackfill: true } : {}),
  };
}

module.exports = { CALLERS, TRIO_CALLERS, lookupOptionsFor };
