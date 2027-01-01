/**
 * Estimator Engine — deterministic half: engine input mapping, pricing,
 * sanity bands, lane classification, and the draft estimate row.
 *
 * Everything after the composer is code: the intent's service selections +
 * arbitrated property facts become a generateEstimate() input, the result is
 * checked against recent comparable estimates (comps band) and the
 * estimate_actuals calibration table, and the outcome lands in one of three
 * lanes:
 *
 *   green  — draft created, everything solid; one-click review + send.
 *   yellow — draft created with flagged gaps (fallback sqft source, comps
 *            outlier, constraint flags, partial manual-quote lines…).
 *   red    — NO draft; notification only (out of scope, unpriceable, or the
 *            composer skipped). A wrong estimate in front of a customer is
 *            worse than no estimate.
 *
 * Sending is never automated — drafts surface in admin/estimates exactly
 * like the existing IB quoting-agent drafts and the operator sends.
 */

const crypto = require('crypto');
const db = require('../../models/db');
const { endOfETDayAfterDays } = require('../../utils/datetime-et');
const logger = require('../logger');
const { generateEstimate } = require('../pricing-engine');
const {
  lockSupersededDraftInTx,
  archiveSupersededDraftInTx,
  acquireAutomatedEstimateLocks,
  automatedDuplicateBlock,
  listOpenEstimatesByCustomerId,
  listOpenEstimatesByPhone,
  phoneLookupValues,
  withAutomatedEstimateDedupeLocks,
} = require('../estimate-automation-duplicates');
const { LOOKUP_PALM_REVIEW_REASON } = require('./lookup-palm-review');
const { FALLBACK_SQFT_SOURCES, SQFT_SOURCES, _private: { pricingSafePropertyType } } = require('./source-arbitration');
const { validateEstimateDeliveryOptions } = require('../estimate-delivery-options');
const { callAutoSendShadowVerdict } = require('./call-auto-send-shadow');
const { isNanpTollFreeNumber } = require('../../utils/phone');
const { AI_CALLER_REVIEW_WARNING, PARTNER_REVIEW_WARNING, cleanRelayedPhone, isPartnerRelay } = require('../call-ai-caller');
const AI_CALLER_DRAFT_FALLBACK_NAME = 'AI assistant call (see transcript)';
const PARTNER_DRAFT_FALLBACK_NAME = 'Referral partner call (see transcript)';

function pushContactPhoneLaneReason(reasons, intent, context) {
  if (context?.aiCallerRelay?.detected) {
    reasons.push(isPartnerRelay(context.aiCallerRelay) ? PARTNER_REVIEW_WARNING : AI_CALLER_REVIEW_WARNING);
    return;
  }
  const composerLast10 = phoneLookupValues(intent.customer_phone).last10;
  const verifiedLast10 = phoneLookupValues(context?.phone).last10;
  if (composerLast10 && verifiedLast10 && composerLast10 !== verifiedLast10) {
    reasons.push(`composer proposed a different contact number (${intent.customer_phone}) than the verified caller ID — the draft keeps the caller ID; edit the phone before send if the customer asked for the other number`);
  }
}

function resolveDraftCustomerName(intent, context) {
  if (context?.aiCallerRelay?.detected) {
    const leadName = context.leadIsForThisCall
      ? [context?.lead?.first_name, context?.lead?.last_name].filter(Boolean).join(' ').trim()
      : '';
    return context.aiCallerRelay.homeowner?.full_name || leadName
      || (isPartnerRelay(context.aiCallerRelay) ? PARTNER_DRAFT_FALLBACK_NAME : AI_CALLER_DRAFT_FALLBACK_NAME);
  }
  return intent.customer_name || 'Unknown caller';
}

function resolveDraftCustomerEmail(context) {
  return (context?.leadIsForThisCall && context?.lead?.email)
    || (!context?.aiCallerRelay?.detected && !context?.customerPhoneAmbiguous && context?.customer?.email)
    || null;
}

function resolveDraftCustomerId(context) {
  return context?.aiCallerRelay?.detected ? null : (trustedLinkedCustomer(context)?.id || null);
}
const { PRICING_BASIS: UNIT_BAND_PRICING_BASIS } = require('../pricing-engine/unit-band-pricing');
const { sameStreetAddress } = require('./address-compare');
const { scopeUnresolvedVerdict, businessReviewReasons } = require('./business-scope-engine');
const { withNewTermiteBaitOffer } = require('../pricing-engine/new-termite-bait-offer');
const { withBothShrubPrograms, bothShrubProgramsSaved } = require('../pricing-engine/new-tree-shrub-offer');
const {
  unitScopeGuardrailsEnabled,
  hasPrimaryStreetNumber,
} = require('./unit-scope-model');

const LANES = { GREEN: 'green', YELLOW: 'yellow', RED: 'red' };

// IB quoting-agent persona out-of-scope line, kept identical here: commercial
// buildings over 10k sqft are relationship quotes, not auto-drafts.
const COMMERCIAL_FOOTPRINT_RED_SQFT = 10000;

// The commercial relationship-quote red, as a named predicate: classifyLane
// consumes it for the lane decision, and the pipeline re-tests it to route
// this specific red into the commercial proposal lane (gated) instead of the
// bell-only dead end. One predicate so the two sites can never drift.
function isCommercialRelationshipRed({ intent, propertyFacts }) {
  return intent?.is_commercial === true
    && positive(propertyFacts?.home?.value) > COMMERCIAL_FOOTPRINT_RED_SQFT;
}

const COMPS_MIN_SAMPLES = 3;
const COMPS_BAND_LOW = 0.5;
const COMPS_BAND_HIGH = 2.0;
const CALIBRATION_WARN_ABS_DELTA_PCT = 15;

// Owner 2026-11-28 one-lawn-track ruling, and 2026-12-30 for Bahia ("It's all the same"): only Paspalum still
// needs a manual program review before sending. Bahia's label limits are warnings on the visit's products.
const LABEL_RESTRICTED_LAWN_TRACKS = Object.freeze(new Set(['paspalum']));

// Routine operational / field-access notes belong on the technician brief and
// draft notes — never as pricing-lane blockers holding clean residential quotes
// out of the green lane.
const OPERATIONAL_ONLY_CONSTRAINT_FLAGS = Object.freeze(new Set([
  'pets_on_property',
  'gated_access',
  'gate_code',
  'dog_in_yard',
  'call_ahead',
  'text_ahead',
  'access_weekdays_absent',
  'move_in_timing',
  'lockbox_access',
  'preferred_day_or_time',
  'text_only_contact',
  // Bahia runs the one lawn program (owner 2026-12-30); its label limits are warnings on the visit's products.
  'bahia_grass_label_restriction',
]));

function splitConstraintFlags(flags = []) {
  const pricingFlags = [];
  const operationalFlags = [];
  for (const item of Array.isArray(flags) ? flags : []) {
    const key = String(item?.flag || '').trim().toLowerCase();
    if (key && OPERATIONAL_ONLY_CONSTRAINT_FLAGS.has(key)) operationalFlags.push(item);
    else if (item) pricingFlags.push(item);
  }
  return { pricingFlags, operationalFlags };
}

function pushRestrictedLawnTrackReason(reasons, track, line) {
  const key = String(track || '').trim().toLowerCase();
  if (!key || !LABEL_RESTRICTED_LAWN_TRACKS.has(key)) return;
  if (line?.track && line.track !== track) {
    reasons.push(`caller's grass track '${track}' is not in the pricing vocabulary — priced on the ${line.grassType || line.track} table; verify program fit before send`);
  }
}

function positive(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function lineRequiresReview(line = {}) {
  return !!(
    line.quoteRequired
    || line.requiresManualReview
    || line.requiresMeasurement
    // Oversize-lawn custom quotes carry a price but the note says "field
    // verification required" — priced-but-custom is still review-blocking.
    || line.customQuoteFlag
    || line.requiresCustomQuote
    || (Array.isArray(line.manualReviewReasons) && line.manualReviewReasons.length)
    // No caller-stated count and no property density data: the pricer
    // silently priced ZERO trees (fixed costs only) — an underquote with no
    // warning of its own, so the draft must carry the review flag here.
    // v4.7: palms exempt this line ONLY when they actually priced —
    // service-line palms (which fold into the legacy tree terms while the
    // reserve is unarmed) or any palms once the reserve is armed. A
    // PROPERTY-sourced palm count with the reserve off deliberately prices
    // nothing, so exempting it would let that fixed-cost underquote bypass
    // review — the exact hole this gate exists to catch.
    || (line.service === 'tree_shrub'
      && line.treeCountSource === 'default_zero'
      && !(Number(line.palmCount) > 0
        && (line.palmCountSource === 'service_line' || line.palmReserveActive === true)))
  );
}

// The residential lawn pricer reports its low-confidence signal as
// turfConfidence/turfBasis, NOT pricingConfidence. Flag by BASIS, not just
// confidence: plausibleMaxTurfCap comes back MEDIUM yet means the estimate
// was capped at the parcel's plausible maximum — every heuristic/capped
// basis is a field-verification price. Measured/supplied bases
// (measuredTurfSf, lawnSqFt, estimatedTurfSf) stay green unless graded LOW.
const HEURISTIC_TURF_BASES = new Set([
  'lotFallback', 'plausibleMaxTurfCap', 'legacyHardscapeEstimate',
  'countyPrior', 'commercialLotFallback', 'commercialDefault',
]);

function lineHasHeuristicTurf(line = {}) {
  return String(line.turfConfidence || '').toLowerCase() === 'low'
    || (line.turfBasis != null && HEURISTIC_TURF_BASES.has(line.turfBasis));
}

// A priced row whose price a human must check before it stands as exact: a
// marker lineRequiresReview covers, a heuristic turf grade, a LOW pricing
// confidence, or a footprint the engine guessed. A guessed footprint is
// AGENTS.md's "fpSource fallback" marker: the pricers write it as
// footprintWasDefaulted and a *fallback footprintSource. They set
// requiresManualReview with it today; the test reads the marker itself, so a
// row that carries only the marker still counts (codex pre-push r30 P1).
// The plan mint's result check (engineResultNeedsReview) and the estimate
// seed's review check (cross-sell) both call it, so the two cannot drift.
// `turfGrade: false` leaves the heuristic turf grade out, for an object that
// is not a priced row (the seed check's property summary).
function lineNeedsReviewBeforeExactPrice(line = {}, { turfGrade = true } = {}) {
  return lineRequiresReview(line)
    || (turfGrade && lineHasHeuristicTurf(line))
    || String(line.pricingConfidence || '').toLowerCase() === 'low'
    || line.footprintWasDefaulted === true
    || [line.footprintSource, line.fpSource].some((source) => /fallback/i.test(String(source || '')));
}

// Bases that describe a REAL treated area for the priced property (an
// operator/profile measurement, a supplied lawn area, or a confident
// lookup estimate) — the complement of HEURISTIC_TURF_BASES above.
const MEASURED_TURF_BASES = new Set(['measuredTurfSf', 'lawnSqFt', 'estimatedTurfSf']);

// True when every turf-bearing line priced from a measured/supplied area.
// A unit quote with such a measurement needs no lot: its treated area is
// already known, so the missing-lot review reason would be false (codex
// r18 P2).
function turfAreaFullyMeasured(lines = [], engineInput = null) {
  // The engine INPUT is authoritative: priceOneTimeLawn consumes the
  // measured area through its recurring calculation but omits turfBasis/
  // turfSf from the returned line, so a line-metadata-only test parked
  // every measured one-time lawn unit quote (codex r35 P1).
  // ...but a PROFILE-sourced area whose unit could not be verified is not a
  // measurement of the quoted unit — Apt A's saved turf must not silence the
  // no-lot review on Apt B (codex pre-push r19 P1). Only an explicit false
  // refuses: a measured area from any other source carries no such flag and
  // keeps the shortcut.
  if (positive(engineInput?.measuredTurfSf)) {
    return engineInput?.measuredTurfUnitVerified !== false;
  }
  const turfLines = lines.filter((l) => l.turfBasis != null
    || l.turfSf || l.turfSqFt || l.treatableArea);
  return turfLines.length > 0
    && turfLines.every((l) => MEASURED_TURF_BASES.has(String(l.turfBasis || ''))
      && !lineHasHeuristicTurf(l));
}

// ── Engine input ──────────────────────────────────────────────

// Lookup-resolved feature modifiers → the pest pricer's features vocabulary.
// The enriched profile describes the QUOTED parcel (the lookup ran on the
// final quoted address), so its pool/cage, shrub density, landscape
// complexity, and water adjacency feed real per-feature adjustments —
// without this a caged-pool, heavy-landscaping home green-laned at the
// bare-property price. Deliberately NOT mapped: tree density for pest
// (retired from pest pricing on main by #2794) and large driveway anywhere
// (retired estimator-wide 2026-07-30) — wiring either here would add money
// that vanishes at merge. treeDensity still
// flows top-level for the tree & shrub pricer's density-estimate fallback.
// Enriched merge fields carry literal 'UNKNOWN' when neither records nor
// vision resolved them — that must stay OFF the engine input.
function knownEnrichedValue(value) {
  const v = String(value || '').trim();
  return v && v.toUpperCase() !== 'UNKNOWN' ? v : null;
}

// Trust predicate lives in one place — the customer-facing pricing
// assistant applies the same rule (services/lookup-confidence.js).
const {
  lookupBedAreaIsTrustworthy, lookupPalmCountIsTrustworthy, lookupTurfEstimateIsTrustworthy, hasGlobalVerifyFlag, structuralTrustVerdicts,
} = require('../lookup-confidence');

function lookupFeatureModifiers(enriched) {
  if (!enriched) return null;
  const up = (v) => String(v || '').toUpperCase();
  const poolCage = up(enriched.poolCage) === 'YES';
  return {
    // 'POSSIBLE' (satellite sees a pool the county doesn't) stays unpriced —
    // it could be the neighbor's.
    pool: up(enriched.pool) === 'YES',
    poolCage,
    ...(poolCage && enriched.poolCageSize
      ? { poolCageSize: String(enriched.poolCageSize).toLowerCase() }
      : {}),
    ...(enriched.shrubDensity ? { shrubs: enriched.shrubDensity } : {}),
    ...(enriched.landscapeComplexity ? { complexity: enriched.landscapeComplexity } : {}),
    nearWater: !['', 'NONE', 'NO', 'UNKNOWN'].includes(up(enriched.nearWater)),
  };
}

// The source families a story count may be attributed to (the lookup's source classifier names them).
const KNOWN_STORY_SOURCE_TYPES = new Set(['verified', 'county', 'cadastral', 'permit', 'builder', 'listing', 'aggregator']);

// Story provenance → the pricing engine's storiesSource vocabulary.
// 'estimated' fires the stories_estimated manual-review reason in the
// story-sensitive pricers (pest per-story, termite bait linear feet).
function storiesSourceForPricing(propertyFacts) {
  if (!positive(propertyFacts?.stories)) return 'default';
  const evidence = propertyFacts?.storiesEvidence;
  if (evidence) {
    // AI stories-fallback provenance FAILS CLOSED: only an explicitly
    // direct, attributable, non-low-confidence answer prices as a lookup.
    // Attributable means a VALID http(s) URL that classifies to a known
    // source family — prose ("the county site"), "unknown", or malformed
    // model output must ride the stories_estimated review rail, not
    // auto-price termite/pest. Missing/unknown basis (legacy-format
    // responses) likewise fails closed.
    let urlOk = false;
    try {
      const parsed = new URL(evidence.sourceUrl);
      urlOk = parsed.protocol === 'http:' || parsed.protocol === 'https:';
    } catch { /* not a URL — fail closed */ }
    const direct = evidence.basis === 'direct'
      && evidence.confidence !== 'low'
      && urlOk
      && KNOWN_STORY_SOURCE_TYPES.has(evidence.sourceType);
    return direct ? 'lookup' : 'estimated';
  }
  return 'lookup';
}

// Does a lookup record's story count name where it came from? Either the AI stories fallback's own evidence (graded above), or
// the record search's field evidence for the count: a known source family with no verify mark. A count with neither is nobody's
// finding. Pest above the 5,500 sq ft table reads this before a looked-up count sets a price no person has seen (the website
// quote and the lead draft); the grader above keeps its own rule for every other reader.
function storyCountHasEvidence(propertyRecord) {
  if (propertyRecord?._storiesEvidence) return true;
  const entry = propertyRecord?._fieldEvidence?.stories;
  const evidence = Array.isArray(entry) ? entry[0] : entry;
  return !!evidence && evidence.fieldVerify !== true
    && KNOWN_STORY_SOURCE_TYPES.has(String(evidence.sourceType || '').toLowerCase());
}

// Palm count for the Tree & Shrub service line (owner ruling 2026-10-05:
// "lookup palms, tree & shrub only, never injections"). Returns a COPY of
// the intent's services; the intent itself is never mutated.
//  - the caller stated a count on the T&S line: untouched;
//  - a trusted lookup count of 1..200 palms: becomes services.treeShrub
//    .palmCount. It is deliberately NOT written to property.palmCount —
//    resolvePalmCount reads that for palm-INJECTION lines and treats it as a
//    green-lane fallback, so an AI count there would auto-price per-palm
//    injections nobody measured. The draft then flags that line for review
//    (lookup-palm-review.js): the satellite read can over-count;
//  - a trusted 0: no palms, nothing set and no flag;
//  - no lookup, a distrusted or an invalid count: palmCountUnverified, which
//    the pricer turns into the palm_count_unverified review reason when it
//    priced zero palms (count the palms on the aerial photo before sending).
// The count rides the service line, so the pricer labels it palmCountSource
// 'service_line': the same pricing path, the same review exemptions and the
// same replay keep (treeShrubPalmProvenanceForReplay) as a caller-stated count.
function servicesWithTreeShrubPalms(services, { isCommercial, lookupEnriched }) {
  const ts = services.treeShrub;
  if (isCommercial || !ts || typeof ts !== 'object') return services;
  if (ts.palmCount !== undefined && ts.palmCount !== null && String(ts.palmCount).trim() !== '') return services;
  const raw = lookupEnriched?.estimatedPalmCount;
  const count = Number(raw);
  const validWhole = raw !== null && raw !== undefined && String(raw).trim() !== ''
    && Number.isInteger(count) && count >= 0 && count <= 200;
  if (lookupEnriched && validWhole) {
    // lookupPalmCountIsTrustworthy rejects a zero count outright (the lookup
    // stores 0 as its "found no palms" sentinel), so a zero is judged by the
    // same confidence and wrong-premise verdict applied to a placeholder
    // positive count.
    const trusted = lookupPalmCountIsTrustworthy(count === 0
      ? { ...lookupEnriched, estimatedPalmCount: 1 }
      : lookupEnriched);
    if (trusted) {
      return count === 0 ? services : { ...services, treeShrub: { ...ts, palmCount: count, palmCountFromLookup: true } };
    }
  }
  return { ...services, treeShrub: { ...ts, palmCountUnverified: true } };
}

// Pest visit count on the call-agent draft (owner 2026-11-17, "both", price
// study): a home pest program starts at quarterly visits. In 90 days all 43
// sent pest estimates went out quarterly, and the 3 drafts the composer
// started at another count were each re-priced by hand. The count that was
// discussed stays on the intent; classifyLane names it as the first review
// reason, so the first send still stops for the operator.
// Commercial pest is left alone: its visit count is the risk-type program's
// (resolveCommercialCadence), never this field.
const DISCUSSED_PEST_VISITS = {
  monthly: { name: 'monthly', perYear: 12 },
  bimonthly: { name: 'bi-monthly', perYear: 6 },
};

function discussedPestVisitCount(intent) {
  if (!intent || intent.is_commercial === true) return null;
  const discussed = String(intent.services?.pest?.frequency || '').toLowerCase();
  return DISCUSSED_PEST_VISITS[discussed] ? discussed : null;
}

// Read off the two facts themselves (the count on the intent against the
// count that priced), so the reason can never report a re-price that did not
// happen: an input built without quarterlyPestStart yields nothing.
function discussedPestVisitReason({ intent, engineInput, lines }) {
  const discussed = DISCUSSED_PEST_VISITS[discussedPestVisitCount(intent)];
  if (!discussed || engineInput?.services?.pest?.frequency !== 'quarterly') return null;
  if (!lines.some((l) => l.service === 'pest_control')) return null;
  return `pest visit count: ${discussed.name} (${discussed.perYear} a year) was discussed, and this draft prices quarterly (4 a year) — change the visit count before send if the customer wants ${discussed.name}`;
}

function lookupSiteEngineFields(lookupEnriched, isCommercial, address) {
  if (isCommercial || !lookupEnriched) return {};
  // County wall lengths for the termite bait count (pricing-engine/termite-bait-length.js). Never for one unit: the composer can add
  // the unit after the home was measured, and a unit alone does not start a second lookup.
  const { vouchForBaitWalls } = require('../pricing-engine/termite-bait-length');
  const { hasSubpremiseSignal } = require('./property-facts-shadow')._private;
  const out = hasSubpremiseSignal({ address }) ? {} : { termiteBaitWalls: vouchForBaitWalls(lookupEnriched.termiteBaitWalls) };
  if (!hasSubpremiseSignal({ address }) && lookupEnriched.firstFloor) out.firstFloor = lookupEnriched.firstFloor;
  const wp = lookupEnriched.waterProximity || lookupEnriched.nearWater;
  if (knownEnrichedValue(wp)) out.waterProximity = wp;
  if (knownEnrichedValue(lookupEnriched.waterDistance)) out.waterDistance = lookupEnriched.waterDistance;
  if (lookupEnriched.hasDock === true) out.hasDock = true;
  return out;
}

function buildEngineInput({
  intent, propertyFacts, context, priorQualifyingServices = [],
  profileDescribesQuotedProperty = false, profileMeasurementUnitExact = false,
  lookupEnriched = null, unitBandPricing = null,
  // Opt-in, set by the call-agent pipeline only. The tech estimate tool and
  // the moving re-price share this mapper and price the count they were given.
  // learnedRaises: the raises the owner approved for new AI drafts (learned-prices.js), same callers.
  quarterlyPestStart = false, learnedRaises,
}) {
  // profileDescribesQuotedProperty is POSITIVELY established by the caller
  // (the trusted profile's saved address street-matches the final quoted
  // address) — an extraction-supplied different address never re-gathers,
  // so absence-of-regather is not proof the profile describes this home.
  // Only then may the profile's saved turf measurement / property type
  // steer pricing.
  const isCommercial = intent.is_commercial === true;
  // A global verification failure ('address' — the geocoder snapped to a
  // different premise; 'all' — no property record at all) invalidates the
  // WHOLE enriched payload, not one field of it. Dropping it here is the
  // only way to be sure another parcel's features, tree density,
  // construction/roof/foundation facts and mosquito multiplier can't steer
  // an auto-generated draft. The RECORD leg of the same failure is handled
  // upstream: runDraftPipeline strips the parcel-scoped signals
  // (propertyRecord/parcelView) before property-fact arbitration, so the
  // snapped parcel's county dimensions never arrive here as high-confidence
  // facts either.
  if (hasGlobalVerifyFlag(lookupEnriched)) lookupEnriched = null;
  const featureModifiers = isCommercial ? null : lookupFeatureModifiers(lookupEnriched);
  const homeSqFt = positive(propertyFacts?.home?.value);
  const lotSqFt = positive(propertyFacts?.lot?.value);
  const homeSource = propertyFacts?.home?.source || SQFT_SOURCES.NONE;
  const lotSource = propertyFacts?.lot?.source || SQFT_SOURCES.NONE;

  const quotedServices = quarterlyPestStart && discussedPestVisitCount(intent)
    ? { ...intent.services, pest: { ...intent.services.pest, frequency: 'quarterly' } }
    : (intent.services || {});

  return {
    services: servicesWithTreeShrubPalms(withBothShrubPrograms(withNewTermiteBaitOffer(quotedServices, { isCommercial }), { isCommercial }), { isCommercial, lookupEnriched }),
    isCommercial,
    category: intent.category || (isCommercial ? 'COMMERCIAL' : 'RESIDENTIAL'),
    // Freshly-resolved type (lookup/extraction) beats the profile's saved
    // type — a stale "Single Family" on the customer row must not re-price a
    // condo/townhome as detached. The profile fallback runs through the same
    // pricing-key normalization (admin UI stores display labels like
    // "Townhome" that the pest normalizer would silently default).
    propertyType: isCommercial
      ? 'commercial'
      : (propertyFacts?.propertyType
        || (profileDescribesQuotedProperty ? pricingSafePropertyType(context?.customer?.property_type) : null)
        // Gate ON: an unresolved classification stays visibly 'unknown'
        // (the pest normalizer prices it at the neutral default, same
        // dollars as before, and classifyLane parks the draft with an
        // explicit property_type_unresolved reason) — it must never
        // silently become single_family, because a plausible-but-wrong
        // type prices confidently wrong where a missing one is observable
        // and recoverable (owner ruling 2026-08-11).
        || (unitScopeGuardrailsEnabled() ? 'unknown' : 'Single Family')),
    // customers.property_sqft is TREATED LAWN AREA by schema — the correct
    // plumbing is the engine's measured-turf input, never home sqft.
    ...((!isCommercial && profileDescribesQuotedProperty && positive(context?.customer?.property_sqft))
      ? {
        measuredTurfSf: Number(context.customer.property_sqft),
        // Provenance, not pricing: this number is the PROFILE's, admitted by
        // a match that tolerates a missing/absent unit. It still prices
        // exactly as before — but it may not stand in for a measurement OF
        // THIS UNIT when a unit-scoped draft asks whether review can be
        // suppressed (codex pre-push r19 P1).
        measuredTurfUnitVerified: profileMeasurementUnitExact === true,
      }
      : {}),
    // Existing-customer WaveGuard context: qualifying recurring services the
    // caller already has, so an add-on quote gets the combined tier discount
    // and recurring-customer perks (same key the admin save path feeds).
    ...(priorQualifyingServices.length ? { priorQualifyingServices } : {}),
    commercialRiskType: intent.commercial_risk_type || null,
    commercialSubtype: intent.commercial_subtype || null,
    ...(homeSqFt ? { homeSqFt } : {}),
    // Residential-unit bedroom band (GATE_UNIT_BAND_PRICING): the resolved
    // table rows ride INSIDE the input so the stored draft replays exactly
    // what priced it. Only band-priced keys change behavior in the engine;
    // the audit fields (missing/parked/unresolved) are read by classifyLane.
    ...(unitBandPricing ? { unitBandPricing } : {}),
    // Commercial pest/termite/rodent price off the BUILDING footprint; feed
    // the arbitrated value under both names (profile derivation accepts either).
    ...(isCommercial && homeSqFt ? { footprintSqFt: homeSqFt } : {}),
    ...(lotSqFt ? { lotSqFt } : {}),
    // Provenance-driven safety: a fallback-sourced lot must not auto-price
    // commercial mosquito, and a fallback/missing building size must not
    // auto-price commercial pest — the engine's own manual-quote guards key
    // off these flags.
    lotSizeMeasured: !!lotSqFt && !FALLBACK_SQFT_SOURCES.has(lotSource),
    // A suite_type_default is a business-type GUESS (no license, no operator
    // measurement): it is NOT a measured building, so every measured-only
    // guard (bed bug, termite bait, rodent bait, initial roach) keeps its
    // manual-quote posture. footprintSizeEstimated is the separate, narrow
    // opt-in that lets RECURRING commercial pest price off the guess — and
    // grades every priced commercial line LOW (generateEstimate). A
    // license_seats size is a real state record: measured, MEDIUM.
    ...(isCommercial
      ? {
        buildingSizeMeasured: !!homeSqFt && !FALLBACK_SQFT_SOURCES.has(homeSource)
          && homeSource !== SQFT_SOURCES.SUITE_TYPE_DEFAULT,
      }
      : {}),
    ...(isCommercial && homeSource === SQFT_SOURCES.SUITE_TYPE_DEFAULT
      ? { footprintSizeEstimated: true }
      : {}),
    // Lookup-resolved feature modifiers (residential — the commercial risk
    // model prices off footprint/risk-type, not homeowner features).
    ...(featureModifiers ? { features: featureModifiers } : {}),
    ...(!isCommercial && lookupEnriched?.treeDensity
      ? { treeDensity: lookupEnriched.treeDensity }
      : {}),
    // Tree & Shrub measurement inputs from the lookup. Without these the
    // T&S pricer had no bed area at all on this path and fell back to its
    // fallback bed size (now 1,200 sqft; bedAreaSource 'fallback', LOW
    // confidence, manual review) — the Aug-2026 audit found two of the three real T&S quotes
    // priced that way. estimatedBedAreaSf lands as bedAreaSource
    // 'estimated' / MEDIUM confidence, so the provenance stays truthful:
    // an AI-derived area is never labelled an operator measurement.
    // The admin estimator already prefills both fields from the same
    // enriched payload (EstimateToolViewV2) — this closes the agent path.
    // Only a CONFIDENT lookup area is forwarded. priceTreeShrub upgrades any
    // estimatedBedAreaSf to pricingConfidence 'medium' with no review
    // reason, so an area read off obstructed or stale imagery would turn a
    // low-confidence draft into a green one-click lane. When the lookup
    // itself says the measurement needs verification, forwarding nothing is
    // the honest move: the pricer then falls back to the lot inference (or
    // its fallback bed size), both of which carry their own review markers.
    ...(!isCommercial && lookupBedAreaIsTrustworthy(lookupEnriched)
      ? { estimatedBedAreaSf: Number(lookupEnriched.estimatedBedAreaSf) }
      : {}),
    // The lookup's turf estimate — the engine's own turf source when no
    // operator/profile measurement exists (measuredTurfSf and lawnSqFt still
    // win inside computeTurfArea, so a saved treated-lawn area beats this).
    // Without it the agent path priced lawn from the lot heuristic even when
    // the lookup had measured the turf, and the customer estimate showed a
    // lot-based guess as the treatable area (owner report 2026-08-27). Same
    // trust predicate as the customer-facing pricing path; provenance rides
    // along so computeTurfArea grades a county-prior seed (LOW +
    // field-verify) or a parcel-clamped vision figure honestly instead of
    // treating either as a satellite measurement. countyTurfCeilingSf is
    // deliberately NOT forwarded: its validity is tied to the lookup's own
    // dims (countyCeilingStillValid on the admin path), and the arbitrated
    // facts here can differ — the engine's lot-based plausible max still
    // clamps.
    // Never on a unit/suite scope whose lot was cleared (not_applicable:*):
    // the lookup measured the development's master parcel, not the unit, and
    // an estimatedTurfSf basis counts as measured in turfAreaFullyMeasured —
    // it would price the unit's lawn off the whole parcel and silence the
    // "measure the treatable area" review in classifyLane.
    ...(!isCommercial
      && !String(propertyFacts?.lot?.source || '').startsWith('not_applicable:')
      && lookupTurfEstimateIsTrustworthy(lookupEnriched)
      ? {
        estimatedTurfSf: Number(lookupEnriched.estimatedTurfSf),
        turfSource: lookupEnriched.turfSource || null,
        turfCappedToParcel: lookupEnriched.turfCappedToParcel === true,
      }
      : {}),
    // The lookup's estimatedPalmCount is deliberately NOT forwarded as
    // property.palmCount: that field is read by BOTH the T&S reserve and
    // resolvePalmCount, and the latter treats it as a valid green-lane
    // fallback for a palm-INJECTION line (requiresManualReview: false) — so
    // an AI-detected count would auto-price per-palm injections nobody
    // measured. A trusted count goes onto the T&S service line only
    // (servicesWithTreeShrubPalms above, owner ruling 2026-10-05); with no
    // trusted count that line carries palmCountUnverified and goes to review.
    // Structural facts deriveModifiers() prices from: home age (pest $/app),
    // construction + foundation (termite/WDO), roof type (rodent). UNKNOWN
    // merges stay off the input so the engine's own defaults apply.
    ...(!isCommercial && positive(lookupEnriched?.yearBuilt)
      ? { yearBuilt: Number(lookupEnriched.yearBuilt) }
      : {}),
    ...(!isCommercial && knownEnrichedValue(lookupEnriched?.constructionMaterial)
      ? { constructionMaterial: lookupEnriched.constructionMaterial }
      : {}),
    ...(!isCommercial && knownEnrichedValue(lookupEnriched?.foundationType)
      ? { foundationType: lookupEnriched.foundationType }
      : {}),
    // The lookup's weak-evidence verdict on those two (only the WDO price reads it): false prices the construction as unknown. Its size
    // verdict is true here: a wrong-premise lookup never reaches this point (hasGlobalVerifyFlag above clears it), and the sizes come
    // from the call's own facts.
    ...(!isCommercial ? structuralTrustVerdicts(lookupEnriched || {}) : {}),
    ...(!isCommercial && knownEnrichedValue(lookupEnriched?.roofType)
      ? { roofType: lookupEnriched.roofType }
      : {}),
    // Mosquito water rule unified across all 4 channels (owner 2026-12-01
    // "mosquito flat 10"): pass yard-touching water / county dock evidence
    // instead of the legacy 1.13x-1.75x multiplier override so phone drafts
    // price identically to Admin, Website, and Portal quotes.
    ...lookupSiteEngineFields(lookupEnriched, isCommercial, intent.address),
    stories: positive(propertyFacts?.stories) || 1,
    // Provenance the story-sensitive pricers key their review reasons off —
    // a defaulted count on a 2-story home must carry storiesSource so
    // termite bait (linear-feet math) flags itself instead of silently
    // underquoting. A low-confidence AI inference is 'estimated' (fires the
    // same stories_estimated review reason), NOT 'lookup' — the bare
    // positive-integer check dressed every fallback guess as a real lookup.
    storiesSource: storiesSourceForPricing(propertyFacts),
    address: intent.address || null,
    leadSource: 'call_pipeline', ...require('../learned-prices').learnedOverrides(learnedRaises, intent),
  };
}

// Stamp the pest curve at the source (audit 2026-07-28): the intent schema
// can't carry services.pest.version, so drafts persisted unstamped inputs
// and every later replay had to re-derive the sold curve from the stored
// result — the PUBLIC replay boundary defaulted unstamped inputs to v1,
// rendering (and accepting) a v2-priced draft at retired v1 bi-monthly/
// monthly prices. Persist the version the engine actually priced with so
// replays (public ladder, accept, admin revision) are stamped without
// inference. Pure: returns a new object when it stamps, never mutates.
function stampPestCurveVersion(engineInputs = {}, engineResult = null) {
  const pest = engineInputs?.services?.pest;
  if (!pest || typeof pest !== 'object' || pest.version) return engineInputs;
  const pricedPestLine = (engineResult?.lineItems || [])
    .find((li) => li?.service === 'pest_control');
  if (!pricedPestLine) return engineInputs;
  return {
    ...engineInputs,
    services: {
      ...engineInputs.services,
      pest: { ...pest, version: pricedPestLine.pricingVersion === 'v2' ? 'v2' : 'v1' },
    },
  };
}

// ── Totals ────────────────────────────────────────────────────
// Prefer the engine summary (matches the lead-webhook automation); fall back
// to summing priced line items (commercial flat lines can sit outside the
// recurring-discount summary buckets).
function deriveTotals(engineResult) {
  const summary = engineResult?.summary || {};
  const lines = engineResult?.lineItems || [];
  // Money CONSISTENCY over conservatism: stored totals must equal what the
  // engine payload (which the public view recomputes from) says — dropping a
  // priced review-only line here would make the stored, notification, and
  // customer-rendered amounts disagree. Review-only lines instead force the
  // yellow lane with an explicit provisional-amount flag, and genuinely
  // unpriced (quote-required) lines carry no numbers to begin with.
  const pricedLines = lines.filter((l) => Number(l.monthlyAfterDiscount ?? l.monthly)
    || Number(l.annualAfterDiscount ?? l.annual)
    || Number(l.priceAfterDiscount ?? l.price ?? l.total));

  let monthly = Number(summary.recurringMonthlyAfterDiscount || 0);
  let annual = Number(summary.recurringAnnualAfterDiscount || 0);
  // Installation charges (termite bait install, etc.) are upfront one-time
  // money — the accept/converter path reads the stored one-time total, so
  // dropping them here would under-charge the accepted estimate.
  let oneTime = Number(summary.oneTimeTotal || 0)
    + Number(summary.specialtyTotal || 0)
    + Number(summary.installationTotal || 0);

  if (!monthly && !annual && pricedLines.length) {
    monthly = pricedLines.reduce((sum, l) => sum + (Number(l.monthlyAfterDiscount ?? l.monthly) || 0), 0);
    annual = pricedLines.reduce((sum, l) => sum + (Number(l.annualAfterDiscount ?? l.annual) || 0), 0);
  }
  if (!oneTime && pricedLines.length) {
    oneTime = pricedLines
      .filter((l) => !l.monthly && !l.annual)
      .reduce((sum, l) => sum + (Number(l.priceAfterDiscount ?? l.price ?? l.total) || 0), 0)
      + pricedLines.reduce((sum, l) => sum + (Number(l.installation?.price) || 0), 0);
  }
  return {
    monthly: Math.round(monthly * 100) / 100,
    annual: Math.round(annual * 100) / 100,
    oneTime: Math.round(oneTime * 100) / 100,
  };
}

// ── Comps sanity band ─────────────────────────────────────────
// Recent estimates with overlapping service interest: a drafted monthly far
// outside the band of what comparable estimates actually went out at is a
// review flag, not a blocker.

// Canonical search term per engine service key. service_interest is a
// free-form label ("Quarterly Pest Control", "Pest Control", …) — filtering
// on the composed label's own words misses canonical rows and silently
// skips the band on a below-threshold sample. The alias is the stable word
// every variant of that service's label contains.
const SERVICE_COMPS_ALIASES = {
  pest: 'pest',
  oneTimePest: 'pest',
  germanRoach: 'roach',
  lawn: 'lawn',
  oneTimeLawn: 'lawn',
  lawnPestControl: 'lawn pest',
  treeShrub: 'tree',
  mosquito: 'mosquito',
  oneTimeMosquito: 'mosquito',
  termite: 'termite',
  flea: 'flea',
  bedBug: 'bed bug',
  rodentBait: 'rodent',
  stinging: 'sting',
  palm: 'palm',
};

// Single-service drafts (bundles never reach the band) filter on the
// service key's canonical alias, never the free-form composed label — a
// label like "Quarterly Pest Control" would only match itself, not the
// canonical "Pest Control" rows the band exists to compare against.
function compsSearchTerm(serviceKeys, serviceInterestLabel) {
  const alias = serviceKeys.length === 1 ? SERVICE_COMPS_ALIASES[serviceKeys[0]] : null;
  return alias || String(serviceInterestLabel || '').split(/[+,]/)[0].trim();
}

async function compsBand({ serviceInterestLabel, category, monthlyTotal, serviceKeys = [] }) {
  if (!positive(monthlyTotal)) return null;
  // Multi-service bundles have no honest single-service comparison set —
  // matching on the first service alone compares a bundle total against
  // single-service estimates and flags a false outlier (live replay finding,
  // pest+lawn vs pest-only comps). Skip the band rather than mislead.
  if (serviceKeys.length > 1) {
    return { samples: 0, median: null, outlier: false, insufficient: true, bundle: true };
  }
  try {
    const since = new Date(Date.now() - 90 * 86400000).toISOString();
    let q = db('estimates')
      .select('monthly_total')
      .where('created_at', '>=', since)
      .whereNotNull('monthly_total')
      .where('monthly_total', '>', 0)
      // Only estimates that actually went out (sent_at is the delivery
      // stamp) — unsent manual drafts and this engine's own prior drafts
      // must not feed the band, or several mispriced drafts would shift the
      // median until the next bad price stops flagging as an outlier.
      .whereNotNull('sent_at')
      .orderBy('created_at', 'desc')
      .limit(50);
    if (category) q = q.where('category', category);
    const term = compsSearchTerm(serviceKeys, serviceInterestLabel);
    if (term) q = q.whereILike('service_interest', `%${term}%`);
    const rows = await q;
    const values = rows.map((r) => Number(r.monthly_total)).filter((v) => v > 0).sort((a, b) => a - b);
    if (values.length < COMPS_MIN_SAMPLES) {
      return { samples: values.length, median: null, outlier: false, insufficient: true };
    }
    const mid = Math.floor(values.length / 2);
    const median = values.length % 2 ? values[mid] : (values[mid - 1] + values[mid]) / 2;
    const outlier = monthlyTotal < median * COMPS_BAND_LOW || monthlyTotal > median * COMPS_BAND_HIGH;
    return { samples: values.length, median: Math.round(median * 100) / 100, outlier, insufficient: false };
  } catch (err) {
    logger.warn(`[estimator-engine] comps band failed: ${err.message}`);
    return null;
  }
}

// ── Calibration (estimate_actuals) ────────────────────────────
// Post-job actuals per service line: a persistent turf/duration drift on a
// drafted service means the engine's assumptions run hot/cold there — the
// operator should know before sending.
async function calibrationWarnings(engineResult) {
  try {
    const { varianceSummary } = require('../estimate-actuals');
    const rows = await varianceSummary({ days: 90 });
    const draftedLines = new Set((engineResult?.lineItems || []).map((l) => l.service));
    return rows
      .filter((row) => draftedLines.has(row.serviceLine))
      .filter((row) => {
        const turf = Math.abs(row.turf?.avgDeltaPct || 0);
        const duration = Math.abs(row.duration?.avgDeltaPct || 0);
        return (row.turf?.samples >= 3 && turf > CALIBRATION_WARN_ABS_DELTA_PCT)
          || (row.duration?.samples >= 3 && duration > CALIBRATION_WARN_ABS_DELTA_PCT);
      })
      .map((row) => ({
        serviceLine: row.serviceLine,
        turfAvgDeltaPct: row.turf?.avgDeltaPct ?? null,
        durationAvgDeltaPct: row.duration?.avgDeltaPct ?? null,
        samples: row.services,
      }));
  } catch (err) {
    logger.warn(`[estimator-engine] calibration read failed: ${err.message}`);
    return [];
  }
}

// ── Evidence verification ─────────────────────────────────────
// Evidence quotes are the operator's 10-second review anchor — a paraphrased
// or fabricated quote presented as verbatim defeats that. Verify each quote
// actually appears in the transcript/SMS source (whitespace/case-normalized).
function verifyEvidenceQuotes(intent, context) {
  const normalize = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  // Each source RECORD is its own haystack — one concatenated string would
  // verify a stitched "quote" whose words only meet across record boundaries
  // (end of the transcript + start of an unrelated SMS), which is exactly
  // the fabrication this check exists to catch. A verbatim quote lives
  // inside a single transcript or a single message. SMS-origin contexts
  // join the whole thread into `transcript` for the composer prompt, so
  // they supply transcriptRecords (one entry per message) and those replace
  // the joined transcript here.
  const transcriptSources = Array.isArray(context?.transcriptRecords) && context.transcriptRecords.length
    ? context.transcriptRecords
    : [context?.transcript];
  const haystacks = [
    ...transcriptSources.map((t) => normalize(t)),
    ...(context?.smsThread || []).map((m) => normalize(m?.body)),
  ].filter(Boolean);
  const quotes = (intent?.evidence || []).map((e) => e.quote);
  // Empty/trivial quotes count as UNVERIFIED, not skipped — a quote too
  // short to check is a quote the operator can't verify either.
  const unverified = quotes.filter((q) => {
    const needle = normalize(q);
    return needle.length < 8 || !haystacks.some((h) => h.includes(needle));
  });
  return { total: quotes.length, unverified: unverified.length };
}

// The red verdicts decided from facts stamped before pricing, in order: an
// unconfirmed business scope (GATE_LOOKUP_BUSINESS_IDENTITY: no price until
// staff confirm "just your space or the whole building"), then the category
// conflict (read only with unit-scope guardrails on).
function scopeRedVerdict(propertyFacts, guardrailsOn) {
  const unresolved = scopeUnresolvedVerdict(propertyFacts);
  if (unresolved) return { lane: LANES.RED, ...unresolved };
  // The call positively typed the premises commercial while the draft
  // stayed residential: reclassifying is the composer's job, so a
  // conflict here means one of them is wrong — no automated price until
  // an operator resolves which (owner ruling: category conflicts red).
  // Read from the stamp index.js resolved with the re-gather in view —
  // the raw primary-property extraction must not judge a re-gathered
  // secondary property (codex r3 P1).
  const conflictType = guardrailsOn ? (propertyFacts?.categoryConflict || null) : null;
  if (!conflictType) return null;
  return {
    lane: LANES.RED,
    reasons: [`call describes a commercial premises (${conflictType}) but the draft is residential — resolve the category before quoting`],
    causes: ['category_conflict'],
  };
}

// A line with a real price on it (monthly, annual or one-time).
function lineCarriesMoney(l) {
  return !!(Number(l.monthlyAfterDiscount ?? l.monthly)
    || Number(l.annualAfterDiscount ?? l.annual)
    || Number(l.priceAfterDiscount ?? l.price ?? l.total));
}

// ── Lane classification ───────────────────────────────────────
function classifyLane({ intent, propertyFacts, engineResult, engineInput = null, totals, comps, calibration, context }) {
  const reasons = [];

  if (!intent || intent.decision !== 'draft') {
    return { lane: LANES.RED, reasons: [intent?.skip_reason ? `composer skipped: ${intent.skip_reason}` : 'composer produced no usable intent'] };
  }
  if (!Object.keys(intent.services || {}).length) {
    return { lane: LANES.RED, reasons: ['no catalog services selected'] };
  }
  if (!intent.address) {
    return { lane: LANES.RED, reasons: ['no service address established on the call or profile'] };
  }
  if (unitScopeGuardrailsEnabled()) {
    // An address without a primary street NUMBER cannot be geocoded or
    // parcel-matched with confidence — every downstream property fact would
    // be a guess. Red, never a silent no-data draft (owner ruling
    // 2026-08-11: fail loud on incomplete addresses).
    if (!hasPrimaryStreetNumber(intent.address)) {
      return {
        lane: LANES.RED,
        reasons: [`service address "${intent.address}" has no primary street number — get the full address before quoting`],
        causes: ['incomplete_address'],
      };
    }
  }
  const scopeRed = scopeRedVerdict(propertyFacts, unitScopeGuardrailsEnabled());
  if (scopeRed) return scopeRed;

  const lines = engineResult?.lineItems || [];
  const pricedLines = lines.filter((l) => !lineRequiresReview(l));
  const manualLines = lines.filter(lineRequiresReview);
  // RED only when NO line carries money at all — a priced-but-custom-quote
  // line (oversize lawn) still deserves a provisional yellow draft; that is
  // exactly what the PROVISIONAL flag below surfaces for the operator.
  const moneyLines = lines.filter(lineCarriesMoney);

  if (!lines.length) {
    return { lane: LANES.RED, reasons: ['pricing engine produced no line items for the selected services'] };
  }
  if (!moneyLines.length) {
    return { lane: LANES.RED, reasons: [`nothing auto-priceable: ${manualLines.map((l) => l.manualReviewReasons?.[0] || l.reason || l.service).join('; ')}`] };
  }
  if (isCommercialRelationshipRed({ intent, propertyFacts })) {
    // The machine-readable cause routes ONLY this red into the commercial
    // proposal lane. Other red causes on a commercial property (no line
    // items, pricing failure) must keep the standard red + clarify path —
    // matching the raw predicate downstream would swallow them.
    return {
      lane: LANES.RED,
      reasons: [`commercial building over ${COMMERCIAL_FOOTPRINT_RED_SQFT.toLocaleString()} sqft — relationship quote, not an auto-draft`],
      causes: ['commercial_relationship_quote'],
    };
  }
  if (!positive(totals?.monthly) && !positive(totals?.annual) && !positive(totals?.oneTime)) {
    return { lane: LANES.RED, reasons: ['engine produced zero totals'] };
  }

  // Stated FIRST: the operator must see the visit count that was discussed
  // before any other gap on the list.
  const visitCountReason = discussedPestVisitReason({ intent, engineInput, lines });
  if (visitCountReason) reasons.push(visitCountReason);

  // Yellow triggers — draft still lands, with the gaps spelled out. A draft
  // whose ONLY money is provisional (every priced line review-flagged) is
  // still yellow, never green — enforced by the manualLines reason below.
  // A bedroom-band line (GATE_UNIT_BAND_PRICING) priced from the
  // caller's stated unit size, not from any sqft — the unresolved home
  // area is the EXPECTED state for a rental unit and must not park it.
  // Every other residential line still keys off the arbitrated home sqft.
  const bandPriced = (l) => l.pricingBasis === UNIT_BAND_PRICING_BASIS;
  const usesHomeSqft = lines.some((l) => !bandPriced(l) && (l.footprintUsed || l.footprint || !intent.is_commercial));
  if (usesHomeSqft && FALLBACK_SQFT_SOURCES.has(propertyFacts?.home?.source)) {
    reasons.push(`home/building sqft from fallback source (${propertyFacts.home.source}${propertyFacts.home.sampleCount ? `, n=${propertyFacts.home.sampleCount}` : ''})`);
  }
  // Commercial-suite sizing (server/services/commercial-suite-size/): a
  // license-derived or type-defaulted suite size auto-prices the draft
  // (buildingSizeMeasured stays true — these sources are deliberately NOT
  // in FALLBACK_SQFT_SOURCES), but it is still an INFERENCE, not a
  // measurement, so it parks yellow with a reason the operator can verify
  // on site.
  reasons.push(...businessReviewReasons(propertyFacts));
  const suiteSize = propertyFacts?.commercialSuiteSize;
  if (usesHomeSqft && suiteSize
    && (suiteSize.source === SQFT_SOURCES.LICENSE_SEATS
      || suiteSize.source === SQFT_SOURCES.LISTING_VERIFIED_TEXT
      || suiteSize.source === SQFT_SOURCES.SUITE_TYPE_DEFAULT)) {
    const sizedSqft = Number(propertyFacts.home?.value) || suiteSize.value;
    if (suiteSize.source === SQFT_SOURCES.LISTING_VERIFIED_TEXT) {
      reasons.push(`suite size read from a public listing: ${sizedSqft.toLocaleString()} sq ft${suiteSize.url ? ` (${suiteSize.url})` : ''} — confirm on site`);
    } else if (suiteSize.source === SQFT_SOURCES.LICENSE_SEATS) {
      reasons.push(`suite size estimated from state restaurant license: ${suiteSize.seats ?? '?'} seats → ${sizedSqft.toLocaleString()} sq ft — confirm on site`);
    } else {
      // Label with the input that actually SELECTED the default (the
      // resolver's defaultBasis: a specific subtype, else the risk type) —
      // never suiteSize.businessType, a web-search field that plays no part.
      const defaultedFor = suiteSize.defaultBasis || intent.commercial_risk_type || intent.commercial_subtype || 'this business type';
      reasons.push(`suite size not found by license — defaulted to ${sizedSqft.toLocaleString()} sq ft for ${defaultedFor} — confirm on site`);
    }
  }
  // Lot-driven services (lawn/mosquito/tree & shrub price off turf/treatable
  // area derived from the lot) priced from an unverified lot source deserve
  // the same review flag as fallback building sqft.
  const LOT_DRIVEN_SERVICES = ['lawn', 'oneTimeLawn', 'lawnPestControl', 'mosquito', 'oneTimeMosquito', 'treeShrub'];
  const usesLot = LOT_DRIVEN_SERVICES.some((s) => intent.services?.[s])
    || lines.some((l) => l.turfSf || l.turfSqFt || l.treatableArea);
  // A measured TURF area validates only the services that price from turf
  // (the lawn family). Mosquito and tree & shrub derive their treatable
  // area from the LOT, so a unit with measured lawn turf plus a mosquito
  // request still has nothing real behind the mosquito line — the measured
  // turf must not silence the no-lot review for it (codex r54 P1).
  const TURF_PRICED_SERVICES = new Set(['lawn', 'oneTimeLawn', 'lawnPestControl']);
  const requestsNonTurfLotService = LOT_DRIVEN_SERVICES
    .some((s) => !TURF_PRICED_SERVICES.has(s) && intent.services?.[s]);
  if (usesLot && FALLBACK_SQFT_SOURCES.has(propertyFacts?.lot?.source)) {
    reasons.push(`lot sqft from fallback source (${propertyFacts.lot.source})`);
  } else if (usesLot && String(propertyFacts?.lot?.source || '').startsWith('not_applicable:')
    && (requestsNonTurfLotService || !turfAreaFullyMeasured(lines, engineInput))) {
    // A unit/suite scope has NO individual lot by design — but a
    // lot-driven service (lawn/mosquito/T&S) on that scope has nothing to
    // price from: the engine's zero-area fallback returns a minimum-priced
    // line that would otherwise green-lane (codex r5 P1). The resolved
    // not_applicable lot is correct for pest; for lot-driven work only a
    // unit-scoped treatable-area measurement can make the draft real.
    reasons.push('lot-driven service on a unit/suite scope — no individual lot exists; measure the treatable area before send');
  } else if (usesLot && String(propertyFacts?.lot?.confidence || '').toLowerCase() === 'low') {
    // A retained V1 lot can be caller-stated at LOW confidence (the V2
    // gate-on apply keeps real parcels instead of stamping a false "no
    // lot") — low confidence must park review even when the source is not
    // in the fallback set.
    reasons.push(`lot sqft is low-confidence (${propertyFacts.lot.source}) — verify treatable area before send`);
  }
  if (propertyFacts?.home?.disputed) reasons.push('caller-stated sqft disagrees with the county roll');
  if (propertyFacts?.lot?.disputed) reasons.push('caller-stated lot size disagrees with the county parcel');
  if (propertyFacts?.newConstruction) reasons.push('new construction — county roll not yet assessed');
  // Gate ON: the type that reached the pricer was 'unknown', outside the
  // pest pricer's vocabulary, or a multifamily family collapsed to
  // single_family (propertyTypeUnresolved is stamped off the ACTUAL engine
  // input in index.js, so this can never drift from what priced) —
  // observable and recoverable, but never a green one-click send.
  // A band-priced pest line never read the property type (the band IS the
  // price), so the unresolved-type stamp only parks when some pest-family
  // line actually priced off it.
  const pestFamilyLines = lines.filter((l) => l.service === 'pest_control' || l.service === 'one_time_pest');
  const typeFedAPestLine = !pestFamilyLines.length || pestFamilyLines.some((l) => !bandPriced(l));
  if (propertyFacts?.propertyTypeUnresolved && typeFedAPestLine) {
    reasons.push('property type unresolved or not in the pricing vocabulary — classify the property before send (priced at the neutral single-family default)');
  }
  // Unit-band audit (GATE_UNIT_BAND_PRICING): a residential unit that
  // COULD band-price but didn't lands yellow with the exact gap spelled
  // out — the bedroom ask is the clarify loop's job, the monthly cadence
  // is a human's (it usually signals an excluded program).
  const bandAudit = engineInput?.unitBandPricing;
  if (bandAudit && (bandAudit.eligible || Object.keys(bandAudit.parked || {}).length)) {
    if ((bandAudit.missing || []).includes('bedroom_count')) {
      reasons.push('residential unit with no unit sqft and no stated bedroom count — priced on the fallback footprint; ask how many bedrooms before send');
    }
    if (bandAudit.parked?.pest === 'monthly_frequency') {
      reasons.push('monthly cadence on a residential unit — band pricing covers quarterly/bi-monthly only (a monthly apartment ask usually means a German roach or flea program); verify the program before send');
    }
    if (bandAudit.unresolved) {
      reasons.push(`residential unit band rate unavailable (${bandAudit.unresolved}) — priced on the standard ladder; verify before send`);
    }
  }
  if (manualLines.length) {
    const pricedManual = manualLines.filter((l) => Number(l.monthlyAfterDiscount ?? l.monthly) || Number(l.priceAfterDiscount ?? l.price));
    reasons.push(`partial draft: ${manualLines.map((l) => l.service).join(', ')} still need${manualLines.length === 1 ? 's' : ''} manual scoping${pricedManual.length ? ' — their PROVISIONAL amounts are included in the totals; verify before send' : ''}`);
  }
  // Owner 2026-11-26: a recurring mosquito lot above 2 acres waits for the
  // owner's hand price. The line's own review mark already parks the draft
  // (partial draft above); this names the cause in the operator's words, and
  // the call-quote auto-send verdict holds on it (lane_review_reason).
  const handPricedMosquito = lines.find((l) => l?.service === 'mosquito'
    && (l.manualReviewReasons || []).includes('mosquito_lot_above_2_acres'));
  if (handPricedMosquito) {
    // A lot at the 200,000 sq ft record cap is "4.59 acres or more": the operator is told to enter the real size (specialty prices, 2026-11-26).
    reasons.push(handPricedMosquito.mosquitoLotAtRecordCap === true
      ? require('../pricing-engine/service-pricing').MOSQUITO_LOT_AT_RECORD_CAP_TEXT
      : 'Lot above 2 acres: set the mosquito price by hand');
  }
  const lookupPalmLine = lines.find((l) => l?.service === 'tree_shrub' && l.palmCountFromLookup === true
    && Number(l.palmCount) > 0 && (l.manualReviewReasons || []).includes(LOOKUP_PALM_REVIEW_REASON));
  if (lookupPalmLine) {
    reasons.push(`tree & shrub palm count (${lookupPalmLine.palmCount}) came from the satellite image, which can over-count — count the palms on the aerial photo and confirm before send`);
  }
  const lowConfidenceLines = pricedLines.filter((l) => String(l.pricingConfidence || '').toLowerCase() === 'low');
  if (lowConfidenceLines.length) {
    reasons.push(`engine low pricing confidence: ${lowConfidenceLines.map((l) => l.service).join(', ')}`);
  }
  // Heuristic turf provenance — without this check a new caller's lawn
  // line priced off heuristic turf (lot minus impervious and bed defaults,
  // turfBasis lotFallback) green-laned as if measured; every heuristic/
  // capped basis must land yellow, same as any fallback sqft source (see
  // lineHasHeuristicTurf above — shared with proposal generation).
  const lowTurfLines = pricedLines.filter(lineHasHeuristicTurf);
  if (lowTurfLines.length) {
    reasons.push(`turf area is a heuristic estimate (${lowTurfLines.map((l) => `${l.service}: ${l.turfBasis || 'unknown basis'}`).join(', ')}) — verify treated area before send`);
  }
  // Owner 2026-11-28 final one-lawn-track ruling: standard residential grasses
  // price on the unified lawn track without review; only the label-restricted
  // track (paspalum) yellow-flags when coerced to the unified table.
  pushRestrictedLawnTrackReason(reasons, intent.services?.lawn?.track, lines.find((l) => l.service === 'lawn_care'));
  pushRestrictedLawnTrackReason(reasons, intent.services?.oneTimeLawn?.track, lines.find((l) => l.service === 'one_time_lawn'));
  const { pricingFlags } = splitConstraintFlags(intent.constraint_flags);
  if (pricingFlags.length) {
    reasons.push(`constraints the engine can't express: ${pricingFlags.map((f) => f.flag).join(', ')}`);
  }
  // The draft keeps the transport-verified number (see createDraftEstimate).
  // A DIFFERENT full 10-digit number from the composer is a real signal —
  // the caller may have asked for another contact — but model-extracted text
  // must never silently become the send target for a bearer link, so the
  // divergence parks the draft for a deliberate operator edit instead.
  pushContactPhoneLaneReason(reasons, intent, context);
  if (intent.confidence !== 'high') reasons.push(`composer confidence ${intent.confidence}`);
  if ((intent.uncertainties || []).length) reasons.push(`open questions: ${intent.uncertainties.join(' | ')}`);
  if ((intent.evidence || []).length < Object.keys(intent.services || {}).length) {
    reasons.push('evidence quotes do not cover every selected service');
  }
  const evidenceCheck = verifyEvidenceQuotes(intent, context);
  if (evidenceCheck.unverified > 0) {
    reasons.push(`${evidenceCheck.unverified} of ${evidenceCheck.total} evidence quotes are not verbatim from the transcript/SMS — verify before trusting them`);
  }
  if (intent.is_commercial && (intent.services?.pest || intent.services?.rodentBait)
    && !intent.commercial_risk_type) {
    reasons.push('commercial risk type not established — pest/rodent cadence priced at the program default');
  }
  if (context?.customerPhoneAmbiguous) {
    reasons.push('multiple customer profiles share this phone number — verify the matched profile before send');
  }
  if (comps?.outlier) {
    reasons.push(`monthly $${totals.monthly} sits outside the comps band (median $${comps.median} over ${comps.samples} recent comparable estimates)`);
  }
  if ((calibration || []).length) {
    reasons.push(`calibration drift on ${calibration.map((c) => c.serviceLine).join(', ')} (estimate_actuals, 90d)`);
  }
  if (context?.isExistingCustomer) reasons.push('existing active customer — upsell pricing deserves a look before send');
  if (context?.extractionSource !== 'enriched') reasons.push('enriched extraction unavailable — composed from raw transcript only');

  return { lane: reasons.length ? LANES.YELLOW : LANES.GREEN, reasons };
}

// ── Notes (operator-facing provenance) ────────────────────────
// Bedroom-band audit lines for the operator notes (ruling #5: the quote's
// scope exclusions are explicit, never implied).
function unitBandNoteLines(unitScope) {
  if (!unitScope || unitScope.sizeBasis !== 'bedroom_band') return [];
  const lines = [
    `- Pricing basis: ${unitScope.pricingBasis} · band ${unitScope.pricingBand} (${unitScope.bedroomCount} bedroom${unitScope.bedroomCount === 1 ? '' : 's'}, from ${unitScope.bedroomSource})`,
  ];
  if (Array.isArray(unitScope.scopeExclusions) && unitScope.scopeExclusions.length) {
    lines.push(`- Scope of the unit quote: ${unitScope.scopeExclusions.join('; ')}`);
  }
  return lines;
}

// Commercial-suite sizing audit lines (server/services/commercial-suite-size/):
// businessName + the evidence trail, so an operator reviewing the draft sees
// WHY a suite priced the way it did without opening estimate_data by hand.
function commercialSuiteSizeNoteLines(suiteSize) {
  if (!suiteSize) return [];
  const lines = [
    `- Suite business: ${suiteSize.businessName || '(not identified)'}${suiteSize.businessType ? ` (${suiteSize.businessType})` : ''} · size source: ${suiteSize.source}`,
  ];
  for (const e of (suiteSize.evidence || [])) {
    lines.push(`  - ${e.detail}${e.url ? ` (${e.url})` : ''}`);
  }
  return lines;
}

function buildDraftNotes({ intent, propertyFacts, totals, lane, laneReasons, comps, calibration, model, call, returningSetupFeeWaiver, oneTimeChoiceShown = false }) {
  const factLine = (label, fact) => {
    if (!fact) return `- ${label}: (unresolved)`;
    const rejected = (fact.rejected || []).map((r) => `rejected ${r.value} [${r.source}] — ${r.reason}`).join('; ');
    return `- ${label}: ${fact.value ?? '(unresolved)'} (source: ${fact.source}${fact.sampleCount ? `, n=${fact.sampleCount}` : ''}${rejected ? ` | ${rejected}` : ''})`;
  };
  const evidence = (intent.evidence || [])
    .map((e) => `  - [${e.speaker || 'caller'}] "${e.quote}" → ${e.decision}`)
    .join('\n');
  const { pricingFlags, operationalFlags } = splitConstraintFlags(intent.constraint_flags);
  const formatFlag = (f) => `  - ${f.flag}: ${f.note}${f.quote ? ` ("${f.quote}")` : ''}`;
  const flags = pricingFlags.map(formatFlag).join('\n');
  const opNotes = operationalFlags.map(formatFlag).join('\n');

  return [
    `[Estimator Engine Draft — ${new Date().toISOString()}] LANE: ${lane.toUpperCase()}`,
    laneReasons.length ? `Review reasons:\n${laneReasons.map((r) => `  - ${r}`).join('\n')}` : 'No review flags.',
    '',
    'Property facts (arbitrated):',
    factLine('Home/building sqft', propertyFacts?.home),
    factLine('Lot sqft', propertyFacts?.lot),
    `- New construction: ${propertyFacts?.newConstruction ? 'YES (county roll unassessed)' : 'no'} · Tenant: ${propertyFacts?.tenant ? 'YES' : 'no'}`,
    propertyFacts?.unitScope
      ? `- Scope: ${propertyFacts.unitScope.serviceScope} · Use: ${propertyFacts.unitScope.propertyUse} · Relationship: ${propertyFacts.unitScope.customerRelationship} · Size basis: ${propertyFacts.unitScope.sizeBasis}`
      : null,
    ...unitBandNoteLines(propertyFacts?.unitScope),
    ...commercialSuiteSizeNoteLines(propertyFacts?.commercialSuiteSize),
    '',
    `Totals: $${totals.monthly}/mo · $${totals.annual}/yr · $${totals.oneTime} one-time`,
    // A both-options draft stores no one-time line: the page prices that
    // choice from the plan's per-visit price, so the stored one-time total
    // above is not the price the caller is offered.
    oneTimeChoiceShown
      ? 'One-time choice: offered beside the plan; the estimate page prices it from the plan\'s per-visit price (the one-time total above is stored charges only).'
      : null,
    returningSetupFeeWaiver
      ? `Setup fee: waived, returning customer (last plan visit ${returningSetupFeeWaiver.lastCompletedVisitDate}, ${returningSetupFeeWaiver.gapDays} days ago; window ${returningSetupFeeWaiver.windowDays} days).`
      : null,
    comps && !comps.insufficient
      ? `Comps band: median $${comps.median}/mo over ${comps.samples} comparable estimates (90d)${comps.outlier ? ' — OUTLIER' : ''}`
      : `Comps band: ${comps?.bundle ? 'multi-service bundle — no honest single-service comparison set' : 'not enough comparable estimates'}.`,
    (calibration || []).length ? `Calibration (estimate_actuals 90d): ${calibration.map((c) => `${c.serviceLine} turf ${c.turfAvgDeltaPct ?? '—'}% / duration ${c.durationAvgDeltaPct ?? '—'}%`).join('; ')}` : null,
    '',
    'Evidence from the call:',
    evidence || '  (none provided)',
    flags ? `\nConstraints for review:\n${flags}` : null,
    opNotes ? `\nOperational / truck-brief notes:\n${opNotes}` : null,
    '',
    `Composer: ${model || 'unknown'} · confidence ${intent.confidence} · call ${call?.twilio_call_sid || call?.id || 'unknown'}`,
    'Sending stays manual — review in admin/estimates and send from there.',
  ].filter((line) => line !== null).join('\n');
}

// Transport-verified number FIRST: context.phone comes from the transport
// itself (Twilio caller ID / the SMS thread address), while
// intent.customer_phone is model-extracted text — a misheard or hallucinated
// 10-digit number there would aim the bearer estimate link and the
// customer's PII at a third party the moment the operator clicks Send. The
// composer's number is used only when the transport offers no usable number
// (blocked/anonymous caller who dictated a callback number); when the two
// disagree, classifyLane parks the draft in yellow with the composer's
// number quoted so the operator applies it deliberately.
// Watch-only verdict of the call auto-send rule, as the stamp spread into
// estimate_data.estimatorEngine ({} when there is none). It is handed the
// lane's own review reasons, so the shadow cannot grade a price more kindly
// than the lane does. Fail-soft: a shadow verdict must never cost the draft.
function callAutoSendShadowStamp({ origin, intent, propertyFacts, context, priorQualifyingServices, engineResult, customerPhone, laneReasons }) {
  try {
    const moneyLines = (engineResult?.lineItems || []).filter(lineCarriesMoney);
    const autoSendShadow = callAutoSendShadowVerdict({
      origin, intent, propertyFacts, context, priorQualifyingServices, laneReasons,
      draftPhone: customerPhone,
      homeSizeDrivesPrice: moneyLines.some((l) => l.pricingBasis !== UNIT_BAND_PRICING_BASIS),
    });
    return autoSendShadow ? { autoSendShadow } : {};
  } catch (shadowErr) {
    logger.warn(`[estimator-engine] call auto-send shadow verdict failed: ${shadowErr.message}`);
    return {};
  }
}

// The estimate shows the [Recurring | One-time] choice when the owner's
// both-options rule priced the caller's one-time ask as the plan
// (one-time-pest-both-options.js) AND the estimate page's own rule for that
// choice passes on what was priced. The page computes the one-time amount
// from the plan's per-visit price, the same way it does for a staff estimate
// with "Offer one-time option" on, so no second price is stored here.
function showsOneTimeChoice({ context, totals, engineInputs, engineResult }) {
  if (!context?.oneTimeAskBothOptions) return false;
  const refusal = validateEstimateDeliveryOptions({
    showOneTimeOption: true,
    onetimeTotal: totals?.oneTime,
    monthlyTotal: totals?.monthly,
    annualTotal: totals?.annual,
    estimateData: { engineInputs, engineResult },
  });
  if (refusal) logger.info(`[estimator-engine] one-time choice not shown on a both-options draft: ${refusal}`);
  return !refusal;
}

function resolveDraftCustomerPhone(intent, context) {
  const validPhone = (v) => String(v || '').replace(/\D/g, '').length >= 10 && !isNanpTollFreeNumber(v);
  if (context?.aiCallerRelay?.detected) {
    return cleanRelayedPhone(context.aiCallerRelay.homeowner?.phone)
      || (context.leadIsForThisCall ? cleanRelayedPhone(context.lead?.phone) : null)
      || null;
  }
  return (validPhone(context?.phone) ? context.phone : null)
    || (validPhone(intent?.customer_phone) ? intent.customer_phone : null)
    || null;
}

// Which phone numbers the duplicate guard must consult, in order: the
// draft's own phone always; the TRUSTED LINKED customer's own number
// whenever it differs by last-10. The link's provenance is irrelevant —
// what matters is that the draft is being written against a customer whose
// open estimates live under a DIFFERENT number, so a sender-phone-only
// check cannot see them:
//   - address grounding (off-file sender, thread named the customer's
//     property);
//   - a service-contact sender (spouse/tenant/manager matched on
//     customers.service_contact*_phone — loadCustomerByPhone's
//     includeServiceContacts branch links the real customer while the
//     sender's number stays their own).
// TRUSTED means the same bar the draft's own customer_id link uses: a
// customer object with an ambiguity-free match. An ambiguous shared-phone
// match is not a link (customer_id stays null there), so its number must
// not widen the dedupe either. Pure so the rule is directly pinnable.
// The customer the draft is actually being written FOR, or null. Same bar
// the estimate's own customer_id column uses (see createDraftEstimate): an
// ambiguous shared-phone match is not a link and must not widen the dedupe
// or take an identity lock in somebody else's name.
function trustedLinkedCustomer(context) {
  return (context?.customer?.id && !context?.customerPhoneAmbiguous) ? context.customer : null;
}

function dedupePhonesForContext(customerPhone, context) {
  const last10 = (v) => String(v || '').replace(/\D/g, '').slice(-10);
  const phones = customerPhone ? [customerPhone] : [];
  const linkedPhone = trustedLinkedCustomer(context)?.phone || null;
  if (linkedPhone && last10(linkedPhone).length === 10 && last10(linkedPhone) !== last10(customerPhone)) {
    phones.push(linkedPhone);
  }
  return phones;
}

// Engine tier keys are lowercase; customers.waveguard_tier's CHECK allows
// only the title-case labels.
const WAVEGUARD_TIER_LABELS = { bronze: 'Bronze', silver: 'Silver', gold: 'Gold', platinum: 'Platinum' };
function normalizeWaveGuardTier(tier) {
  return WAVEGUARD_TIER_LABELS[String(tier || '').toLowerCase()] || null;
}

// Which of the phone's open estimates (newest first) genuinely duplicates
// this draft. Every open row must clear the address comparison — an older
// same-property estimate would otherwise hide behind a newer
// different-property one. Unknown addresses (either side) block
// conservatively; with no drafted address at all, the newest open estimate
// blocks as before.
function conflictingOpenEstimate(openEstimates, intentAddress) {
  if (!openEstimates.length) return null;
  if (!intentAddress) return openEstimates[0];
  return openEstimates.find((row) => !row.address || sameStreetAddress(row.address, intentAddress)) || null;
}

// ── Draft row ─────────────────────────────────────────────────
// The creator's post-commit leads.estimate_id mirror, GUARDED (codex P1,
// PR #3304 r5): a stale detached creator can resume AFTER a corrected
// retry's reconciliation moved the linkage — an unconditional write would
// re-link the old lead and leave two leads pointing at one estimate. The
// write claims only an unclaimed-or-ours destination, and for call-origin
// drafts additionally requires the call to STILL link this lead (sid or
// metadata stamp) at write time. SMS-origin drafts (no call) keep the
// destination guard alone — their linkage is not call-based.
async function writeGuardedLeadEstimateLink(context, estimateId) {
  let q = db('leads')
    .where({ id: context.lead.id })
    // The candidate estimate must still be UNARCHIVED — for EVERY linkage
    // class (codex P1, PR #3304 r11): a paused phone_touched creator can
    // resume after a corrected retry archived its estimate, and would
    // otherwise point the lead back at the invalidated row.
    .whereExists(function estimateStillLive() {
      this.select(db.raw('1')).from('estimates as e')
        .whereRaw('e.id = ?', [estimateId])
        .whereNull('e.archived_at')
        // A marker-only invalidated TERMINAL stays UNARCHIVED by design
        // (codex P2, PR #3304 GH r7 — the new terminal doctrine breaks
        // the archive-only assumption this guard was written against):
        // a stale creator resuming after an identity quarantine would
        // otherwise restore leads.estimate_id to the invalidated row,
        // blocking replacement linkage and keeping agent context on it.
        .whereRaw("COALESCE(e.estimate_data->'estimatorEngine'->>'linkage_invalidated_at', '') = ''");
    })
    .where(function claimable() {
      this.whereNull('estimate_id')
        .orWhere('estimate_id', estimateId)
        // An OLDER referenced estimate — the accepted/expired/declined
        // history that never blocks drafting anew — YIELDS to this draft
        // (codex P1, PR #3304 r6): refusing it stranded send/view/accept
        // advancement on the stale pointer. Only a NEWER estimate keeps
        // the slot.
        .orWhereExists(function referencedIsOlder() {
          this.select(db.raw('1')).from('estimates as ref')
            .whereRaw('ref.id = leads.estimate_id')
            .whereRaw('ref.created_at < (SELECT created_at FROM estimates WHERE id = ?)', [estimateId]);
        });
    });
  // The live-linkage EXISTS applies ONLY to the durable classes (codex
  // P1, PR #3304 r7): a phone_touched lead retains its ORIGINAL call's
  // sid and normally carries no stamp, so the sid/stamp predicate can
  // never match it and the canonical mirror always zero-rowed for that
  // whole class. Phone-touched (and SMS-origin) writes keep the
  // destination guard alone — the reconcile never unlinks them either,
  // so the stale-creator race is bounded to a class whose linkage was
  // best-effort to begin with.
  if (context?.call?.id && ['sid', 'stamp'].includes(context?.leadLinkage)) {
    q = q.whereExists(function callStillLinked() {
      this.select(db.raw('1'))
        .from('call_log')
        .where('call_log.id', context.call.id)
        .andWhere(function linkageArms() {
          this.whereRaw('call_log.twilio_call_sid = leads.twilio_call_sid')
            .orWhereRaw("call_log.metadata->>'lead_id' = leads.id::text");
        });
    });
  }
  await q.update({ estimate_id: estimateId });
}

async function createDraftEstimate({ intent, engineInput, engineResult, totals, lane, laneReasons, propertyFacts, propertyFactsV2 = null, comps, calibration, model, call, context, membershipSnapshot = null, priorQualifyingServices = [], origin = null, returningSetupFeeWaiver = null }) {
  const token = crypto.randomBytes(16).toString('hex');
  const expiresAt = endOfETDayAfterDays(new Date(), 7);

  // Operator-only review content (lane reasons, arbitration provenance,
  // transcript evidence, model/call ids) lives in estimate_data — the public
  // estimate endpoint returns the `notes` COLUMN to the customer, so it must
  // never carry internal review material.
  const customerPhone = resolveDraftCustomerPhone(intent, context);
  const autoSendShadowStamp = callAutoSendShadowStamp({ origin, intent, propertyFacts, context, priorQualifyingServices, engineResult, customerPhone, laneReasons });
  // priorQualifyingServices must NOT ride inside the stored engineInputs —
  // the public reconcile path clears only the TOP-LEVEL key on stale
  // membership snapshots, and a nested copy would keep replaying the
  // combined-tier discount after the membership lapsed.
  const { priorQualifyingServices: _nestedPrior, ...unstampedEngineInputs } = engineInput || {};
  const storedEngineInputs = stampPestCurveVersion(unstampedEngineInputs, engineResult);
  const oneTimeChoiceShown = showsOneTimeChoice({ context, totals, engineInputs: storedEngineInputs, engineResult });
  const { operationalFlags } = splitConstraintFlags(intent.constraint_flags);
  const reviewNotes = buildDraftNotes({ intent, propertyFacts, totals, lane, laneReasons, comps, calibration, model, call, returningSetupFeeWaiver, oneTimeChoiceShown });

  // EVERY key the duplicate guard below reads must be locked before the
  // read and stay locked through the insert. Locking only the sender while
  // reading the linked customer's number too is not serialization: a
  // concurrent request from that customer's own number holds a DIFFERENT
  // lock, both transactions see no open estimate, and both insert (no
  // uniqueness constraint catches it). One spec drives both the locks and
  // the reads so they can never drift apart.
  //
  // IDENTITY is in the spec because phone keys alone do not cover the
  // family: an estimate stores ONE customer_phone, so the row a coordinator
  // just inserted for customer B is filed under the coordinator's number
  // and is invisible to a phone-keyed read from B's own line or from a
  // SECOND service contact — and two different service contacts share no
  // phone key at all, so nothing would serialize them either.
  const dedupePhones = dedupePhonesForContext(customerPhone, context);
  const dedupeCustomerId = trustedLinkedCustomer(context)?.id || null;
  const dedupeLockSpec = {
    phones: dedupePhones,
    customerIds: dedupeCustomerId ? [dedupeCustomerId] : [],
  };

  // Serialization: the phone advisory locks cover callers with a usable
  // number. WITHOUT one, withAutomatedEstimatePhoneLocks degrades to a bare
  // (lock-less, transaction-less) callback — two overlapping runs of the
  // same call (forced reprocess while the first composer is in flight)
  // would both see no draft and insert twice. Fall back to a CALL-scoped
  // advisory lock with an in-lock recheck for this call's existing draft.
  const runSerialized = (callback) => {
    if (phoneLookupValues(customerPhone).last10) {
      return withAutomatedEstimateDedupeLocks(dedupeLockSpec, callback);
    }
    if (!call?.id) return callback(db);
    return db.transaction(async (trx) => {
      await trx.raw(
        'select pg_advisory_xact_lock(hashtext(?), hashtext(?))',
        ['estimator_engine_call', String(call.id)]
      );
      // (The call-scoped in-lock recheck now runs inside the serialized
      // callback for EVERY path — see creationResult below.)
      // No draft phone of our own, but a linked customer's number and
      // identity can still be read by the guard below — lock them here, in
      // the same canonical order every other caller uses. Lock order across
      // namespaces is fixed (call lock first, dedupe locks after) and
      // nothing else in the codebase ever takes the call-scoped lock, so no
      // cycle exists.
      await acquireAutomatedEstimateLocks(trx, dedupeLockSpec);
      return callback(trx);
    });
  };

  const creationResult = await runSerialized(async (trx) => {
    // Bedroom clarify reply (GATE_UNIT_BAND_PRICING lane): the reply
    // RE-DRAFTS (SMS thread, or the original call for voice-origin drafts). The stale fallback-priced draft it
    // answers is LOCKED here and excluded from the open-estimate listing,
    // then archived only AFTER the replacement insert (same transaction)
    // — a duplicate block or any other early return leaves it standing,
    // never archived-without-successor (codex pre-push P0).
    const supersedeEstimateId = context?.supersedeEstimateId || null;
    const supersedeTarget = supersedeEstimateId
      ? await lockSupersededDraftInTx(trx, { estimateId: supersedeEstimateId, attempt: context?.supersedeAttempt || null })
      : null;
    if (supersedeEstimateId && !supersedeTarget) {
      logger.info('[estimator-engine] supersede target no longer an unsent draft — left alone', { estimateId: supersedeEstimateId });
    }
    // Call-scoped in-lock recheck on EVERY serialization path (codex P1,
    // PR #3304 r18): the phone-lock path used to skip it, so a stale and
    // a corrected composer with DIFFERENT lead addresses could both pass
    // the early existing check and the address bypass then let the second
    // insert through — two drafts for one call.
    if (call?.id) {
      const existingForCall = await trx('estimates')
        .select('id', 'status')
        .whereRaw("estimate_data #>> '{estimatorEngine,callLogId}' = ?", [String(call.id)])
        .whereNull('archived_at')
        // A marker-only invalidated TERMINAL is not archived (codex P1,
        // PR #3304 GH r6) but is not the call's live draft either —
        // treating it as one would bounce the corrected rebuild as
        // duplicate_call_draft with no replacement ever produced.
        .whereRaw("COALESCE(estimate_data->'estimatorEngine'->>'linkage_invalidated_at', '') = ''")
        .whereRaw("COALESCE(estimate_data->'estimatorEngine'->>'superseded_at', '') = ''")
        // The draft this re-run supersedes carries the same call — it is
        // the row being replaced, not a concurrent duplicate. A clarify
        // re-run (an adopted unit answer, or the bedroom re-price of a reply
        // that also held the call's drafts) also passes the other rows the
        // same clarify hold marked (one attempt token per reply): they stay
        // held for the operator, never block the corrected replacement
        // (codex r2 P2 + r4 P2 on #3804).
        .modify((q) => {
          if (supersedeTarget) q.whereNot('id', supersedeTarget.id);
          if (context?.supersedeAttempt) {
            q.whereRaw("COALESCE(estimate_data->'estimatorEngine'->>'reprice_attempt', '') <> ?", [String(context.supersedeAttempt)]);
          }
        })
        .first();
      if (existingForCall) {
        return {
          duplicateBlock: {
            blocked: true,
            reason: 'duplicate_call_draft',
            existingEstimateId: existingForCall.id,
            existingStatus: existingForCall.status || null,
            message: 'A draft for this call already exists — a concurrent run created it first.',
          },
        };
      }
      // LIVE call-linkage check in the same lock as the insert (codex P1,
      // PR #3304 GH r7): a composer that started before a linkage
      // correction would otherwise insert a draft composed for the FORMER
      // lead moments after the reconcile pass found nothing to fix —
      // leaving the wrong lead linked with a live public token and no
      // later pass to catch it (the reconcile-only entry runs once per
      // call pass). Aborting the stale insert is the atomic half of that
      // race; the corrected retry composes the replacement.
      // A REJECTED call never receives a new draft (codex P0, PR #3304 GH
      // r8e) — checked for EVERY call-origin insert, not just durably
      // linked ones: the terminal spam/voicemail path invalidates existing
      // drafts, but a detached composer would otherwise insert after
      // terminalization and keep a live public token on a rejected call.
      {
        const { callRejectedForDrafting } = require('../admin-estimate-persistence');
        const rejected = await callRejectedForDrafting(trx, call.id, { lockCallRow: true });
        if (rejected) {
          return {
            duplicateBlock: {
              blocked: true,
              reason: 'call_rejected',
              // The verdict that refused the insert (codex #4815 r9 P2): the
              // processor re-runs a Waves Assessment pre-draft that a QUEUED
              // agreed-price verdict blocked, once its own sweep lands and
              // clears that entry.
              rejectedBy: rejected,
              message: `This call was rejected by the pipeline (${rejected}) — no draft is created.`,
            },
          };
        }
      }
      // UNIT-ANSWER fence for EVERY call-origin insert (clarify write-back,
      // codex r5 P1 on #3785): the customer's texted unit is stamped on the
      // call row under the same lock this transaction holds (above), so a
      // composer that built a whole-building draft before the answer
      // arrived is blocked here instead of inserting it unguarded after
      // the reply's own lookup ran. The FINAL address is what is judged —
      // the engine applies a stamped answer to the composer's address
      // deterministically — so a draft that would persist the whole
      // building (or a stale unit) at the asked building is blocked; a
      // draft for another building is untouched.
      {
        const { callUnitAnswerFence } = require('../../utils/estimate-claim-sql');
        const fenceReason = await callUnitAnswerFence(trx, call.id, { address: intent.address, adopted: context?.adoptedUnitAnswer || null });
        if (fenceReason) {
          return {
            duplicateBlock: {
              blocked: true,
              reason: fenceReason,
              message: 'The caller texted their unit after this draft was composed — the re-draft with the unit replaces it.',
            },
          };
        }
      }
      // GENERATION fence for EVERY call-origin insert (codex P1, PR #3304
      // — generation-rework GH round): the sid/stamp branch below
      // re-verifies linkage, but a lead-less or phone_touched composer
      // never compared its pass identity with the live call row — an older
      // detached composer resuming after a newer pass finalized could
      // insert stale identity/service/pricing content AFTER that pass's
      // reconcile-only sweep found no committed draft to fix, leaving the
      // wrong content live with composedGeneration as audit-only data.
      // Fence doctrine (PR #3304): token match = in-flight me; SAME
      // generation = no newer claim since mine (survives this pass's own
      // finalization). The call row is already locked above
      // (callRejectedForDrafting lockCallRow) and held through the insert,
      // so the compare is against settled truth. A composer carrying
      // neither identity (legacy entry points) keeps today's behavior —
      // there is nothing to compare.
      {
        const { callPassStillOwned } = require('../../utils/estimate-claim-sql');
        const stillOwned = await callPassStillOwned(trx, call.id, {
          ownerProcToken: context?.ownerProcToken || null,
          ownerProcGeneration: context?.ownerProcGeneration ?? null,
        });
        if (!stillOwned) {
          return {
            duplicateBlock: {
              blocked: true,
              reason: 'stale_processing_generation',
              message: 'A newer processing pass claimed this call while the draft was composing — that pass owns the rebuild.',
            },
          };
        }
      }
      if (context?.lead?.id && ['sid', 'stamp'].includes(context?.leadLinkage)) {
        const { staleCallLinkageReason } = require('../admin-estimate-persistence');
        // LOCK the call row and HOLD it through the INSERT (codex P1, PR
        // #3304 GH r8): a plain read left a window where a corrected
        // retry could finalize — its reconcile-only pass finding no
        // committed estimate — and this transaction would then insert the
        // stale former-lead draft. The processor's stamp writers
        // token-fence under this same row lock, so they either commit
        // first (seen here) or wait for this insert and their own
        // reconcile invalidates it. Lock order holds: estimates (advisory
        // + insert) → call_log; no lead lock is taken in this txn.
        const staleReason = await staleCallLinkageReason(trx, {
          lead_id: context.lead.id,
          lead_linkage: context.leadLinkage,
          estimatorEngine: { callLogId: call.id },
        }, {
          lockCallRow: true,
          ownerProcToken: context.ownerProcToken || null,
          ownerProcGeneration: context.ownerProcGeneration ?? null,
        });
        if (staleReason) {
          return {
            duplicateBlock: {
              blocked: true,
              reason: 'stale_call_linkage',
              message: `This call's lead linkage changed while the draft was composing (${staleReason}) — the corrected run rebuilds it.`,
            },
          };
        }
      }
    }
    // The base duplicate guard is phone-only: a caller with several
    // properties on one number would have their SECOND property's draft
    // suppressed by the first property's open estimate. The bypass must
    // clear against EVERY open estimate on the phone, not just the newest —
    // an older open estimate for the SAME property would otherwise be
    // shadowed by a newer different-property one and let a true duplicate
    // through. Only when every open estimate has a known, street-different
    // address is this a different quote; an unknown address on either side
    // keeps the conservative block.
    // A LINKED-CUSTOMER draft (address-grounded sender, or a service-contact
    // sender matched on a contact slot) is written for a customer whose own
    // open estimates live under THEIR phone and are invisible to a
    // sender-phone check, letting duplicate drafts through. Consult every
    // dedupe phone (context.phone keeps its meaning everywhere else:
    // transcripts and SMS threading still key on the sender); the address
    // bypass applies across the union. Draft-phone rows stay FIRST so the
    // no-address fallback (newest open estimate blocks) is unchanged.
    // Bedroom clarify reply (GATE_UNIT_BAND_PRICING lane): the reply
    // RE-DRAFTS through the SMS thread, and the stale fallback-priced draft
    // it answers is retired HERE — same transaction, right before the
    // open-estimate listing — so the replacement passes the guard while a
    // red/skip outcome (no insert) leaves the original draft standing.
    // The rows this re-run's clarify reply held (same attempt token) are
    // excluded from EVERY probe, not only the same-call one above: a
    // building with two held drafts would otherwise surface the second one
    // here as duplicate_phone and bounce the corrected replacement (codex
    // r13 P2 on #3804).
    const probeOptions = { database: trx, excludeRepriceAttempt: context?.supersedeAttempt || null };
    const allOpen = [];
    const seenEstimateIds = new Set();
    const absorb = (rows) => {
      for (const row of rows) {
        if (supersedeTarget && String(row.id) === String(supersedeTarget.id)) continue;
        if (seenEstimateIds.has(row.id)) continue;
        seenEstimateIds.add(row.id);
        allOpen.push(row);
      }
    };
    for (const phone of dedupePhones) {
      absorb(await listOpenEstimatesByPhone(phone, probeOptions));
    }
    // IDENTITY read, not just phones: an estimate carries ONE
    // customer_phone, so the draft a coordinator (or another service
    // contact) already inserted for this customer is filed under THEIR
    // number and no phone key can see it — the shared lock above serializes
    // those writers, but a phone-keyed read would still find nothing and
    // insert a second draft for the same customer/property. Address scoping
    // is unchanged: conflictingOpenEstimate still lets a genuinely
    // different property through.
    if (dedupeCustomerId) {
      absorb(await listOpenEstimatesByCustomerId(dedupeCustomerId, probeOptions));
    }
    if (allOpen.length) {
      const conflicting = conflictingOpenEstimate(allOpen, intent.address);
      if (conflicting) return { duplicateBlock: automatedDuplicateBlock(conflicting) };
      logger.info('[estimator-engine] duplicate guard bypassed — all open estimates are for different properties');
    }

    const [estimate] = await trx('estimates').insert({
      // Engine drafts are priced by generateEstimate only (AGENTS.md
      // estimator-engine authority): the explicit SERVER stamp the send gate
      // and the auto-send lane require.
      pricing_authority: 'SERVER',
      ...(oneTimeChoiceShown ? { show_one_time_option: true } : {}),
      estimate_data: JSON.stringify({
        engineInputs: storedEngineInputs,
        engineResult, ...bothShrubProgramsSaved(engineResult),
        agentDraft: true,
        // Mirror of leads.estimate_id — send/view/accept advancement falls
        // back to phone/email matching without it, which deliberately no-ops
        // when multiple open leads share the contact. Only a lead this call
        // created or touched may be linked — a stale phone-matched lead
        // (leadIsForThisCall === false) did not originate this quote and
        // linking it would advance the wrong pipeline record.
        ...(context?.lead?.id && context?.leadIsForThisCall ? {
          lead_id: context.lead.id,
          // HOW the lead resolved ('sid' / 'stamp' / 'phone_touched') —
          // the existing-draft reconciliation only unlinks drafts whose
          // recorded linkage was durable; legacy rows without this key
          // stay linked unless a repoint proves a correction (codex P1,
          // PR #3304 r4).
          lead_linkage: context.leadLinkage || null,
        } : {}),
        // Existing-customer marker the accept path reads to waive the $99
        // WaveGuard setup fee (shouldIncludeWaveGuardSetupFeeForRecurring
        // keys off membershipSnapshot.isExistingCustomer).
        ...(membershipSnapshot ? { membershipSnapshot } : {}),
        // The returning-customer setup fee rule's answer for this draft (estimator-engine/index.js decides it
        // and marks engineResult), stored as a staff save stores it: the operator waiver the page and the
        // accept read, with the rule's evidence beside it.
        ...(returningSetupFeeWaiver ? {
          operatorPriceAdjustment: require('../returning-setup-fee-waiver').withReturningSetupWaiver(null, returningSetupFeeWaiver),
        } : {}),
        // Top-level copy matches the admin save path —
        // reconcileFrozenMembershipSnapshot clears THIS key when a stale
        // snapshot is invalidated; buried-in-engineInputs copies would
        // survive the reconcile and re-apply a revoked tier discount.
        ...(priorQualifyingServices.length ? { priorQualifyingServices } : {}),
        estimatorEngine: {
          version: 1,
          callLogId: call?.id || null,
          callSid: call?.twilio_call_sid || null,
          ...(supersedeTarget ? { supersedesEstimateId: supersedeTarget.id } : {}),
          // The processing generation whose claim composed this draft —
          // lets any later reconciler prove the draft predates (or
          // matches) the call's current pass without wall clocks or
          // token-state guessing (PR #3304).
          ...(context?.ownerProcGeneration != null ? { composedGeneration: context.ownerProcGeneration } : {}),
          // Channel provenance: absent = the original call pipeline. The
          // SMS entry stamps its phone-scoped thread key so thread-level
          // dedupe and reporting can distinguish text-drafted quotes.
          ...(origin?.channel && origin.channel !== 'call'
            ? { origin: origin.channel, ...(origin.threadKey ? { smsThreadKey: origin.threadKey } : {}) }
            : {}),
          lane,
          laneReasons,
          evidence: intent.evidence || [],
          constraintFlags: intent.constraint_flags || [],
          ...(operationalFlags.length ? { operationalNotes: operationalFlags } : {}),
          propertyFacts,
          // Scoped V2 selection + diff vs the V1 facts the draft priced from
          // (shadow evaluation data; pricing follows V1 until
          // GATE_PROPERTY_FACTS_V2 flips).
          ...(propertyFactsV2 ? { propertyFactsV2 } : {}),
          comps,
          calibration,
          composer: { model: model || null, confidence: intent.confidence },
          reviewNotes,
          // Watch-only verdict of the call auto-send rule (owner 2026-11-25
          // *build*, step 1). Review data only: nothing reads it to send.
          ...autoSendShadowStamp,
        },
      }),
      address: intent.address,
      customer_name: resolveDraftCustomerName(intent, context),
      customer_phone: customerPhone,
      // NEVER the composer's verbatim email: the call processor QUARANTINES
      // ambiguous dictated addresses (demotes them from extracted.email
      // before any send path), but the composer reads the pre-quarantine
      // audit copy in ai_extraction_enriched — persisting it verbatim would
      // put a misheard address on a sendable draft. Only post-quarantine
      // sources are trusted: this call's lead, then the unambiguous profile.
      customer_email: resolveDraftCustomerEmail(context),
      // A confident profile match rides the draft — snapshot revalidation
      // (reconcileFrozenMembershipSnapshot) returns early without it, and
      // downstream accept/convert links need it. Ambiguous and AI-relay calls stay null.
      customer_id: resolveDraftCustomerId(context),
      monthly_total: totals.monthly,
      annual_total: totals.annual,
      onetime_total: totals.oneTime,
      // The engine's computed tier must persist — the public engine-backed
      // render/accept path falls back to 'Bronze' when this column is null,
      // which would show Silver/Gold/Platinum-priced drafts as Bronze.
      // TITLE-CASED: the engine emits lowercase keys, but the accept path
      // copies this value onto customers.waveguard_tier whose CHECK only
      // allows Bronze/Silver/Gold/Platinum — a lowercase value would blow up
      // the conversion of a caller with no existing customer row.
      waveguard_tier: normalizeWaveGuardTier(engineResult?.waveGuard?.tier),
      token,
      expires_at: expiresAt,
      status: 'draft',
      source: 'estimator_engine',
      service_interest: intent.service_interest_label
        || Object.keys(intent.services).map((s) => s.charAt(0).toUpperCase() + s.slice(1)).join(' + '),
      category: intent.category,
    }).returning(['id', 'token']);

    // Replacement inserted — NOW retire the draft it supersedes (same
    // transaction; a rollback un-archives it together with the insert).
    if (supersedeTarget) {
      await archiveSupersededDraftInTx(trx, supersedeTarget, {
        reason: context?.supersedeReason || 'superseded_by_redraft',
      });
    }

    return { estimate };
  });

  if (creationResult.duplicateBlock) {
    logger.info('[estimator-engine] draft blocked by existing automated estimate', {
      existingEstimateId: creationResult.duplicateBlock.existingEstimateId,
    });
    return { created: false, blocked: true, duplicateBlock: creationResult.duplicateBlock };
  }

  // Link the originating lead to the draft AFTER the creation transaction
  // commits — a failed statement inside a Postgres transaction aborts the
  // whole transaction regardless of a JS catch, so an in-transaction link
  // failure would have rolled back the estimate itself. Out here the catch
  // is genuinely fail-open: worst case the draft exists unlinked and
  // advancement falls back to contact matching. Same leadIsForThisCall
  // gate as the estimate_data lead_id mirror — a stale phone-history lead
  // must not be mutated as if it originated this call.
  if (context?.lead?.id && context?.leadIsForThisCall) {
    try {
      await writeGuardedLeadEstimateLink(context, creationResult.estimate.id);
    } catch (linkErr) {
      logger.warn(`[estimator-engine] lead link update failed (non-blocking): ${linkErr.message}`);
    }
  }

  return { created: true, estimate: creationResult.estimate };
}

module.exports = {
  writeGuardedLeadEstimateLink,
  LANES,
  lineRequiresReview,
  lineHasHeuristicTurf,
  lineNeedsReviewBeforeExactPrice,
  buildEngineInput,
  // Shared story-provenance rule — the customer-facing pricing assistant
  // grades its lookup stories through the same evidence test so a
  // low-confidence AI inference prices as 'estimated' on both paths.
  storiesSourceForPricing,
  storyCountHasEvidence,
  stampPestCurveVersion,
  deriveTotals,
  compsBand,
  calibrationWarnings,
  classifyLane,
  splitConstraintFlags,
  OPERATIONAL_ONLY_CONSTRAINT_FLAGS,
  LABEL_RESTRICTED_LAWN_TRACKS,
  createDraftEstimate,
  isCommercialRelationshipRed,
  conflictingOpenEstimate,
  resolveDraftCustomerPhone,
  _private: { buildDraftNotes, lineRequiresReview, verifyEvidenceQuotes, conflictingOpenEstimate, compsSearchTerm, SERVICE_COMPS_ALIASES, lookupFeatureModifiers, resolveDraftCustomerPhone, resolveDraftCustomerName, resolveDraftCustomerEmail, resolveDraftCustomerId, dedupePhonesForContext },
};
