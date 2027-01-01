/**
 * WAVES PEST CONTROL — Property Lookup API
 * Combines AI web search + Google Static Maps + Gemini vision with Sol fallback into enriched property data.
 *
 * Express route: POST /api/property-lookup
 * Body: { address: string }
 * Returns: { propertyRecord, satellite, aiAnalysis, enriched }
 *
 * ENV VARS REQUIRED:
 *   GOOGLE_MAPS_API_KEY
 *   ANTHROPIC_API_KEY
 */

const crypto = require('crypto');
const express = require('express');
const router = express.Router();
const logger = require('../services/logger');
const { addBeetleServices, furnitureReplaceAdvice } = require('../services/pricing-engine/powderpost-beetle');
const { adminAuthenticate, requireTechOrAdmin } = require('../middleware/admin-auth');
const MODELS = require('../config/models');
const { dispatchWithFallback } = require('../services/llm/call');
const { auditAddressHouseNumber, hasCountyEvidence, canonicalLookupAddress, lookupStoriesEvidenceFromAI, lookupPropertyFromAITrio, condoUnitFolioEnabled, addressMayNameUnit, buildPropertyDataQuality, detectUnassessedVacantParcel, detectVacantRollBareLandImagery, detectMultiSitusMasterParcel, detectStaleImageryTurfConflict, COUNTY_LOT_SQFT_MAX } = require('../services/property-lookup/ai-property-lookup');
const { lookupFloodZoneByPoint } = require('../services/property-lookup/fema-nfhl');
const { lookupWaterGisByParcel } = require('../services/property-lookup/swfwmd-water');
const { isInServiceAreaBox, zipFromAddressText, namesExcludedPlace, namesSharedZipWithoutCity } = require('../services/service-area');
const { lookupPoolPermitsByParcel } = require('../services/property-lookup/county-permits');
const { lookupSubdivisionMedianLivingSqft, SUBDIVISION_MEDIAN_MIN_SAMPLES } = require('../services/property-lookup/county-parcel-gis');
const { outerRing, simplifyRing } = require('../services/property-lookup/parcel-gis');
const { commercialSuiteSizingLive, lookupBusinessIdentityLive } = require('../config/feature-gates');
// Own line so gate PRs never conflict on the shared import.
const { lookupListingSizeLive } = require('../config/feature-gates');
const { attachSavedPropertyFacts } = require('../services/saved-property-facts');
const { lookupPermitFactsLive } = require('../config/feature-gates');
const {
  identifyBusinessAtAddress,
  timeoutMsFromEnv: businessIdentityTimeoutMs,
  MIN_TIMEOUT_MS: BUSINESS_IDENTITY_MIN_TIMEOUT_MS,
} = require('../services/property-lookup/business-identity');
const {
  SCOPE: BUSINESS_SCOPE,
  buildBusinessScopeContext,
  effectiveSuiteUnitKey,
  UNAVAILABLE_IDENTITY,
  profileCarriesBusinessScope,
  businessIdentified,
  normalizeOccupancyAnswer,
  assertScopeAnswered,
} = require('../services/property-lookup/business-scope');
const { applyLiveManateePixelTurf, startManateePixelTurfPrefetch, attachDeferredManateePixelTurf, reapplyStoredManateePixelTurf, maybeScheduleCacheHitPixelTurfRetry, resolvePixelTurfFieldsForEngine } = require('../services/property-lookup/manatee-pixel-turf');
const {
  attachFloodZoneToCachedLookup,
  attachWaterGisToCachedLookup,
  attachCountyPhotoLawnToCachedLookup,
  getStoredCountyPhotoLawn,
  attachPoolPermitsToCachedLookup,
  attachAddressAuditToCachedLookup,
  attachCommercialSuiteSizeToCachedLookup,
  attachPixelTurfToCachedLookup,
  getStoredLawnHeight,
  attachPixelTurfDiagToCachedLookup,
  applyVerifiedOverrides,
  getCachedLookup,
  getVerifiedOverrides,
  verifiedOverridesOfRow,
  saveLookup,
  markLookupAttempt,
  saveVerifiedOverride,
  addressKey: cacheAddressKey,
} = require('../services/property-lookup/lookup-cache');
const {
  isSyncedPoolPermit,
  capLivePermitBudget,
  backfillCachedLivePermit,
  launchFreshLivePermitLookup,
  finishFreshLivePermitLookup,
} = require('../services/property-lookup/live-permit-orchestrator');
const { chooseNewHomeSize, permitMaySizeHome, withNewHomeSizeFlag, resultWithChosenHomeSize } = require('../services/property-lookup/new-home-size');
const {
  unitScopeGuardrailsEnabled,
  hasPrimaryStreetNumber,
  residentialUnitLookupVerdict,
  residentialCondoUnitLookupVerdict,
} = require('../services/estimator-engine/unit-scope-model');
// The estimator's own condo-record predicate (propertyType OR county
// land-use text) — shared so the unit-lot verify flag and the unit-scope
// model can never disagree on what counts as a condo record.
const {
  _private: {
    isCondoRecord: shadowIsCondoRecord,
    hasSubpremiseSignal: shadowHasSubpremiseSignal,
    hasPartBuildingEvidence: shadowHasPartBuildingEvidence,
  },
} = require('../services/estimator-engine/property-facts-shadow');
const { isStaffTreeShrubTier } = require('../services/pricing-engine/retired-sale-catalog');
const { NEW_TERMITE_BAIT_OFFER } = require('../services/pricing-engine/new-termite-bait-offer');
const { normalizePropertyType: normalizePricingPropertyType } = require('../services/pricing-engine/commercial-helpers');
const { hasStructuredCommercialAiSignal } = require('../services/property-lookup/commercial-ai-signal');
const { lookupPalmCountIsTrustworthy, structuralFactIsRecordBacked, structuralTrustVerdicts } = require('../services/lookup-confidence');
const { normalizeRoachType } = require('../services/pricing-engine/service-pricing');
const { countyPhotos } = require('../services/roof-imagery-geometry');
const { applyLawnHeightPrice, carryLawnHeight, startFirstQuoteLawn } = require('../services/property-lookup/lawn-height');
const { addCountyPhotoLawn, suggestedCountyPhotoLawn } = require('../services/property-lookup/county-photo-lawn');
const { calculatePropertyProfile } = require('../services/pricing-engine/property-calculator');

router.use(adminAuthenticate, requireTechOrAdmin);

// ─────────────────────────────────────────────
// CONFIG
// ─────────────────────────────────────────────
const GOOGLE_STATIC_MAP = 'https://maps.googleapis.com/maps/api/staticmap';
const GOOGLE_GEOCODE = 'https://maps.googleapis.com/maps/api/geocode/json';
// Every service address is a Florida address. Without a components filter a
// city-less street string geocoded to the same street name in another state or
// country (live: Illinois, New York, Nigeria), and every later county gate then
// read that point. With it a non-Florida result comes back ZERO_RESULTS, the
// honest "geocode failed" the lookup already handles (status geocode_failed).
const GOOGLE_GEOCODE_COMPONENTS = 'country:US|administrative_area:FL';
const DEFAULT_LOOKUP_TOTAL_BUDGET_MS = 60000;
const DEFAULT_LOOKUP_RESPONSE_MARGIN_MS = 2500;
const DEFAULT_STORIES_MIN_REMAINING_MS = 12000;
const DEFAULT_AI_STORIES_TIMEOUT_MS = 30000;
const DEFAULT_MAPS_TIMEOUT_MS = 8000;
const DEFAULT_IMAGE_TIMEOUT_MS = 8000;
const DEFAULT_VISION_PROVIDER_TIMEOUT_MS = 25000;
const DEFAULT_VISION_MIN_REMAINING_MS = 10000;

const TURF_REVIEW_THRESHOLD_SQFT = 15000;
const TURF_MANUAL_CONFIRMATION_SQFT = 20000;
const TURF_HIGH_LOT_RATIO = 0.55;
const TURF_PRICED_SERVICES = new Set(['LAWN', 'OT_LAWN', 'PLUGGING']);
// County-facts turf prior (2026-07-09 shadow-delta judgment, 95 paired prod
// lookups): the vision estimate sits at ~half the deterministic county-facts
// ceiling (lot − building footprint − assessed impervious) — vision/ceiling
// median 0.54, IQR 0.45–0.66; vision exceeded the ceiling on only 4/95.
// When vision produced NO turf number, seeding at this ratio beats the
// pricing engine's lot-based fallback, which lands near the ceiling itself
// (~2× what real lawns measure). Applied positively-eligible only —
// residential, non-shared-turf type, ceiling big enough to be a real yard —
// and always paired with a HIGH-priority verify flag.
// Kill switch: TURF_COUNTY_PRIOR_DISABLED=1 (no deploy).
const TURF_COUNTY_PRIOR_RATIO = 0.5;
const TURF_COUNTY_PRIOR_MIN_CEILING_SF = 500;
// Association-aggregate dimension ceiling — mirrors the lookup's own
// building/lot caps (COMMERCIAL_BUILDING_SQFT_MAX / LOT_SQFT_MAX = 200k).
const AGGREGATE_DIM_CAP_SQFT = 200000;
const turfCountyPriorDisabled = () => ['1', 'true'].includes(String(process.env.TURF_COUNTY_PRIOR_DISABLED || '').toLowerCase());
// Shared-turf residential types whose treatable lawn legitimately spans
// beyond their own parcel — one pattern for the parcel turf cap and the
// county prior so the exemptions can't drift apart.
const SHARED_TURF_TYPE_RE = /CONDO|HOA|APARTMENT|MULTIFAMILY|TOWNHOME|TOWNHOUSE/;

// The county-facts ceiling, trusted for prior/review use only when it is
// COUNTY-COMPLETE: the extra-features roll was actually parsed
// (imperviousKnown — an unparsed table reads as 0 hardscape and inflates
// the ceiling), the story count is real (a missing count defaults the
// footprint to the full living area and shrinks it), and the lot/building
// dimensions themselves won from county/cadastral/verified evidence — a
// hybrid merge can carry listing-sourced dims with only the GIS impervious
// backfilled (codex P2). Anything weaker returns null and callers stay on
// the existing fallback/verify paths. The raw computeFootprintTurf value
// still rides the profile as the untrusted SHADOW fields.
const COUNTY_DIM_SOURCES = new Set(['county', 'cadastral', 'verified']);
function trustedCountyTurfCeiling(rc) {
  const ceiling = computeFootprintTurf(rc);
  if (!ceiling || !ceiling.parts.imperviousKnown) return null;
  if (!(firstNonNegativeNumber(rc?.stories) >= 1)) return null;
  // Merged records carry { field: { sourceType } }; a raw single-source
  // record carries { field: [items] } — accept either shape.
  const dimSourced = (field) => {
    const entry = rc?._fieldEvidence?.[field];
    const sourceType = Array.isArray(entry) ? entry[0]?.sourceType : entry?.sourceType;
    return COUNTY_DIM_SOURCES.has(String(sourceType || '').toLowerCase());
  };
  if (!dimSourced('lotSize') || !dimSourced('squareFootage')) return null;
  return ceiling;
}

function positiveIntEnv(name, fallback) {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

function getLookupTimingConfig() {
  return {
    totalBudgetMs: positiveIntEnv('PROPERTY_LOOKUP_TOTAL_BUDGET_MS', DEFAULT_LOOKUP_TOTAL_BUDGET_MS),
    responseMarginMs: positiveIntEnv('PROPERTY_LOOKUP_RESPONSE_MARGIN_MS', DEFAULT_LOOKUP_RESPONSE_MARGIN_MS),
    storiesMinRemainingMs: positiveIntEnv('PROPERTY_LOOKUP_STORIES_MIN_REMAINING_MS', DEFAULT_STORIES_MIN_REMAINING_MS),
    mapsTimeoutMs: positiveIntEnv('PROPERTY_LOOKUP_MAPS_TIMEOUT_MS', DEFAULT_MAPS_TIMEOUT_MS),
    imageTimeoutMs: positiveIntEnv('PROPERTY_LOOKUP_IMAGE_TIMEOUT_MS', DEFAULT_IMAGE_TIMEOUT_MS),
    visionProviderTimeoutMs: positiveIntEnv('PROPERTY_LOOKUP_VISION_TIMEOUT_MS', DEFAULT_VISION_PROVIDER_TIMEOUT_MS),
    visionMinRemainingMs: positiveIntEnv('PROPERTY_LOOKUP_VISION_MIN_REMAINING_MS', DEFAULT_VISION_MIN_REMAINING_MS),
    storiesTimeoutMs: positiveIntEnv('AI_STORIES_TIMEOUT_MS', DEFAULT_AI_STORIES_TIMEOUT_MS),
  };
}

// Vacant-parcel sq ft flag copy WITHOUT the plat median — also what the
// public estimator route substitutes so the staff-only neighbor figures
// never ride an unauthenticated payload as flag text.
const VACANT_SQFT_FLAG_COPY = 'Home sq ft not on the county roll (vacant parcel — possibly new construction) — estimator defaults to 2,000 sq ft; replace with the customer\'s plan sq ft';

// Plat-median query for unassessed vacant parcels: one county GIS call,
// skipped outright when the lookup budget can't fit a meaningful attempt.
const SUBDIVISION_MEDIAN_TIMEOUT_MS = 3500;
const MIN_SUBDIVISION_MEDIAN_BUDGET_MS = 500;

function remainingLookupMs(startMs, timing) {
  return Math.max(0, timing.totalBudgetMs - (Date.now() - startMs));
}

function createFetchTimeout(timeoutMs) {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  return {
    signal: controller.signal,
    clear: () => clearTimeout(timer),
    didTimeout: () => timedOut || controller.signal.aborted,
  };
}

function timeoutError(label, timeoutMs) {
  const err = new Error(`${label} timed out after ${timeoutMs}ms`);
  err.code = 'ETIMEDOUT';
  return err;
}

function isTimeoutFailure(err, timeout) {
  return timeout.didTimeout() || err?.name === 'TimeoutError' || err?.code === 'ETIMEDOUT';
}

// ─────────────────────────────────────────────
// CORE LOOKUP — reusable by admin + public routes
// Extracted from the POST /property-lookup handler so server/routes/
// public-property-lookup.js can run the same AI search + satellite + trio
// AI vision pipeline without duplicating the logic.
// ─────────────────────────────────────────────
// Attempt stamps are OBSERVABILITY ONLY and fail open by contract: several
// suites mock the lookup-cache module without this export, and a stamp must
// never break (or mask) a lookup (codex r37 P1 — the unguarded call threw
// 'markLookupAttempt is not a function' inside the error path).
async function stampLookupAttempt(address, status, reason = null, attemptId) {
  if (typeof markLookupAttempt !== 'function') return;
  try {
    await markLookupAttempt(address, status, reason, attemptId);
  } catch { /* fail-open */ }
}

// In-flight coalescing: the paid county/LLM/vision fan-out for ONE address
// must run once per process even when independent lanes fire concurrently —
// a quote call triggers BOTH the call-time property lookup and the
// estimator's direct performPropertyLookup, and the pending-ledger check in
// call-property-lookup only defends one ordering. Coalescing lives HERE, in
// the shared mechanism, so every caller pairing is covered. Scope is
// deliberately default-mode only: refresh must go live, cacheOnly must not
// block on a live pipeline, and persist:false is a documented
// write-nothing mode that must not adopt a persisting run's behavior (nor
// donate its result to one). strictCacheReads is out for the same reason
// (lookupCoalesceKey). Joiners get a structuredClone so one caller's
// mutations never alias into another's result; a failure propagates to
// every joiner — the same outcome each would have bought separately.
// Fail-open: several suites mock lookup-cache without the addressKey
// export, and a keying failure just means "no coalescing".
const inFlightLookups = new Map();

// Staff's occupancy answer as a lookup option: nothing unless it is one of
// the three answers (suite / building / none).
function occupancyOption(value) {
  const occupancyAnswer = normalizeOccupancyAnswer(value);
  return occupancyAnswer ? { occupancyAnswer } : {};
}

// True when the admin lookup skipped the business check because the job is
// whole-property (association) — only while the gate is live.
function businessIdentityBypassed(wholeProperty) {
  return wholeProperty === true && lookupBusinessIdentityLive();
}

// GATE_LOOKUP_BUSINESS_IDENTITY changes the response (business scope, the
// question, the commercial typing) and the CSR's answer changes it again, so
// they join the coalescing key; '' while the leg is off keeps every key as it was.
function businessIdentityKeySuffix(options) {
  if (options.commercialSuiteSizing !== true || !lookupBusinessIdentityLive()) return '';
  return `:business-identity${options.occupancyAnswer ? `:${options.occupancyAnswer}` : ''}`;
}

// GATE_LOOKUP_BUSINESS_IDENTITY — which operating business is at this
// address (Google Places). Runs only for the opted-in admin lookup / engine
// (options.commercialSuiteSizing) with the gate live, and only for a
// COMMERCIAL lookup or one with no county record. The answer lives for this
// request only: the Places API policies allow storing a place ID and nothing
// else, so it is never stamped on the record or the cache row and a cache
// hit asks again. `budgetMs` is the time the lookup can still spare (null =
// no deadline); with too little left the leg is skipped. Fail-open: any miss
// is null and the lookup proceeds exactly as before — except when the CSR
// already answered the scope question: then a miss is UNAVAILABLE_IDENTITY,
// which keeps the question open (no price) instead of dropping the answer;
// so is a reply that no longer finds a business at the number.
// Never throws.
async function prepareBusinessIdentity({ record, aiAnalysis, address, lat, lng, options, budgetMs = null }) {
  if (options.commercialSuiteSizing !== true || !lookupBusinessIdentityLive()) return null;
  // 'none' (not this business) needs no business to apply to.
  const answered = options.occupancyAnswer === 'suite' || options.occupancyAnswer === 'building';
  const miss = answered ? UNAVAILABLE_IDENTITY : null;
  try {
    const eligible = detectCategory(record, aiAnalysis) === 'COMMERCIAL' || !hasCountyEvidence(record);
    if (!eligible || options.cacheOnly === true) return null;
    if (budgetMs != null && budgetMs < BUSINESS_IDENTITY_MIN_TIMEOUT_MS) return miss;
    const timeoutMs = budgetMs == null ? undefined : Math.min(budgetMs, businessIdentityTimeoutMs());
    const identity = await identifyBusinessAtAddress({ address, lat, lng, timeoutMs });
    // An answer is about a business an earlier lookup found. A reply that
    // finds none this time (empty, or nobody at the number) cannot carry it
    // either, so it is the same miss as no reply.
    return miss && !businessIdentified(identity) ? miss : identity;
  } catch (err) {
    logger.warn('[property-lookup] business identity leg failed', { reason: err?.name || 'error' });
    return miss;
  }
}

// Options handed to buildEnrichedProfile: the suite-sizing opt-in as before,
// plus the identity and the CSR's answer only when an identity arrived (so a
// gate-off build sees the exact options it always did).
function profileBuildOptions(options, businessIdentity) {
  const base = { commercialSuiteSizing: options.commercialSuiteSizing === true, livePermitLookup: options.livePermitLookup === true };
  return businessIdentity ? { ...base, businessIdentity, occupancyAnswer: options.occupancyAnswer || null } : base;
}

// The unit a persisted suite stamp belongs to: the typed unit, else (a
// business-identified suite) the matched place.
function suiteUnitKeyForProfile(address, profile) {
  return effectiveSuiteUnitKey(suiteUnitKey(address), {
    decision: profile?.serviceScopeDecision || null,
    unitKey: profile?.businessIdentity?.unitKey || null,
  });
}

function lookupCoalesceKey(address, options) {
  if (options.refresh || options.cacheOnly === true || options.persist === false) return null;
  // A strict-read run throws where a default run answers "no corrections" or
  // a miss, so the two never share a run: a strict caller must not adopt a
  // default result, and a default caller must not inherit a strict failure.
  if (options.strictCacheReads === true) return null;
  if (typeof cacheAddressKey !== 'function') return null;
  try {
    const hash = cacheAddressKey(address)?.hash;
    // Suite sizing changes the response (suite homeSqFt/footprint, stamp),
    // so opt-in and ordinary callers never join each other's run. A
    // full-vision-budget run (background) can outlast the response budget an
    // interactive caller expects, so the two never join each other either.
    return hash
      ? `${hash}${options.prioritizeAccuracy ? ':full-analysis' : ''}${options.fullVisionBudget === true ? ':full-vision' : ''}${options.commercialSuiteSizing === true ? ':suite-sizing' : ''}${options.livePermitLookup === true ? ':permit-size' : ''}${businessIdentityKeySuffix(options)}`
      : null;
  } catch {
    return null;
  }
}

// County wall lengths and the first floor's size are added per caller, after the shared (coalesced) lookup.
async function performPropertyLookup(address, options = {}) {
  const { totalBudgetMs, responseMarginMs } = getLookupTimingConfig();
  const deadline = options.prioritizeAccuracy ? null : Date.now() + totalBudgetMs - responseMarginMs;
  const result = resultWithChosenHomeSize(await performSharedPropertyLookup(address, options));
  return require('../services/property-lookup/termite-bait-walls').withCountyDrawing(address, result, options, deadline);
}

// Thin wrapper: an uncaught throw anywhere after the 'pending' attempt
// stamp would otherwise leave the row pending forever — indistinguishable
// from a running lookup, silently undercounting the failure segments
// (codex r9 P2). The wrapper stamps a terminal 'error' outcome and
// rethrows; behavior toward callers is unchanged.
async function performSharedPropertyLookup(address, options = {}) {
  // Suite sizing is opt-in per caller AND dark behind its gate: gate off,
  // an opt-in caller gets exactly the ordinary lookup (same coalescing key
  // too), so the flip is the single on/off for the whole feature.
  if (options.commercialSuiteSizing === true && !commercialSuiteSizingLive()) {
    options = { ...options, commercialSuiteSizing: false };
  }
  const key = lookupCoalesceKey(address, options);
  const existing = key ? inFlightLookups.get(key) : null;
  if (existing) {
    const shared = await existing;
    try {
      return withoutParentParcelUnlessOptedIn(structuredClone(shared), options);
    } catch {
      return withoutParentParcelUnlessOptedIn(shared, options);
    }
  }
  // One id per attempt, shared by every stamp this attempt writes and by the
  // payload saveLookup stores, so a replay can tell whether the stored payload
  // belongs to the attempt a row's status describes.
  const attemptId = crypto.randomUUID();
  const run = (async () => {
    try {
      return await performPropertyLookupCore(address, options, attemptId);
    } catch (err) {
      if (options.persist !== false && !err?.skipAttemptStamp) {
        await stampLookupAttempt(address, 'error', String(err?.message || err).slice(0, 200), attemptId);
      }
      throw err;
    }
  })();
  if (key && typeof options.onBeforeLiveLookup !== 'function') {
    inFlightLookups.set(key, run);
    // Clear the slot on settle; the guard .catch keeps THIS chain from
    // surfacing an unhandled rejection (callers still see the original).
    run.finally(() => inFlightLookups.delete(key)).catch(() => {});
  }
  return run.then((result) => withoutParentParcelUnlessOptedIn(result, options));
}

// The parent parcel (address-match PR 6) sits on the shared cached record so
// every caller's cache row is the same, but only the opted-in callers read
// it. Everyone else's response carries the record without it — a copy, so
// the coalesced result other callers share is not touched.
function withoutParentParcelUnlessOptedIn(result, options) {
  // Opted in AND the gate live: with the gate off a cached row may still hold
  // the context, and off means the response is what it was before the gate.
  if ((options.commercialSuiteSizing === true && lookupBusinessIdentityLive()) || !result) return result;
  // The same record rides the result under two names (propertyRecord and
  // the legacy `rentcast` alias); both are replaced.
  const strip = (record) => {
    if (!record || typeof record !== 'object' || !('_parentParcel' in record || '_parentParcelChecked' in record)) return record;
    const { _parentParcel: _dropped, _parentParcelChecked: _marker, ...rest } = record;
    return rest;
  };
  const propertyRecord = strip(result.propertyRecord);
  const rentcast = result.rentcast === result.propertyRecord ? propertyRecord : strip(result.rentcast);
  if (propertyRecord === result.propertyRecord && rentcast === result.rentcast) return result;
  return { ...result, propertyRecord, ...('rentcast' in result ? { rentcast } : {}) };
}

// A cached stacked-association aggregate that the live path would now
// resolve to the typed number's own unit row instead of the association.
// Rows saved since the check shipped carry `_parcel.soleUnitHouseNumbers`
// (attachParcelMeta): the verdict is exact — only a typed number in that
// list resolves, and an empty list is a checked negative that keeps the
// cache (a shared-number condo building, or rows without unit counts).
// Rows from BEFORE the check (key absent) can't say, so the
// every-unit-has-its-own-number shape (buildingCount counts distinct unit
// street numbers, so it equals the unit total exactly when none is shared)
// migrates once: the live re-run re-saves the row in the new format, with
// its list, so it is never re-invalidated (codex P1). Pure; cache rows are
// inputs, never mutated.
function cachedAggregateResolvesToOwnUnit(record, address) {
  const parcel = record?._parcel;
  if (!parcel || parcel.aggregated !== true) return false;
  if (Array.isArray(parcel.soleUnitHouseNumbers)) {
    const typed = String(address || '').trim().match(/^(\d+)[A-Za-z]?\s/);
    return Boolean(typed) && parcel.soleUnitHouseNumbers.map(String).includes(typed[1]);
  }
  const units = Number(parcel.residentialUnits);
  const buildings = Number(parcel.buildingCount);
  return Number.isFinite(units) && units > 1 && buildings === units;
}

// Condo unit folio (GATE_CONDO_UNIT_FOLIO) cache freshness. Gate ON: a
// unit address whose cached row predates the folio (no `_unitFolio` — it came
// from the address search the old drop fell back to, possibly the building's
// figures) misses once; so does a 'county_unavailable' stamp older than a day
// (the county leg failed or found nothing, so the check never ran — retry,
// but not on every lookup). Gate OFF: a row the folio touched misses, so the
// kill switch rolls every cached unit back to the pre-feature lookup instead
// of serving unit facts until the 180-day TTL. Pure; cache rows are inputs,
// never mutated.
const UNIT_FOLIO_UNAVAILABLE_RETRY_MS = 24 * 60 * 60 * 1000;
// Both gates of the parent-parcel check (ai-property-lookup.js
// parentParcelEnabled reads the same two).
function parentParcelCheckLive() {
  return lookupBusinessIdentityLive() && commercialSuiteSizingLive();
}

// A cached row an opted-in caller (admin estimate tool, estimator engine)
// cannot trust for the parent-parcel context: the gates are on, the roll did
// not vouch for the address (the only case a parent parcel can exist), and
// no live lookup has run the check on this row. Rows with county evidence
// never need it. Ordinary and cache-only callers never re-run for this.
function cachedParentParcelUnchecked(record, options) {
  if (options.commercialSuiteSizing !== true || !parentParcelCheckLive() || !record) return false;
  if (record._parentParcelChecked === true || hasCountyEvidence(record)) return false;
  return true;
}

function cachedUnitFolioStale(record, address, now = Date.now()) {
  if (!record) return false;
  const live = typeof condoUnitFolioEnabled === 'function' && condoUnitFolioEnabled();
  if (!live) return Boolean(record._unitFolio);
  if (!addressMayNameUnit(address)) return false;
  const stamp = record._unitFolio;
  if (!stamp) return true;
  if (stamp.status !== 'county_unavailable') return false;
  const checkedAt = Date.parse(stamp.checkedAt);
  return !Number.isFinite(checkedAt) || now - checkedAt >= UNIT_FOLIO_UNAVAILABLE_RETRY_MS;
}

async function runBeforeLiveLookupHook(options, address) {
  if (typeof options?.onBeforeLiveLookup === 'function') await options.onBeforeLiveLookup(address);
}

function resolveAddressStatusSafe(address) {
  return require('../services/property-lookup/address-status').resolveAddressStatus(address).catch(() => null);
}

function startAddressStatusBeforeLookup(req, address) {
  return typeof req?._onBeforeLiveLookup === 'function' ? null : resolveAddressStatusSafe(address);
}

function finishAddressStatusAfterLookup(earlyPromise, address) {
  return earlyPromise || resolveAddressStatusSafe(address);
}

function answerPropertyLookupError(res, err) {
  if (err?.status >= 400 && err?.status < 500 && err?.code) {
    return res.status(err.status).json({ error: err.message, code: err.code, ...(err.extra || {}) });
  }
  logger.error(`[property-lookup] ${err.message}`);
  return res.status(500).json({ error: err.message });
}

// One read of a home's five views: Gemini, with Sol only on a failed or invalid answer. `views` is the satellite set
// or the county photos in the same shape.
function dispatchPropertyViews({ address, record, views, timeoutMs, maxAttemptMs }) {
  const images = [views._microCloseB64, views._ultraCloseB64, views._superCloseB64, views._closeB64, views._wideB64]
    .filter(Boolean).map((data) => ({ data, mimeType: 'image/png' }));
  return dispatchWithFallback(MODELS.TEXT_POLICIES.estimateVision, {
    text: buildSatelliteVisionPrompt(address, record, buildVisionContext(views, record?._parcel)),
    images,
    jsonMode: true,
    maxTokens: 4096,
    thinkingLevel: 'LOW',
    timeoutMs,
    laneId: 'property_v2_vision',
  }, {
    reserveFallbackBudget: true,
    maxAttemptMs,
    validate: (candidate) => {
      candidate.json = normalizeSatelliteAnalysis(candidate.json);
      return isValidSatelliteVisionAnalysis(candidate.json) ? null : 'invalid_schema';
    },
  });
}

async function performPropertyLookupCore(address, options = {}, attemptId) {
  const t0 = Date.now();
  // options.persist === false: read-everything, WRITE-NOTHING mode for
  // replay/diagnostic callers (estimator-replay) — skips the cache-hit
  // backfill patches and the final saveLookup so a documented read-only run
  // truly leaves no rows behind.
  const persist = options.persist !== false;
  // options.cacheOnly: latency-bound callers (the service-report cross-sell
  // card renders inside a customer-facing report fetch) take a cached row
  // as-is — no backfill provider round-trips — and get null on a miss
  // instead of the live geocode/search/vision pipeline.
  const cacheOnly = options.cacheOnly === true;

  // ── STEP -1: Cache ──
  // A verified-fresh row answers without re-running geocode/search/vision —
  // faster, free, and day-to-day consistent. options.refresh forces a live
  // lookup (still re-applying verified overrides and re-saving at the end).
  // options.strictCacheReads: a caller that prices with nobody watching (the
  // plan start offer) must not read a failed cache or correction read as "no
  // row" or "no corrections": a cached home served without its corrections
  // prices on sizes staff already fixed. Both reads then throw
  // LOOKUP_CACHE_READ_FAILED, and a hit applies the corrections of the row
  // it serves (below). Every other caller keeps the null answer.
  const strictCacheReads = options.strictCacheReads === true;
  const verifiedOverrides = await getVerifiedOverrides(address, { strict: strictCacheReads });
  if (!options.refresh) {
    let cached = await getCachedLookup(address, { strict: strictCacheReads });
    if (cached && cachedAggregateResolvesToOwnUnit(cached.property_record, address)) {
      // Cached before own-numbered units could be resolved out of a stacked
      // association: every unit in this aggregate carries its own street
      // number, so the typed number names ONE home and the live path now
      // returns that home's own roll row instead of the association sums.
      // Serve the cache no further: default callers re-run live once (the
      // save at the end replaces the row; verified overrides still re-apply
      // below), and cacheOnly callers take the ordinary miss (null) below —
      // a known-superseded classification must not reach report/portal
      // pricing either (codex P1).
      logger.info('[property-lookup] cached association aggregate superseded by own-unit resolution — treating as a miss');
      cached = null;
    }
    if (cached && !cacheOnly && cachedParentParcelUnchecked(cached.property_record, options)) {
      // Cached before the parent-parcel check existed or was switched on:
      // the opted-in caller re-runs live once, and the save at the end
      // replaces the row with a checked one.
      logger.info('[property-lookup] cached row predates the parent-parcel check — treating as a miss');
      cached = null;
    }
    if (cached && cachedUnitFolioStale(cached.property_record, address)) {
      // Condo unit folio stamp out of step with the gate (cacheOnly callers
      // take the ordinary miss, as above).
      logger.info('[property-lookup] cached unit address out of step with condo unit folio gate — treating as a miss');
      cached = null;
    }
    if (cached) {
      // Flood-zone backfill (#1698 review): rows cached before the FEMA
      // provider shipped carry no _floodZone for up to the 180-day TTL.
      // Query once on hit, attach for this response, and patch the stored
      // record (atomic jsonb merge) so later hits skip the query. Fail-open
      // like the live path; a null result is NOT persisted — an outage must
      // not write "no zone" for the TTL — it simply retries next hit.
      if (
        !cacheOnly
        && cached.property_record
        && cached.property_record._floodZone === undefined
        && Number.isFinite(Number(cached.lat))
        && Number.isFinite(Number(cached.lng))
      ) {
        const floodZone = await lookupFloodZoneByPoint(Number(cached.lat), Number(cached.lng))
          .catch(() => null);
        if (floodZone) {
          cached.property_record._floodZone = floodZone;
          if (persist) await attachFloodZoneToCachedLookup(address, floodZone);
        }
      }
      await backfillCachedWaterGis(address, cached, { cacheOnly, persist });
      // Permit-evidence backfill, same pattern: query once on hit, persist
      // even when empty (a checked marker), retry only on provider failure.
      // A gisUnavailable marker (synced pool evidence returned while the
      // GIS layer was down) also retries here — the enclosure side was
      // never actually checked, so it must not be persisted as checked.
      if (
        !cacheOnly
        && cached.property_record
        && (cached.property_record._poolPermits === undefined
          || cached.property_record._poolPermits?.gisUnavailable)
        && cached.property_record._parcel?.paoParcelId
        && cached.property_record._parcel?.county
      ) {
        const permits = await lookupPoolPermitsByParcel({
          county: cached.property_record._parcel.county,
          parcelId: cached.property_record._parcel.paoParcelId,
          address,
        }).catch(() => null);
        if (permits) {
          cached.property_record._poolPermits = permits;
          if (persist && !permits.gisUnavailable) await attachPoolPermitsToCachedLookup(address, permits);
        }
      }
      // Synced-table evidence is recomputed IN MEMORY on every cache hit
      // (Manatee only): both reads are cheap local indexed queries — no GIS
      // call, so they are allowed here — and recomputing beats persisting
      // because the weekly permit sync keeps learning things AFTER a marker
      // was cached (a closed pool permit, a new construction start), and a
      // persisted upgrade would itself go stale. The pool read only fills
      // an EMPTY marker — it never overwrites live GIS evidence. Fail-open:
      // a missing table or DB blip is just "no signal".
      if (!cacheOnly && cached.property_record?._parcel?.county === 'Manatee') {
        try {
          const { findSyncedPoolPermit, findConstructionActivity, looseKeyFromFreeform } = require('../services/property-lookup/manatee-permit-sync');
          const looseKey = looseKeyFromFreeform(address);
          const parcelPin = cached.property_record._parcel.paoParcelId;
          const cachedPermits = cached.property_record._poolPermits;
          // Sync-sourced permits carry a `status` key (GIS permits never do),
          // while live Accela permits carry `source: 'accela_live'` and must
          // survive when the weekly synced table lags behind.
          const syncSourced = isSyncedPoolPermit(cachedPermits?.poolPermit);
          if (cachedPermits && (!cachedPermits.poolPermit || syncSourced)) {
            const synced = await findSyncedPoolPermit({ parcelPin, looseKey });
            cached.property_record._poolPermits = {
              ...cachedPermits,
              poolPermit: synced || (syncSourced ? null : cachedPermits.poolPermit),
            };
          }
          // Unconditional assign: null CLEARS evidence a prior hit
          // attached whose signals have since expired (CO'd long ago,
          // permit vanished) — stale construction evidence must not
          // outlive the facts.
          cached.property_record._constructionActivity = await findConstructionActivity({ parcelPin, looseKey });
        } catch { /* fail-open: table missing or DB blip = no signal */ }
      }
      // Permit building facts (address-match R2-B, GATE_LOOKUP_PERMIT_FACTS)
      // are recomputed on every non-cache-only hit for the same reason as
      // the construction read above: the weekly detail sync learns a plan's
      // size AFTER the row was cached. Not limited by the row's county: the
      // no-county-record row (the new-plat miss this exists for) carries
      // none, and the permit table is Manatee-only, so a foreign address
      // simply finds no row. Fail-open; off = the record is untouched.
      if (!cacheOnly && cached.property_record && lookupPermitFactsLive()) {
        await stampPermitBuildingFacts(cached.property_record, address, null, { liveOptions: { ...options, _fromCache: true }, t0, persist });
      }
      // House-number-audit backfill, same pattern: record-bearing rows cached
      // before the audit shipped have no _addressAudit key, so the panel's
      // typo hint would stay dark until the 180-day TTL. Audit once on hit
      // (county gates resolve from the raw address zip/city — no geocode on
      // this path), attach, persist. A null audit (GIS failure) is NOT
      // persisted — it simply retries next hit. Like the fresh path, county
      // evidence does not skip the audit when the record's own house number
      // disagrees with the typed one — a cached SNAPPED record must not keep
      // serving the unflagged neighbor parcel until expiry.
      const cachedSnapped = cached.property_record
        ? typedNumberDisagreesWithRecord(address, cached.property_record)
        : null;
      // The cache-only path cannot run the backfill (it is latency-bound and
      // must not make a GIS call), so a row that still NEEDS the audit is
      // unaudited evidence — and returning it rebuilds the result with no
      // 'address' verification flag, which is exactly the signal every
      // downstream price guard keys on. A detected snap is the acute case:
      // the cached record belongs to a different house number, and serving
      // it unflagged lets the report cross-sell publish an exact price from
      // the NEIGHBOR's parcel for the rest of the 180-day TTL. Treated as a
      // miss instead (codex #3367 PR r18) — the caller prices from the
      // stored profile alone, and any non-cache-only caller still backfills
      // the audit and resumes normal hits.
      // (A county record whose situs line cannot vouch for the typed number
      // still SERVES on this latency-bound path — its verdict then reads
      // 'unanswered', never 'county_record', so no prior hold is cleared;
      // the non-cache-only backfill below obtains the audit.)
      if (
        cacheOnly
        && cached.property_record
        && cached.property_record._addressAudit === undefined
        && (!hasCountyEvidence(cached.property_record) || cachedSnapped)
      ) {
        logger.info('[property-lookup-v2] cache-only: unaudited row needs a house-number audit — treating as miss');
        return null;
      }
      if (
        !cacheOnly
        && cached.property_record
        && cached.property_record._addressAudit === undefined
        && (!countyRecordVouchesTypedNumber(address, cached.property_record) || cachedSnapped)
      ) {
        const audit = await auditAddressHouseNumber(address, null).catch(() => null);
        const marker = audit
          || (cachedSnapped
            ? { county: null, houseNumber: cachedSnapped.typed, streetLabel: null, streetExists: null, hasExactMatch: false, parcelCount: 0, nearestNumbers: [] }
            : null);
        if (marker) {
          if (cachedSnapped) marker.snappedRecord = cachedSnapped;
          // When this audit was actually obtained: a backfill on a cache
          // hit is FRESH evidence even though the row's data_saved_at is
          // not refreshed (codex #4667 r12 P1).
          marker.auditedAt = new Date().toISOString();
          cached.property_record._addressAudit = marker;
          if (persist) await attachAddressAuditToCachedLookup(address, marker);
        }
      }
      // A cache hit is an ATTEMPT — the lifecycle contract is "every
      // attempt stamps the row", and counting only live lookups
      // undercounts served traffic (codex r36 P1). Respects persist:false.
      if (persist) await stampLookupAttempt(address, 'cache_hit', null, attemptId);
      await backfillCachedCountyPhotoLawn(address, cached, options);
      // A strict hit applies the corrections stored on the SAME row that
      // passed the freshness check, never the earlier read. A correction and
      // a refresh save that both land between the two reads would otherwise
      // put the older correction on top of the refreshed record.
      const hitOverrides = strictCacheReads ? verifiedOverridesOfRow(cached) : verifiedOverrides;
      return await buildResultFromCachedLookup(address, cached, hitOverrides, t0, options);
    }
  }

  // Cache-only probe missed (or was combined with refresh): never fall
  // through to the live pipeline — the caller prices from the stored
  // profile alone. BEFORE the attempt stamp: a probe that declines the
  // live pipeline is not a lookup attempt, and stamping it 'pending' would
  // leave a permanently pending row.
  if (cacheOnly) return null; await runBeforeLiveLookupHook(options, address);
  // Attempt stamp BEFORE geocoding (owner ruling 2026-08-11); skipped in write-nothing mode.
  if (persist) await stampLookupAttempt(address, 'pending', null, attemptId);
  const result = {
    address: String(address).trim(),
    propertyRecord: null,
    // Deprecated response alias kept so the existing estimator UI and public
    // lead capture continue to work while the provider changes underneath.
    rentcast: null,
    avm: null,
    satellite: null,
    aiAnalysis: null,
    enriched: null,
    errors: [],
    meta: {
      // Anchored to t0 — BEFORE the overrides snapshot above. saveLookup
      // stores this as data_saved_at, so an override verified mid-lookup
      // (after the snapshot, thus not applied to this result) compares as
      // NEWER than the data and invalidates the first subsequent cache hit.
      timestamp: new Date(t0).toISOString(),
      lookupMs: 0,
      cache: options.refresh ? 'refresh' : 'miss',
      providerStatus: buildProviderStatus(),
    }
  };

  const timing = getLookupTimingConfig();
  result.meta.budgetMs = options.prioritizeAccuracy ? null : timing.totalBudgetMs;

  // ── STEP 0: Geocode ──
  // The canonical Google address + county steer the county-record gates and
  // AI prompts in Step 1; lat/lng feeds the satellite step. Fail-open: on
  // geocode failure the search falls back to the raw typed address, and the
  // satellite step is skipped exactly as it was when geocoding lived there.
  let geo = null;
  try {
    geo = await geocodeAddress(address, timing.mapsTimeoutMs);
  } catch (err) {
    result.errors.push({ source: 'satellite', message: err.message });
  }

  // ── STEP 1: AI property search ──
  // Pull pricing-relevant public facts (sqft, lot, year built, beds, baths,
  // stories, construction) from listing sites, county appraisers, builder
  // floorplans, and permit data through Claude/OpenAI/Gemini search. The shaped object
  // intentionally matches the old normalized property-record shape so the
  // pricing engine and field-verify logic do not need a provider branch.
  // Attempt-status diagnostics: the trio consumes its providers' timeouts
  // internally, so it reports suspected per-leg timeouts through this
  // out-param (observational only — feeds the finalize stamp below).
  const lookupDiag = {};
  const aiProperty = await lookupPropertyFromAITrio(address, geo, lookupDiag, { prioritizeAccuracy: options.prioritizeAccuracy, ...(options.commercialSuiteSizing === true ? { commercialSuiteSizing: true } : {}), ...(parentParcelCheckLive() ? { retainParentParcel: true } : {}) }).catch((err) => {
    result.errors.push({ source: 'ai-property', message: err?.message || String(err) });
    return null;
  });
  if (aiProperty) {
    // This live lookup ran the parent-parcel check (address-match PR 6) to a
    // definitive answer, whatever it found: the marker tells a later cache
    // hit the row is not one that predates the check
    // (cachedParentParcelUnchecked). A point lookup that timed out or failed
    // examined no parcel, so it leaves no marker and the row is retried.
    if (parentParcelCheckLive() && lookupDiag.parentParcelCheckRan === true) aiProperty._parentParcelChecked = true;
    result.propertyRecord = aiProperty;
    result.rentcast = aiProperty;

    // Condo unit folio outcome (GATE_CONDO_UNIT_FOLIO) rides the cached
    // record like _floodZone: the profile flags an ambiguous unit match, and
    // its status tells cachedUnitFolioStale whether the check ran. With no
    // match, "no stacked building" is definitive only when the county roll
    // answered for the point; a failed / empty leg stamps 'county_unavailable'
    // so a transient outage never pins the fallback for the cache lifetime.
    if (typeof condoUnitFolioEnabled === 'function' && condoUnitFolioEnabled()
      && (lookupDiag.unitFolio || addressMayNameUnit(address))) {
      if (lookupDiag.unitFolio) {
        result.propertyRecord._unitFolio = { status: lookupDiag.unitFolio.status, candidates: lookupDiag.unitFolio.candidates ?? null };
      } else if (lookupDiag.countyGisAnswered) {
        result.propertyRecord._unitFolio = { status: 'no_stacked_building', candidates: null };
      } else {
        result.propertyRecord._unitFolio = { status: 'county_unavailable', candidates: null, checkedAt: new Date().toISOString() };
      }
    }

    // FEMA NFHL flood-zone + SWFWMD 2023 50-ft water/wetland GIS (parallel,
    // fail-open). Both ride property_record so cache hits keep them.
    await attachLiveGeoEvidence(result, geo);

    // County pool/enclosure permit evidence (positive-only, fail-open) —
    // keyed on the GIS parcel identity; rides the cached record like
    // _floodZone. A successful empty check is stored too, so permit-less
    // parcels aren't re-queried on cache hits.
    const parcelMeta = result.propertyRecord._parcel;
    if (parcelMeta?.paoParcelId && parcelMeta?.county) {
      const permits = await lookupPoolPermitsByParcel({
        county: parcelMeta.county,
        parcelId: parcelMeta.paoParcelId,
        address,
      }).catch(() => null);
      if (permits) result.propertyRecord._poolPermits = permits;
    }

    // Synced construction-permit evidence (Manatee only — the ACA report
    // sync). underConstruction/newBuild ride the record so the estimator
    // can tell "county says active build here" from "vision saw a dirt
    // lot". Fresh-path only (cached rows pick it up at TTL expiry);
    // fail-open — an empty/missing table is just "no signal".
    if (parcelMeta?.county === 'Manatee') {
      try {
        const { findConstructionActivity, looseKeyFromFreeform } = require('../services/property-lookup/manatee-permit-sync');
        const construction = await findConstructionActivity({
          parcelPin: parcelMeta.paoParcelId,
          looseKey: looseKeyFromFreeform(address),
        });
        if (construction) result.propertyRecord._constructionActivity = construction;
      } catch (err) {
        result.errors.push({ source: 'construction-permits', message: err?.message || String(err) });
      }
    }

    // The home's own building permit (address-match R2-B): conditioned and
    // under-roof square footage and stories off the Manatee permit detail
    // sync, for the new home the county roll has not posted yet. Stamped on
    // the record like _subdivisionMedian (rides the cache; recomputed on
    // hits); the enriched profile exposes it only beside an EMPTY home sqft,
    // and never as a measurement. One indexed local query; fail-open; off =
    // no read and no stamp.
    if (lookupPermitFactsLive()) {
      await stampPermitBuildingFacts(result.propertyRecord, address, result.errors);
    }

    // Unassessed vacant parcel (plat filed, roll not posted — the LWR /
    // Parrish new-construction window): no remote source carries the home's
    // size, but the already-assessed neighbors in the same recorded plat do.
    // Stamp the plat median on the record (rides the cache like _floodZone;
    // the vacant row's short TTL re-derives it once the roll catches up) so
    // the enriched profile can offer a SOURCED estimate in place of the flat
    // 2,000 sq ft default. Never a measurement: homeSqFt stays 0 and the
    // squareFootage evidence stays empty — subdivisionMedianEstimate is the
    // only reader. Positive-only, fail-open, and bounded by the remaining
    // lookup budget so it can't push the response past the client timeout.
    const vacantParcel = detectUnassessedVacantParcel(result.propertyRecord);
    const platName = vacantParcel?.subdivision || parcelMeta?.subdivision || null;
    if (vacantParcel && parcelMeta?.county && platName) {
      // Accuracy mode (the admin wrapper) bypasses the interactive budget
      // gate like the vision and stories stages do — a slow property search
      // must not cost the exact new-construction lookup this serves.
      // Interactive callers also keep the vision stage's minimum: this runs
      // BEFORE satellite vision, and eating into that floor would silently
      // drop the turf/pool signals downstream (Codex r4 P2).
      const medianBudgetMs = Math.max(0, remainingLookupMs(t0, timing) - timing.responseMarginMs - timing.visionMinRemainingMs);
      if (options.prioritizeAccuracy || medianBudgetMs >= MIN_SUBDIVISION_MEDIAN_BUDGET_MS) {
        // The helper is itself fail-open (a layer outage logs
        // "[county-parcel-gis] subdivision median lookup failed" and resolves
        // null); this catch records anything that escapes it on the lookup
        // result, the way the construction-permit read above does.
        const diag = {};
        const median = await lookupSubdivisionMedianLivingSqft(
          // Lot area narrows the sample to the parcel's lot series when
          // enough neighbors share it (plats mix 40'/52'/62' lots, each
          // with its own plans).
          // The PHYSICAL area (parcel roll / polygon) only — never the
          // pricing-capped lotSize (LOT_SQFT_MAX): a huge parcel would band
          // against the cap instead of its neighbors (Codex r2 P2). No
          // physical area → no band (whole plat).
          { county: parcelMeta.county, subdivision: platName, lotSqft: parcelMeta.lotSqft || parcelMeta.polygonAreaSqft || null },
          { timeoutMs: options.prioritizeAccuracy ? SUBDIVISION_MEDIAN_TIMEOUT_MS : Math.min(medianBudgetMs, SUBDIVISION_MEDIAN_TIMEOUT_MS), diag },
        ).catch((err) => {
          diag.failed = true;
          result.errors.push({ source: 'subdivision-median', message: err?.message || String(err) });
          return null;
        });
        if (median) {
          result.propertyRecord._subdivisionMedian = { ...median, county: parcelMeta.county };
        } else if (!diag.failed && !diag.skipped && !diag.incomplete) {
          // The county ANSWERED and the plat is too thin (or truncated): a
          // settled negative. Stamp an explicit null so the profile reports
          // "withheld" and the call estimator doesn't repeat the same query
          // (Codex r3 P1). An outage, the kill switch, or a widening the
          // deadline cut off leaves no stamp — those ARE worth a retry.
          result.propertyRecord._subdivisionMedian = null;
        }
      }
    }
  }

  // ── STEP 1b: house-number audit ──
  // Only when no provider produced county evidence: checks the typed house
  // number against the county roll's situs addresses for the same street, so
  // the data-quality panel can say "house number not on the county roll —
  // nearest existing: N" (typo / misheard call transcription) instead of the
  // unexplained all-zeros panel. Fail-open: a null audit is "no signal". On a
  // record-bearing lookup it rides the cached property_record like _floodZone;
  // record-less lookups are never cached, so they re-audit live each time.
  // County evidence normally means the roll vouched for the address — but if
  // Google snapped a mistyped house number to a nearby premise, the parcel/
  // county record describes the SNAPPED address, not the typed one. When the
  // record's own house number disagrees with the typed one, run the audit
  // anyway so the panel flags the customer's number instead of silently
  // pricing the neighbor's parcel.
  const snappedRecord = typedNumberDisagreesWithRecord(address, result.propertyRecord);
  // …and a record with no parseable situs number cannot vouch for the
  // typed one either — audit it (codex #4667 r25 P1).
  if (!countyRecordVouchesTypedNumber(address, result.propertyRecord) || snappedRecord) {
    // Canonical address for the street (typo-fixed names make the roll
    // findable); typedAddress so the audit checks the CUSTOMER'S house number
    // even when Google snapped a nonexistent number to the nearest premise.
    const audit = await auditAddressHouseNumber(canonicalLookupAddress(address, geo), geo, { typedAddress: address })
      .catch(() => null);
    // A typed-vs-record number disagreement is a finding in ITSELF — even
    // when the typed number also exists on the roll (audit exact match), the
    // record below still describes the SNAPPED premise, so the mismatch must
    // reach the panel rather than be swallowed by the audit's verdict. A
    // failed audit still carries the marker.
    const marker = audit
      || (snappedRecord
        ? { county: null, houseNumber: snappedRecord.typed, streetLabel: null, streetExists: null, hasExactMatch: false, parcelCount: 0, nearestNumbers: [] }
        : null);
    if (marker) {
      if (snappedRecord) marker.snappedRecord = snappedRecord;
      marker.auditedAt = new Date().toISOString();
      result.addressAudit = marker;
      if (result.propertyRecord) result.propertyRecord._addressAudit = marker;
    }
  }

  // Tech-verified corrections beat every remote source — applied before the
  // satellite/vision steps so prompts see the corrected facts, and the
  // stories fallback skips entirely when a tech verified the story count.
  if (verifiedOverrides && result.propertyRecord) applyVerifiedOverrides(result.propertyRecord, verifiedOverrides);
  const pixelTurfPrefetch = startManateePixelTurfPrefetch(result.propertyRecord); const firstQuoteLawn = startFirstQuoteLawn(result.propertyRecord, getStoredLawnHeight); const livePermitRun = launchFreshLivePermitLookup(result.propertyRecord, address, options, buildLivePermitCtx({ t0, timing, geo }));
  // ── STEP 2: Satellite Images ──
  let lat, lng;
  if (geo) try {
    lat = geo.lat;
    lng = geo.lng;
    // The geocoder's own city and ZIP ride on the cached record: an AI-only record carries neither, and a cache hit
    // must reach the same held-place verdict as this lookup (owner ruling 2026-11-23).
    if (result.propertyRecord && (geo.city || geo.zip || geo.formattedAddress)) result.propertyRecord._geoLocality = { city: geo.city || null, zip: geo.zip || null, formattedAddress: geo.formattedAddress || null };

    // Validate within SWFL service area
    if (!isInServiceAreaBox(lat, lng, { county: geo.county, zip: geo.zip })) {
      result.errors.push({ source: 'geo', message: 'Outside SWFL service area' });
    }

    // Generate satellite image URLs (not fetched — frontend displays them,
    // but we also fetch as base64 for Claude analysis)

    // Fetch satellite images as base64 for Claude
    const mapsKey = process.env.GOOGLE_MAPS_API_KEY || process.env.GOOGLE_API_KEY;
    if (!mapsKey) {
      result.errors.push({ source: 'satellite', message: 'No GOOGLE_MAPS_API_KEY or GOOGLE_API_KEY configured' });
    } else {
      const urls = buildSatelliteUrlSet(lat, lng, { county: geo.county });

      // Vision-only parcel overlay: the base64 images the models analyze get
      // the parcel boundary drawn on them; the client-facing URLs above stay
      // clean so the estimator shows the property 1:1. Oversized paths drop
      // the overlay rather than break the image fetch.
      const overlayParam = parcelOverlayEnabled()
        ? buildParcelOverlayParam(result.propertyRecord?._parcel?.polygon)
        : null;
      const withOverlay = (url) => {
        if (!overlayParam) return url;
        const overlaid = `${url}&${overlayParam}`;
        return overlaid.length <= STATIC_MAP_MAX_URL_LENGTH ? overlaid : url;
      };
      const overlayApplied = Boolean(overlayParam)
        && `${urls.microCloseUrl}&${overlayParam}`.length <= STATIC_MAP_MAX_URL_LENGTH;

      const [microCloseB64, ultraCloseB64, superCloseB64, closeB64, wideB64] = await Promise.all([
        fetchImageAsBase64(withOverlay(urls.microCloseUrl), timing.imageTimeoutMs).catch(() => null),
        fetchImageAsBase64(withOverlay(urls.ultraCloseUrl), timing.imageTimeoutMs).catch(() => null),
        fetchImageAsBase64(withOverlay(urls.superCloseUrl), timing.imageTimeoutMs).catch(() => null),
        fetchImageAsBase64(withOverlay(urls.closeUrl), timing.imageTimeoutMs).catch(() => null),
        fetchImageAsBase64(withOverlay(urls.wideUrl), timing.imageTimeoutMs).catch(() => null),
      ]);
      console.log(`[property-lookup] Satellite images: micro=${!!microCloseB64}, ultra=${!!ultraCloseB64}, super=${!!superCloseB64}, close=${!!closeB64}, wide=${!!wideB64}, parcelOverlay=${overlayApplied}`);

      result.satellite = {
        ...urls,
        // The box AND no excluded place: DeSoto, Punta Gorda and any place held until a second technician is
        // hired (services/excluded-localities.js) sit inside served counties, so the coordinate alone cannot say no.
        inServiceArea: serviceAreaVerdict(isInServiceAreaBox(lat, lng, { county: geo.county, zip: geo.zip }), {
          city: geo.city,
          zip: geo.zip,
          // the same evidence a cache hit reads (record + stored geocode): a county record naming a held town counts here too
          places: [{ city: result.propertyRecord?.city, zip: result.propertyRecord?.zipCode }],
          text: [geo.formattedAddress, result.propertyRecord?.formattedAddress, address],
        }),
        _microCloseB64: microCloseB64,
        _ultraCloseB64: ultraCloseB64,
        _superCloseB64: superCloseB64,
        _closeB64: closeB64,
        _wideB64: wideB64,
        _parcelOverlayApplied: overlayApplied
      };
    }
  } catch (err) {
    result.errors.push({ source: 'satellite', message: err.message });
  }

  // ── STEP 3: Gemini vision, with Sol only on a failed/invalid read ──
  // options.fullVisionBudget: a background caller with nobody waiting (the
  // call-time cache warm and the 3:55 AM backfill) gives each provider its
  // full cap, as accuracy mode does, instead of half of what is left of the
  // response budget. On that leftover, a normal ~13 s read timed out on both
  // providers for about half of the nightly backfill (2026-11-01..04). Only
  // this step changes; the stories and median steps keep the budget.
  const fullVisionBudget = options.prioritizeAccuracy || options.fullVisionBudget === true;
  const visionBudgetMs = Math.max(0, remainingLookupMs(t0, timing) - timing.responseMarginMs);
  if (result.satellite?._closeB64 && result.satellite?._wideB64
      && (fullVisionBudget || visionBudgetMs >= timing.visionMinRemainingMs)) {
    // Keep the lookup's response deadline and the existing per-provider cap.
    // Reserve half the available time for Sol so a stalled Gemini request
    // cannot spend the whole budget before its fallback starts.
    const chainBudgetMs = fullVisionBudget
      ? timing.visionProviderTimeoutMs * 2
      : Math.min(visionBudgetMs, timing.visionProviderTimeoutMs * 2);
    const readViews = (views) => dispatchPropertyViews({
      address, record: result.propertyRecord, views, timeoutMs: chainBudgetMs, maxAttemptMs: timing.visionProviderTimeoutMs,
    });
    const outcome = await readViews(result.satellite);
    const configured = {
      gemini: !!(process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY),
      openai: !!process.env.OPENAI_API_KEY,
    };
    for (const failure of outcome.failures || []) {
      if (failure.reason === 'timeout_budget_exhausted') continue;
      result.meta.providerStatus.satelliteVision[failure.provider] = {
        configured: configured[failure.provider], available: false,
      };
      result.errors.push({
        source: failure.provider,
        message: `Satellite vision analysis failed: ${failure.reason}`,
      });
    }

    if (outcome.ok) {
      result.meta.providerStatus.satelliteVision[outcome.provider] = {
        configured: configured[outcome.provider], available: true,
      };
      result.aiAnalysis = mergeAiAnalyses([{ provider: outcome.provider, analysis: outcome.json }]);
      // Reclassify a weak record from the satellite attachment read BEFORE the
      // turf cap: applyParcelTurfBound skips townhome/condo, so doing this first
      // keeps an attached unit's turf from being clamped to its small parcel and
      // underpriced (the cached aiAnalysis is then saved already-correct).
      applySatelliteAttachmentType(result.propertyRecord, result.aiAnalysis);
      applyParcelTurfBound(result.aiAnalysis, result.propertyRecord);
      await addCountyPhotoLawn({
        record: result.propertyRecord, aiAnalysis: result.aiAnalysis, lat, lng, hasTime: fullVisionBudget,
        readViews: async (views) => (await readViews(views)).json,
        savedReading: () => getStoredCountyPhotoLawn(address, result.propertyRecord?._parcel),
      });
      logger.info('[property-lookup] Satellite AI analysis complete', {
        sources: result.aiAnalysis._sources,
        confidence: result.aiAnalysis.confidenceScore,
      });
    } else {
      result.errors.push({ source: 'ai', message: 'All AI vision models failed — check API keys' });
    }
  } else if (result.satellite?._closeB64 && result.satellite?._wideB64) {
    logger.info('[property-lookup] skipped satellite vision to keep lookup responsive', {
      elapsedMs: Date.now() - t0,
      remainingMs: remainingLookupMs(t0, timing),
      minRemainingMs: timing.visionMinRemainingMs,
    });
    result.errors.push({
      source: 'ai',
      message: 'Skipped satellite vision to keep property lookup responsive',
    });
  } else if (!result.satellite?._closeB64) {
    result.errors.push({ source: 'ai', message: 'Satellite images not available — cannot run AI analysis' });
  }

  // ── STEP 3.5: Stories fallback — Claude w/ web_search when the full
  // property search did not find stories. Pass the public facts we DO have as hints so Claude can match
  // by subdivision + sqft against builder floorplan catalogs (the pattern
  // that catches new-construction homes the public listings haven't indexed
  // yet). Stamp `_storiesSource` on the normalized property record so
  // buildEnrichedProfile can surface provenance to the client without a
  // signature change.
  if (result.propertyRecord) {
    if (result.propertyRecord.stories) {
      result.propertyRecord._storiesSource = 'ai';
    } else {
      const hints = {
        subdivision: result.propertyRecord._raw?.subdivision || null,
        squareFootage: result.propertyRecord.squareFootage || null,
        bedrooms: result.propertyRecord.bedrooms || null,
        bathrooms: result.propertyRecord.bathrooms || null,
        yearBuilt: result.propertyRecord.yearBuilt || null,
        propertyType: result.propertyRecord.propertyType || null,
      };
      const storyBudgetMs = Math.max(0, remainingLookupMs(t0, timing) - timing.responseMarginMs);
      let aiStories = null;
      if (options.prioritizeAccuracy || storyBudgetMs >= timing.storiesMinRemainingMs) {
        aiStories = await lookupStoriesEvidenceFromAI(canonicalLookupAddress(address, geo), hints, {
          timeoutMs: options.prioritizeAccuracy ? timing.storiesTimeoutMs : Math.min(storyBudgetMs, timing.storiesTimeoutMs),
        }).catch((err) => {
          result.errors.push({ source: 'ai-stories', message: err?.message || String(err) });
          return null;
        });
      } else {
        logger.info('[property-lookup] skipped stories fallback to keep lookup responsive', {
          elapsedMs: Date.now() - t0,
          remainingMs: remainingLookupMs(t0, timing),
          minRemainingMs: timing.storiesMinRemainingMs,
        });
        result.errors.push({
          source: 'ai-stories',
          message: 'Skipped stories fallback to keep property lookup responsive',
        });
      }
      if (aiStories?.value) {
        result.propertyRecord.stories = aiStories.value;
        result.propertyRecord._storiesSource = 'ai';
        // Full provenance (confidence/source/basis) — the estimator uses it
        // to flag a low-confidence inference instead of pricing it as a
        // looked-up fact.
        result.propertyRecord._storiesEvidence = aiStories;
      } else {
        result.propertyRecord._storiesSource = 'default';
      }
    }
    result.rentcast = result.propertyRecord;
  }

  // ── STEP 4: Enrich — merge all data sources ──
  // A verified story count is a field correction, not an AI answer — restamp
  // provenance after the stories fallback so the client nudge stays quiet.
  if (verifiedOverrides?.stories && result.propertyRecord) {
    result.propertyRecord._storiesSource = 'verified';
  }
  // Accuracy-mode lookups have no deadline (like every other leg there); the
  // rest keep the response margin, so this leg never spends it.
  const businessIdentity = await prepareBusinessIdentity({
    record: result.propertyRecord, aiAnalysis: result.aiAnalysis, address, lat, lng, options,
    budgetMs: options.prioritizeAccuracy
      ? null : Math.max(0, remainingLookupMs(t0, timing) - timing.responseMarginMs),
  });
  await finishFreshLivePermitLookup(result.propertyRecord, livePermitRun, { address }); result.enriched = buildEnrichedProfile(result.propertyRecord, result.aiAnalysis, lat, lng, result.avm, result.addressAudit, address, profileBuildOptions(options, businessIdentity));
  // Commercial suite sizing (owner ruling 2026-09-25,
  // server/services/commercial-suite-size/): buildEnrichedProfile stays
  // synchronous (it is called directly, unawaited, by dozens of existing
  // unit tests) and only STASHES the candidate; this awaits the actual
  // DBPR/web-search resolution and folds the result back in.
  // deadlineAt: the SAME lookup budget every other leg in this function
  // already respects (remainingLookupMs) — a cold DBPR fetch (15s) + web
  // search (20s) must not add ~35s on top of an already-budgeted lookup
  // (primary review of PR #4840 r5 P2). Each leg caps its own timeout to
  // whatever is left and skips outright under ~2s left; unaffected callers
  // (buildEnrichedProfile's own direct test callers, buildResultFromCachedLookup's
  // requireWarmCache path below) never pass this and stay unbounded.
  // Accuracy mode (the admin lookup route's own wrapper always sets
  // prioritizeAccuracy: true) is the one exception — EVERY other budgeted
  // stage in this function bypasses the total-budget check under it (see
  // the visionBudgetMs / storyBudgetMs / medianBudgetMs checks above, all
  // `options.prioritizeAccuracy || …`), so the license lookup must too: a
  // slow earlier provider that already ate most of the 60s budget must
  // never be the reason DBPR gets skipped or shortened on an admin lookup
  // that explicitly asked for full accuracy (primary review of PR #4840 r7
  // P2). No deadlineAt = unbounded, same as every other accuracy-mode leg.
  await applyCommercialSuiteSize(result.enriched, {
    deadlineAt: options.prioritizeAccuracy ? undefined : (Date.now() + remainingLookupMs(t0, timing)),
  });
  // Persist the resolved suite size on the CACHED property_record —
  // saveLookup below serializes propertyRecord, never the enriched profile
  // (buildResultFromCachedLookup recomputes it fresh on every read) — so a
  // cache hit of this same address can reuse the answer with ZERO network
  // calls instead of re-running DBPR/web-search (or blocking on a cold DBPR
  // download) on every hit. Harmless when persist:false: the mutation lives
  // only on this in-memory result, and saveLookup below never runs.
  // Only SOURCED sizes are pinned to the cache row. A type default is a
  // guess (cold DBPR cache, web-search timeout) — pinning it would stop
  // every later cache hit from upgrading to a license/listing size until
  // the row expires.
  if (PERSISTED_SUITE_SIZE_SOURCES.has(result.enriched?.suiteSize?.source) && result.propertyRecord) {
    // Tagged with the unit it sized: a cached row can be served for another
    // unit of the same record (aggregate rows), and one bay's size must
    // never be reused for its neighbor.
    result.propertyRecord._commercialSuiteSize = { ...result.enriched.suiteSize, unitKey: suiteUnitKeyForProfile(address, result.enriched) };
  }

  // Clean up internal fields before sending to client
  if (result.satellite) {
    delete result.satellite._microCloseB64;
    delete result.satellite._ultraCloseB64;
    delete result.satellite._superCloseB64;
    delete result.satellite._closeB64;
    delete result.satellite._wideB64;
  }

  await carryLawnHeight(result, getStoredLawnHeight, firstQuoteLawn); await applyLiveManateePixelTurf(result, { prefetch: pixelTurfPrefetch }); result.meta.lookupMs = Date.now() - t0;

  // ── STEP 5: Persist ── (fail-open; never caches a failed lookup)
  let saved = false; if (persist) saved = Boolean(await saveLookup(address, result, attemptId)); result.meta.attemptId = attemptId; attachDeferredManateePixelTurf(address, result, pixelTurfPrefetch, { saved, attemptId, attachPixelTurf: attachPixelTurfToCachedLookup, attachDiag: attachPixelTurfDiagToCachedLookup });

  // Finalize the attempt stamp with WHY this lookup resolved or didn't —
  // "no parcel" used to bucket incomplete addresses, geocode failures, new
  // construction, and provider timeouts together, and record-less attempts
  // left no row at all. Purely observational: never alters the result.
  if (persist) {
    const record = result.propertyRecord;
    let status = 'no_record';
    let reason = null;
    // Vacant/unassessed detection runs BEFORE the parcel-ID branch: such a
    // record usually still carries a parcel ID, so the resolved branch
    // would swallow it (codex pre-push P1). The label is deliberately
    // NEUTRAL — the detector's own contract cannot distinguish an ordinary
    // empty lot from assessment lag on new construction, so a
    // construction-specific label would corrupt the segment (codex r3 P2).
    let vacantSuspected = false;
    if (record) {
      try {
        const { detectUnassessedVacantParcel } = require('../services/property-lookup/ai-property-lookup');
        vacantSuspected = !!detectUnassessedVacantParcel(record);
      } catch { /* detector unavailable — fall through to parcel branches */ }
    }
    // PREREQUISITE failures classify before record success (codex r3 P2):
    // a numberless address that a provider snapped to SOME record, or a
    // geocode-less lookup whose record can't be cached (no satellite),
    // must not read as 'resolved' — the failure is what the segment needs.
    if (!hasPrimaryStreetNumber(address)) {
      status = 'incomplete_address';
      reason = 'no primary street number';
    } else if (!geo) {
      status = 'geocode_failed';
      reason = result.errors.find((e) => e.source === 'satellite')?.message || null;
    } else if (record && vacantSuspected) {
      status = 'vacant_or_unassessed';
    } else if (record && (record._parcel?.parcelId || record._parcel?.paoParcelId
      // Address-search county records carry their confirmed parcel id on
      // _raw (no GIS parcel object → no _parcel meta) — a normal fallback
      // path that must not read as no_parcel (codex r7 P2).
      || record._raw?.parcelId || hasCountyEvidence(record))) {
      status = 'resolved';
    } else if (record && record._contextOnly !== true) {
      status = 'no_parcel';
    } else if ((lookupDiag.providerTimeouts || []).length
      || result.errors.some((e) => /timeout|timed out|abort/i.test(String(e.message)))
      // Whole-budget exhaustion stays as the coarse fallback signal; the
      // trio's per-leg diag above is the precise one (codex r3 P2).
      || (!options.prioritizeAccuracy && Number(timing?.totalBudgetMs) > 0 && result.meta.lookupMs >= Number(timing.totalBudgetMs))) {
      status = 'provider_timeout';
      reason = (lookupDiag.providerTimeouts || []).join(',')
        || result.errors.map((e) => e.source).join(',')
        || 'lookup budget exhausted';
    } else {
      reason = result.errors.map((e) => e.source).join(',') || null;
    }
    await stampLookupAttempt(address, status, reason, attemptId);
  }

  return result;
}

// Rebuilds a full lookup response from a cached row: satellite URLs are
// regenerated from the stored lat/lng with the CURRENT maps key (keyed URLs
// are never stored), enriched is recomputed live (modifier logic evolves —
// enriched_snapshot is lead-history only), and verified overrides re-apply
// on every hit because they never expire.
async function buildResultFromCachedLookup(address, row, verifiedOverrides, t0, options = {}) {
  const record = applyVerifiedOverrides(row.property_record, verifiedOverrides);
  const aiAnalysis = row.ai_analysis ? repairDecimalAiConfidence(row.ai_analysis) : null;
  const lat = row.lat == null ? null : Number(row.lat);
  const lng = row.lng == null ? null : Number(row.lng);
  if (verifiedOverrides?.stories && record) record._storiesSource = 'verified';

  const businessIdentity = await prepareBusinessIdentity({
    record, aiAnalysis, address, lat, lng, options,
  });
  const enriched = buildEnrichedProfile(record, aiAnalysis, lat, lng, null, null, address, profileBuildOptions(options, businessIdentity));
  // If the cached property_record already carries a resolved suite size
  // (persisted by a prior fresh lookup — see performPropertyLookupCore),
  // buildEnrichedProfile just reused it synchronously above and
  // applyCommercialSuiteSize below is a no-op (no candidate to resolve, no
  // network at all). For an older, pre-existing cached row with NO stamp:
  // skipWebSearch (a multi-second Claude call must never run on a cache
  // hit) and requireWarmCache (DBPR only when its 24h in-process cache is
  // already warm — a cold/expired district skips DBPR for this response
  // and kicks a background warm-up instead of awaiting a download) both
  // keep this path fast; a fully cold cache falls through to the type
  // default. options.cacheOnly (the public-quote latency-bound path)
  // tightens this further: reuse a persisted stamp only, never spend so
  // much as a synchronous DBPR match — see applyCommercialSuiteSize.
  // The FRESH lookup path (performPropertyLookupCore) runs the full leg
  // with none of these restrictions.
  const listingRefresh = listingStampNeedsRefresh(record, suiteUnitKeyForProfile(address, enriched));
  await applyCommercialSuiteSize(enriched, {
    skipWebSearch: true,
    requireWarmCache: true,
    cacheOnly: options.cacheOnly === true,
    // The row carries a listing size whose stamp aged out (90 days, or 30
    // when license-backed): re-read the listing on this hit instead of
    // dropping the published size to a license estimate or a type default.
    listingRefresh,
  });
  // The refresh ran and found no listing size this time (the listing was
  // removed, or no longer shows a usable figure): mark the old stamp so the
  // next hits do not repeat the search, and try again in 30 days.
  if (listingRefresh && enriched?.suiteSize?.source !== 'listing_verified_text'
    && options.persist !== false && options.cacheOnly !== true) {
    const checked = { ...record._commercialSuiteSize, refreshCheckedAt: new Date().toISOString() };
    record._commercialSuiteSize = checked;
    await attachCommercialSuiteSizeToCachedLookup(address, checked);
  }
  // A license size resolved on THIS hit (older row with no stamp, or an
  // aged-out stamp, and a warm DBPR cache) is backfilled onto the cached
  // row like the fresh path persists it — otherwise every process restart
  // falls back to the type default until DBPR warms again. A reused stamp
  // carries the same resolvedAt as the record's, so it is not rewritten.
  const hitSuite = enriched?.suiteSize;
  if (options.persist !== false && options.cacheOnly !== true && record
    && PERSISTED_SUITE_SIZE_SOURCES.has(hitSuite?.source)
    && hitSuite.resolvedAt && hitSuite.resolvedAt !== record._commercialSuiteSize?.resolvedAt) {
    const stamp = { ...hitSuite, unitKey: suiteUnitKeyForProfile(address, enriched) };
    record._commercialSuiteSize = stamp;
    await attachCommercialSuiteSizeToCachedLookup(address, stamp);
  }

  const result = {
    address: String(address).trim(),
    propertyRecord: record,
    rentcast: record,
    avm: null,
    // A cache hit judges the rectangle overlap on the same county/ZIP evidence
    // the fresh path passes (geo.county / geo.zip), so cache state never
    // changes the in-area verdict.
    satellite: buildSatelliteUrlSet(lat, lng, {
      county: record?._parcel?.county || record?.county || null,
      city: record?.city || null,
      places: [record?._geoLocality].filter(Boolean),
      // The cached record's own address text names a held place the same way a fresh geocode does.
      text: [record?.formattedAddress, record?._geoLocality?.formattedAddress, row?.normalized_address, address],
      // AI-only records carry zipCode '' — fall back to the formatted
      // address, the cache row's normalized address, then the typed one.
      zip: record?.zipCode
        || record?._geoLocality?.zip
        || zipFromAddressText(record?.formattedAddress)
        || zipFromAddressText(row?.normalized_address)
        || zipFromAddressText(address)
        || null,
    }),
    aiAnalysis,
    enriched,
    errors: [],
    meta: {
      timestamp: new Date().toISOString(),
      lookupMs: Date.now() - t0,
      cache: 'hit',
      cachedAt: row.data_saved_at || row.updated_at || null, attemptId: row.payload_attempt_id,
    },
  };
  applyLawnHeightPrice(result);
  const pixelReapplied = reapplyStoredManateePixelTurf(result);
  maybeScheduleCacheHitPixelTurfRetry(address, result, { reapplied: pixelReapplied, persist: options.persist, cacheOnly: options.cacheOnly, attemptId: row.payload_attempt_id, dataSavedAt: row.data_saved_at, attachPixelTurf: attachPixelTurfToCachedLookup, attachDiag: attachPixelTurfDiagToCachedLookup });
  return result;
}

// Client-facing satellite URL set (no vision base64s — cache hits skip the
// vision pipeline entirely; the stored aiAnalysis already covers it).
// The public lookup's area verdict: false outside the box or at an excluded place; null (unknown) when the only locality
// evidence is a ZIP Punta Gorda shares with a served town (33980 / 33982 / 33983) with no city anywhere; true otherwise.
// Staff readers treat only `false` as a stop and the call lookup uses only `true`.
function serviceAreaVerdict(inBox, evidence) {
  if (!inBox || namesExcludedPlace(evidence)) return false;
  return namesSharedZipWithoutCity(evidence) ? null : true;
}

function buildSatelliteUrlSet(lat, lng, areaEvidence = {}) {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  const mapsKey = process.env.GOOGLE_MAPS_API_KEY || process.env.GOOGLE_API_KEY;
  if (!mapsKey) return null;
  const urlAtZoom = (zoom) => `${GOOGLE_STATIC_MAP}?center=${lat},${lng}&zoom=${zoom}&size=640x640&maptype=satellite&format=png&key=${mapsKey}`;
  return {
    lat,
    lng,
    microCloseUrl: urlAtZoom(22),
    ultraCloseUrl: urlAtZoom(21),
    superCloseUrl: urlAtZoom(20),
    closeUrl: urlAtZoom(19),
    wideUrl: urlAtZoom(18),
    countyPhotos: countyPhotos(lat, lng, areaEvidence.county),
    inServiceArea: serviceAreaVerdict(isInServiceAreaBox(lat, lng, areaEvidence), areaEvidence),
  };
}

// The county roll's own answer for the address status line (PR 4), read off
// the lookup's evidence and never inferred from an absence:
// The audit of the TYPED number comes first: the lookup deliberately keeps
// both a record and a negative audit when the record is for another house
// number (typed 1010, record for 1012).
//   not_found  the audit RAN for a county (it answered whether the street
//              exists) and has no exact match for the typed number
//   found      the audit matched the typed number exactly, or (with no
//              completed audit) a county-backed record came back
//   unknown    anything else: no audit and no record, an audit that could
//              not run (outage, out of area), or only a snapped-record marker
function countyRollAnswer(result) {
  const record = result?.propertyRecord;
  const audit = result?.addressAudit || record?._addressAudit || null;
  if (audit?.hasExactMatch === true) return 'found';
  if (audit && audit.county && typeof audit.streetExists === 'boolean' && audit.hasExactMatch === false) return 'not_found';
  if (record && (record._parcel?.parcelId || record._parcel?.paoParcelId || record._raw?.parcelId || hasCountyEvidence(record))) {
    // A snapped-record marker with no completed audit: the record is for
    // another number and the roll did not answer for the typed one.
    return audit?.snappedRecord ? 'unknown' : 'found';
  }
  return 'unknown';
}

// The parent parcel (address-match PR 6) for the panel: the county parcel
// the map point sits in when the roll has no record for the typed address
// (a campus whose buildings share one county address), with its building
// list when the county publishes one. Context only — the pricing call never
// reads it. Null when the record carries no parent parcel or the roll
// vouched for the address itself.
function campusParcelMeta(record) {
  const parent = record?._parentParcel;
  if (!parent?.parcelId || hasCountyEvidence(record)) return null;
  return {
    parcelId: parent.parcelId,
    county: parent.county || null,
    situsAddress: parent.situsAddress || null,
    landUseDescription: parent.landUseDescription || null,
    buildings: parent.buildings || null,
  };
}

// ─────────────────────────────────────────────
// MAIN ROUTE — admin/tech-gated thin wrapper over performPropertyLookup
// ─────────────────────────────────────────────
router.post('/property-lookup', async (req, res) => {
  const { address, refresh, wholeProperty } = req.body;
  if (!address || address.trim().length < 5) {
    return res.status(400).json({ error: 'Address required' });
  }
  try {
    // The estimator needs the evidence to price the property. A slow record
    // search must not skip vision/stories; each provider still has a timeout.
    // commercialSuiteSizing: true — this IS the admin estimate tool's own
    // lookup route (opt-in per the primary review of PR #4840); the public
    // routes (public-property-lookup.js, public-quote.js) never pass it.
    // wholeProperty: the operator's association (HOA / common-area) job at an
    // office "Suite" address — size the whole property, never the suite.
    // occupancy ('suite' | 'building' | 'none'): staff's answer to "just your space
    // or the whole building?" (GATE_LOOKUP_BUSINESS_IDENTITY); absent unless sent.
    // Address status line (PR 4, GATE_LOOKUP_ADDRESS_STATUS): asked beside the
    // lookup, never ahead of it; resolves null while the gate is off and
    // never rejects.
    const addressStatusPromise = startAddressStatusBeforeLookup(req, address);
    // Scope decision: lookup-callers.js (admin_estimate_tool opts in; a
    // whole-property association job turns the suite leg off for this call).
    const { lookupOptionsFor } = require('../services/property-lookup/lookup-callers');
    const callerOptions = lookupOptionsFor('admin_estimate_tool', {
      refresh: refresh === true,
      prioritizeAccuracy: true,
      ...occupancyOption(req.body?.occupancy),
      ...(typeof req._onBeforeLiveLookup === 'function' ? { onBeforeLiveLookup: req._onBeforeLiveLookup } : {}),
    });
    if (wholeProperty === true) callerOptions.commercialSuiteSizing = false;
    const result = await performPropertyLookup(address, callerOptions);
    await attachSavedPropertyFacts(req, result);
    result.meta.providerStatus ||= buildProviderStatus();
    const addressStatus = await finishAddressStatusAfterLookup(addressStatusPromise, address);
    if (addressStatus) {
      // The county roll's own answer rides beside it, never folded into it:
      // an address Google confirms can still be missing from the roll.
      result.meta.addressStatus = { ...addressStatus, countyRoll: countyRollAnswer(result) };
    }
    const campusParcel = campusParcelMeta(result.propertyRecord);
    if (campusParcel) result.meta.campusParcel = campusParcel;
    // GATE_CAGE_START_MEDIUM: meta.poolCageStartSize, the size the estimate
    // tool's first fill starts a county-measured cage of 601-2,000 sq ft at.
    // Beside the profile, never in it. Absent while the gate is off.
    require('../services/property-lookup/office-cage-start').stampEstimateToolCageStart(result);
    // A whole-property (association) lookup skips the business check. The
    // tool is told so it can ask for a fresh lookup if the business type
    // later stops being an association. Absent while the gate is off.
    // On the profile too (our own boolean, saved with the estimate), so a
    // reopened estimate still knows.
    if (businessIdentityBypassed(wholeProperty)) {
      result.meta.businessIdentityBypassed = true;
      if (result.enriched) result.enriched.businessIdentityBypassed = true;
    }
    res.json(result);
  } catch (err) {
    return answerPropertyLookupError(res, err);
  }
});

// ─────────────────────────────────────────────
// FIELD-VERIFIED OVERRIDES — a tech standing on the property beats every
// remote source. Whitelisted fields only; overrides never expire and
// re-apply to cached AND fresh lookups of the same address.
// (Router-level adminAuthenticate + requireTechOrAdmin already cover this.)
// ─────────────────────────────────────────────
// GET /api/.../property-lookup/provider-accuracy — per-provider accuracy
// vs tech-verified facts. Read-only analytics: every verified override is
// scored against each provider's ORIGINAL claim preserved in the cached
// record's _fieldEvidence (the input for any future evidence-weight retune,
// which stays a separate deliberate decision).
router.get('/property-lookup/provider-accuracy', async (req, res, next) => {
  try {
    const { providerAccuracy } = require('../services/property-lookup/provider-accuracy');
    const report = await providerAccuracy();
    res.json({ success: true, ...report });
  } catch (err) {
    next(err);
  }
});

router.post('/property-lookup/verify', async (req, res) => {
  const { address, fields } = req.body || {};
  if (!address || String(address).trim().length < 5) {
    return res.status(400).json({ error: 'Address required' });
  }
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) {
    return res.status(400).json({ error: 'fields object required' });
  }
  try {
    const verifiedBy = req.technician?.name || req.technician?.email || `tech:${req.technicianId}`;
    const saved = await saveVerifiedOverride(address, fields, String(verifiedBy));
    if (!saved) {
      return res.status(400).json({ error: 'No verifiable fields in payload' });
    }
    res.json({ success: true, verifiedFields: Object.keys(saved) });
  } catch (err) {
    logger.error(`[property-lookup] verify failed: ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

// Engine-faithful treatable-turf fallback preview for the estimator's
// stale-imagery path (codex P1 r2 + pre-push P1 r3 #3098). When the
// conflict guard discarded the vision areas and Confirmed Sq Ft is blank,
// the client must display the number /calculate-estimate would actually
// price — and keep displaying it as the rep edits the form. The body is the
// SAME client-built profile shape doGenerate sends (bed-area defaulted to
// 0, pool/densities folded in), run through the SAME
// translateV2CallToV1Input boundary /calculate-estimate uses — a
// hand-built engine input here previewed 6,196 where the real request
// priced 7,944 (bed-0 + plausible-max cap path). Pure computation; no DB.
// (Router-level adminAuthenticate + requireTechOrAdmin already cover this.)
router.post('/turf-preview', (req, res) => {
  const profile = req.body?.profile;
  if (!profile || typeof profile !== 'object' || Array.isArray(profile)) {
    return res.status(400).json({ error: 'profile required' });
  }
  try {
    const v1Input = translateV2CallToV1Input(profile, [], {});
    const enginePreview = calculatePropertyProfile(v1Input);
    res.json({ turfSf: Math.max(0, Math.round(Number(enginePreview?.lawnSqFt) || 0)) });
  } catch (err) {
    logger.warn('[property-lookup] turf-preview failed', { error: err.message });
    res.status(500).json({ error: 'preview failed' });
  }
});


// ─────────────────────────────────────────────
// PARCEL OVERLAY + IMAGE SCALE (vision grounding)
// ─────────────────────────────────────────────
// Google Static Maps rejects URLs beyond 16384 chars; leave headroom for the
// base URL + key.
const STATIC_MAP_MAX_URL_LENGTH = 16000;
const PARCEL_OVERLAY_MAX_POINTS = 100;

function parcelOverlayEnabled() {
  const flag = process.env.PROPERTY_LOOKUP_PARCEL_OVERLAY;
  return !(flag === '0' || flag === 'false' || flag === 'off');
}

// Static Maps `path` param drawing the parcel's outer boundary in red.
// Returns null when there is no usable polygon — callers fall back to clean
// images and the no-outline prompt wording together.
function buildParcelOverlayParam(polygon) {
  const ring = outerRing(polygon);
  if (!ring || ring.length < 4) return null;
  const simplified = simplifyRing(ring, PARCEL_OVERLAY_MAX_POINTS)
    .filter((point) => Array.isArray(point) && Number.isFinite(point[0]) && Number.isFinite(point[1]));
  if (simplified.length < 4) return null;

  const points = [...simplified];
  const [firstLng, firstLat] = points[0];
  const [lastLng, lastLat] = points[points.length - 1];
  if (firstLng !== lastLng || firstLat !== lastLat) points.push(points[0]);

  // Static Maps wants lat,lng; GIS rings are [lng, lat].
  const path = ['color:0xff0000ff', 'weight:3',
    ...points.map(([pLng, pLat]) => `${pLat.toFixed(6)},${pLng.toFixed(6)}`),
  ].join('|');
  return `path=${encodeURIComponent(path)}`;
}

// 640px-image ground width in feet at a zoom level: Google's Web Mercator
// scale is 156543.03392 m/px at zoom 0, halving per zoom, scaled by cos(lat).
function imageWidthFt(zoom, lat) {
  const metersPerPixel = (156543.03392 * Math.cos((lat * Math.PI) / 180)) / (2 ** zoom);
  return metersPerPixel * 640 * 3.28084;
}

// Scale + parcel-outline context shared by all three vision prompts. The
// scale lines turn absolute-sqft questions (estimatedTurfSf, bed area) from
// unconstrained guesses into bounded measurement; the outline block only
// appears when the overlay actually made it onto the images.
function buildVisionContext(satellite, parcel) {
  if (!satellite || !Number.isFinite(satellite.lat)) return null;
  const slots = [
    ['MICRO CLOSE (zoom 22)', 22, satellite._microCloseB64],
    ['ULTRA CLOSE (zoom 21)', 21, satellite._ultraCloseB64],
    ['SUPER CLOSE (zoom 20)', 20, satellite._superCloseB64],
    ['CLOSE (zoom 19)', 19, satellite._closeB64],
    ['WIDE (zoom 18)', 18, satellite._wideB64],
  ];
  const scaleLines = slots
    .filter(([, , b64]) => Boolean(b64))
    .map(([label, zoom]) => `- ${label}: ~${Math.round(imageWidthFt(zoom, satellite.lat))} ft across`);
  if (!scaleLines.length) return null;
  return {
    scaleLines,
    hasParcelOutline: satellite._parcelOverlayApplied === true,
    parcelAreaSqft: parcel?.polygonAreaSqft || null,
  };
}

function visionContextPromptBlock(visionContext) {
  if (!visionContext) return '';
  const lines = [
    '',
    'IMAGE SCALE (each image is 640px square):',
    ...visionContext.scaleLines,
  ];
  if (visionContext.hasParcelOutline) {
    lines.push('');
    lines.push('PARCEL BOUNDARY: the subject parcel is outlined in RED on each image. Measure ONLY inside the red outline — neighboring yards, sidewalks, and streets outside it are NOT part of this property.');
    if (visionContext.parcelAreaSqft) {
      lines.push(`The outlined parcel is ~${visionContext.parcelAreaSqft} sq ft total, so estimatedTurfSf MUST be below that.`);
    }
  }
  return lines.join('\n');
}

// ─────────────────────────────────────────────
// GEOCODE
// ─────────────────────────────────────────────
// Shapes one Google geocoder result into the geo context consumed by the
// county-record gates and AI prompts. partialMatch flags low-trust results
// (typo'd / ambiguous input) so gates can ignore the geo signal while the
// satellite step still gets usable coordinates.
function parseGeocodeResult(result) {
  if (!result?.geometry?.location) return null;
  const components = Array.isArray(result.address_components) ? result.address_components : [];
  const findComponent = (type) => components.find((c) => Array.isArray(c.types) && c.types.includes(type)) || null;
  const county = findComponent('administrative_area_level_2');
  const state = findComponent('administrative_area_level_1');
  const city = findComponent('locality') || findComponent('sublocality') || findComponent('postal_town');
  const zip = findComponent('postal_code');
  return {
    lat: result.geometry.location.lat,
    lng: result.geometry.location.lng,
    formattedAddress: result.formatted_address || null,
    county: county ? county.long_name.replace(/\s+County$/i, '').trim() : null,
    state: state ? state.short_name : null,
    city: city ? city.long_name : null,
    zip: zip ? zip.long_name : null,
    partialMatch: result.partial_match === true,
    // ROOFTOP / RANGE_INTERPOLATED / GEOMETRIC_CENTER / APPROXIMATE — the GIS
    // parcel match only trusts rooftop-grade points.
    locationType: result.geometry.location_type || null,
  };
}

// A property lookup needs a premise. Google's result types for one: a
// street address, a premise/subpremise (building, unit), or a business at an
// address. A route (street center), locality, postal code or any area-only
// answer is a fallback — satellite reads on it describe the wrong place.
const GEOCODE_ADDRESS_TYPES = new Set(['street_address', 'premise', 'subpremise', 'establishment', 'point_of_interest']);

async function geocodeAddress(address, timeoutMs = DEFAULT_MAPS_TIMEOUT_MS) {
  const mapsKey = process.env.GOOGLE_MAPS_API_KEY || process.env.GOOGLE_API_KEY;
  if (!mapsKey) throw new Error('No GOOGLE_MAPS_API_KEY or GOOGLE_API_KEY configured');
  const url = `${GOOGLE_GEOCODE}?address=${encodeURIComponent(address)}&components=${encodeURIComponent(GOOGLE_GEOCODE_COMPONENTS)}&key=${mapsKey}`;
  const timeout = createFetchTimeout(timeoutMs);
  try {
    const resp = await fetch(url, { signal: timeout.signal });
    const data = await resp.json();
    if (data.status !== 'OK' || !data.results?.length) {
      throw new Error(`Geocode failed: ${data.status}`);
    }
    // Only an address-level answer is a location. The FL components filter
    // does not refuse an out-of-state address — it falls back to "Florida,
    // USA" (live 10-02, an Illinois address) — and an unresolvable number
    // falls back to a street, city or ZIP center. Any of those is a failed
    // geocode (the lookup's geocode_failed path), never a property point.
    const resultTypes = data.results[0].types || [];
    if (!resultTypes.some((t) => GEOCODE_ADDRESS_TYPES.has(t))) {
      throw new Error(`Geocode failed: NOT_AN_ADDRESS (${resultTypes.join(',') || 'no types'})`);
    }
    const geo = parseGeocodeResult(data.results[0]);
    if (!geo) throw new Error('Geocode failed: result missing geometry');
    return geo;
  } catch (err) {
    if (isTimeoutFailure(err, timeout)) throw timeoutError('Google geocode', timeoutMs);
    throw err;
  } finally {
    timeout.clear();
  }
}


// ─────────────────────────────────────────────
// IMAGE FETCH (base64 for Claude)
// ─────────────────────────────────────────────
async function fetchImageAsBase64(url, timeoutMs = DEFAULT_IMAGE_TIMEOUT_MS) {
  const timeout = createFetchTimeout(timeoutMs);
  try {
    const resp = await fetch(url, { signal: timeout.signal });
    if (!resp.ok) throw new Error(`Image fetch failed: ${resp.status}`);
    const buffer = await resp.arrayBuffer();
    return Buffer.from(buffer).toString('base64');
  } catch (err) {
    if (isTimeoutFailure(err, timeout)) throw timeoutError('Satellite image fetch', timeoutMs);
    throw err;
  } finally {
    timeout.clear();
  }
}


// ─────────────────────────────────────────────
// ENRICHED PROFILE — merges all data sources
// ─────────────────────────────────────────────
// SHADOW (estimator backlog: building-footprint turf subtraction):
// deterministic turf ceiling from county-assessed facts alone — lot minus
// the ground-floor building footprint (living area / stories) minus the
// assessed impervious improvements from the county extra-features roll
// (imperviousAreaSf; null = roll not parsed, treated as 0 and flagged via
// parts.imperviousKnown). Attached to the profile for comparison against
// the vision estimate and, downstream, the estimate_actuals measured-turf
// loop; NOT read by pricing — computeTurfArea consumes estimatedTurfSf /
// measuredTurfSf only. Promoting this from shadow to a pricing input is a
// deliberate later flip once the logged deltas have been judged.
// Ground-floor footprint from the county's own per-building rows, when EVERY
// row carries a gross/under-roof area (Manatee UnRoof, Sarasota Gross Area,
// Charlotte Total Area, Hillsborough grossArea — one gross-less row would
// silently understate the sum, so any miss falls back whole-record). Gross
// is summed across floors, so each building divides by its own story count.
// Living area misses the garage/lanai — the 2026-08-05 audit measured
// living/stories at 2,085 where the roll's under-roof said 2,771 and the
// GIS roofprint 3,099.
function countyBuildingFootprintSf(rc) {
  const rows = Array.isArray(rc?._buildings) ? rc._buildings : [];
  if (!rows.length) return null;
  // A tech-verified story correction updates record.stories but NOT the
  // preserved _buildings rows (lookup-cache applyVerifiedOverrides), so the
  // roll's per-row story counts are stale relative to what a human measured
  // — the gross basis stands down and living / verified-stories governs
  // (codex #3229 r3).
  if (String(rc?._fieldEvidence?.stories?.sourceType || '').toLowerCase() === 'verified') return null;
  let total = 0;
  for (const row of rows) {
    const gross = firstNonNegativeNumber(row?.underRoofSqft, row?.grossAreaSqft, row?.totalAreaSqft);
    if (!(gross > 0)) return null;
    // Each row must carry its OWN story count (codex #3229 P2): inheriting
    // the record-level count would divide a 1-story accessory by the
    // 2-story primary's floors and halve its footprint; defaulting to 1
    // would double a story-less primary's. Either miss fails the whole
    // record back to living/stories.
    const rowStories = Number(row?.stories);
    if (!(rowStories >= 1)) return null;
    total += gross / rowStories;
  }
  return Math.round(total);
}

function computeFootprintTurf(rc) {
  const lotSqFt = Number(rc?.lotSize);
  const homeSqFt = Number(rc?.squareFootage);
  if (!Number.isFinite(lotSqFt) || lotSqFt <= 0) return null;
  if (!Number.isFinite(homeSqFt) || homeSqFt <= 0) return null;
  const stories = Math.max(1, Number(rc?.stories) || 1);
  const livingFootprintSf = Math.round(homeSqFt / stories);
  // Prefer the roll's gross-under-roof footprint; the ground floor can never
  // be smaller than living/stories, so a short gross parse must not shrink
  // the footprint below the living-area floor.
  const grossFootprintSf = countyBuildingFootprintSf(rc);
  // Never combine an uncapped gross area with a capped lot (codex #3229 r3):
  // the county parsers cap lotSize at COUNTY_LOT_SQFT_MAX while _buildings
  // gross areas ride uncapped, so a campus footprint can exceed the "lot"
  // and emit a trusted ZERO ceiling that clamps real turf to nothing. An
  // at-cap lot or impossible geometry (footprint >= lot) rejects the gross
  // basis outright — living/stories governs as before.
  const grossUsable = Boolean(grossFootprintSf)
    && lotSqFt < COUNTY_LOT_SQFT_MAX
    && grossFootprintSf < lotSqFt;
  const footprintSf = Math.max(livingFootprintSf, grossUsable ? grossFootprintSf : 0);
  // The basis records which component actually DETERMINED footprintSf
  // (codex #3229 r2 P1): a short gross parse loses the max() to
  // living/stories, and labeling it gross would make the adapter treat the
  // footprint as independent of home-size edits it in fact tracks.
  const grossGoverns = grossUsable && grossFootprintSf >= livingFootprintSf;
  const imperviousRaw = Number(rc?.imperviousAreaSf);
  const imperviousKnown = rc?.imperviousAreaSf != null && Number.isFinite(imperviousRaw);
  const imperviousSf = imperviousKnown ? imperviousRaw : 0;
  // Screen cage: pervious on the roll (mesh doesn't seal the ground) but not
  // treatable turf either. Subtract only the slice not already counted by
  // its interior pool-family rows — and only when poolImperviousSf is
  // present (records shaped before that field must not have the full cage
  // subtracted; see the shaper note).
  const cageSf = Number(rc?.poolCageSqft);
  // Same null-vs-0 discipline as imperviousKnown: Number(null) is 0, so a
  // bare Number.isFinite check would read a pre-field record as "family 0"
  // and net the full cage.
  const poolFamilyKnown = rc?.poolImperviousSf != null && Number.isFinite(Number(rc.poolImperviousSf));
  const enclosureNetSf = imperviousKnown && cageSf > 0 && poolFamilyKnown
    ? Math.max(0, Math.round(cageSf - Number(rc.poolImperviousSf)))
    : 0;
  const turfSf = Math.max(0, Math.round(lotSqFt - footprintSf - imperviousSf - enclosureNetSf));
  return {
    turfSf,
    parts: {
      lotSqFt: Math.round(lotSqFt),
      footprintSf,
      footprintBasis: grossGoverns ? 'gross_under_roof' : 'living_area',
      // Recorded so the translate adapter's stale-ceiling guard can validate
      // an operator stories edit even when the footprint basis is gross
      // (gross/stories doesn't reconstruct from homeSqFt).
      stories,
      imperviousSf,
      imperviousKnown,
      enclosureNetSf,
    },
  };
}

// Maps a satellite-detected structure attachment to an estimator property
// type. DETACHED / UNKNOWN return null — no attached signal, so records and AI
// search keep deciding. The returned strings are what the pricing normalizer
// (commercial-helpers normalizePropertyType) tokenizes: "Townhome" →
// townhome_end, "Interior Townhome" → townhome_interior, "Condo" → condo_*.
function propertyTypeFromAttachment(ai) {
  switch (String(ai?.structureAttachment || '').toUpperCase()) {
    case 'ATTACHED_END': return 'Townhome';
    case 'ATTACHED_INTERIOR': return 'Interior Townhome';
    case 'STACKED': return 'Condo';
    default: return null;
  }
}

// A record's propertyType is "weak" only when the WINNING source is itself
// weak: missing value, no evidence trail, or a non-specific unknown/generic
// source. A fieldVerify flag alone does NOT make it weak — mergePropertyRecords
// sets fieldVerify on mere source disagreement even when authoritative county /
// cadastral / listing / verified data won the field, and satellite must never
// override those for a (discounted) townhome/condo type (codex P1).
function recordPropertyTypeIsWeak(rc) {
  if (!rc || !rc.propertyType) return true;
  const ev = rc._fieldEvidence?.propertyType;
  if (!ev) return true;
  const sourceType = String(ev.sourceType || '').toLowerCase();
  return sourceType === '' || sourceType === 'unknown' || sourceType === 'generic';
}

// Surface a satellite-derived townhome/condo as real evidence: overwrite the
// weak value, record satellite provenance, and KEEP the field-verify nudge so
// the operator (or a tech on site, whose verify persists forever) confirms
// townhome vs single-family before it sticks. Recomputes the aggregate quality
// summary so the "unknown source" flag is replaced by the verify nudge.
function applyVisionPropertyTypeEvidence(rc, propertyType, ai) {
  if (!rc) return;
  rc.propertyType = propertyType;
  const conf = Number(ai?.confidenceScore);
  const confidence = Number.isFinite(conf) && conf >= 70 ? 'medium' : 'low';
  rc._fieldEvidence = rc._fieldEvidence || {};
  rc._fieldEvidence.propertyType = {
    value: propertyType,
    confidence,
    sourceType: 'satellite',
    sourceLabel: 'satellite imagery',
    winningSource: null,
    winningProvider: 'satellite',
    score: 50,
    disagreement: false,
    fieldVerify: true,
    evidence: [{
      field: 'propertyType',
      value: propertyType,
      provider: 'satellite',
      url: null,
      sourceType: 'satellite',
      sourceQuality: 50,
      confidence,
    }],
  };
  rc._propertyTypeSource = 'satellite';
  if (rc._raw) rc._raw._propertyTypeSource = 'satellite';
  try {
    rc._dataQuality = buildPropertyDataQuality(rc._fieldEvidence, rc._aiProviders || []);
    if (rc._raw) rc._raw._dataQuality = rc._dataQuality;
  } catch (_) { /* keep the prior quality summary on any recompute error */ }
}

// Minimum overall vision confidence before a satellite attachment read is
// allowed to CHANGE the priced property type. The estimator prices directly
// off profile.propertyType and townhome/condo is a discount, so an obstructed
// or low-confidence guess must NOT silently underprice a detached home — below
// this bar we leave the safe default (Single Family) and the weak-source
// verify flag still nudges the operator. Env-tunable; 70 mirrors the UI's HIGH
// confidence band.
const SATELLITE_TYPE_MIN_CONFIDENCE = (() => {
  const n = Number(process.env.SATELLITE_TYPE_MIN_CONFIDENCE);
  // Must be a real positive percentage. Number('') and Number('  ') are 0, so a
  // blank/whitespace env var would otherwise set the bar to 0 and silently
  // disable the guard (every read "confident") — reject 0/blank/out-of-range
  // and fall back to the 70 default.
  return Number.isFinite(n) && n > 0 && n <= 100 ? n : 70;
})();

// A satellite attachment read is trustworthy enough to reprice on only when the
// provider(s) that actually reported the winning structureAttachment value are
// at/above the confidence bar (_structureAttachmentConfidence, stamped by
// mergeAiAnalyses — NOT the blended average, which a lone low-confidence
// gap-fill could ride past) AND the vision models did not diverge on the field
// (aiDivergences). No fallback to the average: the guard is only reached when
// structureAttachment is present, and the merge always stamps the field-level
// confidence in that case, so a missing stamp means "don't reprice".
function satelliteAttachmentIsConfident(ai) {
  const conf = Number(ai?._structureAttachmentConfidence);
  if (!Number.isFinite(conf) || conf < SATELLITE_TYPE_MIN_CONFIDENCE) return false;
  return !(Array.isArray(ai?.aiDivergences)
    && ai.aiDivergences.some((d) => d && d.field === 'structureAttachment'));
}

// Surface a satellite-detected townhome/condo on a weak-typed record. Shared
// by the fresh-lookup route (called BEFORE applyParcelTurfBound so the turf cap
// — which deliberately skips townhome/condo — sees the reclassified type and
// doesn't clamp an attached unit's turf to its small parcel) and by
// buildEnrichedProfile (cache-hit + standalone callers). Idempotent: re-running
// on an already-satellite record is a no-op. Never touches commercial,
// authoritatively-typed, or low-confidence/divergent reads.
function applySatelliteAttachmentType(rc, ai) {
  if (!rc || rc._propertyTypeSource === 'satellite') return null;
  if (detectCategory(rc, ai) === 'COMMERCIAL') return null;
  const candidate = propertyTypeFromAttachment(ai);
  if (!candidate || !recordPropertyTypeIsWeak(rc)) return null;
  if (!satelliteAttachmentIsConfident(ai)) return null;
  applyVisionPropertyTypeEvidence(rc, candidate, ai);
  return candidate;
}

// Drop the satellite AREA reads (turf / bed / impervious) from an analysis
// whose measurement does not describe the property being quoted — stale
// imagery, or a parcel-scale read on a one-unit quote. Density and pool
// reads stay: they are observations, not areas.
function discardVisionAreaFields(ai) {
  if (!ai) return ai;
  const out = { ...ai };
  delete out.estimatedTurfSf;
  delete out.imperviousSurfacePercent;
  delete out.imperviosSurfacePercent;
  delete out.estimatedBedAreaSf;
  delete out.estimatedBedAreaPercent;
  delete out._bedAreaConfidence;
  // The hedge-line read is a parcel measurement from the same imagery
  // (Codex #6398): stale/vacant imagery must not persist it either.
  delete out.estimatedHedgeLinearFt;
  return out;
}

// Plat-median size estimate for an unassessed vacant parcel (stamped on the
// record by the fresh lookup path as _subdivisionMedian). Read-side gate:
// the estimate exists ONLY while the parcel still reads as unassessed — the
// moment any real building fact lands (tech-verified sqft, the roll posting
// the home) the detector returns null and the estimate disappears, so a
// stale neighbor median can never sit beside a real measurement. The
// sample floor mirrors the call estimator's source arbitration.
function subdivisionMedianEstimate(rc) {
  const stamped = rc?._subdivisionMedian;
  if (!stamped || !detectUnassessedVacantParcel(rc)) return null;
  const medianSqft = Math.round(Number(stamped.medianSqft));
  const sampleCount = Math.round(Number(stamped.sampleCount)) || 0;
  if (!(medianSqft > 0) || sampleCount < SUBDIVISION_MEDIAN_MIN_SAMPLES) return null;
  const positive = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.round(Number(v)) : null);
  return {
    medianSqft,
    sampleCount,
    minSqft: positive(stamped.minSqft),
    maxSqft: positive(stamped.maxSqft),
    subdivision: stamped.subdivisionQueried || null,
    county: stamped.county || null,
    // Sample narrowed to the parcel's lot series (see county-parcel-gis).
    lotBanded: stamped.lotBanded === true,
    sourceLabel: `median of ${sampleCount.toLocaleString('en-US')} assessed homes ${stamped.lotBanded === true ? 'on similar-size lots ' : ''}in this plat`,
  };
}

// Permit building facts (address-match R2-B). Reads the Manatee permit detail
// table for the record's parcel (Manatee pin only — pin formats collide across
// counties) and the typed address's loose key, and stamps the newest permit's
// building facts on the record as _permitBuildingFacts. null = checked, no
// permit on file (tells a later reader the row was checked); the key is left
// absent when the read could not run. Fail-open: a missing table or a DB
// blip is "no signal" (recorded on the lookup's errors when given).
function assignSyncedPermitFacts(record, facts) {
  if (facts) record._permitBuildingFacts = facts;
  else if (record._permitBuildingFacts?.source !== 'accela_live') record._permitBuildingFacts = null;
}

async function stampPermitBuildingFacts(record, address, errors = null, liveCtx = null) {
  if (!record) return;
  try {
    const { looseKeyFromFreeform } = require('../services/property-lookup/manatee-permit-sync');
    const { findPermitBuildingFacts } = require('../services/property-lookup/manatee-permit-detail');
    const parcel = record._parcel;
    const parcelPin = parcel?.county === 'Manatee' && parcel.paoParcelId ? String(parcel.paoParcelId) : null;
    const looseKey = looseKeyFromFreeform(address);
    if (!parcelPin && !looseKey) return;
    const facts = await findPermitBuildingFacts({
      parcelPin,
      looseKey,
      addressMatches: (permitAddressRaw) => permitStreetMatchesTyped(address, permitAddressRaw),
    });
    assignSyncedPermitFacts(record, facts);
  } catch (err) {
    if (Array.isArray(errors)) errors.push({ source: 'permit-facts', message: err?.message || String(err) });
  }
  if (liveCtx) await backfillCachedLivePermit(record, address, liveCtx.liveOptions, buildLivePermitCtx({ t0: liveCtx.t0, timing: getLookupTimingConfig(), geo: null, persist: liveCtx.persist }));
}

function buildLivePermitCtx({ t0, timing, geo, persist = false }) {
  return {
    budgetMs: capLivePermitBudget(remainingLookupMs(t0, timing), timing.responseMarginMs),
    geo,
    persist,
    streetMatcher: permitStreetMatchesTyped,
    isUnitAddress: addressMayNameUnit,
    isCommercialRecord: (rec) => detectCategory(rec, {}) === 'COMMERCIAL',
  };
}

// Full street-line equality between the typed address and a permit's one-line
// job address ("200 SAMPLE TRL  PARRISH 34219"): house number + canonical
// street name, city/ZIP/state and unit designators removed on both sides.
// Fail closed: no permit address, or either side without a house number,
// is not a match.
function permitStreetMatchesTyped(typedAddress, permitAddressRaw) {
  if (!typedAddress || !permitAddressRaw) return false;
  try {
    const { normalizeCountyStreetLine, _private: { stripUnitDesignators } } = require('../services/property-lookup/ai-property-lookup');
    const key = (s) => stripUnitDesignators(normalizeCountyStreetLine(String(s).split(/\s{2,}/)[0]));
    const typed = key(typedAddress);
    const permit = key(permitAddressRaw);
    return /^\d+\s+\S/.test(typed) && typed === permit;
  } catch {
    return false;
  }
}

// Plausible conditioned area for one new dwelling; a value outside this is a
// parse slip on the permit page, not a home.
const PERMIT_PLAN_SQFT_MIN = 400;
const PERMIT_PLAN_SQFT_MAX = 15000;

// Permit-plan size estimate off the stamped _permitBuildingFacts. Read-side
// gate, like subdivisionMedianEstimate: the estimate exists ONLY while the
// record itself carries no home size — the moment the roll posts the home or
// a tech verifies it, the plan figure steps aside — and only while the gate is
// live (kill = unset: stamped rows stop exposing it at once). The plan's
// conditioned area is this house, not its neighbors, so it outranks the plat
// median; it is still an estimate (what was permitted, not measured), and
// every consumer flags it for confirmation.
function permitJurisdictionLabel(stamped) {
  return stamped?.agencyLabel || 'Manatee';
}

function permitBuildingFactsEstimate(rc) {
  const stamped = rc?._permitBuildingFacts;
  if (!stamped || !lookupPermitFactsLive()) return null;
  if (!permitMaySizeHome(rc)) return null;
  const positive = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.round(Number(v)) : null);
  const conditionedSqft = positive(stamped.conditionedSqft);
  if (!conditionedSqft || conditionedSqft < PERMIT_PLAN_SQFT_MIN || conditionedSqft > PERMIT_PLAN_SQFT_MAX) return null;
  const permitNo = stamped.permitNo ? String(stamped.permitNo) : null;
  const storiesRaw = Number(stamped.stories);
  const stories = Number.isInteger(storiesRaw) && storiesRaw >= 1 && storiesRaw <= 4 ? storiesRaw : null;
  const issued = stamped.issuedAt ? new Date(stamped.issuedAt) : null;
  const issuedLabel = issued && !Number.isNaN(issued.getTime())
    ? issued.toLocaleDateString('en-US', { month: 'short', year: 'numeric', timeZone: 'UTC' }) : null;
  return {
    conditionedSqft,
    underRoofSqft: positive(stamped.underRoofSqft),
    stories,
    bedrooms: positive(stamped.bedrooms),
    bathrooms: Number.isFinite(Number(stamped.bathrooms)) && Number(stamped.bathrooms) > 0 ? Number(stamped.bathrooms) : null,
    permitNo,
    issuedAt: stamped.issuedAt || null,
    coIssuedAt: stamped.coIssuedAt || null,
    sourceLabel: `${permitJurisdictionLabel(stamped)} building permit${permitNo ? ` ${permitNo}` : ''}${issuedLabel ? `, issued ${issuedLabel}` : ''}`,
  };
}

// A new home the county has no size for (owner 2026-12-30, new-home-size.js):
// the record with the chosen size, for callers opted into the permit lookup.
// Never for one unit, a business or an address the audit could not confirm.
function recordWithNewHomeSize(rc, estimatesWithheld, lookupAddress, options) {
  if (options.livePermitLookup !== true || !lookupPermitFactsLive() || !rc) return rc;
  if (estimatesWithheld || addressMayNameUnit(lookupAddress)) return rc;
  return chooseNewHomeSize(rc, permitBuildingFactsEstimate({ ...rc, squareFootage: null }));
}

// Commercial suite sizing (owner ruling 2026-09-25,
// server/services/commercial-suite-size/): resolveCommercialSubtype reads
// the WHOLE building's/parcel's text, which for a plaza suite falls through
// to the generic 'office_retail' bucket even when the actual tenant is a
// restaurant. Shared by BOTH the synchronous stamp-reuse path
// (buildEnrichedProfile, a cache hit whose row already carries a resolved
// suite size) and the async fresh-resolution path (applyCommercialSuiteSize)
// so the two can never disagree about the same suite.
// A persisted suite-size stamp is trusted only while it is FRESH — source-
// specific, since the sources carry different staleness risk. A DBPR
// license (a real record, but tenants and menus turn over) is good for 30
// days; sources with no entry here never expire on their own (a type
// default is deterministic off commercialRiskType/commercialSubtype, which
// don't change for this address, so re-deriving it would yield the same
// number — there is nothing to go stale). An older/unrecognized-age stamp
// is treated as absent: the caller falls back to the normal pending-
// candidate path and re-resolves.
const DAY_MS = 24 * 60 * 60 * 1000;
const SUITE_SIZE_STAMP_MAX_AGE_MS = {
  license_seats: 30 * DAY_MS,
  // A published listing size (PR 5b): re-checked after 90 days (owner spec).
  listing_verified_text: 90 * DAY_MS,
};
function commercialSuiteSizeStampIsFresh(stamp, now = Date.now()) {
  if (!stamp || !(Number(stamp.value) > 0)) return false;
  // A persisted listing size (PR 5b) is honoured only while its gate is on:
  // unsetting the kill switch must stop pricing from cached listing sizes
  // at once, not after the 90-day stamp age.
  if (stamp.source === 'listing_verified_text' && !lookupListingSizeLive()) return false;
  // A license-backed listing stamp carries the DBPR classification too
  // (restaurant subtype, cadence): it ages on the LICENSE's 30 days, so a
  // closed restaurant never keeps restaurant pricing for the listing's 90.
  // An aged-out listing stamp is re-read on the next cache hit
  // (listingRefresh), so its size is never silently dropped to a default.
  let maxAge = SUITE_SIZE_STAMP_MAX_AGE_MS[stamp.source];
  if (stamp.licenseBacked === true) maxAge = Math.min(maxAge || Infinity, SUITE_SIZE_STAMP_MAX_AGE_MS.license_seats);
  if (!maxAge) return true;
  const resolvedAt = Date.parse(stamp.resolvedAt);
  if (!Number.isFinite(resolvedAt)) return false;
  return (now - resolvedAt) < maxAge;
}

// A verified squareFootage saved BEFORE suite scoping existed can be the
// LOOKUP-PREFILLED WHOLE-BUILDING figure, saved as "verified" under the
// unit address (primary review of PR #4840 r7 P1 — the residential-unit
// path's own doctrine: "the estimate tool's save persisted whatever the
// lookup prefilled", so a pre-existing verified save can be the building's).
// A genuinely suite-sized override is trusted; one that still reads like
// the whole building is not, and falls back to the normal resolver path.
// applyVerifiedOverrides (lookup-cache.js) prepends the fresh "tech"
// evidence entry but keeps the PRIOR provider evidence right behind it —
// that prior entry is the pre-verification (typically county) figure, i.e.
// the building's own total for a legacy save. When no such prior evidence
// survives (a bare-fixture record, or a verification made fresh with no
// merge history), the building's total simply can't be checked — trusted
// by default rather than refusing every record that predates this evidence
// convention.
// A tech-verified squareFootage override is on the record.
function recordSqftIsVerified(rc) {
  return Number(rc?.squareFootage) > 0 && (
    rc?._fieldEvidence?.squareFootage?.sourceType === 'verified'
    || (Array.isArray(rc?._verifiedFields) && rc._verifiedFields.includes('squareFootage'))
  );
}

function verifiedSqftLooksSuiteScoped(rc) {
  const verifiedValue = Number(rc?.squareFootage);
  if (!(verifiedValue > 0)) return false;
  const evidence = rc?._fieldEvidence?.squareFootage?.evidence;
  const prior = Array.isArray(evidence)
    ? evidence.filter((e) => e && e.sourceType && e.sourceType !== 'verified' && Number(e.value) > 0)
    : [];
  if (!prior.length) return true;
  // The legacy failure is specific: the old admin flow saved the lookup-
  // PREFILLED building figure as "verified" under the unit address. So a
  // verified size is distrusted only when it repeats a building-level
  // figure (any county record, or the largest figure on the chain) —
  // never merely for being large: an anchor tenant can genuinely occupy
  // most of a plaza, and an on-site figure matching an AI unit estimate is
  // a confirmation, not a repeat of the building.
  const values = prior.map((e) => Number(e.value));
  const buildingFigures = new Set([
    Math.max(...values),
    ...prior.filter((e) => e.sourceType === 'county').map((e) => Number(e.value)),
  ]);
  return ![...buildingFigures].some((v) => Math.abs(v - verifiedValue) <= Math.max(1, v * 0.01));
}

// Only the state food-service license (a public record) may reclassify a
// plaza's generic office_retail as restaurant. A web-search businessType is
// model output and stays display-only — the subtype rides into the pricing
// input, and model output never reaches it (AGENTS.md).
function reconcileCommercialSuiteSubtype(subtype, suiteSize) {
  if (!suiteSize || subtype !== 'office_retail') return subtype;
  // A license at the suite classifies it, whichever source sized it (a
  // listing size can carry the license's classification, licenseBacked).
  return (suiteSize.source === 'license_seats' || suiteSize.licenseBacked === true) ? 'restaurant' : subtype;
}

// Commercial subpremise: the shared residential predicate deliberately
// rejects "Space" (mobile-home lots), but plazas and flex complexes use
// "Space 12" for tenant bays. Accepted here only — independent
// multi-tenant evidence is still required.
function addressNamesSuiteUnit(lookupAddress) {
  return shadowHasSubpremiseSignal({ address: lookupAddress })
    // "Space 12" / "Spc 12" / "Bay 12": the value must be unit-shaped (a
    // number, or a lone letter) — "Space Coast Blvd" is a street (Codex
    // #4840 r12 P2), same grammar suiteAddressParts splits a Bay on.
    || /(?:^|[\s,])(?:space|spc|bay)\.?\s*#?\s*(?:\d[A-Za-z0-9-]*|[A-Za-z](?:-?\d+)?)(?=$|[\s,])/i.test(String(lookupAddress || ''));
}

// subpremiseSignal:false on purpose — the shared predicate counts a
// Suite/Unit suffix as part-building evidence by itself, which would make
// the suite gate the subpremise signal alone. A freestanding building whose
// address reads "Ste 100" must keep its county building size; only
// INDEPENDENT multi-tenant evidence (aggregated parcel, or multi-unit
// property-type / land-use text like "Community Shopping Centers")
// corroborates that the suffix names one bay of a larger building.
function countyPartBuildingEvidenceOf(rc) {
  return shadowHasPartBuildingEvidence({
    subpremiseSignal: false,
    aggregated: rc?._parcel?.aggregated === true,
    propertyType: rc?.propertyType,
    landUseDescription: rc?._parcel?.landUseDescription || rc?._raw?.landUse || null,
  });
}

// A non-aggregated commercial CONDO is its own county folio: its
// squareFootage already measures this unit, not the building — the same
// per-unit exemption the engine's applyUnitScopeToPropertyFacts applies.
function isOwnUnitFolioRecord(rc) {
  return shadowIsCondoRecord({
    aggregated: rc?._parcel?.aggregated === true,
    propertyType: rc?.propertyType,
    landUseDescription: rc?._parcel?.landUseDescription || rc?._raw?.landUse || null,
  });
}

// Does the commercial-suite path apply at all? `businessScope` is the
// business-identity verdict (GATE_LOOKUP_BUSINESS_IDENTITY): a matched
// business with a `commercial_suite` decision stands in for BOTH the typed
// subpremise and the county's part-building evidence; `scope_unresolved`
// stops the path with `unresolved` (the CSR has not said "just your space or
// the whole building" — no size is priced); `entire_commercial_building`
// (the CSR's explicit answer, or a stand-alone building) never reaches the
// suite path. The own-unit-folio exit outranks all of them. With no
// businessScope this is the original typed-signal + county-evidence gate.
function suiteScopeGate(rc, lookupAddress, businessScope) {
  if (isOwnUnitFolioRecord(rc)) return { proceed: false, unresolved: false };
  const decision = businessScope?.decision || null;
  if (decision === BUSINESS_SCOPE.BUILDING) return { proceed: false, unresolved: false };
  if (decision === BUSINESS_SCOPE.UNRESOLVED) return { proceed: false, unresolved: true };
  const businessSuite = decision === BUSINESS_SCOPE.SUITE;
  return {
    proceed: (addressNamesSuiteUnit(lookupAddress) || businessSuite)
      && (countyPartBuildingEvidenceOf(rc) || businessSuite),
    unresolved: false,
  };
}

// The business-identity half of a profile build, in one call: the base
// whole-property verdicts the profile already computes, the identity the
// lookup attached (options.businessIdentity — only ever present for an
// opted-in admin lookup or engine call with GATE_LOOKUP_BUSINESS_IDENTITY
// live), and the typed/county signals the scope decision reads. Inert (no
// override, no flag, no extra profile key) when no identity arrived.
function resolveBusinessScopeForProfile(rc, ai, lookupAddress, options) {
  const baseCategory = detectCategory(rc, ai);
  const baseSubtype = baseCategory === 'COMMERCIAL' ? resolveCommercialSubtype(rc, ai) : null;
  const identity = options.commercialSuiteSizing === true ? (options.businessIdentity || null) : null;
  return buildBusinessScopeContext({
    identity,
    baseCategory,
    baseSubtype,
    recordPricingType: rc?.propertyType ? normalizePricingPropertyType(rc.propertyType) : null,
    occupancyAnswer: options.occupancyAnswer || null,
    scopeSignals: identity ? {
      typedSubpremise: addressNamesSuiteUnit(lookupAddress),
      // A parent parcel (address-match PR 6: the point sits well inside a
      // commercial parcel whose situs is another address) says the business
      // is one part of a larger property — the same kind of evidence, and
      // like it only a SUGGESTION for staff.
      countyPartBuildingEvidence: countyPartBuildingEvidenceOf(rc) || (lookupBusinessIdentityLive() && Boolean(rc?._parentParcel?.parcelId)),
      countyRecordPresent: hasCountyEvidence(rc),
      ownUnitFolio: isOwnUnitFolioRecord(rc),
      association: isAssociationCommercialJob({ commercialSubtype: baseSubtype }),
    } : {},
  });
}

// Commercial suite sizing (owner ruling 2026-09-25,
// server/services/commercial-suite-size/) — the ONE decision this lane
// makes: does a commercial lookup's address name a suite/unit signal on a
// part-building/multi-tenant record, and if so what sizes it (a tech-
// verified measurement, a fresh persisted stamp, or a pending candidate for
// the async resolver). Pure and independently testable (primary review of
// PR #4840 r8 — buildEnrichedProfile no longer branches this inline).
// Reuses the SAME shared predicates as residentialUnitLookup (never a
// second classifier). Stays synchronous — dozens of existing unit tests
// call buildEnrichedProfile directly and un-awaited; applyCommercialSuiteSize
// resolves a `candidate` result and folds it back into the profile.
// Returns { applies, sizeSource: 'verified'|'stamp'|'candidate'|null,
// resolved, candidate, buildingSqft, distrustedVerifiedSqft }.
function resolveCommercialSuiteScope(rc, lookupAddress, commercialSubtype, options = {}) {
  const NOT_APPLIES = {
    applies: false,
    sizeSource: null,
    resolved: null,
    candidate: null,
    buildingSqft: null,
    distrustedVerifiedSqft: null,
  };
  // Opt-in (owner ruling on primary review of PR #4840): OFF by default —
  // public/unauthenticated callers never pass commercialSuiteSizing, so they
  // get byte-identical behavior to before this feature existed. Only the
  // admin estimate tool's own lookup route and the estimator engine's
  // gatherPropertySignals opt in.
  if (options.commercialSuiteSizing !== true) return NOT_APPLIES;
  // The county already calls this an association's property: its common
  // areas are the job, never one suite (Codex #4840 r14 P1).
  if (isAssociationCommercialJob({ commercialSubtype })) return NOT_APPLIES;

  // The subpremise / part-building / own-folio signals and the business
  // verdict (GATE_LOOKUP_BUSINESS_IDENTITY) decide whether the suite path
  // applies at all — see suiteScopeGate. A business-identified suite that
  // still needs the CSR's answer carries NO size (`unresolved`).
  const gate = suiteScopeGate(rc, lookupAddress, options.businessScope);
  if (gate.unresolved) return { ...NOT_APPLIES, applies: true, sizeSource: 'unresolved' };
  if (!gate.proceed) return NOT_APPLIES;

  // A tech-verified sqft on this address (verified overrides never expire
  // and re-apply on every cache hit) is a field measurement of what we
  // service here — it outranks every resolver guess, so the suite path
  // stands down and the verified figure stays the size. Only while it
  // actually looks suite-scoped though (verifiedSqftLooksSuiteScoped) — a
  // legacy whole-building save must not promote itself to a HIGH-confidence
  // suite measurement.
  const sqftVerifiedRaw = rc?._fieldEvidence?.squareFootage?.sourceType === 'verified'
    || (Array.isArray(rc?._verifiedFields) && rc._verifiedFields.includes('squareFootage'));
  // A suite known only from staff's answer about the listed business (no
  // unit typed) shares its address with every other tenant at the number,
  // and a verified size is keyed by address: one tenant's measurement must
  // not become the next tenant's. There it is never applied; it is surfaced
  // for reconfirmation like any other distrusted verified size.
  const businessOnlySuite = options.businessScope?.decision === BUSINESS_SCOPE.SUITE && !suiteUnitKey(lookupAddress);
  const sqftVerified = sqftVerifiedRaw && !businessOnlySuite && verifiedSqftLooksSuiteScoped(rc);
  // Distrusted (not suite-scoped) — surfaced by the caller as a fieldVerify
  // flag so the operator reconfirms rather than the lookup silently keeping
  // the old figure.
  const distrustedVerifiedSqft = (sqftVerifiedRaw && !sqftVerified && Number(rc?.squareFootage) > 0)
    ? Number(rc.squareFootage)
    : null;
  // The building's own total, captured before the caller's blanking zeroes
  // it — needed for the profile's suiteBuildingTotalSqFt display field
  // either way (pending candidate or an already-resolved stamp/verified).
  const buildingSqft = sqftVerified ? null : (rc?.squareFootage || null);
  const stamp = rc?._commercialSuiteSize;

  // One ordered lookup, no side-effect assignments: verified wins; else a
  // fresh persisted stamp for THIS unit is reused (zero network, cache
  // hit); else a pending candidate is stashed for the async resolver.
  if (sqftVerified && Number(rc?.squareFootage) > 0) {
    return {
      applies: true,
      sizeSource: 'verified',
      resolved: {
        value: Number(rc.squareFootage),
        source: 'verified',
        confidence: 'high',
        evidence: [{ source: 'verified', detail: 'tech-verified suite size' }],
      },
      candidate: null,
      buildingSqft,
      distrustedVerifiedSqft,
    };
  }
  if (stamp && Number(stamp.value) > 0 && stamp.unitKey
    && stamp.unitKey === effectiveSuiteUnitKey(suiteUnitKey(lookupAddress), options.businessScope)
    && commercialSuiteSizeStampIsFresh(stamp)) {
    return {
      applies: true, sizeSource: 'stamp', resolved: stamp, candidate: null, buildingSqft, distrustedVerifiedSqft,
    };
  }
  return {
    applies: true,
    sizeSource: 'candidate',
    resolved: null,
    candidate: {
      address: lookupAddress, buildingSqft, commercialSubtype,
      // A suite staff confirmed from the listed business, with no unit typed:
      // the listing's own suite and name let the public-record match pick
      // THIS tenant's license row. Used for this request's match only.
      ...businessSuiteHints(lookupAddress, options),
    },
    buildingSqft,
    distrustedVerifiedSqft,
  };
}

function buildEnrichedProfile(rc, ai, lat, lng, avm = null, addressAuditParam = null, lookupAddress = null, options = {}) {
  // Association aggregate dimensions survive in _parcel even when a
  // same-weight PAO record (a single condo unit) won the merge — prefer them
  // for EVERY downstream read (footprint, turf ceiling, termite boxes), not
  // just unitCount, or the commercial profile prices off one unit while
  // showing the association's unit count (codex P2 r2 #2721). Capped like
  // the lookup's own record caps.
  if (rc?._parcel?.aggregated) {
    const aggLiving = Math.min(Number(rc._parcel.livingAreaSqft) || 0, AGGREGATE_DIM_CAP_SQFT);
    const aggLot = Math.min(Number(rc._parcel.lotSqft) || 0, AGGREGATE_DIM_CAP_SQFT);
    // A tech-verified dimension outranks the county aggregate — this runs
    // AFTER applyVerifiedOverrides, and taking the max here would silently
    // undo a verified downward correction on every subsequent lookup
    // (codex P2 #2721).
    const isVerified = (field) => rc._fieldEvidence?.[field]?.sourceType === 'verified';
    rc = {
      ...rc,
      squareFootage: isVerified('squareFootage')
        ? rc.squareFootage
        : Math.max(Number(rc.squareFootage) || 0, aggLiving) || rc.squareFootage,
      lotSize: isVerified('lotSize')
        ? rc.lotSize
        : Math.max(Number(rc.lotSize) || 0, aggLot) || rc.lotSize,
    };
  }
  // Record-bearing lookups carry the audit on the cached record (_addressAudit,
  // like _floodZone); record-less lookups pass it alongside since there is no
  // record to ride.
  const addressAudit = addressAuditParam || rc?._addressAudit || null;
  // Stale/invalid-imagery guard: the county roll assesses a completed home
  // but vision measured an empty lot (explicit 0 turf AND 0% impervious —
  // impossible with a building on the parcel; see
  // detectStaleImageryTurfConflict). Those zeros describe the imagery, not
  // the property — drop the vision AREA fields so every downstream consumer
  // (this profile, the estimator's lot-estimate fallback, pricing's
  // computeTurfArea) falls back to its documented lot-based defaults instead
  // of treating "known 0% hardscape / 0 sf beds" as fact and pricing the
  // FULL lot as treatable turf. The county turf prior is ALSO skipped below:
  // with the parcel unobservable there is no basis to grade a
  // 50%-of-ceiling seed above the default ladder. Non-area vision fields
  // stay — county evidence already out-ranks them where it exists (pool,
  // cage), and widening the sanitization is deliberately out of scope.
  // Running here (not in the lookup pipeline) means cache-hit rebuilds
  // sanitize rows poisoned before this shipped, no backfill needed.
  const staleImageryConflict = detectStaleImageryTurfConflict(rc, ai);
  // Vacant-roll twin: no building on the roll AND bare-land vision zeros —
  // the dirt reading must not become the lawn's measurement either.
  const vacantBareLandImagery = staleImageryConflict ? null : detectVacantRollBareLandImagery(rc, ai);
  const imageryUnobservable = Boolean(staleImageryConflict || vacantBareLandImagery);
  if (vacantBareLandImagery) {
    ai = discardVisionAreaFields(ai);
    logger.info('[property-lookup] vacant-roll bare-land imagery — vision area fields discarded', {
      county: rc?.county || null,
      lotSqFt: rc?.lotSize || null,
    });
  }
  if (staleImageryConflict) {
    ai = discardVisionAreaFields(ai);
    // Fires on every profile build for a conflicted address (fresh + cache
    // hit) — greppable in Railway to judge how often the guard runs and,
    // against later confirmed sq ft, whether the lot-based fallback is
    // generally close enough or the polygon-measurement lane is warranted.
    // Dimensions + county only: full street addresses never go to the
    // plain-text logs (codex P1 #3098); the estimate row carries the
    // address for any follow-up join.
    logger.info('[property-lookup] stale-imagery turf conflict — vision area fields discarded', {
      county: rc?.county || null,
      lotSqFt: rc?.lotSize || null,
      countySqFt: staleImageryConflict.countySqFt,
      yearBuilt: staleImageryConflict.yearBuilt,
    });
  }
  // Runs BEFORE the footprint / impervious / turf reads below: they are
  // computed off rc and ai, and the unit verdict rewrites both.
  // detectCategory answers the WHOLE-property question (an apartment
  // complex is commercial to the association or owner). A lookup run with a
  // unit designator on such a building is one occupant's quote — a
  // residential customer (unit-scope doctrine, owner ruling 2026-08-11).
  // Until this, the manual estimate-tool lookup had no unit awareness at
  // all: the estimator engine's draft path ran the unit-scope model, but a
  // rep typing "Apt 204" into the tool still got the whole complex, typed
  // Commercial, manual quote required (2026-09-02: a 358-unit rental
  // complex for a tenant's roach treatment).
  // GATE_LOOKUP_BUSINESS_IDENTITY: when the lookup attached a business
  // identity (admin lookup / engine only), a matched business can type a
  // non-commercial lookup COMMERCIAL and decide suite vs whole building vs
  // ask-the-CSR. Without an identity this returns the two verdicts below
  // unchanged and every other field inert.
  const businessScope = resolveBusinessScopeForProfile(rc, ai, lookupAddress, options);
  const wholePropertyCategory = businessScope.category;
  const wholePropertySubtype = businessScope.subtype;
  const residentialUnitLookup = residentialUnitLookupVerdict({
    address: lookupAddress,
    category: wholePropertyCategory,
    commercialSubtype: wholePropertySubtype,
    commercialDetectionSource: wholePropertyCategory === 'COMMERCIAL'
      ? businessScope.source(resolveCommercialDetectionSource(rc, ai)) : null,
    structuredCommercialSignal: visionCommercialUseSignal(ai),
    commercialUseSignal: recordCommercialUseSignal(rc),
  });
  // The same one-unit quote on a record already typed residential Condo:
  // the commercial verdict above never sees it, so without this the
  // parcel-wide reads (pool, turf, landscape, the building's floors) priced
  // one unit. Unlike the commercial building, a non-aggregated condo record
  // is the unit's own folio/listing, so its sqft IS the unit's and stays.
  //
  // The satellite type promotion runs FIRST: a cached row with a weak type
  // whose stored analysis confidently reads STACKED only becomes a Condo
  // here, and the verdict must see that Condo (codex r1 P1). Idempotent —
  // the call site below reuses this result.
  const earlyAppliedVisionType = residentialUnitLookup ? null : applySatelliteAttachmentType(rc, ai);
  // Only a Condo label the source-authority guard trusts may clear parcel
  // facts — a mismatched web listing's "Condo" is the same untrusted signal
  // detectCategory already ignores (codex r1 P1). A satellite-promoted type
  // is vision looking at THIS parcel, trusted as the shared-turf gate does.
  const condoTypeTrusted = recordCommercialSignalTrusted(rc)
    || String(rc?._fieldEvidence?.propertyType?.sourceType || '').toLowerCase() === 'satellite';
  // One confident structure read feeds the verdict twice: a non-STACKED
  // shape vetoes it (a detached site condo is its own building), and on a
  // RECORDLESS lookup a STACKED read is the condo evidence — the same
  // vision type the display falls back to (codex r4 P1 ×2).
  const confidentAttachment = satelliteAttachmentIsConfident(ai)
    ? String(ai?.structureAttachment || '').toUpperCase()
    : null;
  // (category is still wholePropertyCategory here: residentialUnitLookup
  // is the only reclassification, and it is excluded.)
  const recordlessVisionType = !residentialUnitLookup && !rc && wholePropertyCategory !== 'COMMERCIAL' && confidentAttachment
    ? propertyTypeFromAttachment(ai)
    : null;
  const condoPricingType = rc?.propertyType
    ? normalizePricingPropertyType(rc.propertyType)
    : (recordlessVisionType ? normalizePricingPropertyType(recordlessVisionType) : null);
  const residentialCondoUnitLookup = !residentialUnitLookup && condoTypeTrusted && residentialCondoUnitLookupVerdict({
    address: lookupAddress,
    category: wholePropertyCategory,
    pricingPropertyType: condoPricingType,
    structureAttachment: confidentAttachment,
  });
  // A condo record's sqft is the unit's own folio/listing — unless the
  // record covers more than one unit: a stacked-association aggregate, or a
  // trusted 2–4-unit parcel detectCategory keeps RESIDENTIAL, whose sqft is
  // the whole small building (codex r1 P1).
  const condoParcelUnits = verifiedUnitCountOf(rc)
    ?? Math.max(Number(trustedUnitCount(rc)) || 0, Number(rc?._parcel?.residentialUnits) || 0);
  // …and only when the RECORD typed it a condo. A type promoted from a
  // STACKED satellite read (now, or on a cached row) says the building is
  // stacked, never that the record's area is one unit's (codex r5 P1).
  const condoTypeFromSatellite = !!earlyAppliedVisionType
    || rc?._propertyTypeSource === 'satellite'
    || String(rc?._fieldEvidence?.propertyType?.sourceType || '').toLowerCase() === 'satellite';
  const unitSqFtKept = residentialCondoUnitLookup && !condoTypeFromSatellite
    && !rc?._parcel?.aggregated && condoParcelUnits < 2;
  const unitLookup = residentialUnitLookup || residentialCondoUnitLookup;
  const category = residentialUnitLookup ? 'RESIDENTIAL' : wholePropertyCategory;
  const commercialProfile = category === 'COMMERCIAL';
  const commercialSubtype = commercialProfile ? wholePropertySubtype : null;
  // Shared with the residentialUnitLookup branch below (primary review of
  // PR #4840 r5 P1) — ONE blanking rule, not two parallel lists. Both a
  // residential unit and a commercial suite occupy ONE part of a larger
  // building/parcel: everything the record says about SIZE and GROUNDS
  // (lot, stories, pool) is the building's/parcel's, not the unit's, and
  // must never leak into commercial lawn/mosquito/tree-shrub pricing (or
  // its residential mirror) as the WHOLE property's grounds. The caller
  // applies its own size on top afterward (a suite's resolved footprint,
  // or a unit's operator-entered sq ft) — this only clears what nobody
  // measured for the unit itself.
  const blankUnitScopedGroundsAndSize = (record, { keepSquareFootage = false, keepVerifiedStories = false } = {}) => {
    if (!record) return record;
    const isVerified = (field) => record?._fieldEvidence?.[field]?.sourceType === 'verified';
    // A story count someone verified on THIS suite address measures the
    // suite, so the suite path keeps it (Codex #4840 r14 P1); every other
    // story count is the building's.
    const verifiedStories = (record._storiesSource === 'verified' || isVerified('stories')) ? Number(record.stories) || 0 : 0;
    const keptStories = keepVerifiedStories && verifiedStories >= 1;
    return {
      ...record,
      // What a person saved on this address, for the residential HIGH flag
      // only — unread on the commercial suite path.
      _unitVerifiedSaved: {
        squareFootage: isVerified('squareFootage') ? Number(record.squareFootage) || 0 : 0,
        stories: verifiedStories,
      },
      squareFootage: keepSquareFootage ? record.squareFootage : 0,
      lotSize: 0,
      // The assumed 1 is a DEFAULT nobody observed — a unit/suite has no
      // floor count of its own, and the building's would derive a
      // fractional footprint from its own sq ft (codex r2 P1, same
      // contract as the unknown-stories aggregate).
      stories: keptStories ? verifiedStories : 1,
      _storiesSource: keptStories ? 'verified' : 'default',
      hasPool: null,
      poolCageSqft: null,
      // A stacked-association aggregate's building count multiplies the
      // perimeter estimate (N buildings of footprint/N) — for ONE unit/suite
      // it is one structure (codex r4 P2). The association totals stay on
      // profile.association as context.
      _parcel: record._parcel ? { ...record._parcel, buildingCount: 1 } : record._parcel,
    };
  };
  // Commercial suite sizing (owner ruling 2026-09-25,
  // server/services/commercial-suite-size/): a COMMERCIAL lookup whose
  // address carries a unit/suite signal on a part-building/multi-tenant
  // record must not hand the operator the whole building's sqft as the
  // quotable size — same doctrine as residentialUnitLookup above. ONE call
  // into the pure decision function (primary review of PR #4840 r8) —
  // downstream fields are derived from its result with no re-branching.
  // Public/unauthenticated callers never pass commercialSuiteSizing (the
  // function's own opt-in check), so they see byte-identical behavior to
  // before this feature existed. Only a CANDIDATE is stashed for the async
  // route wrapper (applyCommercialSuiteSize) to resolve — this function
  // stays synchronous (dozens of existing unit tests call it directly and
  // un-awaited).
  const commercialSuiteScope = commercialProfile
    ? resolveCommercialSuiteScope(rc, lookupAddress, commercialSubtype, { ...options, businessScope })
    : null;
  // Only a CANDIDATE is stashed here; a verified/stamp size is already
  // resolvedCommercialSuiteSize below.
  const commercialSuiteCandidate = commercialSuiteScope?.sizeSource === 'candidate'
    ? commercialSuiteScope.candidate
    : null;
  // A suite size RESOLVED ALREADY — either a tech-verified measurement, or a
  // prior fresh lookup of this same address (persisted on the cached
  // property_record as `_commercialSuiteSize`) reused with ZERO network.
  const resolvedCommercialSuiteSize = (commercialSuiteScope?.sizeSource === 'verified'
    || commercialSuiteScope?.sizeSource === 'stamp')
    ? commercialSuiteScope.resolved
    : null;
  // The building's own total, captured before the blanking below — needed
  // for the profile's suiteBuildingTotalSqFt display field either way.
  const commercialSuiteResolvedBuildingSqft = commercialSuiteScope?.applies
    ? commercialSuiteScope.buildingSqft
    : null;
  // A verified squareFootage on this suite address DISTRUSTED as a suite
  // measurement (primary review of PR #4840 r7 P1) — surfaced as a
  // fieldVerify flag once `fieldVerifyFlags` exists further down, mirroring
  // residentialUnitLookup's `_unitVerifiedSaved` "saved but not applied" flag.
  const commercialSuiteDistrustedVerifiedSqft = commercialSuiteScope?.applies
    ? commercialSuiteScope.distrustedVerifiedSqft
    : null;
  // True once the commercial-suite grounds blanking below actually fires —
  // the client keys its own stale-field reset off this (unitScopedLookup),
  // the same way it already keys off residentialUnitLookup (primary review
  // of PR #4840 r5 P1).
  // Staff answered "the whole building" at an address that carries a
  // verified size. Verified sizes are keyed by address, not by scope, so the
  // figure may be one space's (verified while the job was "just their
  // space"). It is never priced as the building: the size is withheld
  // (blank, like any size the lookup cannot vouch for) and a HIGH flag asks
  // staff for the building's.
  const verifiedSizeWithheldForBuilding = (businessScope.decision === BUSINESS_SCOPE.BUILDING && recordSqftIsVerified(rc))
    ? Number(rc.squareFootage) : null;
  if (verifiedSizeWithheldForBuilding) {
    // A story count verified at this address is withheld with the size for
    // the same reason: one space's count would derive the building's
    // footprint, perimeter, attic and slab.
    const storiesVerified = rc._storiesSource === 'verified'
      || rc._fieldEvidence?.stories?.sourceType === 'verified'
      || (Array.isArray(rc._verifiedFields) && rc._verifiedFields.includes('stories'));
    rc = {
      ...rc,
      squareFootage: 0,
      ...(storiesVerified ? { stories: null, _storiesSource: 'default' } : {}),
    };
  }
  const commercialSuiteUnitScoped = Boolean(commercialSuiteScope?.applies);
  if (commercialSuiteUnitScoped) {
    // SAME blanking residentialUnitLookup applies below, via the shared
    // helper (primary review of PR #4840 r5 P1 — a prior cut here only
    // zeroed squareFootage, leaving the plaza's lot/turf/beds/pool/trees/
    // satellite reads to price as this ONE suite's grounds; every
    // GROUND-GEOMETRY figure computed further down — footprintSf,
    // estimatedPerimeterLF, estimatedAtticSqFt, estimatedSlabSqFt,
    // turf/bed/hardscape/pool — derives from this same rc/ai, so blanking
    // both here is the only place a suite's dimensions can come from).
    // homeSqFt below and applyCommercialSuiteSize's post-resolution
    // footprint both key off this same rc, applying the suite's own
    // resolved size on top afterward — this lane never re-derives anything
    // from the (now cleared) building total.
    if (rc) rc = blankUnitScopedGroundsAndSize(rc, { keepVerifiedStories: true });
    // Every satellite/vision read (areas, densities, water, pool) describes
    // the PARCEL, same as residentialUnitLookup below — dropped whole
    // rather than priced as this one suite's grounds.
    ai = null;
  }
  if (unitLookup) {
    // Everything the record and the imagery say about SIZE and GROUNDS is
    // the building's / the parcel's, not the unit's — carrying any of it
    // into a one-unit quote is the whole-complex overquote the unit-scope
    // lane exists to end (codex r1 P1 ×3 on top of the pre-push P1):
    //  - sqft / stories: blank for the unit's own figures. A field-
    //    verified value on this address is NOT auto-applied either: the
    //    estimate tool's save persisted whatever the lookup pre-filled,
    //    so a "verified" figure saved under the unit address before this
    //    reclassification existed can be the building's (codex r4 P1).
    //    It is surfaced on the flag instead — the operator confirms it is
    //    the unit's and enters it, once.
    //  - lot: ALWAYS 0 — a unit has no individual lot.
    //  - stories: the building's floor count would derive a fractional
    //    footprint from the unit's sqft (1,200 sf / 3 floors = 400 sf), so
    //    a unit is single-level (1), stamped 'default'.
    //  - pool / cage: the complex's amenities are not serviced for a
    //    tenant's unit.
    //  - satellite analysis: EVERY read (areas, densities, water, pool)
    //    describes the parcel, so the analysis is dropped whole — the
    //    profile synthesizes its neutral defaults with _observed=false.
    // unitCount stays as whole-parcel context; the HIGH flag below owns
    // the confirm-before-pricing posture.
    // A RECORDLESS verdict (vision's multifamily read alone) still drops
    // the parcel-wide analysis (pre-push codex P1 r13).
    // blankUnitScopedGroundsAndSize (shared with the commercial suite lane
    // above — primary review of PR #4840 r5 P1) does the sqft/lot/stories/
    // pool/buildingCount blanking + the _unitVerifiedSaved capture the HIGH
    // flag below reads.
    // A stacked condo unit keeps its own county sq ft when that record
    // measures the unit (unitSqFtKept, #4862).
    if (rc) rc = blankUnitScopedGroundsAndSize(rc, { keepSquareFootage: unitSqFtKept });
    ai = null;
  }
  ai = repairDecimalAiConfidence(ai);
  const footprintTurf = computeFootprintTurf(rc);
  const { waterProximity, waterDistance, waterSource } = resolveEnrichedWaterSignals(rc, ai);
  const imperviousSurfacePercent = firstNonNegativeNumber(
    ai?.imperviousSurfacePercent,
    ai?.imperviosSurfacePercent
  );

  // New-construction / weak-record fallback: surface a satellite-detected
  // townhome/condo when no authoritative source pinned the type. For fresh
  // lookups the route already applied this before the turf cap; the call here
  // is idempotent and covers cache-hit + standalone callers. The rc-null branch
  // can't carry evidence, so it only seeds the displayed type.
  const appliedVisionType = earlyAppliedVisionType || applySatelliteAttachmentType(rc, ai);
  // Read BEFORE the unit reset dropped the analysis, so a recordless unit
  // lookup keeps displaying the Condo its verdict priced.
  const visionPropertyType = appliedVisionType || recordlessVisionType;

  // On a RESIDENTIAL profile, never surface a record propertyType that
  // normalizes to commercial (an untrusted "Multifamily"/"Commercial" alias the
  // guard already refused to classify on). Left in place it would
  // re-commercialize the profile at pricing time — isCommercialProfile runs
  // normalizePricingPropertyType(profile.propertyType) and treats a commercial
  // string as authoritative — undoing detectCategory's guard (codex P1). The
  // raw value stays visible for the operator via profile.fieldEvidence
  // .propertyType (which already carries the field-verify flag).
  const residentialDisplayType = residentialUnitLookup
    // One unit inside an apartment/condo building. The estimator's
    // pricing-safe vocabulary has no bare "apartment" entry; an unknown
    // floor falls to the conservative condo_ground default the engine's
    // source arbitration also uses (the HIGH flag below asks for the
    // floor). 'Condo' is the client's display label for that key.
    ? 'Condo'
    : (rc?.propertyType && normalizePricingPropertyType(rc.propertyType) !== 'commercial')
      ? rc.propertyType
      // Gate ON: with no record and no confident vision type there is no
      // classification — surface 'Unknown' (observable, recoverable)
      // instead of a plausible-but-wrong 'Single Family'. Pricing paths
      // normalize Unknown to the same neutral default dollars; only the
      // LABEL stops lying (owner ruling 2026-08-11).
      : (visionPropertyType || (unitScopeGuardrailsEnabled() ? 'Unknown' : 'Single Family'));

  // County-facts turf prior: vision produced no turf number (satellite miss,
  // obstructed imagery, brand-new construction) but the county roll gave
  // lot + building + assessed impervious. Seed the estimate at
  // TURF_COUNTY_PRIOR_RATIO × that ceiling instead of leaving 0 — the
  // pricing engine's lot-based fallback otherwise prices near the ceiling
  // itself. Never silent: a HIGH-priority verify flag rides with it below.
  // An EXPLICIT vision 0 (paved / artificial / no-lawn property) is a real
  // measurement, not a miss — it must never be overwritten (codex P2).
  const visionTurfSf = firstNonNegativeNumber(ai?.estimatedTurfSf);
  const visionTurfKnown = visionTurfSf !== undefined;
  // Trusted = county-complete AND county-sourced dimensions — see
  // trustedCountyTurfCeiling. Anything weaker stays on the existing
  // fallback/verify path (codex P2s).
  const countyCeiling = trustedCountyTurfCeiling(rc);
  // Commercial profiles get the same county-facts prior under the same trust
  // bar: an association's or warehouse's grounds are the CUSTOMER'S grounds,
  // and vision-only turf left commercial lawn/mosquito pricing with nothing
  // when satellite imagery missed. The shared-turf type exclusion is a
  // residential concern (a condo UNIT doesn't own the lawn) — a commercial
  // profile IS the association/owner, so it doesn't apply there.
  //
  // One predicate for every per-parcel county turf bound (the prior, the
  // ceiling the engine caps against, and the vision-only verify flag below):
  // a shared-turf type's treatable lawn legitimately spans beyond its own
  // parcel, so a per-parcel bound neither seeds nor caps nor cross-checks it.
  //
  // The exemption may only key off a TRUSTED type — same evidence bar as
  // applyParcelTurfBound (codex #3224 P1): an unverified listing "Townhome"
  // on county-verified dimensions must not lift the bound AND its review
  // marker; distrusted types keep the bound, the conservative direction. A
  // record-less profile's shared-turf display type is satellite-derived
  // (visionPropertyType), which the parcel-cap exemplar trusts by design.
  const sharedTurfDisplayType = SHARED_TURF_TYPE_RE.test(String(residentialDisplayType).toUpperCase());
  const sharedTurfTypeTrusted = sharedTurfDisplayType && (
    !rc
    || String(rc?._fieldEvidence?.propertyType?.sourceType || '').toLowerCase() === 'satellite'
    || recordCommercialSignalTrusted(rc)
  );
  const parcelTurfBoundApplies = commercialProfile || !sharedTurfTypeTrusted;
  const countyTurfPriorSf = (
    !visionTurfKnown
    // A stale-imagery conflict cleared the vision fields, but seeding the
    // ratio prior would just trade one unsupported point estimate for
    // another — the default lot ladder (with its verify flag) is the
    // documented fallback there.
    && !imageryUnobservable
    && !turfCountyPriorDisabled()
    && countyCeiling
    && countyCeiling.turfSf >= TURF_COUNTY_PRIOR_MIN_CEILING_SF
    && parcelTurfBoundApplies
  ) ? Math.round(countyCeiling.turfSf * TURF_COUNTY_PRIOR_RATIO) : null;

  // The campus parcel reaches the flag copy only for an opted-in caller with
  // the identity gate live: the shared record carries the parent parcel
  // before the route strips it, and a public profile must not name it.
  const campusParcel = options.commercialSuiteSizing === true && lookupBusinessIdentityLive() ? campusParcelMeta(rc) : null;
  const flagsFor = (record) => withNewHomeSizeFlag(buildFieldVerifyFlags(record, ai, addressAudit, { parcelTurfBoundApplies, residentialUnitLookup: unitLookup, commercialProfile, campusParcel }), record);
  let fieldVerifyFlags = flagsFor(rc);
  // No permit or plat-median size for a unit, a business or an unconfirmed address.
  const estimatesWithheld = unitLookup || commercialProfile || fieldVerifyFlags.some((flag) => flag?.field === 'address');
  rc = recordWithNewHomeSize(rc, estimatesWithheld, lookupAddress, options);
  fieldVerifyFlags = flagsFor(rc);
  // A cached listing-size stamp reused on this profile keeps its
  // confirm-on-site flag (the fresh path adds it in applyCommercialSuiteSize).
  if (resolvedCommercialSuiteSize?.source === 'listing_verified_text' && Number(resolvedCommercialSuiteSize.value) > 0) {
    fieldVerifyFlags.push(listingSizeVerifyFlag(resolvedCommercialSuiteSize));
  }
  // Permit building facts for the profile (R2-B): undefined = no stamp,
  // null = withheld (unit lookup, commercial, unconfirmed address, size
  // known, gate off), object = usable estimate. A permit story count fills
  // an EMPTY record count only, so a looked-up or verified count never moves.
  const permitFacts = rc?._permitBuildingFacts === undefined ? undefined : (estimatesWithheld ? null : permitBuildingFactsEstimate(rc));
  const permitStories = !(Number(rc?.stories) > 0) && Number(permitFacts?.stories) >= 1 ? Number(permitFacts.stories) : null;
  const homeStories = rc?.stories || permitStories || 1;
  if (residentialCondoUnitLookup) {
    // One propertyType flag per profile: win/loss tallies every flag, so a
    // source-conflict warning on the same field would double-count (codex
    // r1 P2). The unit explanation carries the confirm-before-pricing ask.
    // Its provenance ask (satellite-promoted type, conflicting sources —
    // "is this really a condo?") is merged in, never dropped (codex r3 P2).
    const priorTypeReasons = [];
    for (let i = fieldVerifyFlags.length - 1; i >= 0; i -= 1) {
      if (fieldVerifyFlags[i]?.field !== 'propertyType') continue;
      if (fieldVerifyFlags[i].reason) priorTypeReasons.unshift(fieldVerifyFlags[i].reason);
      fieldVerifyFlags.splice(i, 1);
    }
    const typeProvenance = priorTypeReasons.length ? ` Also confirm the type itself: ${priorTypeReasons.join(' ')}` : '';
    fieldVerifyFlags.push({
      field: 'propertyType',
      reason: `Unit address in a stacked condo building — quoted as ONE condo unit (single level, no lot, no pool assumed). The building's story count, the community pool, and every satellite read (turf, landscape, water) describe the whole parcel and were dropped. Confirm the unit's floor (upper floors price as Condo — Upper)${unitSqFtKept ? ' and its sq ft' : ', and get the unit\'s own sq ft from the customer'}.${typeProvenance}`,
      priority: 'HIGH',
    });
  }
  if (rc?._unitFolio?.status === 'multiple_unit_matches' && condoUnitFolioEnabled()) {
    fieldVerifyFlags.push({
      field: 'squareFootage',
      reason: `The unit number matches ${Number(rc._unitFolio.candidates) > 1 ? `${rc._unitFolio.candidates} ` : 'several '}county unit records at this address (the same unit number in more than one building), so the unit's own county record could not be picked. Confirm the building and the unit's sq ft with the customer.`,
      priority: 'HIGH',
    });
  }
  if (residentialUnitLookup) {
    const wholeUnits = verifiedUnitCountOf(rc) ?? Math.max(Number(rc?.unitCount) || 0, Number(rc?._parcel?.residentialUnits) || 0);
    // Name what a person's earlier field-verified save holds on this unit
    // address — not auto-applied (it may be the building's figure saved
    // under the unit address), so the operator confirms and enters it.
    const saved = rc?._unitVerifiedSaved || {};
    const keptVerified = [
      saved.squareFootage ? `${saved.squareFootage.toLocaleString()} sq ft` : null,
      saved.stories ? `${saved.stories} stor${saved.stories === 1 ? 'y' : 'ies'}` : null,
    ].filter(Boolean);
    fieldVerifyFlags.push({
      field: 'propertyType',
      reason: `Unit address inside a${wholeUnits > 1 ? ` ${wholeUnits.toLocaleString()}-unit` : 'n'} apartment/condo building — quoted as ONE residential unit (condo pricing, ground floor, single level, no lot, no pool assumed), not the whole property. Confirm the floor, and get the unit's own sq ft from the customer: the building's sq ft, lot, story count, pool, and every satellite read were dropped as parcel-wide${keptVerified.length ? `; a field-verified ${keptVerified.join(' and ')} is saved on this unit address but was NOT applied — enter it if it is the unit's own figure` : ''}. Quote the whole property only if the association, complex owner, or property manager is the customer`,
      priority: 'HIGH',
    });
  }
  if (commercialSuiteDistrustedVerifiedSqft) {
    fieldVerifyFlags.push({
      field: 'squareFootage',
      reason: `A field-verified ${commercialSuiteDistrustedVerifiedSqft.toLocaleString()} sq ft is saved on this suite address, but it reads like the WHOLE BUILDING's figure (likely saved before per-suite sizing existed), not this one suite's — it was NOT applied. Confirm the suite's own square footage with the tenant and enter it, or re-verify on site.`,
      priority: 'HIGH',
    });
  }
  // Business-identity flags (empty unless an identity arrived): the
  // Places-derived commercial classification and the scope question.
  fieldVerifyFlags.push(...businessScope.flags);
  if (verifiedSizeWithheldForBuilding) {
    fieldVerifyFlags.push({
      field: 'squareFootage',
      reason: `A verified size (${verifiedSizeWithheldForBuilding.toLocaleString()} sq ft) is saved for this address, but it may be for one space, not the whole building, so it was not applied (nor a verified story count). Enter the building's square footage and confirm its stories.`,
      priority: 'HIGH',
    });
  }
  if (staleImageryConflict) {
    fieldVerifyFlags.push({
      field: 'estimatedTurfSf',
      reason: `Satellite analysis conflicts with county records — the imagery shows undeveloped land but the county assesses a ${staleImageryConflict.countySqFt.toLocaleString()} sq ft home${staleImageryConflict.yearBuilt ? ` (built ${staleImageryConflict.yearBuilt})` : ''}. Imagery is likely stale or misaligned; its turf/hardscape estimates were discarded. Confirm treatable lawn area before pricing.`,
      priority: 'HIGH',
    });
  }
  if (vacantBareLandImagery) {
    fieldVerifyFlags.push({
      field: 'estimatedTurfSf',
      reason: `Satellite imagery shows bare land and the county roll shows ${vacantBareLandImagery.landUseDescription || 'vacant land'} with no building. If a home is standing, the imagery predates it — its turf/hardscape estimates were discarded rather than priced as a no-lawn property. Confirm treatable lawn area before pricing.`,
      priority: 'HIGH',
    });
  }
  if (countyTurfPriorSf) {
    fieldVerifyFlags.push({
      field: 'estimatedTurfSf',
      reason: `No AI turf estimate — seeded ${countyTurfPriorSf.toLocaleString()} sq ft from county records (${Math.round(TURF_COUNTY_PRIOR_RATIO * 100)}% of lot − building − assessed hardscape). Verify treatable lawn area.`,
      priority: 'HIGH',
    });
  }
  // Vision turf with the county cross-check disarmed: a county SHOULD have
  // vouched for this address — either the address audit reached a county
  // roll, or the record itself carries county/cadastral provenance (fresh
  // county-backed lookups skip the audit entirely, so the audit alone would
  // miss a county record whose ceiling failed the trust bar — codex #3224
  // P1) — but no trusted county dimensions arrived, so the ceiling cap, the
  // county prior, and the exceeds-ceiling review reason all sit out and a
  // satellite overshoot prices silently at MEDIUM confidence (a transient
  // county-lookup failure priced a real lawn ~25% high on 2026-08-05).
  // Exception-based: quiet when no county signal exists at all (out-of-area
  // address, GIS outage) or when a per-parcel bound wouldn't apply anyway.
  const countyShouldHaveVouched = Boolean(addressAudit?.county) || hasCountyEvidence(rc);
  if (visionTurfKnown && visionTurfSf > 0 && !countyCeiling && parcelTurfBoundApplies
      && countyShouldHaveVouched) {
    const countyName = addressAudit?.county || rc?.county || 'county';
    fieldVerifyFlags.push({
      field: 'estimatedTurfSf',
      reason: `Treatable turf ${Math.round(visionTurfSf).toLocaleString()} sq ft is satellite-vision only — no county-verified lot/building dimensions arrived from the ${countyName} roll to cross-check it. Verify treatable lawn area before pricing lawn services.`,
      priority: 'HIGH',
    });
  }

  const landscapeComplexity = ai?.landscapeComplexity || 'MODERATE';
  const footprintSf = rc?.squareFootage
    ? Math.round(rc.squareFootage / homeStories) : 0;
  // Rough structure perimeter from the ground-floor footprint — the same
  // 4·√area·layout formula the pricing engine applies for termite bait and
  // the trenching "estimate from footprint" checkbox. Pre-fills the
  // estimator's Perimeter LF box; a field-measured value overrides it.
  const perimeterLayoutFactor =
    (landscapeComplexity === 'MODERATE' || landscapeComplexity === 'COMPLEX') ? 1.35 : 1.25;
  // Multi-building complexes (stacked-parcel association aggregates): N
  // buildings of footprint/N each have √N × the perimeter of one combined
  // slab — one 104k sf square is ~1,290 LF, but three separate buildings of
  // ~35k sf are ~2,235 LF of exterior wall to treat.
  const buildingCount = Math.max(1, Math.round(Number(rc?._parcel?.buildingCount) || 1));
  // An aggregate with UNKNOWN stories has footprintSf = the full summed
  // living area (stories defaulted to 1), which would inflate the perimeter
  // by ~sqrt(stories) on mid/high-rise associations — leave the box empty
  // for a field measurement instead of prefilling a wrong number (codex P2
  // #2721). Aggregates with a known story count (Manatee) still prefill.
  const aggregateStoriesUnknown = Boolean(rc?._parcel?.aggregated)
    && !(Number(rc?.stories) >= 1);
  // One unit inside a building has no slab, attic deck, or exterior wall of
  // its own: a kept condo unit's living area is interior floor space, so the
  // termite measurement prefills stand down (codex r2 P1). footprint /
  // footprintUnknown are NOT touched — recurring pest prices the unit's
  // living area off them, and footprintUnknown would force it to manual
  // review. The estimator suppresses its own termite autofill for a unit.
  const footprintNotDerivable = aggregateStoriesUnknown || unitLookup;
  const estimatedPerimeterLF = footprintSf > 0 && !footprintNotDerivable
    ? Math.round(buildingCount * 4 * Math.sqrt(footprintSf / buildingCount) * perimeterLayoutFactor)
    : null;
  if (aggregateStoriesUnknown && footprintSf > 0) {
    // The profile must not CLAIM a ground-floor footprint it doesn't have —
    // footprintSf here is the full summed living area (stories unknown), and
    // profile.footprint feeds pricing's footprintSqFt directly (codex P1 r3
    // #2721). Interior sqft (homeSqFt) stays: the association's total
    // interior area is the real interior-treatment work measure regardless
    // of floor count. Ground-geometry values (footprint / perimeter / attic
    // / slab) all stay empty for a field measurement, flagged HIGH.
    fieldVerifyFlags.push({
      field: 'footprint',
      reason: `Association aggregate with unknown story count — ground-floor footprint, perimeter, and slab/attic areas are not derivable from the summed ${footprintSf.toLocaleString()} sq ft interior area. Measure on site before termite/perimeter pricing.`,
      priority: 'HIGH',
    });
  }

  const profile = {
    // ── ADDRESS ──
    address: rc?.formattedAddress || '',
    lat: lat || rc?.latitude || null,
    lng: lng || rc?.longitude || null,
    county: rc?.county || '',
    zipCode: rc?.zipCode || '',

    // ── CATEGORY / TYPE ──
    category,
    propertyType: commercialProfile ? 'Commercial' : residentialDisplayType,
    isCommercial: commercialProfile,
    commercialSubtype: reconcileCommercialSuiteSubtype(commercialSubtype, resolvedCommercialSuiteSize),
    // Unit-address reclassification audit: the whole-property verdict this
    // unit lookup overrode, so a consumer can still see the building.
    residentialUnitLookup: unitLookup
      ? { wholePropertyCategory, wholePropertySubtype }
      : null,
    // Shared unit/suite-scoped signal (primary review of PR #4840 r5 P1):
    // true for EITHER a residential unit or a commercial suite lookup — the
    // client resets stale grounds fields (lot/pool/landscape) off this one
    // flag instead of duplicating residentialUnitLookup's reset logic for
    // the commercial case.
    unitScopedLookup: Boolean(unitLookup) || commercialSuiteUnitScoped,
    commercialDetectionSource: commercialProfile ? businessScope.source(resolveCommercialDetectionSource(rc, ai)) : null,
    // On an aggregate, the association total wins over the merge's
    // unitCount (shapeAsPropertyRecord seeds every record with a truthy 1,
    // so a plain fallback chain never reaches the aggregate figure when a
    // PAO record won the merge — codex P2 #2721).
    // A tech-verified count beats the aggregate: the max() below exists to
    // stop the truthy-1 seed hiding the association total, but it also let
    // a stale parcel figure survive a person's on-site correction (codex
    // P1 r5).
    unitCount: verifiedUnitCountOf(rc) ?? ((rc?._parcel?.aggregated
      ? Math.max(Number(rc?.unitCount) || 0, Number(rc._parcel.residentialUnits) || 0)
      : rc?.unitCount) || 1),
    // Stacked-parcel association aggregate: distinct unit street numbers on
    // the roll (1 when the whole association shares one address).
    buildingCount,
    // One unit resolved out of a stacked association (its own street number
    // on the shared polygon) — the association totals, for context only.
    association: rc?._parcel?.association || null,

    // ── DIMENSIONS ──
    // Commercial suite sizing: a part-building suite tenant's county sqft
    // describes the WHOLE BUILDING, never the suite — never hand that
    // number to the operator as the quotable size (the exact overquote
    // class this lane exists to end). rc.squareFootage was already zeroed
    // above for a candidate, so homeSqFt (and every ground-geometry figure
    // below — footprint, estimatedPerimeterLF, estimatedAtticSqFt,
    // estimatedSlabSqFt — all read from the SAME rc) compute to 0/null
    // here with no separate per-field override, UNLESS a stamped resolution
    // (resolvedCommercialSuiteSize — a cache hit reusing a prior lookup's
    // answer, zero network) already has the real value. A still-pending
    // candidate is filled in by applyCommercialSuiteSize once the async
    // resolver runs; suiteBuildingTotalSqFt (captured BEFORE the zeroing,
    // either way) keeps the whole-building total available for DISPLAY
    // only — deliberately NOT named `buildingSqFt`, which is a genuine
    // pricing alias elsewhere (resolvePestFootprint's explicit-footprint
    // override, several IB agent-tool/proposal fields) that must never pick
    // up this unverified whole-building total as if it were a measured
    // footprint. A non-suite lookup (residential, or a whole-building
    // commercial tenant/owner) is byte-identical to before.
    homeSqFt: resolvedCommercialSuiteSize ? resolvedCommercialSuiteSize.value : (rc?.squareFootage || 0),
    ...((commercialSuiteCandidate || resolvedCommercialSuiteSize) ? {
      suiteBuildingTotalSqFt: commercialSuiteResolvedBuildingSqft || 0,
      suiteSize: resolvedCommercialSuiteSize || null,
    } : {}),
    // Internal only — never read by a consumer; applyCommercialSuiteSize
    // deletes this before the profile reaches the client.
    _commercialSuiteCandidate: commercialSuiteCandidate,
    // Admin-only business-identity fields (serviceScopeDecision,
    // serviceScopeQuestion, businessIdentity); {} unless an identity arrived.
    ...businessScope.profileFields,
    lotSqFt: rc?.lotSize || 0,
    // Machine-readable twin of the vacantParcel verify flag (vacant roll
    // parcel, no building record — possibly new construction) — consumers
    // that would otherwise trust the defaulted dimensions can see they're
    // placeholders.
    unassessedVacantParcel: detectUnassessedVacantParcel(rc) ? true : undefined,
    // Plat-median size ESTIMATE for that vacant window — the only sourced
    // size signal while the roll carries no building. Exposed beside
    // homeSqFt (which stays 0) so the client can prefill the estimator with
    // it and label it as an estimate, instead of the silent 2,000 sq ft
    // default. A unit-inside-a-building lookup never carries one (its
    // parcel dims were dropped on purpose), and neither does an address the
    // audit could not confirm — a median for a possibly wrong parcel must
    // not reach any consumer (admin prefill or the call estimator).
    // Three states, and consumers rely on the difference: an object (usable
    // estimate), null (a stamp exists but the profile WITHHELD it — unit
    // lookup, unconfirmed address, thin sample, no longer unassessed), or
    // undefined (the record carries no stamp at all — rows cached before the
    // stamp existed — so there was nothing to judge and the call estimator
    // keeps its own direct dig).
    // A commercial profile never carries one either: neighboring HOMES say
    // nothing about a building's area (the UI relabels the field).
    subdivisionMedian: rc?._subdivisionMedian === undefined ? undefined : (estimatesWithheld ? null : subdivisionMedianEstimate(rc)),
    // The home's own building permit (address-match R2-B): same three states
    // and the same withholding as subdivisionMedian. The admin tool prefills
    // from it ahead of the plat median; the engine prices it as a fallback
    // source (yellow lane). Beside an EMPTY homeSqFt, or as the homeSqFt that
    // replaced a web size (homeSizeChoice).
    permitBuildingFacts: permitFacts,
    // Which source a new home's size came from, and what the web said.
    homeSizeChoice: rc?._homeSizeChoice,
    // Machine-readable twin of the parkParcel verify flag (multi-situs master
    // parcel — land-lease mobile-home park or similar; the roll vouches for
    // the address but not for any per-unit dimension).
    multiSitusMasterParcel: detectMultiSitusMasterParcel(rc) ? true : undefined,
    stories: homeStories,
    // Provenance for the `stories` value so the client can decide whether to
    // amber-nudge the estimator to eyeball the photos. 'ai' = verified public
    // record/search source; 'permit' = the home's own building permit filled
    // an empty count (R2-B); 'default' = nobody knew, we fell back to 1.
    storiesSource: permitStories ? 'permit' : (rc?._storiesSource || (rc?.stories ? 'ai' : 'default')),
    footprint: resolvedCommercialSuiteSize ? resolvedCommercialSuiteSize.value : (aggregateStoriesUnknown ? 0 : footprintSf),
    // Machine-readable twin of the HIGH footprint flag: BOTH the estimator's
    // termite autofill and calculatePropertyProfile re-derive a footprint
    // from homeSqFt/stories when footprint is 0, which would resurrect the
    // summed-living-area slab this suppression exists to prevent (codex P1
    // r4 #2721). Consumers skip derivation when this is set.
    // A sized suite's footprint is the suite's own (single-story basis), not
    // the aggregate's unknown-stories ground floor — never flag it unknown.
    footprintUnknown: (!resolvedCommercialSuiteSize && aggregateStoriesUnknown) || undefined,
    // Rough pre-fills for the estimator's termite measurement boxes: the
    // attic deck and the slab both approximate the ground-floor footprint
    // (top floor ≈ footprint on equal-floor homes). Published under
    // estimated* names — like estimatedTurfSf / estimatedBedAreaSf — so
    // translateV2CallToV1Input never forwards them as authoritative
    // property measurements: headless pricing keeps the quote-required
    // gates for trenching/pre-slab, and these reach pricing only through
    // the operator-visible, editable boxes (manual entries override).
    estimatedPerimeterLF,
    // Same stories guard as the perimeter: an unknown-stories aggregate's
    // footprintSf is the FULL summed living area — a 100k+ sf attic/slab
    // prefill in the termite boxes would be wildly wrong (codex P2 r2).
    estimatedAtticSqFt: footprintSf > 0 && !footprintNotDerivable ? footprintSf : null,
    estimatedSlabSqFt: footprintSf > 0 && !footprintNotDerivable ? footprintSf : null,

    // ── CONSTRUCTION (merged property record + satellite AI) ──
    yearBuilt: rc?.yearBuilt || null,
    constructionAge: classifyAge(rc?.yearBuilt),
    constructionMaterial: mergeField(
      rc?.constructionMaterial, ai?.constructionVisible, 'UNKNOWN'
    ),
    foundationType: inferFoundation(rc, ai),
    // The WDO price reads these (owner 2026-11-26): true only when the property RECORD supplies the value with no weak-evidence mark.
    // Satellite-only, merged-weak or missing values are false; a profile with no stamp reads untrusted.
    constructionTrusted: structuralFactIsRecordBacked({ record: rc, field: 'constructionMaterial' }),
    foundationTrusted: structuralFactIsRecordBacked({ record: rc, field: 'foundationType' }),
    roofType: mergeField(rc?.roofType, ai?.roofMaterial, 'UNKNOWN'),
    // Roof-style evidence for a later barrel-vs-flat tile price (owner
    // 2026-11-19). Read-only: the county's own words (roofType above folds
    // them into TILE), the style hint derived from them, and the photo's
    // style read (only meaningful beside a TILE read). Nothing prices off these.
    ...roofStyleEvidence(rc, ai),
    garageType: rc?.garageType || '',
    garageSpaces: rc?.garageSpaces || 0,
    hasAttachedGarage: detectAttachedGarage(rc),
    // County-assessed detached/waterfront structures (extra-features roll;
    // tri-state, null = roll not parsed). Evidence-only: pricing modifiers
    // are untouched — pestGarageAdj still keys on the ATTACHED-garage
    // detection; wiring detached garages or dock-confirmed water adjacency
    // into modifiers is a later, gated step.
    hasDetachedGarage: rc?.hasDetachedGarage ?? null,
    detachedGarageSqft: rc?.detachedGarageSqft || null,
    hasDock: rc?.hasDock ?? null,

    // ── POOL / LANAI ──
    // County-assessed cage sqft (extra-features roll) beats the vision guess
    // for cage size — deterministic, not inferred. Positive-only: no cage row
    // never downgrades a vision-detected cage.
    pool: mergePool(rc, ai),
    poolSource: poolSource(rc, ai),
    poolAreaSqft: rc?.poolAreaSqft || null,
    poolCageSqft: rc?.poolCageSqft || null,
    hasSpa: rc?.hasSpa === true,
    poolCage: rc?.poolCageSqft ? 'YES' : (ai?.poolCage || 'UNKNOWN'),
    poolCageSize: classifyPoolCageSize(rc?.poolCageSqft) || normalizePoolCageSize(ai?.poolCageSize, ai?.poolCage),
    poolCageSizeInferred: !rc?.poolCageSqft
      && ai?.poolCage === 'YES' && !['SMALL', 'MEDIUM', 'LARGE', 'OVERSIZED'].includes(String(ai?.poolCageSize || '').toUpperCase()),
    // GATE_CAGE_TWO_SIZES only: the four-size answer, for the website hold.
    ...(cageTwoSizesLive() ? { poolCageLegacySize: poolCageLegacySize(rc, ai) } : {}),
    // County permit evidence (positive-only; _poolPermits rides the cached
    // record). A permit proves a pool/cage the annual roll hasn't caught up
    // to; absence proves nothing — open-permit layers, new-construction-only
    // coverage, unpermitted pools, and Sarasota has no permit service.
    poolPermit: rc?._poolPermits?.poolPermit || null,
    enclosurePermit: rc?._poolPermits?.enclosurePermit || null,
    // Synced county construction evidence (Manatee ACA reports):
    // underConstruction = permit issued, no CO yet — satellite imagery may
    // predate the build; newBuild = CO within 18 months — brand-new home.
    // Evidence-only: no pricing or vision behavior keys on it here.
    constructionActivity: rc?._constructionActivity || null,

    // Per-field observation provenance (codex #3367 PR r7): this profile
    // synthesizes defaults for unobserved fields ('MODERATE' densities,
    // irrigationVisible false, the 'Single Family' display type), and a
    // pricing consumer replaying accepted-estimate evidence must be able
    // to tell an observation from a default — the synthesized value is
    // otherwise indistinguishable at the consumer boundary. True = the raw
    // record/vision evidence actually supplied the field. Built on every
    // profile build, so cache-hit rebuilds carry it without a backfill.
    _observed: {
      // Provider placeholders ('UNKNOWN') are not observations (PR r10) —
      // same knownFact rule the structural-facts consumers apply.
      propertyType: commercialProfile
        || !!(((rc?.propertyType
          && String(rc.propertyType).trim().toUpperCase() !== 'UNKNOWN'
          && normalizePricingPropertyType(rc.propertyType) !== 'commercial'))
          || visionPropertyType),
      shrubDensity: !!ai?.shrubDensity,
      treeDensity: !!ai?.treeDensity,
      landscapeComplexity: !!ai?.landscapeComplexity,
      irrigationVisible: ai?.irrigationVisible === 'YES' || ai?.irrigationVisible === 'NO',
      // Pool/cage/water synthesize display strings too ('NO', 'UNKNOWN',
      // 'NONE' — codex #3367 PR r8): observed only when the record or
      // vision actually supplied the read (poolSource null = mergePool's
      // synthesized 'NO').
      pool: poolSource(rc, ai) !== null,
      poolCage: !!rc?.poolCageSqft || !!ai?.poolCage,
      poolCageSize: !!rc?.poolCageSqft || !!ai?.poolCageSize,
      nearWater: Boolean(waterSource),
    },

    // ── LANDSCAPE (from satellite AI, with property-record cross-ref) ──
    shrubDensity: ai?.shrubDensity || 'MODERATE',
    treeDensity: ai?.treeDensity || 'MODERATE',
    landscapeComplexity,
    estimatedPalmCount: ai?.estimatedPalmCount || 0,
    // Field-level confidence behind the winning palm count (stamped by
    // mergeAiAnalyses) — same contract as tree count / bed area below.
    palmCountConfidence: ai?._palmCountConfidence,
    estimatedTreeCount: ai?.estimatedTreeCount || 0,
    // Field-level confidence behind the winning tree count (stamped by
    // mergeAiAnalyses) — same contract as bedAreaConfidence below.
    treeCountConfidence: ai?._treeCountConfidence,
    estimatedBedAreaSf: ai?.estimatedBedAreaSf,
    // Shrub/hedge line length the aerial read (owner 2026-10-21): captured
    // and persisted for the spray-volume material model; NOT a pricing input.
    // A null / blank read stays ABSENT — Number(null) is 0, which would
    // record "no hedges" for an unmeasured parcel (Codex #6398 r6).
    estimatedHedgeLinearFt: (() => {
      const raw = ai?.estimatedHedgeLinearFt;
      if (raw === null || raw === undefined || String(raw).trim() === '') return undefined;
      const n = Number(raw);
      return Number.isFinite(n) && n >= 0 ? n : undefined;
    })(),
    // Field-level confidence behind the winning bed-area value (stamped by
    // mergeAiAnalyses) — the trust predicate requires it; the blended
    // aiConfidence can be held above the floor by providers that never
    // reported a bed area.
    bedAreaConfidence: ai?._bedAreaConfidence,
    shadeCoveragePercent: ai?.shadeCoveragePercent || 0,

    // ── TURF ──
    imperviousSurfacePercent,
    imperviosSurfacePercent: imperviousSurfacePercent,
    estimatedTurfSf: (visionTurfKnown ? visionTurfSf : countyTurfPriorSf) || 0,
    // 'vision' = satellite estimate (including an explicit 0 — a measured
    // no-lawn property); 'county_prior' = seeded from the county ceiling
    // (see countyTurfPriorSf above); 'none' = no basis — pricing falls back
    // to its lot-based estimate.
    turfSource: visionTurfKnown ? 'vision' : (countyTurfPriorSf ? 'county_prior' : 'none'),
    // Machine-readable twin of the stale-imagery verify flag (like
    // unassessedVacantParcel): 'unobservable' = the vision area fields were
    // discarded by the conflict guard, so the lot-based fallback everything
    // now shows is a heuristic, not a measurement — consumers must keep the
    // confirm-before-pricing posture. Absent on normal profiles; an explicit
    // vision 0 with the structure visible is a real measurement and never
    // carries this.
    turfObservation: imageryUnobservable ? 'unobservable' : undefined,
    countyPhotoLawn: suggestedCountyPhotoLawn(staleImageryConflict, rc),
    turfReason: staleImageryConflict ? 'county_structure_vision_bare_land_conflict'
      : (vacantBareLandImagery ? 'vacant_roll_bare_land_imagery' : undefined),
    countyTurfPriorSf,
    // TRUSTED ceiling (county-complete + county-sourced dims) — feeds the
    // exceeds-ceiling review reason AND rides into the pricing engine, where
    // computeTurfArea uses it as the plausible-max cap on a vision estimate
    // (the in-engine heuristic derives footprint from living area and
    // guesses hardscape, so this bound is tighter and better-sourced). Null
    // when the facts are too weak to judge against (codex P3) or the type's
    // lawn legitimately spans beyond its own parcel (shared-turf types —
    // same predicate as the county prior, so the exemptions can't drift).
    countyTurfCeilingSf: countyCeiling && parcelTurfBoundApplies ? countyCeiling.turfSf : null,
    // Shadow comparison fields — see computeFootprintTurf. Not a pricing
    // input; estimatedTurfSf above remains the engine's turf source.
    footprintTurfSf: footprintTurf ? footprintTurf.turfSf : null,
    footprintTurfParts: footprintTurf ? footprintTurf.parts : null,
    turfCappedToParcel: ai?.turfCappedToParcel === true,
    _turfPreCapSf: ai?._turfPreCapSf,
    turfCondition: ai?.turfCondition || 'UNKNOWN',
    possibleGrassType: ai?.possibleGrassType || 'UNKNOWN',

    // ── PARCEL (GIS match, when available) ──
    parcel: rc?._parcel ? {
      parcelId: rc._parcel.parcelId,
      county: rc._parcel.county,
      areaSqft: rc._parcel.polygonAreaSqft || rc._parcel.lotSqft || null,
      // County-attested unit count. The top-level unitCount only promotes
      // the parcel figure on association aggregates (changing it globally
      // would move commercial per-unit pricing), but the public-quote
      // unit-suffix guard needs the attested count for the 2–4-unit parcels
      // detectCategory now classifies residential — without it a "Unit B"
      // lead at a duplex would price off the whole building's sqft.
      // A technician's verified count corrects THIS signal too (codex P1
      // r7): unitOnMultiUnitParcelForcesSiteQuote maxes it with the
      // top-level count, so a stale county 48 would keep forcing every
      // unit-address quote into the site-confirmed path after a verified
      // 48→1 correction. (verifiedUnitCountOf is null on aggregated
      // records, so association parcels keep their aggregate figure.)
      residentialUnits: verifiedUnitCountOf(rc) ?? (Number(rc._parcel.residentialUnits) || null),
      source: 'fdor_cadastral',
    } : null,

    // ── BED MATERIAL ──
    bedMaterial: ai?.bedMaterial || 'UNKNOWN',
    mulchBeds: ai?.mulchBeds === 'YES',
    rockBeds: ai?.rockBeds === 'YES',

    // ── DRIVEWAY ──
    largeDriveway: ai?.largeDriveway === 'YES',
    drivewaySurfaceType: ai?.drivewaySurfaceType || 'UNKNOWN',

    // ── FENCING ──
    fenceType: ai?.fenceType || 'UNKNOWN',

    // ── WATER ──
    nearWater: waterProximity,
    waterProximity,
    waterDistance,
    waterSource,
    waterGis: rc?._waterGis || null,
    // FEMA NFHL flood-zone evidence (cached with the record). SFHA now feeds
    // inferFoundation (its documented "properties in flood zones" exception)
    // CONSERVATIVELY: an SFHA zone downgrades an unknown foundation slab->UNKNOWN
    // to raise a field-verify flag, but UNKNOWN leaves every termite/WDO
    // modifier unchanged — no automatic pricing movement until a tech confirms.
    floodZone: rc?._floodZone?.floodZone || null,
    floodZoneSubtype: rc?._floodZone?.floodZoneSubtype || null,
    inSpecialFloodHazardArea: rc?._floodZone?.sfha ?? null,

    // ── ENVIRONMENT ──
    woodedAdjacency: ai?.woodedAdjacency || 'NONE',
    irrigationVisible: ai?.irrigationVisible === 'YES',
    vegetationOnStructure: ai?.vegetationOnStructure || 'NONE',
    outbuildingCount: ai?.outbuildingCount || 0,
    maintenanceCondition: ai?.maintenanceCondition || 'UNKNOWN',

    // ── PEST PRESSURE ──
    overallPestPressure: ai?.overallPestPressureEstimate || 'MODERATE',
    pestPressureFactors: ai?.pestPressureFactors || [],

    // ── OWNER / SALE ──
    ownerType: rc?.ownerType || null,
    isRental: rc?.ownerType === 'Organization',
    lastSaleDate: rc?.lastSaleDate || null,
    lastSalePrice: rc?.lastSalePrice || null,
    isNewHomeowner: isRecentPurchase(rc?.lastSaleDate, 6),
    yearsOwned: yearsFromDate(rc?.lastSaleDate),

    // ── AVM (deprecated; no valuation provider in the AI-search path) ──
    estimatedValue: avm?.price || null,
    estimatedValueLow: avm?.priceRangeLow || null,
    estimatedValueHigh: avm?.priceRangeHigh || null,
    avmComparables: avm?.comparables || 0,

    // ── HOA ──
    hoaFee: rc?.hoaFee || null,
    isHOA: !!(rc?.hoaFee && rc.hoaFee > 0),

    // ── TAX (landscaping investment proxy) ──
    taxImprovementValue: extractLatestTax(rc?.taxAssessments, 'improvement'),
    taxLandValue: extractLatestTax(rc?.taxAssessments, 'land'),
    improvementToLandRatio: calcImprovementRatio(rc?.taxAssessments),

    // ── SERVICE ZONE ──
    serviceZone: detectServiceZone(lat, lng),

    // ── PRICING MODIFIERS (pre-computed) ──
    modifiers: {
      // Pest: yearBuilt modifier
      pestAgeAdj: calcPestAgeModifier(rc?.yearBuilt),
      // Pest: construction material modifier
      pestConstructionAdj: calcConstructionModifier(
        mergeField(rc?.constructionMaterial, ai?.constructionVisible, 'UNKNOWN')
      ),
      // (pestGarageAdj retired 2026-12-01 — county records returned 0/1,516 attached garages)
      // (rodentRoofAdj retired 2026-08-29 — bracket pricing ignores roof type)
      // Termite: construction vulnerability
      termiteConstructionMult: calcTermiteConstructionMult(
        mergeField(rc?.constructionMaterial, ai?.constructionVisible, 'UNKNOWN')
      ),
      // Termite: foundation modifier
      termiteFoundationAdj: calcFoundationTermiteAdj(inferFoundation(rc, ai)),
      // WDO: inspection time modifier
      wdoTimeMult: calcWDOTimeMult(
        mergeField(rc?.constructionMaterial, ai?.constructionVisible, 'UNKNOWN'),
        inferFoundation(rc, ai)
      ),
      // Mosquito: graduated water multiplier retired 2026-12-01 ("mosquito flat 10");
      // flat +10% applies in service-pricing.js from waterProximity/waterDistance/hasDock.
      mosquitoWaterMult: 1.0,
      // Lawn: impervious surface correction
      turfCorrectionFactor: imperviousSurfacePercent !== undefined
        ? (100 - imperviousSurfacePercent) / 100
        : 0.80,
      // Overall pest pressure multiplier
      pestPressureMult: calcPestPressureMult(ai?.overallPestPressureEstimate),
    },

    // ── CONFIDENCE ──
    aiConfidence: ai?.confidenceScore || 0,
    propertyDataQuality: rc?._dataQuality || buildFallbackPropertyDataQuality(rc),
    fieldEvidence: rc?._fieldEvidence || {},
    propertySources: rc?._aiSources || [],
    propertyProviders: rc?._aiProviders || [],
    analysisNotes: ai?.analysisNotes || '',
    addressAudit,
    // How the typed address was vouched for: 'audited' (the county roll
    // answered the house-number audit — match or not, see addressAudit),
    // 'county_record' (a county/parcel-backed record whose own house
    // number agrees with the typed one, so the audit was skipped), or
    // 'unanswered' (no county signal at all — outage, out-of-area). The
    // quote intake clears a prior address flag only on the first two;
    // an unanswered profile must not erase an earlier warning.
    addressVerdict: addressAudit ? 'audited' : (countyRecordVouchesTypedNumber(lookupAddress, rc) ? 'county_record' : 'unanswered'),
    fieldVerifyFlags,

    // ── DATA SOURCE TRACKING ──
    dataSources: {
      propertyRecord: !!rc,
      rentcast: !!rc,
      satellite: !!(ai),
      aiAnalysis: !!(ai?.confidenceScore),
      fieldEvidence: !!(rc?._fieldEvidence && Object.keys(rc._fieldEvidence).length),
    }
  };

  // Palm-count prefill verdict, computed HERE so the trust rule keeps one
  // home (services/lookup-confidence) — the estimator pages only read the
  // boolean. Requires the fieldVerifyFlags above (wrong-premise 'address'
  // flags veto it) and the field-level palmCountConfidence stamp; a
  // distrusted count leaves the estimator's palm field EMPTY for the
  // operator to count, instead of prefilling garbage that would ride the
  // service-line override into per-palm pricing.
  // Stamped ONLY when the field-level confidence exists: cached lookups
  // merged before the stamp shipped rebuild through here too, and stamping
  // their absent confidence as an explicit `false` would suppress every
  // cached address's prefill for the cache lifetime — the exact
  // legacy-preservation the client contract promises (`!== false`). A
  // legacy payload simply carries NO verdict; fresh merges always stamp a
  // positive count, so every new lookup gets one.
  // A positive count only: palmCountTrusted is the PREFILL verdict, and a
  // stamped zero (a real "no palms" read) has no count to prefill, so it keeps
  // carrying no verdict, exactly as before the zero was stamped.
  if (Number.isFinite(Number(profile.palmCountConfidence)) && Number(profile.estimatedPalmCount) > 0) {
    profile.palmCountTrusted = lookupPalmCountIsTrustworthy(profile);
  }

  // The number the pricing engine will actually use on this profile if the
  // operator leaves Confirmed Sq Ft blank (codex P1 r1 + pre-push P1 r3
  // #3098). Faithfulness is structural, not approximated: the profile goes
  // through the SAME translateV2CallToV1Input boundary /calculate-estimate
  // uses, with the one client-side transform doGenerate always applies —
  // a blank bed-area field lands as estimatedBedAreaSf 0 — folded in
  // (that explicit 0 flips computeTurfArea from the legacy fallback onto
  // the plausible-max-capped lot ladder, a materially different number).
  // The client's lot-estimate fallback displays this when the conflict
  // guard fired, and re-asks /turf-preview (same computation) as the form
  // is edited. Fail-open: a preview miss leaves the client on its own
  // heuristic rather than breaking the profile.
  if (imageryUnobservable) {
    try {
      const previewProfile = {
        ...profile,
        estimatedBedAreaSf: Number(profile.estimatedBedAreaSf) || 0,
      };
      delete previewProfile.measuredTurfSf;
      const enginePreview = calculatePropertyProfile(translateV2CallToV1Input(previewProfile, [], {}));
      const previewSf = Number(enginePreview?.lawnSqFt);
      // Zero is a REAL engine answer (footprint + hardscape can consume the
      // lot) — null means only "could not compute" (codex P2 r4 #3098).
      profile.turfFallbackPreviewSf = Number.isFinite(previewSf) && previewSf >= 0
        ? Math.round(previewSf)
        : null;
    } catch (err) {
      logger.warn('[property-lookup] stale-imagery turf preview failed', { error: err.message });
      profile.turfFallbackPreviewSf = null;
    }
  }

  // Shadow signal comparing the VISION estimate against the deterministic
  // county-facts ceiling (a county-prior seed would compare the ceiling with
  // itself and pollute the series). Judged 2026-07-09 across 95 lookups
  // (median −46%) — kept running so the ratio can be re-checked over time.
  // Coarse fields only (no address/parcel values — PII rule).
  if (footprintTurf && !commercialProfile && visionTurfSf > 0) {
    const deltaPct = Math.round(
      ((visionTurfSf - footprintTurf.turfSf) / Math.max(footprintTurf.turfSf, 1)) * 1000,
    ) / 10;
    logger.info('[turf-footprint] shadow comparison', {
      footprintTurfSf: footprintTurf.turfSf,
      estimatedTurfSf: visionTurfSf,
      deltaPct,
      imperviousKnown: footprintTurf.parts.imperviousKnown,
      county: profile.county || null,
    });
  }

  return profile;
}

// Commercial suite sizing (owner ruling 2026-09-25,
// server/services/commercial-suite-size/) — the async half of the
// candidate buildEnrichedProfile stashes on `_commercialSuiteCandidate`.
// Mutates `profile` in place (homeSqFt / suiteSize / commercialSubtype) and
// ALWAYS deletes the candidate marker so it never reaches the client, win
// or lose. `opts.skipWebSearch` keeps the cached-lookup rebuild path fast
// (see buildResultFromCachedLookup) — the DBPR leg is cheap once its 24h
// in-process cache is warm, but a multi-second web-search call on every
// cache hit would defeat the point of caching.
// The unit an address names, compared designator-free ("Unit 102" ===
// "#102"). Null when the address names no unit.
function suiteUnitKey(address) {
  try {
    const { suiteAddressParts } = require('../services/commercial-suite-size/address-parts');
    const { normalizeUnitValue } = require('../services/commercial-suite-size/dbpr-food-license');
    return normalizeUnitValue(suiteAddressParts(address).unit);
  } catch {
    return null;
  }
}

// Only SOURCED sizes are pinned to the cache row — a type default is a
// guess (cold DBPR cache, resolver miss) and pinning it would stop every
// later cache hit from upgrading to a license size until the row expires.
const PERSISTED_SUITE_SIZE_SOURCES = new Set(['license_seats', 'listing_verified_text']);

// A cached row whose listing-size stamp aged out and has not been re-read in
// the last 30 days: the next cache hit re-reads the listing once.
const LISTING_REFRESH_RETRY_MS = 30 * DAY_MS;
function listingStampNeedsRefresh(record, unitKey, now = Date.now()) {
  const stamp = record?._commercialSuiteSize;
  if (!lookupListingSizeLive() || !stamp || stamp.source !== 'listing_verified_text') return false;
  // The stamp is for THIS unit only: an aggregate row served for another
  // unit neither refreshes nor marks it.
  if (!stamp.unitKey || stamp.unitKey !== unitKey) return false;
  if (commercialSuiteSizeStampIsFresh(stamp, now)) return false;
  const checkedAt = Date.parse(stamp.refreshCheckedAt);
  return !(Number.isFinite(checkedAt) && now - checkedAt < LISTING_REFRESH_RETRY_MS);
}

// The field-verify flag a listing suite size (PR 5b) always carries, fresh
// or reused from the cached stamp: a published figure, not a measurement.
function listingSizeVerifyFlag(suiteSize) {
  return {
    field: 'homeSqFt',
    reason: `Suite size ${Number(suiteSize.value).toLocaleString('en-US')} sq ft read from a public listing${suiteSize.url ? ` (${suiteSize.url})` : ''} — confirm on site before pricing`,
    priority: 'MEDIUM',
    ...(suiteSize.url ? { url: suiteSize.url } : {}),
  };
}

// The matched listing's suite and name, as hints for the suite-size match —
// only for a staff-confirmed business suite at an address with no typed unit.
function businessSuiteHints(lookupAddress, options) {
  const matched = options.businessIdentity?.matched;
  if (options.businessScope?.decision !== BUSINESS_SCOPE.SUITE || !matched || suiteUnitKey(lookupAddress)) return {};
  return { unitHint: matched.subpremise || null, businessNameHint: matched.name || null };
}

async function applyCommercialSuiteSize(profile, opts = {}) {
  if (!profile) return profile;
  const candidate = profile._commercialSuiteCandidate;
  delete profile._commercialSuiteCandidate;
  // cacheOnly (the public-quote latency-bound path): reuse a persisted
  // stamp only — buildEnrichedProfile already did that synchronously above;
  // a candidate surviving to here means the cached row carries none (or an
  // expired one). Never spend so much as a synchronous DBPR match here.
  if (!candidate || opts.cacheOnly) return profile;
  try {
    const suiteSize = await resolveSuiteSizeForCandidate(candidate, opts);
    if (suiteSize && Number(suiteSize.value) > 0) applyResolvedSuiteSize(profile, suiteSize);
  } catch (err) {
    logger.warn(`[property-lookup] commercial suite size resolve failed: ${err.message}`);
  }
  return profile;
}

async function resolveSuiteSizeForCandidate(candidate, opts) {
  const { resolveCommercialSuiteSize } = require('../services/commercial-suite-size');
  const { suiteAddressParts } = require('../services/commercial-suite-size/address-parts');
  const parts = suiteAddressParts(candidate.address);
  // A listing size needs a suite the operator TYPED. A unit known only from
  // the Places listing (unitHint) may match a license row, but it never
  // starts the listing leg: a size read and stored on a Places-supplied
  // unit would be Places content kept by another name.
  const hintedUnitOnly = Boolean(candidate.unitHint) && !parts.unit;
  const suiteSize = await resolveCommercialSuiteSize({
    address: hintedUnitOnly ? { ...parts, unit: candidate.unitHint } : parts,
    phone: null,
    // The point of this lane is discovering the business FROM the address —
    // no hint is typed in by the operator here; a staff-confirmed listing
    // supplies its own name (businessSuiteHints).
    businessNameHint: candidate.businessNameHint || null,
    commercialRiskType: null,
    commercialSubtype: candidate.commercialSubtype,
  }, hintedUnitOnly ? { ...opts, skipListing: true } : opts);
  // The listing's name was a hint for the match only. Unless a public record
  // (a license row) vouched for the result, the resolver just echoes the
  // hint back as businessName — and the suite size is stored, so the echo is
  // dropped: nothing from Places is saved. Only the license names the
  // business itself; a listing size (PR 5b) is persisted too but carries no
  // name of its own, so the hint is stripped there as well.
  const licenseNamed = suiteSize && (suiteSize.source === 'license_seats' || suiteSize.licenseBacked === true);
  if (suiteSize && candidate.businessNameHint && !licenseNamed) suiteSize.businessName = null;
  return suiteSize;
}

// The persisted / returned form of a resolved suite size.
function suiteSizeForProfile(suiteSize) {
  const out = {
    value: suiteSize.value,
    source: suiteSize.source,
    confidence: suiteSize.confidence,
    businessName: suiteSize.businessName || null,
    businessType: suiteSize.businessType || null,
    evidence: suiteSize.evidence || [],
    // When this was resolved, so a persisted stamp can be aged out
    // (see commercialSuiteSizeStampIsFresh) rather than trusted forever.
    resolvedAt: new Date().toISOString(),
  };
  if (suiteSize.seats != null) out.seats = suiteSize.seats;
  // The listing page the size was read from (PR 5b): shown to staff beside
  // the size so they can check it; licenseBacked = a DBPR license at the
  // suite classified it as a restaurant; licenseChecked = the license list
  // really loaded for that check.
  if (suiteSize.url) out.url = suiteSize.url;
  if (suiteSize.licenseBacked) out.licenseBacked = true;
  if (typeof suiteSize.licenseChecked === 'boolean') out.licenseChecked = suiteSize.licenseChecked;
  return out;
}

function applyResolvedSuiteSize(profile, suiteSize) {
  profile.homeSqFt = suiteSize.value;
  // The suite's own ground-floor footprint — a single in-line strip/plaza
  // suite (no stories field of its own; blankUnitScopedGroundsAndSize
  // already forced profile.stories to 1 above, the same single-floor
  // assumption a residential unit gets). This is the field pricing/
  // translateV2CallToV1Input actually reads (footprintSqFt <- p.footprint ??
  // p.footprintSqFt) — leaving it at the pre-resolution 0 would still price
  // the building once footprintUnknown-style zeroing stopped applying.
  // Perimeter/attic/slab stay unset (null, from the rc.squareFootage=0
  // zeroing above) — the resolver has no real suite perimeter, so pricing
  // derives it from THIS footprint (4·√area) rather than inheriting the
  // building's ~1,000+ LF exterior wall.
  profile.footprint = suiteSize.value;
  // The building-level unknown-stories flag describes the aggregate, not
  // this suite — left set, the translator would zero the footprint.
  delete profile.footprintUnknown;
  profile.suiteSize = suiteSizeForProfile(suiteSize);
  // A listing size is a published figure, not a measurement: the field stays
  // flagged for confirmation, with the link (owner 2026-10-02: price
  // automatically, draft yellow + field-verify). The same flag is restored
  // when a cached stamp is reused (buildEnrichedProfile).
  if (suiteSize.source === 'listing_verified_text' && Array.isArray(profile.fieldVerifyFlags)) {
    profile.fieldVerifyFlags.push(listingSizeVerifyFlag(profile.suiteSize));
  }
  // Same rule the synchronous stamp-reuse path applies (see
  // reconcileCommercialSuiteSubtype) — shared so the two can never disagree
  // about the same suite.
  profile.commercialSubtype = reconcileCommercialSuiteSubtype(profile.commercialSubtype, profile.suiteSize);
}

function buildProviderStatus() {
  return {
    propertySearch: {
      claude: !!process.env.ANTHROPIC_API_KEY,
      openai: !!process.env.OPENAI_API_KEY,
      gemini: !!process.env.GEMINI_API_KEY,
    },
    // Populated only when an image provider is attempted. A fallback that
    // wasn't needed must not become a "ChatGPT skipped" warning in the UI.
    satelliteVision: {},
    maps: !!(process.env.GOOGLE_MAPS_API_KEY || process.env.GOOGLE_API_KEY),
  };
}

// Leading house number of the typed address vs the county/parcel record's
// own situs line — a disagreement means the geocoder snapped the typed
// number to a different premise and the "county evidence" describes the
// wrong building.
function typedNumberDisagreesWithRecord(address, rc) {
  const { typed, record } = houseNumbersOf(address, rc);
  return typed && record && typed !== record
    ? { typed: parseInt(typed, 10), record: parseInt(record, 10) }
    : null;
}
function houseNumbersOf(address, rc) {
  const typed = (String(address || '').match(/^\s*(\d+)\s/) || [])[1] || null;
  const recordLine = rc?.addressLine1 || rc?._parcel?.situsAddress || '';
  const record = (String(recordLine).match(/^\s*(\d+)\s/) || [])[1] || null;
  return { typed, record };
}
// Does the county/parcel record VOUCH for the typed house number? Only when
// the record carries a parseable situs number that agrees with the typed
// one. A parcel id alone (no situs line) is county evidence for the
// PROPERTY, not for the typed number — such a lookup runs the audit and,
// without one, reads 'unanswered', never 'county_record' (codex #4667 r25
// P1: an unvouched county_record would clear a prior address hold).
// …and the SAME STREET (and ZIP where both sides carry one): a geocode
// that snapped the typed address to a county record on another street or
// in another town with the same leading number must not vouch for it and
// clear a standing address hold (codex #4667 r43 P1).
function countyRecordVouchesTypedNumber(address, rc) {
  if (!hasCountyEvidence(rc)) return false;
  const { typed, record } = houseNumbersOf(address, rc);
  if (!(typed && record && typed === record)) return false;
  const { streetKeyNoUnit, parseDisplayAddress } = require('../services/lead-address-unverified');
  const typedParsed = parseDisplayAddress(address);
  const recordLine = rc?.addressLine1 || rc?._parcel?.situsAddress || '';
  const typedStreet = streetKeyNoUnit(typedParsed.streetLine || address);
  const recordStreet = streetKeyNoUnit(recordLine);
  if (!typedStreet || !recordStreet || typedStreet !== recordStreet) return false;
  const recordZip = String(rc?.zipCode || rc?._parcel?.zip || '').match(/\d{5}/)?.[0] || null;
  if (typedParsed.zip && recordZip && typedParsed.zip !== recordZip) return false;
  // …and an EXPLICIT city / state mismatch (a ZIP-less request resolving to
  // the same number and street in another town) — pre-push audit P1 after
  // r50. Absent values on either side are not a mismatch.
  const cityKey = (v) => String(v || '').toLowerCase().replace(/[^a-z]/g, '');
  const recordCity = cityKey(rc?.city || rc?._parcel?.city);
  if (typedParsed.city && recordCity && cityKey(typedParsed.city) !== recordCity) return false;
  const stateKey = (v) => String(v || '').trim().toUpperCase().slice(0, 2);
  const recordState = stateKey(rc?.state || rc?._parcel?.state);
  if (typedParsed.state && recordState && stateKey(typedParsed.state) !== recordState) return false;
  return true;
}

const FALLBACK_CRITICAL_FIELDS = ['squareFootage', 'lotSize', 'stories', 'propertyType'];

function buildFallbackPropertyDataQuality(rc) {
  if (!rc) {
    return {
      level: 'low',
      score: 0,
      providerCount: 0,
      providers: [],
      sourceTypes: [],
      verifiedCriticalFields: 0,
      totalCriticalFields: 4,
      fieldVerifyCount: 4,
      // Mirror buildPropertyDataQuality so consumers (the property panel's
      // "Missing" badges, the provisional-estimate guard) get the same shape on
      // the fallback path — without it a fallback lookup looks like nothing is
      // missing and a thin quote skips the provisional warning.
      missingCriticalFields: [...FALLBACK_CRITICAL_FIELDS],
    };
  }
  const missingCriticalFields = FALLBACK_CRITICAL_FIELDS.filter((f) => !rc[f]);
  const critical = FALLBACK_CRITICAL_FIELDS.length - missingCriticalFields.length;
  return {
    level: critical >= 3 ? 'medium' : 'low',
    score: critical >= 3 ? 60 : 35,
    providerCount: rc._aiProviders?.length || 1,
    providers: rc._aiProviders || [rc._provider || rc._source || 'property'],
    sourceTypes: rc._aiSourceTypes || [],
    verifiedCriticalFields: critical,
    totalCriticalFields: 4,
    fieldVerifyCount: missingCriticalFields.length,
    missingCriticalFields,
  };
}


// ─────────────────────────────────────────────
// HELPER FUNCTIONS
// ─────────────────────────────────────────────

function firstNonNegativeNumber(...values) {
  for (const value of values) {
    if (value === undefined || value === null || value === '') continue;
    const n = Number(value);
    if (Number.isFinite(n) && n >= 0) return n;
  }
  return undefined;
}

function normalizeCommercialFlag(value) {
  if (value === true) return true;
  const raw = String(value || '').trim().toLowerCase();
  return raw === 'true' || raw === 'yes' || raw === 'commercial';
}

function hasExplicitCommercialFalse(value) {
  if (value === false) return true;
  const raw = String(value || '').trim().toLowerCase();
  return raw === 'false' || raw === 'no' || raw === 'residential';
}

const RESIDENTIAL_PROFILE_PROPERTY_TYPES = new Set([
  'single_family',
  'townhome_end',
  'townhome_interior',
  'duplex',
  'condo_ground',
  'condo_upper',
]);

function isCommercialProfile(profile = {}, options = {}) {
  const profilePropertyType = normalizePricingPropertyType(profile.propertyType);
  const optionPropertyType = normalizePricingPropertyType(options.propertyType);
  const hasCommercialSubtype = !!profile.commercialSubtype || !!options.commercialSubtype;
  const hasExplicitCommercialTrueWithoutSubtype =
    normalizeCommercialFlag(profile.isCommercial) ||
    normalizeCommercialFlag(options.isCommercial) ||
    profilePropertyType === 'commercial' ||
    optionPropertyType === 'commercial';
  const hasConcreteResidentialType =
    RESIDENTIAL_PROFILE_PROPERTY_TYPES.has(profilePropertyType) ||
    RESIDENTIAL_PROFILE_PROPERTY_TYPES.has(optionPropertyType);
  if (!hasExplicitCommercialTrueWithoutSubtype && hasConcreteResidentialType) return false;

  const hasResidentialOverride = (
    hasExplicitCommercialFalse(options.isCommercial) ||
    hasExplicitCommercialFalse(profile.isCommercial)
  ) && !hasExplicitCommercialTrueWithoutSubtype;

  if (hasResidentialOverride) return false;

  return hasExplicitCommercialTrueWithoutSubtype ||
    hasCommercialSubtype ||
    normalizePricingPropertyType(profile.category) === 'commercial' ||
    normalizePricingPropertyType(options.category) === 'commercial';
}

function selectedTurfPricedServices(selectedServices = []) {
  return (selectedServices || [])
    .map((service) => String(service || '').toUpperCase())
    .filter((service) => TURF_PRICED_SERVICES.has(service));
}

// The parcel-derived hard ceiling for treatable turf: GIS polygon area when
// the parcel matched, else the merged lot size when it came from
// county-grade evidence (a listing's lot guess is not a bound).
function parcelTurfBoundSqft(propertyRecord) {
  if (!propertyRecord) return null;
  const polygonArea = firstNonNegativeNumber(propertyRecord._parcel?.polygonAreaSqft, propertyRecord._parcel?.lotSqft);
  if (polygonArea) return { areaSqft: polygonArea, source: 'parcel_polygon' };
  const lotEvidence = propertyRecord._fieldEvidence?.lotSize;
  const lotSize = firstNonNegativeNumber(propertyRecord.lotSize);
  if (lotSize && ['county', 'cadastral'].includes(lotEvidence?.sourceType)) {
    return { areaSqft: lotSize, source: lotEvidence.sourceType };
  }
  return null;
}

// Deterministic turf bound: treatable turf can never exceed the parcel.
// Residential non-condo only — condo/HOA service legitimately treats shared
// turf beyond the unit's own parcel. Mutates the merged aiAnalysis in place
// (pre-cap value kept for provenance; turfRiskReasons surfaces the clamp so
// the field-verify flag still fires even though the value is now bounded).
function applyParcelTurfBound(aiAnalysis, propertyRecord) {
  if (!aiAnalysis || !propertyRecord) return aiAnalysis;

  const propertyUse = String(aiAnalysis.propertyUse || '').toUpperCase();
  if (propertyUse && !['RESIDENTIAL', 'UNKNOWN'].includes(propertyUse)) return aiAnalysis;
  // A structured commercial subtype (HOA_COMMON_AREA etc.) marks the profile
  // commercial downstream even when propertyUse stayed RESIDENTIAL/UNKNOWN —
  // mirror that signal here so shared turf is never pre-clamped to one
  // parcel before the commercial path takes over.
  const commercialUseType = String(aiAnalysis.commercialUseType || '').toUpperCase();
  if (commercialUseType
      && !['NONE', 'UNKNOWN', 'RESIDENTIAL', 'NO', 'FALSE', 'N/A', 'NA', 'NOT_COMMERCIAL', 'NON_COMMERCIAL'].includes(commercialUseType)) {
    return aiAnalysis;
  }
  // The attached/shared-turf exemption may only key off a TRUSTED type. An
  // unverified web-search "Multifamily" (the Gateway Ave shape) must not leave
  // the AI turf estimate unbounded on a parcel that will be priced residential
  // (codex rd2 P1) — distrusted types get the cap, the conservative direction.
  // Satellite-applied types stay exempt-eligible by design: the vision pass
  // reclassifies attached units BEFORE this cap runs precisely so it can skip.
  const typeEvidence = propertyRecord._fieldEvidence?.propertyType;
  const typeTrusted = String(typeEvidence?.sourceType || '').toLowerCase() === 'satellite'
    || recordCommercialSignalTrusted(propertyRecord);
  const propertyType = typeTrusted ? String(propertyRecord.propertyType || '').toUpperCase() : '';
  if (SHARED_TURF_TYPE_RE.test(propertyType)) return aiAnalysis;

  const bound = parcelTurfBoundSqft(propertyRecord);
  if (!bound) return aiAnalysis;

  const estimatedTurfSf = firstNonNegativeNumber(aiAnalysis.estimatedTurfSf);
  if (estimatedTurfSf === undefined || estimatedTurfSf <= bound.areaSqft) return aiAnalysis;

  aiAnalysis._turfPreCapSf = estimatedTurfSf;
  aiAnalysis.estimatedTurfSf = Math.round(bound.areaSqft);
  aiAnalysis.turfCappedToParcel = true;
  aiAnalysis.turfCapSource = bound.source;
  const note = `AI turf estimate ${Math.round(estimatedTurfSf).toLocaleString()} sq ft exceeded the ${Math.round(bound.areaSqft).toLocaleString()} sq ft parcel area — clamped to the parcel.`;
  aiAnalysis.analysisNotes = [aiAnalysis.analysisNotes, note].filter(Boolean).join(' ');
  logger.info('[property-lookup] turf estimate clamped to parcel area', {
    preCapSf: estimatedTurfSf,
    parcelAreaSqft: Math.round(bound.areaSqft),
    source: bound.source,
  });
  return aiAnalysis;
}

function turfRiskReasons(source = {}) {
  const reasons = [];
  const lotSqFt = firstNonNegativeNumber(source.lotSqFt, source.lotSize);
  const estimatedTurfSf = firstNonNegativeNumber(source.estimatedTurfSf, source.estimatedTurfSqFt);
  if (source.turfCappedToParcel === true) {
    const preCap = firstNonNegativeNumber(source._turfPreCapSf);
    reasons.push(`AI turf exceeded parcel area — clamped to ${estimatedTurfSf !== undefined ? Math.round(estimatedTurfSf).toLocaleString() : 'parcel'} sq ft${preCap !== undefined ? ` (AI estimated ${Math.round(preCap).toLocaleString()})` : ''}`);
  }
  const aiConfidence = firstNonNegativeNumber(source.aiConfidence, source.confidenceScore);
  const treeDensity = String(source.treeDensity || '').toUpperCase();
  const nearWater = String(source.nearWater || source.waterProximity || '').toUpperCase();
  const shadeCoveragePercent = firstNonNegativeNumber(source.shadeCoveragePercent);

  const highLotRatio = !!(lotSqFt && estimatedTurfSf && estimatedTurfSf / lotSqFt >= TURF_HIGH_LOT_RATIO);
  if (highLotRatio) {
    reasons.push(`estimated turf is ${Math.round((estimatedTurfSf / lotSqFt) * 100)}% of lot`);
  }
  // Above the TRUSTED county-facts ceiling (county-complete + county-sourced
  // dims only — trustedCountyTurfCeiling; an incomplete ceiling would flag
  // spuriously). Observed on only 4/95 prod lookups, always an
  // obstructed-imagery overshoot. Pricing already caps at its own plausible
  // max; this surfaces the disagreement to the operator.
  const countyCeilingSf = firstNonNegativeNumber(source.countyTurfCeilingSf);
  if (countyCeilingSf > 0 && estimatedTurfSf && estimatedTurfSf > countyCeilingSf) {
    reasons.push(`exceeds the county-facts ceiling of ${Math.round(countyCeilingSf).toLocaleString()} sq ft (lot − building − assessed hardscape)`);
  }
  if (aiConfidence !== undefined && aiConfidence < 60) reasons.push(`AI confidence ${aiConfidence}%`);
  if (treeDensity === 'HEAVY') reasons.push('heavy tree canopy');
  if (shadeCoveragePercent !== undefined && shadeCoveragePercent >= 35) reasons.push(`${shadeCoveragePercent}% shade coverage`);
  // Water adjacency only qualifies the lot-ratio signal: the worry is a lake
  // parcel whose lot sq ft includes water and inflates the AI turf. On its own
  // it flagged every lakefront lot in the service area, including clean
  // county-verified ones at 40% of lot with HIGH confidence.
  if (highLotRatio && nearWater && nearWater !== 'NONE' && nearWater !== 'NO') reasons.push('water adjacency');
  return reasons;
}

// Mosquito prices its treatable area off lot − footprint − hardscape; with
// the vision fields discarded (turfObservation 'unobservable') that is
// default lot geometry, so an unobservable profile gates mosquito on the
// same measured outdoor entry as the turf services (Codex r2 P1 on #4639).
const MOSQUITO_SERVICES = new Set(['MOSQUITO', 'OT_MOSQUITO']);

// The confirmed OUTDOOR area on an unobservable-imagery profile: the
// measured turf entry plus the operator-entered bed area (the vision bed
// reading was discarded with the rest). Coerced — request bodies and saved
// replays carry these as strings, and "4000" + "300" must never be
// "4000300" (Codex r4 P1 #4639). undefined when no turf measurement exists;
// 0 when the operator entered zero turf and no beds. ONE helper feeds both
// the confirmation gate and the pricing translator so they can't disagree.
function confirmedOutdoorAreaSf(p = {}) {
  const turf = firstNonNegativeNumber(p.measuredTurfSf, p.lawnSqFt);
  if (turf === undefined) return undefined;
  const bed = Number(p.estimatedBedAreaSf);
  return turf + (Number.isFinite(bed) && bed > 0 ? bed : 0);
}

function needsTurfManualConfirmation(profile = {}, selectedServices = [], options = {}) {
  const allTurfServices = selectedTurfPricedServices(selectedServices);
  const unobservable = profile.turfObservation === 'unobservable';
  const mosquitoSelected = (selectedServices || [])
    .some((service) => MOSQUITO_SERVICES.has(String(service || '').toUpperCase()));
  if (allTurfServices.length === 0 && !(unobservable && mosquitoSelected)) return null;
  const manualTurfSf = firstNonNegativeNumber(profile.measuredTurfSf, profile.lawnSqFt);
  if (manualTurfSf !== undefined) {
    // A zero turf entry is a real no-lawn answer for the turf services, but
    // mosquito needs a POSITIVE outdoor area on an unobservable profile: the
    // calculator ignores zero and would silently fall back to lot geometry
    // (Codex r4 P1 #4639). Beds count — a no-lawn yard can still have them.
    if (!(unobservable && mosquitoSelected) || confirmedOutdoorAreaSf(profile) > 0) return null;
  }
  // Plugging never prices from turf (no plug area = no price, owner
  // 2026-10-31), so a selection with no other turf service needs no whole-lawn
  // confirmation. Any whole-lawn service (LAWN/OT_LAWN) still does.
  // (An empty turf list here means the unobservable mosquito case — never
  // vacuously exempt; and a bounded add-on's own area says nothing about the
  // mosquito yard, so the exemption never clears an unobservable mosquito
  // selection either.)
  if (allTurfServices.length > 0 && allTurfServices.every((service) => service === 'PLUGGING')
      && !(unobservable && mosquitoSelected)) return null;

  // Stale-imagery conflict profiles (turfObservation 'unobservable') have
  // NO trustworthy turf basis — the vision zeros were discarded and the
  // engine would otherwise price its lot/hardscape fallback silently
  // (estimatedTurfSf is 0 here, so the >threshold check below never
  // fires). A low-confidence fallback must route to confirmation, not
  // auto-apply (pre-push P1 #3098): require a measured turf entry.
  // Deliberately BEFORE the commercial filter below — commercial lawn
  // auto-prices through priceCommercialLawn in the small-commercial pilot,
  // so a conflicted commercial profile needs the same confirmation
  // (pre-push P1 r6 #3098). Manual turf and the bounded-area add-on
  // exemptions above already cleared.
  if (profile.turfObservation === 'unobservable') {
    return {
      field: 'measuredTurfSf',
      turfObservation: 'unobservable',
      estimatedTurfSf: 0,
      reasons: turfRiskReasons(profile),
      message: profile.turfReason === 'vacant_roll_bare_land_imagery'
        ? 'Satellite imagery shows bare land and the county roll shows no building yet, so there is no reliable outdoor-area estimate. Confirm treatable lawn area (or bed area) before generating lawn or mosquito pricing.'
        : 'Satellite imagery conflicts with county records for this property, so there is no reliable outdoor-area estimate. Confirm treatable lawn area (or bed area) before generating lawn or mosquito pricing.',
    };
  }

  let turfServices = allTurfServices;
  if (isCommercialProfile(profile, options)) {
    // Commercial turf services are manual quote in PR 1; do not block them
    // with the residential >threshold measurement confirmation below. (The
    // unobservable gate above still applies to them.)
    turfServices = turfServices.filter((service) => ![
      'LAWN',
      'OT_LAWN',
      'PLUGGING',
    ].includes(service));
  }
  if (turfServices.length === 0) return null;

  const estimatedTurfSf = firstNonNegativeNumber(profile.estimatedTurfSf, profile.estimatedTurfSqFt);
  if (estimatedTurfSf === undefined || estimatedTurfSf <= TURF_MANUAL_CONFIRMATION_SQFT) return null;

  return {
    field: 'measuredTurfSf',
    threshold: TURF_MANUAL_CONFIRMATION_SQFT,
    estimatedTurfSf,
    reasons: turfRiskReasons(profile),
    message: `AI estimated ${Math.round(estimatedTurfSf).toLocaleString()} sq ft of treatable turf. Confirm treatable lawn area before generating lawn pricing above ${TURF_MANUAL_CONFIRMATION_SQFT.toLocaleString()} sq ft.`,
  };
}

function commercialSignalText(rc = {}, ai = {}) {
  const structuredAiSignals = [];
  const propertyUse = String(ai?.propertyUse || '').trim().toUpperCase();
  const commercialUseType = String(ai?.commercialUseType || '').trim().toUpperCase();
  const nonCommercialUseTypes = ['NONE', 'UNKNOWN', 'RESIDENTIAL', 'NO', 'FALSE', 'N/A', 'NA', 'NOT_COMMERCIAL', 'NON_COMMERCIAL'];
  if (['COMMERCIAL', 'MIXED'].includes(propertyUse)) {
    structuredAiSignals.push(ai.propertyUse);
  }
  if (
    commercialUseType &&
    !nonCommercialUseTypes.includes(commercialUseType)
  ) {
    structuredAiSignals.push(ai.commercialUseType);
  }

  return [
    rc?.propertyType,
    rc?.zoning,
    rc?._raw?.zoning,
    rc?._raw?.landUse,
    rc?._raw?.propertyUse,
    rc?._raw?.propertyType,
    ...structuredAiSignals,
  ]
    .filter(Boolean)
    // Separate fields so adjacent tokens cannot fuse across field boundaries
    // (e.g. propertyUse "COMMERCIAL" + commercialUseType "HOA_COMMON_AREA"
    // must not match /commercial\s*hoa/ as a business park).
    .join(' | ')
    .toLowerCase();
}

// propertyType sourceTypes that describe THIS parcel authoritatively (a county
// roll, cadastral FDOR roll, permit, builder floorplan, or a tech-verified
// read) — as opposed to a web/listing hit that can describe a NEIGHBORING
// parcel. Keyed off the merged field evidence's winning sourceType (see
// SOURCE_TYPE_LABELS in services/property-lookup/ai-property-lookup.js).
const AUTHORITATIVE_PROPERTY_TYPE_SOURCES = new Set(['verified', 'county', 'cadastral', 'permit', 'builder']);

// Sources whose unitCount is PARCEL-scoped by construction — a county roll,
// cadastral FDOR roll, or a tech-verified read counts the whole parcel. A
// permit or builder page can describe ONE unit's own record (the AI prompt
// explicitly allows unitCount 1 for one apartment's record), so a small
// count from those sources must never REMOVE protection — it may vote
// COMMERCIAL (trustedUnitCount) but may not suppress the commercial verdict
// (countyAttestedSmallResidential). Codex P1 on the unitCount plumbing.
const PARCEL_SCOPED_UNIT_COUNT_SOURCES = new Set(['verified', 'county', 'cadastral']);

// A record's type/zoning/land-use strings (and unit count) may only vote
// COMMERCIAL when the record itself is trustworthy. Pure county / cadastral
// merges always are, as are records with no evidence metadata (verified
// overrides, legacy cache rows). But on an AI-web-search OR a HYBRID
// (county+AI) merge, the winning propertyType may have come from an unverified
// web hit even though other fields came from the county — mergePropertyRecords
// keeps the WINNING source on the field evidence. So trust the commercial
// signal only when that winning propertyType is itself from an authoritative
// parcel source, or (for a web/listing source) it passed field verification.
// Note fieldVerify alone can't gate this: the merge also raises it on mere
// source *disagreement* even when authoritative county data won the field
// (see recordPropertyTypeIsWeak), so a real county "Multifamily" that an AI
// source contradicts must still classify COMMERCIAL — hence the sourceType
// check. Real miss (2026-07-03): 6314 Gateway Ave isn't on the Sarasota roll,
// so the only source was a grounded web search that landed on a LoopNet
// listing for a DIFFERENT Gateway Ave parcel — propertyType "Multifamily" at
// 0/100 data quality commercial-classified a residential lead.
function recordCommercialSignalTrusted(rc) {
  if (!rc) return true;
  // Pure county / cadastral merges are authoritative parcel data — trust even
  // when a disagreement-driven verify flag is set on the field.
  if (rc._source === 'county' || rc._source === 'cadastral') return true;
  const evidence = rc._fieldEvidence?.propertyType;
  // No per-field evidence: verified overrides / legacy cache rows.
  if (!evidence) return true;
  // AI or hybrid merge: trust only an authoritative-sourced propertyType, or a
  // web/listing one that passed field verification (the AI-only bar). Closes
  // the hybrid hole where a sparse county record + an unverified AI
  // "Multifamily" listing still priced commercial (codex P1).
  const sourceType = String(evidence.sourceType || '').toLowerCase();
  if (AUTHORITATIVE_PROPERTY_TYPE_SOURCES.has(sourceType)) return true;
  return !evidence.fieldVerify;
}

// A hybrid merge's unitCount may itself have been won by the same unverified
// web source as the type — only an authoritative or field-verified count may
// keep voting; otherwise fall back to the neutral 1.
function trustedUnitCount(rc) {
  const evidence = rc?._fieldEvidence?.unitCount;
  if (!evidence) return rc?.unitCount;
  const sourceType = String(evidence.sourceType || '').toLowerCase();
  if (AUTHORITATIVE_PROPERTY_TYPE_SOURCES.has(sourceType)) return rc.unitCount;
  return evidence.fieldVerify ? 1 : rc.unitCount;
}

// Sanitize an untrusted record for commercial-signal reads. Structured
// satellite AI signals (propertyUse / commercialUseType) keep voting — vision
// looked at THIS parcel, unlike a web-search hit on a neighboring listing.
//
// A HYBRID merge still carries authoritative county GIS strings in _raw (the
// top-ranked county/cadastral record donates _raw, and buildCadastralRecord
// deliberately preserves land-use it can't normalize into a propertyType —
// municipal, common area, co-op). Nulling the whole record would let those
// county-backed commercial parcels fall through to residential pricing (codex
// rd2 P1) — so strip ONLY the untrusted type strings and web-sourced unit
// count, and keep the county signals. An AI-only merge has nothing
// authoritative to keep.
// A technician's verified unit count (applyVerifiedOverrides stamps
// sourceType 'verified', weight 110) outranks EVERY remote source —
// including the county aggregate riding _parcel.residentialUnits, which is
// exactly the stale figure a correction exists to beat (codex P1 r5: a
// 48→1 correction still produced a multi-unit/commercial profile because
// every consumer took max(correction, parcel aggregate)). Returns the
// verified count, or null when the field's evidence is not tech-verified.
function verifiedUnitCountOf(rc) {
  // An AGGREGATED parcel keeps aggregate scope (codex P1 r6): the stacked
  // association shape is whole-association by construction — its dimensions
  // ARE the aggregate living area/lot — so a verified "1" (true for one
  // unit's own record) must not reclassify it residential while the profile
  // still carries association-wide sqft: that is the condo-aggregation
  // failure this pipeline exists to prevent. Verified counts correct
  // RECORD-scoped counts on non-aggregated records only.
  if (rc?._parcel?.aggregated === true) return null;
  const entry = rc?._fieldEvidence?.unitCount;
  const ev = Array.isArray(entry) ? entry[0] : entry;
  if (String(ev?.sourceType || '').toLowerCase() !== 'verified') return null;
  const n = Number(ev.value ?? rc.unitCount);
  return Number.isInteger(n) && n >= 1 ? n : null;
}

function commercialSignalRecord(rc) {
  if (recordCommercialSignalTrusted(rc)) {
    // Type trust is not count trust (codex P1 r4): a hybrid with an
    // authoritative county TYPE returns whole, but its only unitCount may
    // be verify-flagged web evidence — now that the AI path reports counts,
    // that >4 would reclassify a known-residential parcel COMMERCIAL in
    // detectCategory. Sanitize the count on ITS OWN provenance; unflagged
    // web counts still vote (Gateway-hole direction unchanged).
    if (!rc) return rc;
    const trusted = trustedUnitCount(rc);
    return trusted === rc.unitCount ? rc : { ...rc, unitCount: trusted };
  }
  if (rc?._source !== 'hybrid') return null;
  return {
    ...rc,
    propertyType: '',
    unitCount: trustedUnitCount(rc),
    _raw: { ...(rc._raw || {}), propertyType: '' },
  };
}

// Owner ruling (2026-08-11): fewer than five units is RESIDENTIAL. Florida
// PAOs file duplex/triplex/guest-house parcels under DOR 08xx and the parcel
// parsers map every 08xx string to "Multifamily", so the bare multifamily
// TEXT vote in detectCategory must not commercial-classify a parcel the
// county itself counts at ≤4 units. Only county-attested counts may suppress
// the vote: _parcel.residentialUnits is county GIS by construction
// (attachParcelMeta), and rc.unitCount only when the record is authoritative
// (parcel-scoped unitCount field evidence: county/cadastral/verified).
// Synthetic defaults keep the text vote: shapeAsPropertyRecord seeds
// unitCount: 1 on EVERY record (ai-property-lookup.js), so a record-level
// count may only vote here on authoritative unitCount FIELD evidence — a
// bare `_source: county` proves nothing about where the 1 came from (codex
// P1: a county multifamily parcel whose GIS omitted unit data must keep the
// conservative COMMERCIAL verdict). hasCommercialSignalText's shaped
// { unitCount: 1 } caller default stays non-attested the same way, and
// web-sourced counts keep the vote too — suppressing on those would reopen
// the Gateway Ave hole in the other direction. When BOTH counts exist the
// larger wins — the association aggregate shape carries unitCount 1 beside
// _parcel.residentialUnits 30–48.
function countyAttestedSmallResidential(rc) {
  if (!rc) return false;
  // A tech-verified count settles the question alone — the stale parcel
  // aggregate must not out-vote a person's 48→1 correction (codex P1 r5),
  // and symmetrically a verified 48 must not let a stale parcel "1"
  // suppress the commercial verdict.
  const verified = verifiedUnitCountOf(rc);
  if (verified != null) return verified <= 4;
  const counts = [];
  const parcelUnits = Number(rc._parcel?.residentialUnits);
  if (Number.isFinite(parcelUnits) && parcelUnits > 0) counts.push(parcelUnits);
  const evidence = rc._fieldEvidence?.unitCount;
  const evidenceSource = String(evidence?.sourceType || '').toLowerCase();
  const recordUnits = Number(rc.unitCount);
  // Parcel-scoped provenance only: a builder/permit "1" may be one unit's
  // own record inside a multifamily building — combined with whole-building
  // county dimensions on a hybrid merge it would price the building
  // residential (codex P1). Those sources keep the COMMERCIAL vote via
  // trustedUnitCount; they just can't suppress it here.
  if (PARCEL_SCOPED_UNIT_COUNT_SOURCES.has(evidenceSource)
    && Number.isFinite(recordUnits) && recordUnits > 0) counts.push(recordUnits);
  return counts.length > 0 && Math.max(...counts) <= 4;
}

// Positive commercial-USE text — the first (and strongest) COMMERCIAL vote
// in detectCategory, and the mixed-use veto for the unit-address
// reclassification (a record can read BOTH multifamily and retail).
const COMMERCIAL_USE_RE = /(commercial|office|retail|industrial|warehouse|restaurant|food\s*service|medical|clinic|school|daycare|business|plaza|storefront|shop|government|municipal)/;

// The mixed-use veto reads SPECIFIC uses only: the generic "commercial"
// token is how listings and zoning label an apartment complex itself
// ("Commercial Apartments", "C-2" zoning on a rental building), and vetoing
// on it would re-commercialize the exact tenant quote the unit lane exists
// for (pre-push codex P1 r5). Every OTHER use token detectCategory
// recognizes still vetoes — the two lists differ by exactly that token.
const COMMERCIAL_USE_VETO_RE = /(office|retail|industrial|warehouse|restaurant|food\s*service|medical|clinic|school|daycare|business|plaza|storefront|shop|government|municipal)/;

// The structured satellite read as a unit-override veto: vision's
// MULTIFAMILY_COMMON_AREA / HOA_COMMON_AREA are the SAME whole-property
// multifamily verdict residentialMultifamilyVerdict permits, not an office
// or retail tenant — only a MIXED-use read, or a genuine commercial use
// type, vetoes (codex r2 P1).
const VISION_MULTIFAMILY_USE_TYPES = new Set(['MULTIFAMILY_COMMON_AREA', 'HOA_COMMON_AREA']);
function visionCommercialUseSignal(ai) {
  const propertyUse = String(ai?.propertyUse || '').trim().toUpperCase();
  const useType = String(ai?.commercialUseType || '').trim().toUpperCase();
  if (VISION_MULTIFAMILY_USE_TYPES.has(useType) && propertyUse !== 'MIXED') return false;
  return hasStructuredCommercialAiSignal(ai);
}

// One dwelling resolved out of a stacked county association (paired villa,
// townhome, or per-unit condo folio on a shared association polygon): the
// geocoded pin often lands on the community clubhouse/pool, so satellite
// vision reports HOA_COMMON_AREA or MULTIFAMILY_COMMON_AREA for the shared
// parcel rather than this home. Only county-attested small residential unit
// records (trusted record, not aggregated, <=4 units) qualify; genuine
// commercial vision uses (OFFICE_RETAIL, WAREHOUSE_LIGHT, MIXED, bare
// COMMERCIAL, etc.) and any commercial text/count on the record itself keep
// their COMMERCIAL verdict.
function isResolvedAssociationUnitRecord(rc) {
  if (!rc || rc._parcel?.aggregated === true) return false;
  if (!(Number(rc._parcel?.association?.residentialUnits) > 1)) return false;
  if (!hasCountyEvidence(rc) || !recordCommercialSignalTrusted(rc)) return false;
  const verifiedUnits = verifiedUnitCountOf(rc);
  if (verifiedUnits != null) return verifiedUnits <= 4;
  if (Number(trustedUnitCount(rc)) > 4) return false;
  return countyAttestedSmallResidential(rc);
}

function effectiveVisionForCategory(rc, ai = {}) {
  if (!ai || typeof ai !== 'object') return ai;
  if (!isResolvedAssociationUnitRecord(rc)) return ai;
  if (visionCommercialUseSignal(ai) || !hasStructuredCommercialAiSignal(ai)) return ai;
  return { ...ai, propertyUse: 'RESIDENTIAL', commercialUseType: 'NONE' };
}

function recordCommercialUseSignal(rc) {
  return COMMERCIAL_USE_VETO_RE.test(commercialSignalText(commercialSignalRecord(rc), {}));
}

function detectCategory(rc, ai = {}) {
  if (!rc && !ai) return 'RESIDENTIAL';
  const signalRc = commercialSignalRecord(rc);
  const effectiveAi = effectiveVisionForCategory(rc, ai);
  const text = commercialSignalText(signalRc, effectiveAi);
  if (COMMERCIAL_USE_RE.test(text)) return 'COMMERCIAL';
  // Common-area parcels are association-owned regardless of unit count; the
  // multifamily-flavored strings alone defer to a county-attested small
  // residential count (≥5-unit ruling — duplex/guest house = residential).
  // The reclassification rides the unit-scope guardrails gate: a residential
  // verdict hands a unit-suffixed estimator draft the whole building's
  // county sqft, and the protections that catch that
  // (applyUnitScopeToPropertyFacts + the review marker) only run gate-on —
  // until then the conservative COMMERCIAL verdict stands (codex P1).
  if (/(hoa\s*common|common\s*area)/.test(text)) return 'COMMERCIAL';
  if (/(apartment|apartments|multi\s*family|multifamily)/.test(text)
    && !(unitScopeGuardrailsEnabled() && countyAttestedSmallResidential(signalRc))) return 'COMMERCIAL';
  if (hasStructuredCommercialAiSignal(effectiveAi)) return 'COMMERCIAL';
  if (signalRc?.unitCount && signalRc.unitCount > 4)
    return 'COMMERCIAL';
  return 'RESIDENTIAL';
}

function hasCommercialSignalText(rc = {}, ai = {}) {
  return detectCategory(
    { propertyType: '', unitCount: 1, ...rc },
    { ...ai, propertyUse: ai?.propertyUse || 'UNKNOWN' }
  ) === 'COMMERCIAL';
}

function resolveCommercialSubtype(rc = {}, ai = {}) {
  const effectiveAi = effectiveVisionForCategory(rc, ai);
  const text = commercialSignalText(commercialSignalRecord(rc), effectiveAi);
  if (/warehouse|light\s*industrial/.test(text)) return 'warehouse_light';
  if (/restaurant|food\s*service|commercial\s*kitchen/.test(text)) return 'restaurant_food_service';
  if (/medical|clinic/.test(text)) return 'medical_office';
  if (/school|daycare/.test(text)) return 'school_daycare';
  if (/government|municipal/.test(text)) return 'government_municipal';
  if (/industrial/.test(text)) return 'industrial';
  if (/apartment|apartments|multi\s*family|multifamily/.test(text)) return 'multifamily_common_area_residential';
  if (/business\s*park|commercial\s*hoa/.test(text)) return 'hoa_common_area_commercial';
  if (/hoa|condo\s*association|common\s*area/.test(text)) return 'hoa_common_area_residential';
  if (/office|retail|storefront|shop|plaza|business|commercial/.test(text)) return 'office_retail';
  return 'other';
}

function resolveCommercialDetectionSource(rc = {}, ai = {}) {
  const signalRc = commercialSignalRecord(rc);
  const effectiveAi = effectiveVisionForCategory(rc, ai);
  if (signalRc?.propertyType && normalizePricingPropertyType(signalRc.propertyType) === 'commercial') return 'property_record_property_type';
  if (signalRc?.unitCount && signalRc.unitCount > 4) return 'property_record_unit_count';
  if (hasCommercialSignalText(signalRc || {}, {})) return 'property_record_commercial_signal';
  if (hasStructuredCommercialAiSignal(effectiveAi)) return 'satellite_ai_property_use';
  return 'commercial_signal';
}

function classifyAge(yearBuilt) {
  if (!yearBuilt) return 'UNKNOWN';
  if (yearBuilt < 1970) return 'PRE_1970';
  if (yearBuilt < 1985) return 'PRE_1985';
  if (yearBuilt < 1995) return 'PRE_1995';
  if (yearBuilt < 2005) return 'PRE_2005';
  if (yearBuilt < 2015) return 'PRE_2015';
  return 'MODERN';
}

function roofStyleEvidence(rc, ai) {
  return {
    countyRoofRaw: rc?.countyRoofRaw || null,
    roofStyleHint: rc?.roofStyleHint || null,
    roofTileStyle: ai?.roofMaterial === 'TILE' ? (ai.roofTileStyle || null) : null,
  };
}

function mergeField(rcValue, aiValue, fallback) {
  // Property records take priority if they have data; satellite AI fills gaps.
  if (rcValue && rcValue !== 'UNKNOWN') return rcValue;
  if (aiValue && aiValue !== 'UNKNOWN') return aiValue;
  return fallback;
}

function mergePool(rc, ai) {
  // A tech-verified pool answer beats records AND vision — a verified NO
  // means the pool the satellite sees is the neighbor's.
  if (rc?._fieldEvidence?.hasPool?.sourceType === 'verified') return rc.hasPool ? 'YES' : 'NO';
  // Property-record YES is authoritative. Satellite AI can upgrade but not downgrade.
  if (rc?.hasPool) return 'YES';
  if (ai?.pool === 'YES') return 'POSSIBLE'; // AI sees pool but RC doesn't — could be neighbor
  if (ai?.pool === 'POSSIBLE') return 'POSSIBLE';
  return 'NO';
}

// Provenance of the merged pool answer, for the estimator UI.
function poolSource(rc, ai) {
  if (rc?._fieldEvidence?.hasPool?.sourceType === 'verified') return 'verified';
  if (rc?.hasPool === true) return 'county';
  if (ai?.pool === 'YES' || ai?.pool === 'POSSIBLE') return 'vision';
  return rc?.hasPool === false ? 'county' : null;
}

// Pool line for the vision prompts. hasPool is tri-state: county parsers set
// true/false from the assessed extra-features roll; null means no county
// signal — telling the models "NO" there (the old behavior, when hasPool was
// hard-coded false) actively biased them against detecting real pools.
function poolRecordContext(propertyRecord) {
  if (propertyRecord?.hasPool === true) {
    const details = [
      propertyRecord.poolAreaSqft ? `${propertyRecord.poolAreaSqft} sq ft pool` : 'pool',
      propertyRecord.poolCageSqft ? `${propertyRecord.poolCageSqft} sq ft screen cage` : null,
      propertyRecord.hasSpa ? 'spa' : null,
    ].filter(Boolean).join(', ');
    return `YES (county-assessed: ${details})`;
  }
  if (propertyRecord?.hasPool === false) return 'NO (county roll shows no pool)';
  return 'UNKNOWN';
}

// County-assessed screen cage beats the vision guess for cage size — the
// sqft is on the tax roll, so the classification becomes deterministic.
// Positive-only: no cage row never downgrades a vision-detected cage
// (attached lanais are sometimes rolled into the building areas).
//
// GATE_CAGE_TWO_SIZES (owner 2026-11-19, "cage 1000"): two sizes, Medium up to
// 1,000 sq ft and Large above. Read at call time; `?.()` so a whole-module
// feature-gates mock without the reader reads as off. The engine still reads
// all four sizes (saved estimates keep their price).
const cageTwoSizesLive = () => require('../config/feature-gates').cageTwoSizesLive?.() === true;
// The size policy lives in one module (property-lookup/cage-sizes.js).
const {
  fourBandCageSize, twoSizeFromArea, fourToTwo,
} = require('../services/property-lookup/cage-sizes');

function classifyPoolCageSize(sqft) {
  return cageTwoSizesLive() ? twoSizeFromArea(sqft) : fourBandCageSize(sqft);
}

function normalizePoolCageSizeFourSizes(value, poolCage) {
  const raw = String(value || '').toUpperCase();
  if (['SMALL', 'MEDIUM', 'LARGE', 'OVERSIZED'].includes(raw)) return raw;
  return poolCage === 'YES' ? 'MEDIUM' : 'NONE';
}

// The satellite answer. The AI prompt still answers four sizes; with two sizes
// on, Small, Medium and Large read Medium (an old Large, 600 to 900 sq ft, is
// now Medium) and only Oversized reads Large. This also covers a stored answer
// rebuilt on a cache hit.
function normalizePoolCageSize(value, poolCage) {
  const size = normalizePoolCageSizeFourSizes(value, poolCage);
  return cageTwoSizesLive() ? (fourToTwo(size) || size) : size;
}

// Two sizes on only: the four-size answer today's rule gives, so the website
// quote can keep holding a cage the four sizes call Large or Oversized.
// Undefined with the gate off (the key is then absent from the profile).
function poolCageLegacySize(rc, ai) {
  if (!cageTwoSizesLive()) return undefined;
  return fourBandCageSize(rc?.poolCageSqft)
    || normalizePoolCageSizeFourSizes(ai?.poolCageSize, ai?.poolCage);
}

function inferFoundation(rc, ai) {
  // Direct from property-record features.
  if (rc?.foundationType && rc.foundationType !== 'UNKNOWN') return rc.foundationType;

  // SWFL heuristics: almost everything is slab-on-grade
  // Exceptions: coastal properties pre-1985, properties in flood zones
  if (rc?.yearBuilt) {
    // Very old homes near coast sometimes have raised foundations
    if (rc.yearBuilt < 1960) return 'UNKNOWN'; // could be raised — field verify
  }

  // FEMA special-flood-hazard-area homes (A/AE/V/VE) are built to base flood
  // elevation and are frequently elevated (stem-wall/pilings) rather than
  // slab. Don't auto-assume slab — downgrade to UNKNOWN so the field-verify
  // flag fires. Conservative by design: UNKNOWN keeps calcFoundationTermiteAdj
  // at $0 and calcWDOTimeMult at 1.0 (same as SLAB), so NO pricing modifier
  // moves until a tech confirms the foundation on site.
  if (rc?._floodZone?.sfha === true) return 'UNKNOWN';

  // Default SWFL assumption
  return 'SLAB';
}

function detectAttachedGarage(rc) {
  if (!rc?.garageType) return false;
  const g = rc.garageType.toUpperCase();
  return g.includes('ATTACHED') || g.includes('BUILT-IN') || g.includes('INTEGRAL');
}

function isRecentPurchase(dateStr, monthsThreshold) {
  if (!dateStr) return false;
  const d = new Date(dateStr);
  const now = new Date();
  const months = (now.getFullYear() - d.getFullYear()) * 12 + (now.getMonth() - d.getMonth());
  return months <= monthsThreshold;
}

function yearsFromDate(dateStr) {
  if (!dateStr) return null;
  const d = new Date(dateStr);
  return Math.round((Date.now() - d.getTime()) / (365.25 * 24 * 60 * 60 * 1000) * 10) / 10;
}

function extractLatestTax(assessments, field) {
  if (!assessments || typeof assessments !== 'object') return null;
  // Tax assessments are keyed by year: { "2024": { land: X, improvement: Y, total: Z } }
  const years = Object.keys(assessments).sort().reverse();
  if (years.length === 0) return null;
  const latest = assessments[years[0]];
  if (field === 'improvement') return latest?.improvement || latest?.improvementValue || null;
  if (field === 'land') return latest?.land || latest?.landValue || null;
  return latest?.total || latest?.totalValue || null;
}

function calcImprovementRatio(assessments) {
  const imp = extractLatestTax(assessments, 'improvement');
  const land = extractLatestTax(assessments, 'land');
  if (!imp || !land || land === 0) return null;
  return Math.round((imp / land) * 100) / 100;
}

function detectServiceZone(lat, lng) {
  if (!lat || !lng) return 'UNKNOWN';
  // Zone A: Bradenton / Sarasota core (lowest drive time)
  // Zone B: Lakewood Ranch, Parrish, Venice (moderate drive)
  // Zone C: North Port, Port Charlotte, outer Parrish (long drive)

  // Rough bounding boxes based on SWFL geography
  // Bradenton core: ~27.45-27.55, -82.55 to -82.50
  // Sarasota core: ~27.30-27.40, -82.55 to -82.50
  // Lakewood Ranch: ~27.35-27.45, -82.40 to -82.30
  // Venice: ~27.05-27.15, -82.45 to -82.35
  // North Port: ~27.00-27.10, -82.25 to -82.10
  // Port Charlotte: ~26.95-27.05, -82.15 to -82.00

  if (lat >= 27.25 && lat <= 27.60 && lng >= -82.65 && lng <= -82.35) return 'A'; // Core
  if (lat >= 27.05 && lat <= 27.60 && lng >= -82.65 && lng <= -82.15) return 'B'; // Extended
  return 'C'; // Outer
}


// ─────────────────────────────────────────────
// PRICING MODIFIER CALCULATIONS
// ─────────────────────────────────────────────

/**
 * Pest control: year built modifier
 * Older homes = more entry points, more pest harborage
 * Returns dollar adjustment to per-application price
 */
function calcPestAgeModifier(yearBuilt) {
  if (!yearBuilt) return 0;
  if (yearBuilt < 1970) return 20;   // Pre-1970: significant gaps, old construction
  if (yearBuilt < 1985) return 15;   // Pre-1985: aging seals, original windows
  if (yearBuilt < 1995) return 10;   // Pre-1995: decent but aging
  if (yearBuilt < 2005) return 5;    // Pre-2005: starting to show wear
  return 0;                           // 2005+: modern construction, tight seals
}

/**
 * Pest control: construction material modifier
 * Wood frame = more entry points, more harborage
 * Returns dollar adjustment to per-application price
 */
function calcConstructionModifier(material) {
  switch (material) {
    case 'MIXED':       // wood + masonry reads as wood frame, as it did before the shared normalizer
    case 'WOOD_FRAME': return 12;  // More pest entry, more treatment time
    case 'CBS': return 0;          // Standard SWFL, baseline
    case 'BRICK': return -3;       // Slightly better sealed
    case 'METAL': return -5;       // Commercial, fewer entry points
    default: return 0;
  }
}

/**
 * Termite: construction vulnerability multiplier
 * Wood frame is dramatically more termite-susceptible
 * Returns multiplier on termite service pricing (1.0 = baseline)
 */
function calcTermiteConstructionMult(material) {
  switch (material) {
    case 'MIXED':
    case 'WOOD_FRAME': return 1.25;  // 25% more — higher risk, more treatment area
    case 'CBS': return 1.0;          // Standard SWFL baseline
    case 'BRICK': return 0.95;       // Slightly less susceptible
    case 'METAL': return 0.85;       // Minimal wood components
    default: return 1.0;
  }
}

/**
 * Termite: foundation modifier
 * Crawlspace/raised = different treatment approach, more labor
 * Returns dollar adjustment to trenching and bait station pricing
 */
function calcFoundationTermiteAdj(foundation) {
  switch (foundation) {
    case 'CRAWLSPACE': return 150;   // Can't standard trench, need crawlspace treatment
    case 'RAISED': return 200;       // Pier/piling, need different approach entirely
    case 'SLAB': return 0;           // Standard SWFL
    case 'BASEMENT': return 100;     // Uncommon in SWFL but possible
    default: return 0;
  }
}

/**
 * WDO inspection: time multiplier
 * Wood frame + crawlspace = significantly longer inspection
 * Returns multiplier on base WDO price (1.0 = baseline)
 */
function calcWDOTimeMult(material, foundation) {
  let mult = 1.0;
  if (material === 'WOOD_FRAME' || material === 'MIXED') mult += 0.20;     // More areas to inspect
  if (foundation === 'CRAWLSPACE') mult += 0.30;   // Crawlspace adds 30% time
  if (foundation === 'RAISED') mult += 0.25;        // Under-building inspection
  return Math.round(mult * 100) / 100;
}

/**
 * Overall pest pressure multiplier
 * Applied as a secondary adjustment after individual modifiers
 */
function calcPestPressureMult(pressure) {
  switch (pressure) {
    case 'LOW': return 0.90;
    case 'MODERATE': return 1.0;
    case 'HIGH': return 1.10;
    case 'VERY_HIGH': return 1.20;
    default: return 1.0;
  }
}


// ─────────────────────────────────────────────
// FIELD VERIFY FLAGS
// ─────────────────────────────────────────────
function buildFieldVerifyFlags(rc, ai, addressAudit = null, { parcelTurfBoundApplies = true, residentialUnitLookup = false, commercialProfile, campusParcel = null } = {}) {
  const flags = [];

  // Geocoder snapped the typed house number to a different premise — this
  // outranks (and replaces) the ordinary audit flags: even a roll-confirmed
  // typed number doesn't change the fact that the record below describes the
  // SNAPPED building, not the one the customer gave.
  if (addressAudit && addressAudit.snappedRecord) {
    const { typed, record } = addressAudit.snappedRecord;
    const rollNote = addressAudit.hasExactMatch
      ? `Both numbers exist on the ${addressAudit.county} county roll — confirm which property is the customer's before pricing`
      : addressAudit.streetExists
        ? `The county roll has no ${typed}${addressAudit.nearestNumbers.length ? ` (nearest existing: ${addressAudit.nearestNumbers.join(', ')})` : ''} — verify the address before pricing`
        : 'Verify the address before pricing';
    flags.push({
      field: 'address',
      reason: `Typed house number ${typed}, but the property record below describes ${record} — the geocoder snapped to a nearby premise. ${rollNote}`,
      priority: 'HIGH',
    });
  } else
  // Address itself is suspect — first, because it explains every other
  // missing-data line on the panel. Only set when the county roll ANSWERED
  // (a GIS outage yields no audit at all, see auditAddressHouseNumber).
  if (addressAudit && addressAudit.streetExists && !addressAudit.hasExactMatch
      && Array.isArray(addressAudit.numberInOtherZips) && addressAudit.numberInOtherZips.length) {
    // The typed number DOES exist on this street — in a different ZIP. Grid
    // street names repeat across cities, so this usually means the typed
    // city/ZIP belongs to another premise, not a typo'd house number.
    const nearest = addressAudit.nearestNumbers.length
      ? ` — nearest on this street in ${addressAudit.typedZip}: ${addressAudit.nearestNumbers.join(', ')}`
      : '';
    flags.push({
      field: 'address',
      reason: `${addressAudit.houseNumber} ${addressAudit.streetLabel} is on the ${addressAudit.county} county roll only in ZIP ${addressAudit.numberInOtherZips.join(', ')}, not the typed ${addressAudit.typedZip}${nearest}. The street name repeats across cities — verify the city/ZIP before pricing`,
      priority: 'HIGH',
    });
  } else if (addressAudit && addressAudit.streetExists && !addressAudit.hasExactMatch && campusParcel?.situsAddress) {
    // The map point sits well inside a commercial parcel recorded under
    // another number (a campus whose buildings share one county address):
    // the typed number is most likely right, and the open question is the
    // business's own space, not a typo.
    const campus = campusParcel;
    const use = campus.landUseDescription ? ` (${campus.landUseDescription.replace(/\s*\(\d+\)\s*$/, '')})` : '';
    flags.push({
      field: 'address',
      reason: `The ${addressAudit.county} county roll has no record of its own for ${addressAudit.houseNumber} ${addressAudit.streetLabel}. The map point is inside the parcel recorded as ${campus.situsAddress}${use}, one county record for several buildings. Confirm the address with the customer, and do not price from that parcel's size.`,
      priority: 'HIGH',
    });
  } else if (addressAudit && addressAudit.streetExists && !addressAudit.hasExactMatch) {
    const context = addressAudit.nearestNumbers.length
      ? ` The county lists other house numbers${addressAudit.typedZip ? ` in ZIP ${addressAudit.typedZip}` : ''}: ${addressAudit.nearestNumbers.join(', ')}. These are context only, not confirmed corrections.`
      : '';
    flags.push({
      field: 'address',
      reason: `The ${addressAudit.county} county roll could not match house number ${addressAudit.houseNumber} on ${addressAudit.streetLabel}. The home may be too new to be on the roll. Confirm the house number, street suffix, direction, and ZIP before pricing.${context}`,
      priority: 'HIGH',
    });
  } else if (addressAudit && !addressAudit.streetExists) {
    flags.push({
      field: 'address',
      reason: `${addressAudit.streetLabel} not found on the ${addressAudit.county} county roll — possible misspelling or brand-new plat; verify the address before pricing`,
      priority: 'HIGH',
    });
  }

  // Foundation unknown on older homes, or in a FEMA flood zone where slab is
  // an unsafe default. else-if keeps this to a SINGLE foundationType flag
  // (two would double-count in the win/loss byFlagField slice); the pre-1970
  // reason wins when both apply. The CRAWLSPACE/RAISED check further down only
  // fires when county data is authoritative, so it never overlaps these.
  const foundationUnverified = !rc?.foundationType || rc.foundationType === 'UNKNOWN';
  if (rc?.yearBuilt && rc.yearBuilt < 1970 && foundationUnverified) {
    flags.push({
      field: 'foundationType',
      reason: 'Pre-1970 home — foundation type not in records, could be raised/crawlspace',
      priority: 'HIGH'
    });
  } else if (rc?._floodZone?.sfha === true && foundationUnverified) {
    flags.push({
      field: 'foundationType',
      reason: `FEMA flood zone ${rc._floodZone.floodZone || 'SFHA'} — homes in special flood hazard areas are often elevated (stem-wall/pilings), not slab; verify foundation before termite/WDO`,
      priority: 'HIGH'
    });
  }

  // Construction material unknown
  if (!rc?.constructionMaterial || rc.constructionMaterial === 'UNKNOWN') {
    if (!ai?.constructionVisible || ai.constructionVisible === 'UNKNOWN') {
      flags.push({
        field: 'constructionMaterial',
        reason: 'Construction material not identified by property search or satellite',
        priority: 'MEDIUM'
      });
    }
  }

  // A unit resolved out of a stacked association has its lot WITHHELD on
  // purpose (the land is the association's) — the 'association' flag above
  // already explains it, so the generic missing-lot nudge stays quiet.
  if (rc && !rc.lotSize && !rc._parcel?.association
    && !/condo|apartment|multifamily|hoa common/i.test(String(rc.propertyType || ''))) {
    flags.push({
      field: 'lotSize',
      reason: 'Lot size missing from property sources — verify parcel/lot square footage before lawn, mosquito, or rodent pricing',
      priority: 'HIGH',
    });
  }

  // The INVERSE hazard: a CONDO record that DOES carry a lotSize is usually
  // carrying the development's whole parcel — county rolls file condo units
  // as per-unit folios, so the lot on one is the association's grounds, and
  // lot-priced services (mosquito's treatable area, rodent scoping) would
  // quote the entire development for one door (estimator-engine audit
  // 2026-08-30 #3). Lawn self-defends (lot-derived turf grades LOW and
  // parks). Deliberately CONDO-ONLY: apartment/multifamily strings are
  // whole-building records that route COMMERCIAL (detectCategory) where the
  // parcel lot is the correct basis — flagging them stripped the lot from
  // legitimate association/property-manager quotes (codex P1 r2).
  // HOA common-area parcels and aggregated/association records are
  // deliberately EXCLUDED: there the association or complex owner is the
  // customer, the parcel-scale lot is the correct quoting basis, and the
  // master-parcel guidance flag below covers that workflow (codex P1 ×2).
  // The wording stays scope-aware, not prescriptive — a whole-property
  // request keeps the parcel basis.
  // Provenance rides the EXISTING trusted-record mechanism (codex P1): the
  // type string is read off commercialSignalRecord — an unverified AI
  // web-search "Multifamily" is stripped there and cannot fire this — and a
  // technician-VERIFIED lot is the unit's own treatable area, not a parcel.
  // ANY parcel attesting 2+ units is a WHOLE-property record, not a
  // one-unit folio, and is EXEMPT: a duplex/triplex lot genuinely
  // describes the small property (GH codex P1 r1), and a "Multifamily
  // Condominium" master parcel attesting 8 units is the established
  // whole-building/association shape whose parcel lot is the correct
  // basis (GH codex P1 r7 — detectCategory routes it commercial). The
  // floor is 2: a condo UNIT's own folio attests exactly 1, the shape
  // this flag exists to catch (codex P1 r3). Counts come from county GIS
  // (_parcel.residentialUnits) or the TRUSTED record's own unitCount
  // (commercialSignalRecord already stripped untrusted web counts). On a
  // lot the merge ALSO field-flagged, THIS scoped flag wins and the
  // generic evidence loop below skips lotSize (GH codex P0: the wrong-
  // scope verdict must survive — a generic flag reads as number-only and
  // keeps forwarding shared-development turf; and two lotSize flags
  // double-count in the win/loss slices).
  const unitLotSignalRc = rc && rc.lotSize ? commercialSignalRecord(rc) : null;
  const unitLotParcelUnits = Number(rc?._parcel?.residentialUnits);
  // trustedUnitCount, not the raw record count: commercialSignalRecord
  // returns the whole record when the TYPE is authoritative, so a hybrid
  // county-condo record with a web-sourced development unit count could
  // otherwise exempt itself from the flag (codex P1 r6). Stricter still now
  // that the AI web-search path REPORTS unit counts (unitCount plumbing):
  // the exemption requires AUTHORITATIVE provenance — county/cadastral
  // record, or authoritative unitCount field evidence — because
  // trustedUnitCount passes an UNFLAGGED web count through, and a scraped
  // "48 units" on a condo folio must not suppress the wrong-scope flag.
  // PARCEL-scoped only (county / cadastral / verified): a builder or permit
  // page counts the DEVELOPMENT, not this folio, so its 2+ would forward a
  // shared development lot into unit pricing (pre-push codex P1 r3).
  const unitLotCountEvidence = rc?._fieldEvidence?.unitCount;
  const unitLotCountAuthoritative = unitLotCountEvidence
    ? PARCEL_SCOPED_UNIT_COUNT_SOURCES.has(String(unitLotCountEvidence.sourceType || '').toLowerCase())
    : (rc?._source === 'county' || rc?._source === 'cadastral');
  const unitLotTrustedUnitCount = unitLotSignalRc && unitLotCountAuthoritative
    ? Number(trustedUnitCount(unitLotSignalRc))
    : NaN;
  // A technician's verified count settles this alone — the stale parcel
  // aggregate must not keep exempting the wrong-scope warning after a
  // 48→1 on-site correction (pre-push codex P0 r5; same contract as
  // detectCategory / masterUnitCount / the enriched profile).
  const unitLotVerifiedCount = verifiedUnitCountOf(rc);
  const smallSharedParcel = unitLotVerifiedCount != null
    ? unitLotVerifiedCount >= 2
    : ((Number.isFinite(unitLotParcelUnits) && unitLotParcelUnits >= 2)
      || (Number.isFinite(unitLotTrustedUnitCount) && unitLotTrustedUnitCount >= 2));
  // Condo identity via the estimator's OWN predicate (isCondoRecord —
  // propertyType OR county land-use text, aggregated excluded), so an
  // "Office Condominium" land use behind a normalized 'Commercial' type is
  // caught the same way the unit-scope model catches it (codex P1 r4).
  // Land-use text is county metadata riding on the trusted-record read.
  const unitLotLandUse = rc?._parcel?.landUseDescription || rc?._raw?.landUse || null;
  const unitLotIsCondo = !!unitLotSignalRc
    && shadowIsCondoRecord({
      aggregated: rc?._parcel?.aggregated === true,
      propertyType: unitLotSignalRc.propertyType,
      landUseDescription: unitLotLandUse,
    });
  // The association/common-area exclusion scans the SAME two texts the
  // condo predicate scans (codex P1 r5): a "Condominium Common Area" land
  // use behind a normalized type is an association parcel, not a unit.
  // Covers the county label family for association-owned property:
  // "HOA Common Area", "Condominium Common Elements", "Common Property"
  // (codex P1 — 'Condominium Common Elements' matched isCondoRecord via
  // 'condominium' but escaped the exclusion).
  const unitLotAssociationText = /hoa\s*common|common\s*(area|element|propert)|association/i;
  if (rc && rc.lotSize
    && rc._fieldEvidence?.lotSize?.sourceType !== 'verified'
    && !rc._parcel?.aggregated && !rc._parcel?.association
    && !smallSharedParcel
    && !unitLotAssociationText.test(String(unitLotSignalRc?.propertyType || ''))
    && !unitLotAssociationText.test(String(unitLotLandUse || ''))
    && unitLotIsCondo) {
    flags.push({
      field: 'lotSize',
      // Machine-readable scope marker: consumers that must distinguish
      // "this lot describes the WRONG SCOPE (shared development)" from a
      // generic lot-evidence disagreement key on it — a generic flag says
      // verify the number, this one says the number measures the wrong
      // thing, so scope-derived estimates (satellite turf, bed area) are
      // wrong-scope too (GH codex P2 on #3626).
      scope: 'unit_parcel',
      reason: 'This lot size describes the development’s parcel, not one unit — confirm whether the quote covers a single unit (use the unit’s own treatable area) or the whole property before mosquito, rodent, or other lot-priced pricing',
      priority: 'HIGH',
    });
  }

  // Satellite AI pool signal without record confirmation — fires both when
  // the county roll says no pool (new pool vs neighbor's) and when there is
  // no county signal at all (hasPool null). Suppressed when a tech already
  // verified the answer on site (the AI's pool is the neighbor's).
  if (rc && rc.hasPool !== true && ai?.pool === 'YES'
      && rc?._fieldEvidence?.hasPool?.sourceType !== 'verified') {
    flags.push({
      field: 'pool',
      reason: 'AI detected possible pool not in property records — verify (may be neighbor)',
      priority: 'MEDIUM'
    });
  }

  // No property-record data at all. If AI search found facts, use a
  // lower-priority "verify on site" nudge rather than a "we know nothing"
  // alarm. Genuine "nothing at all" — no rc object — still HIGH.
  if (!rc) {
    flags.push({
      field: 'all',
      reason: 'No property record data — all property dimensions are estimated',
      priority: 'HIGH'
    });
  } else if (rc._source === 'ai') {
    flags.push({
      field: 'all',
      reason: `Property data sourced from AI web search${rc._aiSourceUrl ? ` — primary source: ${rc._aiSourceUrl}` : ''} — verify key dimensions on site`,
      priority: 'MEDIUM',
    });
  }

  if (rc?._dataQuality?.level === 'low') {
    flags.push({
      field: 'propertyDataQuality',
      reason: `Property data quality is low (${rc._dataQuality.score || 0}/100) — verify square footage, lot size, and stories before final pricing`,
      priority: 'HIGH',
    });
  } else if (rc?._dataQuality?.fieldVerifyCount > 0) {
    flags.push({
      field: 'propertyDataQuality',
      reason: `${rc._dataQuality.fieldVerifyCount} property field(s) have weak or conflicting source evidence`,
      priority: 'MEDIUM',
    });
  }

  for (const [field, evidence] of Object.entries(rc?._fieldEvidence || {})) {
    if (!evidence?.fieldVerify) continue;
    // The SCOPED condo unit-lot flag above outranks the generic lot-evidence
    // flag — the wrong-scope verdict must survive (public-quote treats a
    // generic lot flag as number-only and keeps forwarding turf), and two
    // lotSize flags double-count in the win/loss slices (GH codex P0+P2).
    if (field === 'lotSize' && flags.some((f) => f.field === 'lotSize' && f.scope === 'unit_parcel')) continue;
    let reason;
    if (field === 'propertyType' && evidence.sourceType === 'satellite') {
      const attach = String(ai?.structureAttachment || '').toUpperCase();
      const detail = attach === 'ATTACHED_INTERIOR' ? 'interior row unit, two shared walls'
        : attach === 'ATTACHED_END' ? 'end unit, one shared wall'
        : attach === 'STACKED' ? 'stacked/condo building'
        : 'an attached structure';
      reason = `Satellite imagery suggests ${rc.propertyType} (${detail}) — confirm townhome vs single-family before pricing`;
    } else if (evidence.disagreement) {
      reason = `${field} has conflicting AI/source evidence — verify before pricing`;
    } else {
      reason = `${field} came from ${evidence.sourceLabel || 'a weak source'} with ${evidence.confidence || 'low'} confidence`;
    }
    flags.push({
      field,
      reason,
      priority: ['squareFootage', 'lotSize', 'stories'].includes(field) ? 'HIGH' : 'MEDIUM',
    });
  }

  // Unassessed vacant parcel: the roll knows the parcel but carries no
  // building. Could be an unbuilt lot OR new construction the roll hasn't
  // caught up to — the roll alone can't split them (codex P1), so the copy
  // presents both and every remote source is blind either way: the
  // customer's answer is the only fix. One situation flag plus accurate
  // per-field copy below.
  const vacantParcel = detectUnassessedVacantParcel(rc);
  if (vacantParcel) {
    flags.push({
      field: 'vacantParcel',
      reason: `County roll shows ${vacantParcel.landUseDescription || 'vacant land'} with no building record — an unbuilt lot, or new construction the county hasn't assessed yet. If a home is standing or under way, ask the customer for plan sq ft and stories and save them as field-verified.`,
      priority: 'HIGH',
    });
  }

  // Multi-situs master parcel: the roll DID match the address, but as one
  // situs line of a parcel shared with other units, so parcel-level
  // dimensions describe the whole parcel and the county record
  // intentionally ships without sqft/lot/stories. Park semantics are only
  // claimed at association scale (≥5 addresses, the same threshold the
  // stacked-parcel aggregation uses) or when the GIS lane confirmed DOR 28
  // — a 2–4 address parcel is more likely a duplex/small multi-unit and
  // gets neutral copy.
  const parkParcel = detectMultiSitusMasterParcel(rc);
  // A COMMERCIAL profile (the lookup's own read, or the category the
  // business-scope answer resolved: `commercialProfile`) on a shared parcel
  // the roll did not positively identify as a park must not be told it is
  // "homes on a land-lease community" (seen 2026-10-05: a salon in a
  // 24-address plaza). The roll's address count alone cannot tell a plaza
  // from a campus or a park whose attributes did not load, so the copy
  // states only what is known: several addresses, one parcel.
  // The supplied resolved category is authoritative (a unit lookup the
  // guardrails reclassified to residential must keep residential copy);
  // the record's own read is used only when no category was supplied.
  const commercialRead = typeof commercialProfile === 'boolean'
    ? commercialProfile : detectCategory(rc, ai || {}) === 'COMMERCIAL';
  const sharedCommercialParcel = Boolean(parkParcel) && parkParcel.parkConfirmed !== true && commercialRead;
  if (sharedCommercialParcel) {
    flags.push({
      field: 'parkParcel',
      reason: `Address is one of ${parkParcel.situsCount} addresses on a single county parcel (a plaza, a center or another shared property), so this address's own sq ft, lot size, and stories are not on the roll. Get them from the customer or on site and save them as field-verified.`,
      priority: 'HIGH',
    });
  } else if (parkParcel) {
    flags.push({
      field: 'parkParcel',
      reason: (parkParcel.parkConfirmed || parkParcel.situsCount >= 5)
        ? `Address is one of ${parkParcel.situsCount} homes on a single county master parcel — a land-lease community (mobile-home park or similar), so per-home sq ft, lot size, and stories are not on the roll. Get home dimensions from the customer or on site and save them as field-verified.`
        : `Address shares one county parcel with ${parkParcel.situsCount - 1} other unit(s) — a duplex or small multi-unit parcel, so the roll's dimensions describe the whole building and lot, not this unit. Get the unit's sq ft and stories from the customer or on site and save them as field-verified.`,
      priority: 'HIGH',
    });
  }

  // Multifamily/HOA master-parcel guidance: county rolls model condo and
  // townhome communities as building-level "Multifamily" parcels, so a
  // unit-less address (typed or geocoder-snapped) resolves to the
  // ASSOCIATION'S whole-building parcel and flips an individual resident's
  // lookup to Commercial (two real leads in two days: a condo flea call and
  // a townhome spider/wasp form lead, both truly residential units).
  // Guidance only — the classification, the commercial manual-quote gate,
  // and every pricing path are untouched; the operator decides
  // resident-vs-association. Distinct field key so the win/loss byFlagField
  // slice doesn't double-count propertyType. The subtype is derived from the
  // RECORD alone (no ai) so a satellite/AI commercial signal on a
  // non-multifamily record can't produce copy asserting county master-parcel
  // provenance it doesn't have — commercialSignalRecord inside these helpers
  // already strips untrusted web-sourced type strings (the Gateway Ave
  // guard), so "record alone" means trusted-record evidence. The copy
  // additionally asserts COUNTY-ROLL provenance, so the TYPE FIELD itself
  // must be county-backed: a pure county/cadastral merge, an authoritative
  // propertyType evidence source, or the stacked-parcel aggregation. A
  // legacy AI-cache record (no field evidence) or a hybrid whose type came
  // from a web hit is trusted for classification but must not produce
  // county-master copy (codex P1 ×2).
  // County/cadastral ONLY — verified/permit/builder are authoritative for
  // classification but are not the county roll, and this copy claims
  // county-roll provenance (codex P1).
  const COUNTY_ROLL_SOURCES = new Set(['county', 'cadastral']);
  // Field evidence, WHERE IT EXISTS, is the authority on where the type
  // came from (codex P2): applyVerifiedOverrides rewrites propertyType's
  // evidence to sourceType 'verified' but leaves rc._source at 'county',
  // so a record-level arm evaluated first would credit the county roll for
  // a technician's override ('HOA Common Area', or 'Multifamily' with a
  // multi-unit count) and tell the operator the roll classified it. Only
  // when propertyType carries NO evidence does the record-level source —
  // or the stacked-parcel aggregation, which is assembled from county unit
  // parcels — stand in for it.
  const typeEvidenceSource = rc?._fieldEvidence?.propertyType
    ? String(rc._fieldEvidence.propertyType.sourceType || '').toLowerCase()
    : null;
  const countyBackedType = Boolean(rc) && (typeEvidenceSource !== null
    ? COUNTY_ROLL_SOURCES.has(typeEvidenceSource)
    : (COUNTY_ROLL_SOURCES.has(String(rc._source || '')) || Boolean(rc._parcel?.aggregated)));
  // A unit-address lookup already answered "which unit" — its own
  // propertyType flag carries the unit-dimension instruction, so the
  // master-parcel guidance (which asks to collect the unit number) stays
  // quiet.
  if (rc && countyBackedType && !residentialUnitLookup
      && detectCategory(rc, ai) === 'COMMERCIAL' && detectCategory(rc, {}) === 'COMMERCIAL') {
    const masterParcelSubtype = resolveCommercialSubtype(rc, {});
    // Positive master-parcel evidence, so a county match for ONE condo unit
    // ("Multifamily Condominium", unitCount 1, its own parcel) is never told
    // its correct unit dimensions are the building's (codex P1). Aggregates
    // count via residentialUnits — the real Manatee condo-building records
    // carry unitCount 1 with _parcel.residentialUnits 30–48. The HOA
    // common-area subtype needs no unit count: that parcel is association
    // property (a clubhouse/greenbelt), never a resident's own home.
    // _parcel.residentialUnits is COUNTY GIS by construction — attachParcelMeta
    // stamps it straight off the roll layer — so it is trusted evidence whether
    // or not the lookup stacked unit parcels. Gating it on `aggregated` hid the
    // only positive evidence on the commonest master shape (codex P1): county
    // GIS returns ONE multifamily master polygon, attachParcelMeta records its
    // 48 assessed units, `aggregated` stays unset, and buildCadastralRecord
    // leaves unitCount at the seeded 1 — so a 48-unit building failed the
    // evidence test and got none of this guidance, which is the exact
    // commercial diversion the flag exists to catch. A single condo UNIT's own
    // parcel carries residentialUnits 1, so the one-unit guard still holds.
    // Bounded like the aggregate seeding (ai-property-lookup coerceInt 2–2000)
    // so a bad layer response can't claim thousands of units.
    const parcelUnits = Math.min(Number(rc._parcel?.residentialUnits) || 0, 2000);
    const masterUnitCount = verifiedUnitCountOf(rc)
      ?? Math.max(Number(trustedUnitCount(rc)) || 0, parcelUnits);
    const masterParcelEvidence = masterUnitCount > 1 || Boolean(rc._parcel?.aggregated);
    if (masterParcelSubtype === 'hoa_common_area_residential'
        || (masterParcelSubtype === 'multifamily_common_area_residential' && masterParcelEvidence)) {
      const unitCount = masterUnitCount;
      // The unit re-lookup is only recommended on POSITIVE evidence the
      // community parcels each unit: condo/townhome text on the trusted
      // record, or the stacked-parcel aggregation (which is built from
      // exactly those unit parcels). Generic "Multifamily" labels cover
      // rental buildings too — those units have no separate county parcels,
      // so the safe default is customer-supplied dimensions, with a hedge
      // for Multifamily-labeled condo communities.
      const recordText = commercialSignalText(commercialSignalRecord(rc), {});
      const unitsParcelled = /condo|condominium|townhome|townhouse/.test(recordText)
        || Boolean(rc._parcel?.aggregated);
      const unitDimensionStep = unitsParcelled
        ? 'collect the unit number and re-run the lookup with it (condo/townhome unit parcels carry the unit\'s own dimensions), or replace home/lot sq ft and stories with the unit\'s actual figures'
        : 'collect the unit number and get the unit\'s own sq ft and stories from the customer — rental complexes have no per-unit county parcels; if this is actually an individually parcelled condo/townhome community, running the lookup again with the unit number will pull the unit\'s own record';
      // Dimension provenance is per FIELD: a tech-verified or builder value
      // may have overridden the county's — only county-sourced dimensions
      // are the master parcel's, so only claim (and warn about) those
      // (codex P1). Absent per-field evidence on a county-backed record,
      // the value is the county's.
      const countyDim = (field) => {
        // PRESENCE first, provenance second (codex P2): a value the roll
        // never supplied cannot be "prefilled" or "the whole building's",
        // and absent field evidence made the provenance test pass it
        // anyway. This bit systematically — the Sarasota GIS parser always
        // sets `stories` to null (county-parcel-gis.js), so every Sarasota
        // master parcel warned the operator about a prefilled story count
        // that was never there. 0 counts as absent, matching how the rest
        // of this file reads these dimensions.
        const value = rc[field];
        if (value == null || value === '' || Number(value) === 0) return false;
        const ev = rc._fieldEvidence?.[field];
        if (!ev) return true;
        return COUNTY_ROLL_SOURCES.has(String(ev.sourceType || '').toLowerCase());
      };
      const countyDimLabels = [
        countyDim('squareFootage') ? 'sq ft' : null,
        countyDim('lotSize') ? 'lot' : null,
        countyDim('stories') ? 'stories' : null,
      ].filter(Boolean);
      const dimensionWarning = countyDimLabels.length
        ? `, and the prefilled ${countyDimLabels.join(', ')} ${countyDimLabels.length > 1 ? 'are' : 'is'} the WHOLE BUILDING'S, not one home's. Do NOT save ${countyDimLabels.length > 1 ? 'these' : 'it'} as field-verified — that would permanently pin the building's dimensions to this address.`
        : '.';
      flags.push({
        field: 'commercialSubtype',
        reason: `Commercial verdict describes the ${unitCount > 1 ? `${unitCount}-unit ` : ''}building/association master parcel — county rolls file residential communities this way${dimensionWarning} If the customer occupies ONE unit: ${unitDimensionStep}; then set Property Type to the actual unit type, set Commercial to No, and clear the Commercial Subtype — a Commercial property type alone keeps commercial pricing. Commercial applies only when the client is the association, complex owner, or property manager.`,
        priority: 'HIGH',
      });
    }
  }

  // One home resolved out of a stacked condo/HOA association (own street
  // number, shared county polygon — paired villas / townhomes): the unit's
  // own roll row priced this lookup, and the association's land was
  // withheld on purpose. Say so, and leave the HOA door open — commercial
  // applies only when the association or its manager is the client.
  const association = rc?._parcel?.association;
  if (association && Number(association.residentialUnits) > 1) {
    const units = Number(association.residentialUnits);
    const totals = [
      `${units} units`,
      Number(association.buildingCount) > 1 ? `${Number(association.buildingCount)} buildings` : null,
      Number(association.livingAreaSqft) > 0 ? `${Math.round(Number(association.livingAreaSqft)).toLocaleString()} sf living` : null,
      Number(association.lotSqft) > 0 ? `${Math.round(Number(association.lotSqft)).toLocaleString()} sf land` : null,
    ].filter(Boolean).join(' · ');
    flags.push({
      field: 'association',
      reason: `This home is one unit of a ${units}-unit condo/HOA association — the county stacks every unit on one shared parcel. Sq ft, stories, and year built are this unit's own roll figures; lot is left blank because the land is the association's common ground. Price as residential. Commercial applies only if the association or its property manager is the client — then set Commercial to Yes with subtype multifamily_common_area_residential and quote the association totals (${totals}).`,
      priority: 'MEDIUM',
    });
  }

  // Home sq ft has no source (client + lead automation fall back to a flat
  // 2,000 sq ft default — there is no lot-size estimator, so say so).
  // The home's own building permit (R2-B) names the plan's size: the flag
  // says where the prefill came from. Same gates as the plat median below
  // (unit lookup, unconfirmed address, commercial), and it does not need a
  // lot size — the new-plat miss this serves has no county record at all.
  const permitPlan = rc && !residentialUnitLookup
    && !flags.some((flag) => flag?.field === 'address') && detectCategory(rc, ai || {}) !== 'COMMERCIAL'
    ? permitBuildingFactsEstimate(rc) : null;
  if (permitPlan) {
    const parts = [`${permitPlan.conditionedSqft.toLocaleString('en-US')} sq ft conditioned`];
    if (permitPlan.underRoofSqft) parts.push(`${permitPlan.underRoofSqft.toLocaleString('en-US')} sq ft under roof`);
    if (permitPlan.stories) parts.push(`${permitPlan.stories} ${permitPlan.stories === 1 ? 'story' : 'stories'}`);
    flags.push({
      field: 'homeSqFt',
      reason: `Home sq ft not on the county roll yet (new construction). Prefilled from ${permitPlan.sourceLabel}: ${parts.join(', ')} — the permitted plan, not a measurement; confirm the size with the customer before pricing`,
      priority: 'HIGH',
    });
  } else if (rc && !rc.squareFootage && rc.lotSize) {
    // Same gate as the profile's subdivisionMedian: an unconfirmed address
    // (address flags are pushed above) gets the median-free copy too.
    const platMedian = vacantParcel && !residentialUnitLookup && !flags.some((flag) => flag?.field === 'address')
      && (residentialUnitLookup || detectCategory(rc, ai || {}) !== 'COMMERCIAL')
      ? subdivisionMedianEstimate(rc) : null;
    flags.push({
      field: 'homeSqFt',
      reason: vacantParcel
        ? (platMedian
          ? `Home sq ft not on the county roll (vacant parcel — possibly new construction). Prefilled with the median of ${platMedian.sampleCount.toLocaleString('en-US')} assessed homes ${platMedian.lotBanded ? 'on similar-size lots ' : ''}in this plat, ${platMedian.medianSqft.toLocaleString('en-US')} sq ft${platMedian.minSqft && platMedian.maxSqft ? ` (range ${platMedian.minSqft.toLocaleString('en-US')}–${platMedian.maxSqft.toLocaleString('en-US')})` : ''} — confirm the size with the customer before pricing`
          : VACANT_SQFT_FLAG_COPY)
        : 'Home sq ft missing from records — estimator defaults to 2,000 sq ft; verify before pricing',
      priority: 'HIGH'
    });
  }

  // Year built missing (affects pest/termite modifiers)
  if (!rc?.yearBuilt) {
    flags.push({
      field: 'yearBuilt',
      reason: 'Year built not in records — age-based pricing modifiers not applied',
      priority: 'MEDIUM'
    });
  }

  // HOA detected — may have service restrictions
  if (rc?.hoaFee && rc.hoaFee > 0) {
    flags.push({
      field: 'hoa',
      reason: `HOA community ($${rc.hoaFee}/mo) — check for lawn chemical restrictions and insurance requirements`,
      priority: 'LOW'
    });
  }

  // Organization-owned — note for context (common in SWFL for LLCs/trusts)
  // Don't flag as a warning — many homeowners use LLCs

  // Wood frame construction
  if (['WOOD_FRAME', 'MIXED'].includes(rc?.constructionMaterial) ||
      ai?.constructionVisible === 'WOOD_FRAME') {
    flags.push({
      field: 'constructionMaterial',
      reason: 'Wood frame construction — higher termite risk, verify exterior condition',
      priority: 'MEDIUM'
    });
  }

  // Crawlspace or raised foundation
  const foundation = inferFoundation(rc, ai);
  if (foundation === 'CRAWLSPACE' || foundation === 'RAISED') {
    flags.push({
      field: 'foundationType',
      reason: `${foundation} foundation — termite treatment approach differs from standard slab`,
      priority: 'HIGH'
    });
  }

  // Low AI confidence
  if (ai?.confidenceScore && ai.confidenceScore < 60) {
    flags.push({
      field: 'aiAnalysis',
      reason: `AI confidence ${ai.confidenceScore}% — satellite imagery may be obstructed or outdated`,
      priority: 'MEDIUM'
    });
  }

  const estimatedTurfSf = firstNonNegativeNumber(ai?.estimatedTurfSf);
  const turfReviewReasons = turfRiskReasons({
    ...ai,
    lotSqFt: rc?.lotSize,
    aiConfidence: ai?.confidenceScore,
    // TRUSTED county ceiling only (county-complete + county-sourced dims) —
    // ai carries no county figures; the profile path passes its own
    // countyTurfCeilingSf. Shared-turf exemption rides in from the caller
    // (codex #3224 P2): a trusted condo/townhome's lawn legitimately spans
    // beyond its parcel, so the exceeds-ceiling reason is spurious there.
    countyTurfCeilingSf: parcelTurfBoundApplies ? trustedCountyTurfCeiling(rc)?.turfSf : null,
  });
  if (estimatedTurfSf > 0 && turfReviewReasons.length > 0) {
    flags.push({
      field: 'estimatedTurfSf',
      reason: `AI turf estimate ${Math.round(estimatedTurfSf).toLocaleString()} sq ft needs review — ${turfReviewReasons.join(', ')}`,
      priority: estimatedTurfSf >= TURF_REVIEW_THRESHOLD_SQFT || turfReviewReasons.some(reason => /% of lot/.test(reason)) ? 'HIGH' : 'MEDIUM',
    });
  }

  // Vegetation on structure
  if (ai?.vegetationOnStructure === 'SIGNIFICANT') {
    flags.push({
      field: 'vegetation',
      reason: 'Significant vegetation touching structure — pest bridge, recommend cutting back',
      priority: 'MEDIUM'
    });
  }

  // Pool permit on record but no assessed pool: brand-new construction the
  // annual roll hasn't caught up to — verify on site (changes mosquito/lawn
  // quoting context). Positive-only: no permit never flags. Skipped when a
  // pool flag already exists so one field isn't double-prompted.
  if (
    rc?._poolPermits?.poolPermit
    && rc?.hasPool !== true
    && !flags.some((f) => f.field === 'pool')
  ) {
    const issued = rc._poolPermits.poolPermit.issuedAt;
    flags.push({
      field: 'pool',
      reason: `County pool permit on record${issued ? ` (issued ${issued})` : ''} but no assessed pool — likely new construction`,
      priority: 'HIGH'
    });
  }

  return flags;
}


// ─────────────────────────────────────────────
// CALCULATE ESTIMATE (uses v1 modular pricing engine via adapter)
//
// Session 11a: v2's calculateEstimate has been retired. This handler now
// translates the (profile, selectedServices, options) call shape into v1's
// single-input shape, calls generateEstimate, and remaps the v1 output into
// the legacy envelope EstimatePage consumes (via v1-legacy-mapper).
//
// Sub-steps land incrementally: urgency/afterHours fan-out → 2b-2,
// roachModifier auto-fire → 2b-3, manualDiscount → 2b-4.
// ─────────────────────────────────────────────
// Ceiling-vs-request validity check for the translate adapter (see the
// countyTurfCeilingSf mapping below). footprintTurfParts records the exact
// inputs the county ceiling was computed from. Two recognized bases, both
// produced by computeFootprintTurf:
//   'living_area' (also pre-basis records, where the key is absent) —
//     footprint = squareFootage/stories, so an edited home size, lot, or
//     story count invalidates;
//   'gross_under_roof' — footprint = the roll's per-building gross areas ÷
//     stories, which doesn't budge with homeSqFt, so only the lot and the
//     recorded story count are checked.
// Any OTHER basis value is unrecognized and fails closed (codex #3224 r2
// P2): a new basis may only pass once its producer ships alongside
// matching validation here. An operator type correction to a shared-turf
// type also drops the ceiling (codex #3224 r2 P1) — the unit's lawn
// legitimately spans beyond the parcel the ceiling described.
function countyCeilingStillValid(p, { homeSqFt, lotSqFt, stories }) {
  if (p?.countyTurfCeilingSf == null) return false;
  if (SHARED_TURF_TYPE_RE.test(String(p.propertyType || '').toUpperCase())) return false;
  const parts = p?.footprintTurfParts && typeof p.footprintTurfParts === 'object'
    ? p.footprintTurfParts
    : null;
  if (!parts) return false;
  const basis = String(parts.footprintBasis || 'living_area');
  if (basis !== 'living_area' && basis !== 'gross_under_roof') return false;
  if (!(lotSqFt > 0) || Math.abs(lotSqFt - Number(parts.lotSqFt)) > 1) return false;
  if (parts.stories != null
      && Math.abs(Math.max(1, Number(stories) || 1) - Number(parts.stories)) > 0.01) return false;
  if (basis === 'gross_under_roof') {
    // The gross basis always records its stories (computeFootprintTurf) —
    // a stories edit is caught above. A homeSqFt edit usually doesn't move
    // a gross footprint (the roll's figure governs), EXCEPT when the edited
    // living/stories would exceed it: computeFootprintTurf floors the
    // footprint at living/stories, so that edit would have RAISED the
    // footprint and lowered the ceiling — forwarding the stale higher
    // ceiling would price excess turf (codex #3229 P1). Drop it there.
    if (parts.stories == null) return false;
    const livingFootprint = Math.round((Number(homeSqFt) || 0) / Math.max(1, Number(stories) || 1));
    return livingFootprint <= Number(parts.footprintSf) + 1;
  }
  const expectedFootprint = Math.round((Number(homeSqFt) || 0) / Math.max(1, Number(stories) || 1));
  if (!(expectedFootprint > 0) || Math.abs(expectedFootprint - Number(parts.footprintSf)) > 1) return false;
  return true;
}

// Bermuda suppression is dark until GATE_BERMUDA_SUPPRESSION is flipped.
// Requested-while-dark fails CLOSED with a 400 the builder surfaces verbatim.
// Tree & shrub service-line inputs from the admin builder (audit
// INP-001..005). A present-but-malformed value is REJECTED at the API
// boundary — never silently dropped, defaulted, or clamped into a confident
// price; an absent value stays absent so the pricer's own fallbacks run.
// 'light' (4x/quarterly) is retired for NEW quotes (owner directive
// 2026-09-24: "remove quarterly tree and shrub care from the estimates and
// services") — dropped from this builder input's accepted values, same
// treatment as a genuinely unknown tier. The one grandfathered quarterly
// customer's existing plan is unaffected: this validates a NEW property
// lookup / estimate build, never a replay of their stored engine inputs.
// Shared chokepoint (codex P1 round 2 pre-push): isSellableTreeShrubTier
// (pricing-engine/retired-sale-catalog.js), never a locally hand-rolled
// tier set — the next tier retirement is one edit there, not one per file.
const TREE_SHRUB_ACCESS = new Set(['easy', 'moderate', 'difficult']);
function treeShrubInputError(message) {
  const err = new Error(message);
  err.statusCode = 400;
  err.code = 'TREE_SHRUB_INPUT_INVALID';
  // Input rejection, not engine breakage: the save-time replay
  // (serverRecomputeFromEstimateData) fails OPEN to the browser preview on
  // engine errors, but a malformed tree & shrub input must never ride that
  // fallback into a persisted price — persistence rethrows this marker and
  // the save 400s, exactly like the Bermuda gate (codex #3272 r1).
  err.failClosed = true;
  return err;
}
// Strict whole-number SHAPE: a safe non-negative integer number, or a string
// of plain digits (whitespace-trimmed). Number() alone would admit true, [],
// '1e2', '0x10' and imprecise magnitudes through a boundary that promises to
// reject malformed input (pre-push r6 P1). Returns NaN for anything else.
function strictWholeNumber(value) {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0 ? value : NaN;
  if (typeof value === 'string' && /^\s*\d{1,9}\s*$/.test(value)) return Number(value.trim());
  return NaN;
}
const isBlankInput = (value) => value === undefined || value === null
  || (typeof value === 'string' && value.trim() === '');
// First PRESENT value wins: a non-negative integer (an explicit 0 is a real
// answer) is returned, a malformed one throws, undefined/null/'' are skipped.
function firstNonNegativeIntegerOrThrow(label, ...values) {
  for (const value of values) {
    if (isBlankInput(value)) continue;
    const n = strictWholeNumber(value);
    if (Number.isNaN(n)) throw treeShrubInputError(`${label} must be a whole number of 0 or more.`);
    return n;
  }
  return undefined;
}

function requireBermudaSuppressionGate() {
  if (require('../config/feature-gates').gateEnvValue('GATE_BERMUDA_SUPPRESSION')) return true;
  const err = new Error('Bermudagrass suppression is not enabled on this environment (GATE_BERMUDA_SUPPRESSION) — uncheck the add-on or flip the gate.');
  err.statusCode = 400;
  err.code = 'BERMUDA_SUPPRESSION_GATED';
  // Policy rejection, not engine breakage: the save-replay pipeline fails
  // OPEN (CLIENT_FALLBACK) on engine errors by design, but a gated add-on
  // must never ride that fallback into a persisted estimate — persistence
  // rethrows errors carrying this marker (codex #3272 r1).
  err.failClosed = true;
  throw err;
}

// Area add-on treatments (GATE_AREA_ADDONS, owner rulings 2026-10-08). The
// estimator posts options.areaAddOns = [{ key, areaSqFt, grassType? }] plus ONE
// options.areaAddOnVisit ('standalone' | 'sameTripAddOn', default standalone)
// for the whole group, and this is the ONE place it becomes engine
// services.areaAddOns / services.areaAddOnVisit. Same posture as
// the Bermuda gate: requested-while-dark fails CLOSED with a 400 the builder
// surfaces verbatim, and the save-replay rethrows it (failClosed). Anything the
// engine owns (known key, positive area, visit context, the host service for a
// same-visit add-on) is validated by the engine's one validator, not here; this
// boundary only refuses a malformed envelope, the legacy `applications` field
// (one application per estimate in version 1) and an unverified grass.
function areaAddOnInputError(message, code = 'AREA_ADDON_INPUT_INVALID') {
  const err = new Error(message);
  err.statusCode = 400;
  err.code = code;
  err.failClosed = true;
  return err;
}
function requireAreaAddOnsGate(raw) {
  const gates = require('../config/feature-gates');
  if (gates.gateEnvValue('GATE_AREA_ADDONS')) return;
  if (gates.turfPricingV2Live?.() && Array.isArray(raw)
    && raw.every((e) => e && (e.key === 'fire_ant_yard' || e.key === 'web_sweep'))) return;
  throw areaAddOnInputError('Area add-on treatments are not enabled on this environment (GATE_AREA_ADDONS) - remove the add-ons or flip the gate.', 'AREA_ADDONS_GATED');
}
// `track` is the estimate's grass track; `grassChosen` says the operator
// picked it (the translator defaults an unpicked grass to St. Augustine, which
// must never price a label-bound add-on: that add-on then quotes as custom).
// A label-bound entry's OWN grass (the estimator row's required Grass select)
// wins over the estimate's: a chosen grass prices by itself, and an empty or
// "unknown" one quotes as custom even when the estimate names a grass.
function areaAddOnsFromOptions(options, { track, grassChosen }) {
  const raw = options.areaAddOns;
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) throw areaAddOnInputError('areaAddOns must be a list of { key, areaSqFt }.');
  if (raw.length === 0) return undefined;
  requireAreaAddOnsGate(raw);
  const { AREA_ADDONS } = require('../services/pricing-engine/constants');
  return raw.map((entry, index) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw areaAddOnInputError(`areaAddOns entry ${index + 1} must be an object.`);
    }
    if (entry.applications !== undefined) {
      throw areaAddOnInputError('applications is not supported: each area add-on is one application per estimate, and a second application is a new estimate.');
    }
    // The visit is chosen once for the whole group. A per-add-on visitContext
    // from an older client is refused: honoring it would charge the drive twice.
    if (entry.visitContext !== undefined) {
      throw areaAddOnInputError('visitContext is set once for all area add-ons (options.areaAddOnVisit), not on each add-on - update the estimator and send areaAddOnVisit.', 'AREA_ADDON_VISIT_PER_ENTRY');
    }
    const cfg = typeof entry.key === 'string' && Object.prototype.hasOwnProperty.call(AREA_ADDONS.items, entry.key)
      ? AREA_ADDONS.items[entry.key] : null;
    return {
      key: entry.key,
      ...(entry.areaSqFt !== undefined ? { areaSqFt: entry.areaSqFt } : {}),
      ...(cfg?.requiresGrassTrack ? { grassType: areaAddOnGrass(entry.grassType, { track, grassChosen }) } : {}),
    };
  });
}
// A label-bound add-on's grass. A string is the rep's choice ('' = not chosen yet
// = unknown). An explicit null is also "not chosen" (the client contract sends
// 'unknown'), so it never borrows the estimate's grass. Only an ABSENT field
// takes the estimate's grass, and only when the rep chose one on the form.
function areaAddOnGrass(value, { track, grassChosen }) {
  if (typeof value === 'string') return value.trim() || 'unknown';
  if (value === null) return 'unknown';
  return grassChosen ? track : 'unknown';
}
// The group's visit: absent = their own visit; anything else must be a known context.
function areaAddOnVisitFromOptions(options) {
  const visit = options.areaAddOnVisit;
  if (visit === undefined || visit === null) return 'standalone';
  if (visit !== 'standalone' && visit !== 'sameTripAddOn') {
    throw areaAddOnInputError("areaAddOnVisit must be 'standalone' or 'sameTripAddOn'.", 'AREA_ADDON_VISIT_INVALID');
  }
  return visit;
}

// The engine's services.areaAddOns / services.areaAddOnVisit for these options: both, or nothing.
function areaAddOnServices(options, ctx) {
  const areaAddOns = areaAddOnsFromOptions(options, ctx);
  return areaAddOns ? { areaAddOns, areaAddOnVisit: areaAddOnVisitFromOptions(options) } : {};
}

// Mosquito misting system (GATE_MOSQUITO_MISTING, misting PR 2b). The estimator posts selectedServices MOSQUITO_MISTING plus
// options.mosquitoMisting = { tier, nozzles, risers, solution, refillsPerYear } and this is the ONE place it becomes engine
// services.mosquitoMisting. Requested-while-dark fails CLOSED with a 400 (like the area add-ons), and the save-replay rethrows it
// (failClosed). Values pass through exactly as typed: the pricer owns the validation (a fractional or non-numeric count is recorded
// as a reason and falls back, never silently rounded into another quote), so this boundary only refuses a malformed envelope.
const MISTING_OPTION_KEYS = ['tier', 'nozzles', 'risers', 'solution', 'refillsPerYear'];
function mistingInputError(message, code = 'MOSQUITO_MISTING_INPUT_INVALID') {
  const err = new Error(message);
  err.statusCode = 400;
  err.code = code;
  err.failClosed = true;
  return err;
}
function mosquitoMistingFromOptions(options) {
  if (!require('../config/feature-gates').mosquitoMistingLive()) {
    throw mistingInputError('The mosquito misting system is not enabled on this environment (GATE_MOSQUITO_MISTING) - remove it or flip the gate.', 'MOSQUITO_MISTING_GATED');
  }
  const raw = options.mosquitoMisting;
  if (raw === undefined || raw === null) return true;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw mistingInputError('mosquitoMisting must be an object of { tier, nozzles, risers, solution, refillsPerYear }.');
  return Object.fromEntries(MISTING_OPTION_KEYS.filter((key) => raw[key] !== undefined && raw[key] !== null && raw[key] !== '').map((key) => [key, raw[key]]));
}

// An association's common-area job (HOA / multifamily), by the operator's
// business type or the property's subtype. One predicate for the lookup's
// suite scope and the translate-time refusal; the estimate tool's
// wholeProperty retry mirrors it (EstimateToolViewV2 doLookup).
function isAssociationCommercialJob({ commercialRiskType = null, commercialSubtype = null } = {}) {
  return ['hoa_common_area', 'multifamily'].includes(commercialRiskType)
    || /^(?:hoa|multifamily)/.test(String(commercialSubtype || ''));
}

// The Seal scope pick of the admin estimate tool, as services.exclusion fields: {} without a Whole home
// pick. The pick passes through; the estimate engine makes the one GATE_EXCLUSION_WHOLE_HOME decision.
function wholeHomeSealFields(options, home) {
  return options.exclSealScope === 'whole_home' ? { sealScope: 'whole_home', ...home } : {};
}

// The Roof style pick of the admin estimate tool, as services.exclusion fields: {} without a pick. The pick passes
// through (the feet only with Barrel tile); the estimate engine makes the one GATE_EXCLUSION_ROOF_STYLE_PRICING decision.
function roofStyleFields(options) {
  // Only a missing, null or empty pick is "not confirmed"; any other value (a number, object, boolean) passes through
  // so the engine's validation refuses it (EXCLUSION_ROOF_STYLE_INVALID) instead of the route silently dropping it.
  const style = options.exclRoofStyle;
  if (style === undefined || style === null || style === '') return {};
  if (style !== 'barrel_tile') return { roofStyle: style };
  const { parseBarrelEaveFt, invalidBarrelEaveFtError } = require('../services/estimate-roof-style-replay');
  const barrelEaveFt = parseBarrelEaveFt(options.exclBarrelEaveFt);
  if (barrelEaveFt === null) throw invalidBarrelEaveFtError();
  return { roofStyle: style, barrelEaveFt };
}

function buildTermiteServiceInput(o, measured) {
  // True when the Perimeter LF (trenching) box holds the lookup's own estimate: bait then follows the footprint and layout.
  const measurements = { ...measured, ...(o.trenchingPerimeterEstimated === true ? { propertyPerimeterEstimated: true } : {}) };
  const plan = String(o.termitePlan || '').toLowerCase();
  // Saved quotes replay through here too: no plan on the form means the older quarterly program.
  if (plan === NEW_TERMITE_BAIT_OFFER.plan) {
    return {
      ...NEW_TERMITE_BAIT_OFFER,
      ...(o.termiteBaitComplexity ? { complexity: o.termiteBaitComplexity } : {}),
      ...(o.termiteScope ? { scope: o.termiteScope } : {}),
      measurements,
    };
  }
  return {
    system: o.termiteBaitSystem || 'trelona',
    monitoringTier: o.termiteMonitoringTier || 'basic',
    ...(o.termiteBaitComplexity ? { complexity: o.termiteBaitComplexity } : {}),
    ...(o.termiteBondTerm && o.termiteBondTerm !== 'none' ? { bondTerm: o.termiteBondTerm } : {}),
    ...(String(o.termiteOwnership || '').toLowerCase() === 'rent' ? { ownership: 'rent' } : {}),
    ...(plan === 'annual_protection' ? { plan } : {}),
    ...(o.termiteScope ? { scope: o.termiteScope } : {}),
    measurements,
  };
}

function pickDefinedCount(primary, fallback) {
  return primary !== undefined ? primary : fallback;
}

function translateV2CallToV1Input(profile, selectedServices, options) {
  const p = profile || {};
  const o = options || {};
  const sel = new Set(selectedServices || []);
  let homeSqFt = Number(p.homeSqFt || p.squareFootage) || 0;
  const lotSqFt = Number(p.lotSqFt) || 0;
  const stories = Number(p.stories) || 1;
  const normalizePropertyType = (value) => {
    const normalized = normalizePricingPropertyType(value);
    return [
      'commercial',
      'single_family',
      'townhome_end',
      'townhome_interior',
      'duplex',
      'condo_ground',
      'condo_upper',
    ].includes(normalized) ? normalized : 'single_family';
  };
  const v1PropertyType = normalizePropertyType(p.propertyType);
  const commercialProfile = isCommercialProfile(p, o);
  const commercialSubtype = commercialProfile ? (o.commercialSubtype || p.commercialSubtype || null) : null;
  // Risk-type bucket (drives commercial pest/rodent cadence). Admin-set; persisted
  // on the raw engineRequest options/profile → replays on re-price.
  const commercialRiskType = commercialProfile ? (o.commercialRiskType || p.commercialRiskType || null) : null;
  // A suite-scoped profile (its lot, grounds and building size were cleared
  // for one tenant) is refused, never priced, when (a) the suite gate has
  // since been switched off — the kill switch must stop new calculations and
  // save-time recomputes too, not only new lookups; or (b) the job is an
  // association's common areas, which the shared scope classifier rules
  // whole-property even at an office "Suite" address. Either way a fresh
  // lookup is required (Codex #4840 r13 P1s).
  // A business-identified lookup whose scope question is still open
  // (GATE_LOOKUP_BUSINESS_IDENTITY, scope_unresolved with no occupancy
  // answer) is never priced: 409 COMMERCIAL_SCOPE_UNRESOLVED with the
  // question. Profiles without a business verdict carry no such field.
  // The gate is the kill switch for pricing too: a profile still carrying a
  // business scope (an open tab, a saved estimate) after the gate went off
  // is not priced on it — a fresh lookup is required, as for suite sizing.
  if (!lookupBusinessIdentityLive() && profileCarriesBusinessScope(p)) {
    const err = new Error('Business identity is off. Re-run the property lookup before pricing this address.');
    err.statusCode = 409;
    err.code = 'BUSINESS_IDENTITY_OFF';
    err.failClosed = true;
    throw err;
  }
  // Same kill-switch rule for a listing suite size (PR 5b): a profile still
  // carrying one (an open tab, a saved estimate) after GATE_LOOKUP_LISTING_SIZE
  // went off is not priced on it — a fresh lookup is required.
  if (p.suiteSize?.source === 'listing_verified_text' && !lookupListingSizeLive()) {
    const err = new Error('Listing suite sizes are off. Re-run the property lookup before pricing this address.');
    err.statusCode = 409;
    err.code = 'LISTING_SIZE_OFF';
    err.failClosed = true;
    throw err;
  }
  assertScopeAnswered(p);
  if (p.suiteSize) {
    const associationJob = isAssociationCommercialJob({ commercialRiskType, commercialSubtype });
    if (!commercialSuiteSizingLive() || associationJob) {
      const err = new Error(associationJob
        ? 'HOA and common-area service prices the whole property, not one suite. Run Property Lookup again with this business type selected; it sizes the whole property.'
        : 'Commercial suite sizing is off. Re-run the property lookup before pricing this address.');
      err.statusCode = 409;
      err.code = associationJob ? 'SUITE_LOOKUP_ASSOCIATION_SCOPE' : 'SUITE_SIZING_OFF';
      // A rejection, not engine breakage: the save-time recompute rethrows
      // it rather than falling back to the browser's suite price.
      err.failClosed = true;
      throw err;
    }
  }
  // A type-default suite size (server/services/commercial-suite-size/type-defaults.js)
  // resolves BEFORE the admin operator has necessarily set commercialRiskType/
  // commercialSubtype — the resolver runs once, off whatever the lookup's own
  // county subtype guessed (often the generic office_retail bucket), and never
  // runs again. An operator who then picks a DIFFERENT business type (e.g.
  // Restaurant) in the form gets that new type forwarded for cadence, but the
  // stale lookup-time default sqft (still sitting in homeSqFt/footprint from
  // buildTurfRequestProfile) silently keeps pricing off the OLD bucket (codex
  // P2 #4840). Recompute an untouched type-default size from the CURRENT
  // commercialRiskType/commercialSubtype at every generate — gated on the same
  // provenance flag footprintSizeEstimated uses below (_homeSqFtManuallyEdited,
  // never a numeric comparison), so an operator-typed or -confirmed size is
  // never overwritten, and a license_seats/verified suite (a real measurement)
  // is never recomputed.
  let suiteTypeDefaultSqFt;
  const suiteSizeEstimated = p.suiteSize?.source === 'suite_type_default' && !p._homeSqFtManuallyEdited;
  if (commercialProfile && suiteSizeEstimated) {
    const { defaultSuiteSqftFor } = require('../services/commercial-suite-size/type-defaults');
    suiteTypeDefaultSqFt = defaultSuiteSqftFor({ commercialRiskType, commercialSubtype });
    if (Number(suiteTypeDefaultSqFt) > 0) homeSqFt = Number(suiteTypeDefaultSqFt);
  }
  // Direct pest-cadence override (beats the risk-type bucket for pest visits).
  // Admin-set; same options/profile ride-along → replays on re-price.
  const commercialPestCadence = commercialProfile ? (o.commercialPestCadence || p.commercialPestCadence || null) : null;
  // Direct lawn-cadence override (apps/year for the commercial turf program).
  // Admin-set; same options/profile ride-along → replays on re-price.
  const commercialLawnCadence = commercialProfile ? (o.commercialLawnCadence || p.commercialLawnCadence || null) : null;
  // Interior-service selection for commercial pest ('excluded' → exterior-only
  // base). Rep- or customer-set; same options/profile ride-along → replays on
  // re-price (a replay missing this would silently re-add the interior charge).
  const commercialInteriorService = commercialProfile ? (o.commercialInteriorService || p.commercialInteriorService || null) : null;
  // Rep-set commercial multipliers (T&S plant density, mosquito pressure). Admin-
  // set; ride the raw engineRequest options/profile → replay on re-price.
  const treeShrubDensity = commercialProfile ? (o.treeShrubDensity || p.treeShrubDensity || null) : null;
  const mosquitoPressure = commercialProfile ? (o.mosquitoPressure || p.mosquitoPressure || null) : null;
  // Grass track — v2 accepts old A/B/C1/C2/D letters AND new keys.
  const TRACK_MAP = { A: 'st_augustine', B: 'st_augustine', C1: 'bermuda', C2: 'zoysia', D: 'bahia' };
  const rawGrass = o.grassType || 'st_augustine';
  const rawGrassKey = String(rawGrass).trim().toUpperCase();
  const rawGrassCompact = rawGrassKey.replace(/[^A-Z0-9]/g, '');
  const ALIAS_TRACK = {
    A: 'st_augustine',
    B: 'st_augustine',
    STAUGUSTINE: 'st_augustine',
    STAUG: 'st_augustine',
    C1: 'bermuda',
    BERMUDA: 'bermuda',
    C2: 'zoysia',
    ZOYSIA: 'zoysia',
    D: 'bahia',
    BAHIA: 'bahia',
  };
  const track = TRACK_MAP[rawGrass] || ALIAS_TRACK[rawGrassCompact] || rawGrass;

  // Frequency integer → v1 key
  const PEST_FREQ = { 4: 'quarterly', 6: 'bimonthly', 12: 'monthly' };
  const LAWN_TIER_FROM_FREQ = { 4: 'basic', 6: 'standard', 9: 'enhanced', 12: 'premium' };

  const pestFreq = PEST_FREQ[o.pestFreq] || 'quarterly';
  const lawnTier = LAWN_TIER_FROM_FREQ[o.lawnFreq] || 'enhanced';

  // Urgency / afterHours / recurringCustomer (Step 2b-2). v2 uses 'ROUTINE'
  // as the no-urgency sentinel; v1 uses 'NONE' for OT pest/lawn (and falls
  // back to NONE for any unknown value in specialty services). Remap here.
  const rawUrg = o.urgency || 'ROUTINE';
  const urgency = rawUrg === 'ROUTINE' ? 'NONE' : rawUrg;
  const afterHours = !!o.afterHours;
  const recurringCustomer = !!o.recurringCustomer;
  const measurementValue = (...values) => {
    for (const value of values) {
      if (value !== undefined && value !== null && value !== '') return value;
    }
    return undefined;
  };
  const positiveIntegerValue = (...values) => {
    const raw = measurementValue(...values);
    if (raw === undefined) return undefined;
    const n = Number(raw);
    return Number.isInteger(n) && n > 0 ? n : raw;
  };
  const palmRequest = o.palmInjection && typeof o.palmInjection === 'object'
    ? o.palmInjection
    : {};

  const services = {};
  const pricingMetadata = {
    warnings: [],
    manualReviewReasons: [],
    skippedServices: [],
  };
  const addSkippedService = (skipped) => {
    pricingMetadata.skippedServices.push(skipped);
    if (skipped.skippedDuplicateRoachLine) {
      pricingMetadata.skippedDuplicateRoachLine = true;
      pricingMetadata.skippedService = skipped.skippedService;
      pricingMetadata.skippedReason = skipped.skippedReason;
    }
  };
  const termiteBaitMeasurements = {
    footprintSqFt: measurementValue(o.termiteFootprintSqFt, o.termiteFootprint, o.footprintSqFt),
    perimeterLF: measurementValue(o.termitePerimeterLF, o.termitePerimeterLf, o.termitePerimeter),
  };
  const trenchingMeasurements = {
    perimeterLF: measurementValue(o.trenchingPerimeterLF, o.trenchingPerimeterLf, o.perimeterLF),
    concreteLF: measurementValue(o.trenchingConcreteLF, o.trenchingConcreteLf, o.concreteLF),
    dirtLF: measurementValue(o.trenchingDirtLF, o.trenchingDirtLf, o.dirtLF),
    concretePct: measurementValue(o.trenchingConcretePct, o.concretePct),
  };
  const boraCareSurfaceLinearFt = measurementValue(o.boracareSurfaceLinearFt, o.boraCareSurfaceLinearFt, o.surfaceLinearFt, o.boracareWallLinearFt, o.boraCareWallLinearFt, o.wallLinearFt);
  const boraCareSurfaceHeightFt = measurementValue(o.boracareSurfaceHeightFt, o.boraCareSurfaceHeightFt, o.surfaceHeightFt, o.boracareWallHeightFt, o.boraCareWallHeightFt, o.wallHeightFt);
  const boraCareMeasurements = {
    atticSqFt: measurementValue(o.boracareSqft, o.boraCareSqFt, o.atticSqFt),
    rawWoodSqFt: measurementValue(o.rawWoodSqFt),
    surfaceLinearFt: boraCareSurfaceLinearFt,
    surfaceHeightFt: boraCareSurfaceHeightFt,
  };
  const preSlabMeasurements = {
    slabSqFt: measurementValue(o.preslabSqft, o.preSlabSqFt, o.slabSqFt),
  };

  // Roach activity on recurring pest initial visit. Keep accepting the legacy
  // roachModifier field while allowing clearer client aliases.
  const recurringRoachMeta = normalizeRoachType(o.recurringRoachType ?? o.roachModifier ?? 'NONE');
  const roachType = recurringRoachMeta.roachType;
  if (recurringRoachMeta.roachWarnings.length) {
    pricingMetadata.warnings.push(...recurringRoachMeta.roachWarnings);
  }
  // Per-estimate operator overrides for the pest_initial_roach fee. Two
  // SEPARATE client options — recurring auto-fire vs standalone native — so
  // an estimate carrying both lines (recurring German + standalone native)
  // never reprices one line from the other's input (codex P2 #3223).
  // Forwarded raw whenever present so the engine's own validation runs — a
  // present-but-invalid entry surfaces as an engine warning instead of being
  // silently dropped here.
  const overridePresent = (v) => v !== undefined && v !== null && String(v).trim() !== '';
  const initialRoachOverrideProvided = overridePresent(o.initialRoachPriceOverride);
  const standaloneRoachOverrideProvided = overridePresent(o.standaloneRoachPriceOverride);

  // Recurring
  if (sel.has('PEST')) {
    services.pest = {
      frequency: pestFreq,
      roachType,
      ...(o.recurringRoachSeverity || o.roachSeverity
        ? { roachSeverity: o.recurringRoachSeverity || o.roachSeverity, severitySource: 'admin' }
        : {}),
      ...(initialRoachOverrideProvided
        ? { initialRoachPriceOverride: o.initialRoachPriceOverride }
        : {}),
      ...(commercialProfile && o.commercialPricingMode
        ? { commercialPricingMode: o.commercialPricingMode }
        : {}),
      ...(commercialProfile && commercialSubtype ? { commercialSubtype } : {}),
    };
  }
  if (sel.has('LAWN')) {
    services.lawn = {
      track,
      tier: lawnTier,
      lawnFreq: Number(o.lawnFreq) || 9,
      // Bermuda-in-St.-Augustine suppression adder (dark behind
      // GATE_BERMUDA_SUPPRESSION; kill switch = leave/flip the gate off).
      // Operator-selected in the admin builder only — deliberately NOT in
      // PUBLIC_QUOTE_SERVICE_KEYS passthrough or the estimator-MCP intent
      // schema (eligibility is a manual call: cultivar, %-bermuda, season).
      // FAIL CLOSED while dark: a requested-but-gated selection is REJECTED,
      // never silently stripped — stripping would let the operator send an
      // unchanged lawn price believing the adder was baked in (pre-push
      // codex P0 on this branch).
      ...(o.bermudaSuppression === true
        ? { bermudaSuppression: requireBermudaSuppressionGate() }
        : {}),
      useLawnCostFloor: o.useLawnCostFloor != null ? !!o.useLawnCostFloor : undefined,
      targetLawnGrossMargin: o.targetLawnGrossMargin,
      routeDriveMinutes: o.routeDriveMinutes,
      lawnMaterialCostPerK: o.lawnMaterialCostPerK,
      lawnLaborMinutesBase: o.lawnLaborMinutesBase,
      lawnLaborMinutesPerK: o.lawnLaborMinutesPerK,
      ...(commercialProfile && o.commercialPricingMode
        ? { commercialPricingMode: o.commercialPricingMode }
        : {}),
      ...(commercialProfile && commercialSubtype ? { commercialSubtype } : {}),
    };
  }
  // Tree count for the property features AND the tree & shrub service line:
  // the operator's typed value (an explicit 0 included) wins, a positive
  // vision estimate backstops, and nothing at all stays ABSENT so
  // priceTreeShrub's treeDensity fallback runs — the old
  // `Number(a || b) || 0` fabricated a 0 that priced the per-tree material
  // away (audit INP-002).
  // Validation bites only while Tree & Shrub is selected — the builder keeps
  // a hidden, unvalidated value after the service is deselected, and a 400
  // from an inert field would block every other service (pre-push r2 P1).
  // Without the service the property block reads a lenient count: a
  // non-negative integer, else absent.
  const typedTreeCountRaw = sel.has('TREE_SHRUB')
    ? firstNonNegativeIntegerOrThrow('Tree count', p.treeCount)
    : (() => {
      const n = strictWholeNumber(p.treeCount);
      return Number.isNaN(n) ? undefined : n;
    })();
  // COMMERCIAL keeps the commercial pricer's own contract — a zero count is
  // "omitted" and the lot-density estimate prices the plant program
  // (priceCommercialTreeShrub, service-pricing.js). Every stored commercial
  // engineRequest carries profile.treeCount: 0 for a blank field (the
  // pre-v4.8 builder fabricated it), so honouring zero there would reprice
  // those replays to zero plants at the next save. Explicit-zero semantics
  // are residential-only; the builder hides the residential controls on
  // commercial estimates.
  const typedTreeCount = commercialProfile && typedTreeCountRaw === 0 ? undefined : typedTreeCountRaw;
  const estimatedTreeCount = Number(p.estimatedTreeCount);
  const resolvedTreeCount = typedTreeCount
    ?? (Number.isInteger(estimatedTreeCount) && estimatedTreeCount > 0 ? estimatedTreeCount : undefined);
  if (sel.has('TREE_SHRUB')) {
    // v4.8 (audit INP-001..004): the builder's tree & shrub inputs ride the
    // SERVICE line exactly like the public quote's (public-quote.js). The
    // line used to be the literal { tier: 'standard' }, so program and
    // access were never selectable and property-level palms only reached the
    // disarmed palm reserve — 30 palms priced $0 here and $505/yr on the
    // website form for the same home.
    // Default only when genuinely absent/blank; every PRESENT value is
    // validated — `|| default` would wave false / 0 through (pre-push r7 P1).
    const enumInput = (value, fallback) => (isBlankInput(value) ? fallback
      : (typeof value === 'string' ? value.trim().toLowerCase() : value));
    const tsTier = enumInput(o.treeShrubTier, 'standard');
    if (!isStaffTreeShrubTier(tsTier)) throw treeShrubInputError('Tree & Shrub program must be 6x or 4x.');
    const tsAccess = enumInput(o.treeShrubAccess, 'easy');
    if (!TREE_SHRUB_ACCESS.has(tsAccess)) throw treeShrubInputError('Tree & Shrub access must be easy, moderate, or difficult.');
    // Palms: the same resolution the property block uses below — the
    // operator's count, else a stored inventory count, else the vision
    // estimate when its trust verdict allows it. Only the OPERATOR count is
    // validated (whole number 0–200 — the public-quote / intent-schema
    // 1–200 contract, with a zero reading as "no palms" exactly like a
    // cleared field); the fallback legs are lookup sentinels, never
    // contracts — the lookup stores estimatedPalmCount: 0 when no palms
    // were found, so a non-positive fallback is simply ABSENT (pre-push r3
    // P0), the same way the palmInventory block below reads it.
    let tsPalmCount;
    if (!isBlankInput(p.palmCount)) {
      const n = strictWholeNumber(p.palmCount);
      if (!(n >= 0 && n <= 200)) throw treeShrubInputError('Palm count must be a whole number between 1 and 200.');
      // An operator zero is "no palms" and ends the resolution here — a
      // positive vision estimate must never resurrect a count the operator
      // rejected (pre-push r4 P0).
      tsPalmCount = n > 0 ? n : undefined;
    } else {
      const fallbackPalm = positiveIntegerValue(
        p.palmInventory?.palmCount,
        p.palmCountTrusted === false ? undefined : p.estimatedPalmCount,
      );
      if (Number.isInteger(fallbackPalm) && fallbackPalm > 0 && fallbackPalm <= 200) tsPalmCount = fallbackPalm;
    }
    // Of those palms, the operator's count of LARGE ones (canopy wider than
    // ~15 ft) — admin estimate only; public quotes and the AI intake never
    // ask (owner ruling 2026-09-26). Whole number, at most the palm count;
    // meaningless without palms.
    let tsLargePalmCount;
    if (tsPalmCount !== undefined && !isBlankInput(p.largePalmCount)) {
      const n = strictWholeNumber(p.largePalmCount);
      if (!(n >= 0 && n <= tsPalmCount)) throw treeShrubInputError('Large palms must be a whole number no greater than the palm count.');
      if (n > 0) tsLargePalmCount = n;
    }
    services.treeShrub = {
      tier: tsTier, offerFourAndSix: o.treeShrubOfferFourAndSix,
      access: tsAccess,
      ...(resolvedTreeCount !== undefined ? { treeCount: resolvedTreeCount } : {}),
      ...(tsPalmCount !== undefined ? { palmCount: tsPalmCount } : {}),
      ...(tsLargePalmCount !== undefined ? { largePalmCount: tsLargePalmCount } : {}),
    };
  }
  if (sel.has('PALM_INJECTION')) {
    const requestedPalmSize = String(palmRequest.palmSize || o.palmSize || p.palmSize || 'medium').toLowerCase();
    const palmSize = ['small', 'medium', 'large'].includes(requestedPalmSize)
      ? requestedPalmSize
      : 'medium';
    const servicePalmCount = positiveIntegerValue(
      palmRequest.palmCount,
      palmRequest.measurements?.palmCount,
      o.palmTreatmentCount,
      o.palmsToTreat,
      o.palmInjectionPalmCount,
      // Backward-compatibility only: older admin forms wrote the manually
      // entered treatment count as injectablePalms. Do not invent a count when
      // this is missing; the engine returns a palm-count validation error.
      p.injectablePalms,
    );
    services.palm = {
      ...(servicePalmCount !== undefined ? { palmCount: servicePalmCount, measurements: { palmCount: servicePalmCount } } : {}),
      treatmentType: palmRequest.treatmentType || o.palmTreatmentType || 'insecticide',
      palmSize,
      appsPerYear: positiveIntegerValue(palmRequest.appsPerYear, o.palmAppsPerYear),
      intervalMonths: positiveIntegerValue(palmRequest.intervalMonths, o.palmIntervalMonths),
      customPricePerPalm: measurementValue(palmRequest.customPricePerPalm, o.palmCustomPricePerPalm),
      highDose: !!(palmRequest.highDose ?? o.palmHighDose),
      largeDiameter: !!(palmRequest.largeDiameter ?? o.palmLargeDiameter),
      nonstandardProduct: !!(palmRequest.nonstandardProduct ?? o.palmNonstandardProduct),
      diagnosisConfirmed: !!(palmRequest.diagnosisConfirmed ?? o.palmDiagnosisConfirmed),
      selectedProduct: palmRequest.selectedProduct || o.palmSelectedProduct,
      palmStatus: palmRequest.palmStatus || o.palmStatus,
      labTestMode: measurementValue(palmRequest.labTestMode, o.palmLabTestMode),
      dbhInches: measurementValue(palmRequest.dbhInches, o.palmDbhInches),
      product: palmRequest.product || o.palmProduct,
      licensedApplicator: !!(palmRequest.licensedApplicator ?? o.palmLicensedApplicator),
    };
  }
  if (sel.has('MOSQUITO')) {
    services.mosquito = {
      tier: o.mosquitoProgram || 'monthly12',
      stationCount: o.mosquitoStationCount,
      dunkCount: o.mosquitoDunkCount,
    };
  }
  if (sel.has('TERMITE_BAIT')) {
    services.termite = buildTermiteServiceInput(o, termiteBaitMeasurements);
  }
  if (sel.has('RODENT_BAIT')) services.rodentBait = {};

  // One-time — urgency/afterHours threaded through; recurringCustomer perk
  // applied inside priceOneTimePest/priceOneTimeLawn via top-level override.
  if (sel.has('OT_PEST')) services.oneTimePest = { urgency, afterHours };
  if (sel.has('OT_LAWN')) {
    const otLawnType = String(o.onetimeLawnType || 'WEED').toUpperCase();
    const OT_LAWN_TYPE = { FERT: 'fert', WEED: 'weed', PEST: 'pest', FUNGICIDE: 'fungicide' };
    services.oneTimeLawn = {
      treatmentType: OT_LAWN_TYPE[otLawnType] || 'weed',
      urgency, afterHours,
      track,
      tier: lawnTier,
      lawnFreq: Number(o.lawnFreq) || 9,
    };
  }
  if (sel.has('OT_MOSQUITO')) {
    services.oneTimeMosquito = {
      stationCount: pickDefinedCount(o.oneTimeMosquitoStationCount, o.mosquitoStationCount),
      dunkCount: pickDefinedCount(o.oneTimeMosquitoDunkCount, o.mosquitoDunkCount),
    };
  }

  // Specialty
  if (sel.has('TRENCHING')) {
    services.trenching = {
      productKey: o.trenchingProductKey || o.trenchingTermiticideProductKey || o.productKey || 'taurus_sc',
      applicationRate: o.trenchingApplicationRate || o.applicationRate || 'standard',
      // Blank takes the engine's starting depth (SPECIALTY.trenching.defaultTrenchDepthFt).
      trenchDepthFt: o.trenchingDepthFt || o.trenchDepthFt,
      concreteVolumePadPct: o.trenchingConcreteVolumePadPct || o.concreteVolumePadPct,
      warrantyTier: o.trenchingWarrantyTier || o.warrantyTier || 'one_year_retreat',
      labelConfirmed: o.trenchingLabelConfirmed === true || o.labelConfirmed === true ||
        o.trenchingLabelConfirmed === 'true' || o.labelConfirmed === 'true',
      // The bottle the label check was made for: the engine counts a bifenthrin check only with Crosscheck Plus (owner 2026-11-18).
      labelBottle: o.bifenthrinLabelBottle,
      measurements: trenchingMeasurements,
      allowComputedPerimeterFromFootprint: !!o.trenchingEstimateFromFootprint,
    };
  }
  if (sel.has('BORACARE')) {
    services.boraCare = {
      atticSqFt: o.boracareSqft,
      surfaceLinearFt: boraCareSurfaceLinearFt,
      surfaceHeightFt: boraCareSurfaceHeightFt,
      treatmentType: o.boracareTreatmentType || o.boraCareTreatmentType,
      atticHeight: o.boracareAtticHeight || o.boraCareAtticHeight,
      atticDifficulty: o.boracareAtticDifficulty || o.boraCareAtticDifficulty,
      measurements: boraCareMeasurements,
    };
  }
  if (sel.has('POWDERPOST_BEETLE')) addBeetleServices(services, o);
  [['FIRE_ANT', 'fireAnt', o.fireAntAreaSqFt], ['TICK_CONTROL', 'tickControl', o.tickAreaSqFt], ['BED_WEED_CONTROL', 'bedWeedControl', o.bedWeedAreaSqFt]]
    .filter(([token]) => sel.has(token))
    .forEach(([, key, areaSqFt]) => { services[key] = { areaSqFt }; });
  if (sel.has('PRESLAB')) {
    services.preSlabTermiticide = {
      productKey: o.preslabProductKey || o.preSlabProductKey || o.productKey || 'termidor_sc',
      footers: o.preslabFooters, slabSqFt: o.preslabSqft, // with footers, the engine ignores the slab size
      measurements: preSlabMeasurements,
      volumeDiscount: o.preslabVolume && o.preslabVolume !== 'NONE' ? o.preslabVolume.toLowerCase() : 'none',
      jobContext: o.preslabJobContext || o.preSlabJobContext,
      warranty: o.preslabWarranty || 'BASIC',
      includeWarrantyExtended: !!o.includePreSlabWarrantyExtended || o.preslabWarranty === 'EXTENDED',
      labelConfirmed: o.preslabLabelConfirmed === true || o.preSlabLabelConfirmed === true ||
        o.preslabLabelConfirmed === 'true' || o.preSlabLabelConfirmed === 'true',
      // The bottle the label check was made for: the engine counts a bifenthrin check only with Crosscheck Plus (owner 2026-11-18).
      labelBottle: o.bifenthrinLabelBottle,
    };
  }
  if (sel.has('FOAM')) {
    services.foam = { urgency, afterHours };
    if (Object.prototype.hasOwnProperty.call(o, 'foamPoints')) {
      services.foam.points = o.foamPoints;
    }
  }
  if (sel.has('FOAM_RECURRING')) {
    services.foamRecurring = { cadence: o.foamRecurringFreq || 'quarterly' };
    if (Object.prototype.hasOwnProperty.call(o, 'foamRecurringPoints')) {
      services.foamRecurring.points = o.foamRecurringPoints;
    }
  }
  if (sel.has('RODENT_TRAP')) {
    services.rodentTrapping = {
      plan: o.rodentTrappingPlan || 'standard',
      emergency: !!o.rodentTrappingEmergency,
      callbacksUsed: o.callbacksUsed,
      extraCallbackCount: o.extraCallbackCount,
      upgradeToUnlimited: !!o.upgradeToUnlimited,
    };
  }
  if (sel.has('RODENT_WIRE_MESH')) {
    services.rodentWireMesh = {
      meshLinearFeet: o.meshLinearFeet,
      meshSubstrate: o.meshSubstrate,
      measuredOrEstimated: o.meshMeasuredOrEstimated,
    };
  }
  if (sel.has('RODENT_BIRD_BOX')) {
    services.rodentBirdBoxes = {
      birdBoxType: o.birdBoxType,
      birdBoxQuantity: o.birdBoxQuantity,
    };
  }
  if (sel.has('TRAP_ONLY_RETAINER')) {
    services.trapOnlyRetainer = {
      plan: o.trapOnlyRetainerPlan || 'standard',
      billing: o.trapOnlyRetainerBilling || 'annual',
      responseCallbacksUsed: o.trapOnlyResponseCallbacksUsed,
      extraCallbackCount: o.trapOnlyExtraCallbackCount,
      attachedToCompletedTrappingJob: !!o.trapOnlyAttachedToCompletedTrappingJob,
      activeTrappingClosedAt: o.activeTrappingClosedAt,
      activationDate: o.trapOnlyActivationDate,
      renewalDate: o.trapOnlyRenewalDate,
    };
  }
  if (sel.has('WDO')) services.wdo = {};
  if (sel.has('FLEA')) {
    services.flea = {
      offerKey: o.fleaOfferKey || o.fleaOffer || o.offerKey || 'flea_elimination_two_visit',
      urgency,
      afterHours,
      fleaExterior: !!o.fleaExterior,
      fleaExteriorAreaSqFt: o.fleaExteriorAreaSqFt,
      fleaExteriorAreaSource: o.fleaExteriorAreaSource,
      fleaExteriorZones: Array.isArray(o.fleaExteriorZones) ? o.fleaExteriorZones : [],
      fleaComplexity: o.fleaComplexity || 'light',
      exteriorSourceSuspected: !!o.fleaExteriorSourceSuspected,
    };
  }
  // ROACH: manual specialty (flat $350, two-visit home cleanout) vs recurring auto-fire.
  // The modular estimate engine auto-adds pest_initial_roach when recurring
  // pest carries any non-none roachType. Do not also inject the older
  // germanRoachInitial service here, or German jobs get billed twice.
  //
  // Standalone Cockroach Treatment routes by the form's roachType selector:
  //   GERMAN  → priceGermanRoach (two visits, $350; saved quotes keep their own terms)
  //   REGULAR → pricePestInitialRoach('regular', standalone=true) —
  //             the same $350, two visits (saved quotes keep their own price).
  // Skip the standalone REGULAR fire when recurring pest already auto-fires
  // the same knockdown via roachModifier='REGULAR' so the same service isn't
  // billed twice.
  const roachServiceSelected = sel.has('ROACH') || !!o.standaloneRoachTreatment || !!o.germanRoachCleanoutSelected;
  const standaloneRoachMeta = normalizeRoachType(
    o.germanRoachCleanoutSelected
      ? 'german'
      : o.standaloneRoachTreatment ? 'regular' : o.roachType || 'REGULAR'
  );
  pricingMetadata.warnings.push(...standaloneRoachMeta.roachWarnings);
  if (sel.has('VEHICLE_ROACH')) services.vehicleRoach = {};
  if (roachServiceSelected) {
    if (standaloneRoachMeta.roachType === 'german') {
      services.germanRoach = {};
    } else if (sel.has('PEST') && roachType === 'regular') {
      addSkippedService({
        skippedDuplicateRoachLine: true,
        skippedService: 'standalone_native_cockroach_treatment',
        skippedReason: 'recurring_pest_initial_roach_already_covers_regular_roach',
      });
      // The whole standalone branch is skipped, so a standalone override
      // riding this request prices NOTHING — say so instead of dropping it
      // silently (codex P2 r2 #3223). The recurring line has its own
      // initialRoachPriceOverride.
      if (standaloneRoachOverrideProvided) {
        pricingMetadata.warnings.push(
          'Standalone roach fee override ignored — recurring pest already covers the native roach knockdown. Use the recurring roach fee override instead.',
        );
      }
    } else {
      services.pestInitialRoach = {
        roachType: 'regular',
        source: 'standalone_native_cockroach_treatment',
        ...(o.standaloneRoachSeverity || o.roachSeverity
          ? { severity: o.standaloneRoachSeverity || o.roachSeverity, severitySource: 'admin' }
          : {}),
        ...(standaloneRoachOverrideProvided
          ? { priceOverride: o.standaloneRoachPriceOverride }
          : {}),
      };
    }
  }
  if (sel.has('BEDBUG')) {
    const bedbugRooms = Number(o.bedbugRooms);
    const subcontractCost = Number(o.bedbugSubcontractCost);
    const bedbugMethod = o.bedbugMethod;
    const isChemicalBedBug = bedbugMethod === 'CHEMICAL';
    const bedbugEquipment = isChemicalBedBug ? undefined : o.bedbugEquipment;
    services.bedBug = {
      rooms: Number.isFinite(bedbugRooms) ? bedbugRooms : o.bedbugRooms,
      method: bedbugMethod,
      severity: o.bedbugSeverity,
      prepStatus: o.bedbugPrepStatus,
      occupancyType: o.bedbugOccupancyType,
      equipment: bedbugEquipment,
      heatScope: isChemicalBedBug ? undefined : o.bedbugHeatScope,
      heatAreaSqFt: o.bedbugHeatAreaSqFt || undefined,
      subcontractCost: bedbugEquipment === 'SUBCONTRACT' && Number.isFinite(subcontractCost) && o.bedbugSubcontractCost !== ''
        ? subcontractCost
        : undefined,
      urgency,
      afterHours,
    };
  }
  if (sel.has('STING')) {
    services.stinging = {
      species: o.stingSpecies || 'PAPER_WASP',
      tier: o.stingTier || 2,
      removal: o.stingRemoval || 'NONE',
      aggressive: o.stingAggressive || 'NO',
      height: o.stingHeight || 'GROUND',
      confined: o.stingConfined || 'NO',
      urgency, afterHours,
    };
  }
  if (sel.has('EXCLUSION')) {
    // Whole-home seal (GATE_EXCLUSION_WHOLE_HOME, dark): an all-zero count still prices the home-size
    // minimum, so the pick alone selects the V2 shape. Gate off = the field is never read.
    const wholeHomeSeal = wholeHomeSealFields(o, { homeSqFt, stories, roofType: p.roofType });
    // Roof style (GATE_EXCLUSION_ROOF_STYLE_PRICING, dark). The pick is ALWAYS carried to the engine, on the legacy and the
    // V2 shape alike (it makes the one gate decision and sets the effective guarantee roof type). The pick NEVER changes the
    // shape: it is decided exactly as without a pick, by counts or a whole-home seal. No pick = the field is never read.
    const roofStyle = roofStyleFields(o);
    const hasV2Fields = (o.exclStandardWireMesh || o.exclAdvancedWireMesh ||
      o.exclStandardBirdBox || o.exclTileHighBirdBox || o.exclCustomBirdBox ||
      o.exclMeshSoftLF || o.exclMeshConcreteLF || wholeHomeSeal.sealScope);
    if (hasV2Fields) {
      services.exclusion = {
        pricingVersion: 'v2',
        standardWireMeshPoints: o.exclStandardWireMesh || 0,
        advancedWireMeshPoints: o.exclAdvancedWireMesh || 0,
        standardBirdBoxes: o.exclStandardBirdBox || 0,
        tileHighBirdBoxes: o.exclTileHighBirdBox || 0,
        customBirdBoxes: o.exclCustomBirdBox || 0,
        meshSoftLF: o.exclMeshSoftLF || 0,
        meshConcreteLF: o.exclMeshConcreteLF || 0,
        waiveInspection: !!o.exclWaiveInspection,
        urgency, afterHours,
        ...wholeHomeSeal,
        ...roofStyle,
      };
    } else {
      services.exclusion = {
        simple: o.exclSimple || 0,
        moderate: o.exclModerate || 0,
        advanced: o.exclAdvanced || 0,
        waiveInspection: !!o.exclWaiveInspection,
        urgency, afterHours,
        ...roofStyle,
      };
    }
  }
  // Annual rodent guarantee — gated. The engine drops the line unless all three
  // eligibility flags are true (trapping, exclusion, no activity; sanitation is not required), so the rep confirms each affirmatively; missing
  // any → INELIGIBLE and no line item (fail closed). Pass the normalized
  // homeSqFt/stories/roofType so tiering (standard/complex/estate) keys off the
  // same authoritative inputs as the rest of the estimate — the engine's
  // property.footprint fallback is only set when the profile carries a footprint
  // field, so relying on it can undertier a large home (e.g. 5,000 sf → complex).
  if (sel.has('RODENT_GUARANTEE')) {
    services.rodentGuarantee = {
      homeSqFt,
      stories,
      roofType: p.roofType,
      eligibility: {
        trappingCompleted: !!o.rgTrappingCompleted,
        exclusionCompleted: !!o.rgExclusionCompleted,
        noActivityAfterFinalTrapCheck: !!o.rgNoActivityAfterFinalCheck,
      },
    };
  }
  if (sel.has('PLUGGING')) {
    services.plugging = { area: o.plugArea, spacing: o.plugSpacing || 12, urgency, afterHours };
  }
  Object.assign(services, areaAddOnServices(o, { track, grassChosen: !!o.grassType }));
  if (sel.has('MOSQUITO_MISTING')) services.mosquitoMisting = mosquitoMistingFromOptions(o);
  if (sel.has('RODENT_SANITATION')) {
    services.sanitation = {
      tier: o.sanitationTier || 'standard',
      affectedSqFt: o.sanitationArea || 0,
      insulationRemovalCuFt: o.sanitationDebris || 0,
      accessType: o.sanitationAccess || 'normal',
    };
  }
  // Dead Rodent Removal (GATE_DEAD_ANIMAL_REMOVAL, new quotes
  // only: the engine refuses the input with a 400 when the gate is off). The
  // access tier comes from the required Access select; no default, so an unchosen
  // tier reaches the engine as a custom-quote line. The tier and the light-sanitation choice are sent: the
  // price is one per tier, and staff discount on the estimate itself.
  if (sel.has('RODENT_DEAD_ANIMAL')) {
    services.deadAnimalRemoval = { tier: o.deadAnimalAccess || undefined, sanitation: o.deadAnimalSanitation, sameDayDate: o.deadAnimalSameDayDate };
  }

  // Features — normalize v2's UPPERCASE enum shape to v1's lowercase boolean/string shape
  const features = {
    pool: p.pool === 'YES',
    poolCage: p.poolCage === 'YES',
    poolCageSize: p.poolCageSizeInferred ? undefined
      : String(p.poolCageSize || '').toUpperCase() === 'OVERSIZED' ? 'oversized'
      : String(p.poolCageSize || '').toUpperCase() === 'LARGE' ? 'large'
      : String(p.poolCageSize || '').toUpperCase() === 'SMALL' ? 'small'
      : String(p.poolCageSize || '').toUpperCase() === 'MEDIUM' ? 'medium'
      : p.poolCage === 'YES' ? undefined : 'none',
    trees: (p.treeDensity || 'LIGHT').toLowerCase(),
    shrubs: (p.shrubDensity || 'LIGHT').toLowerCase(),
    complexity: (p.landscapeComplexity || 'SIMPLE').toLowerCase(),
    nearWater: p.nearWater === 'YES',
    irrigation: !!p.irrigation,
    // Absent when nothing was typed or estimated (see resolvedTreeCount).
    ...(resolvedTreeCount !== undefined ? { treeCount: resolvedTreeCount } : {}),
  };

  const perimeterLF = p.perimeterLF ?? p.perimeterLf;
  const perimeter = p.perimeterSource === 'computed_from_footprint'
    ? undefined
    : p.perimeter;

  return {
    homeSqFt,
    stories,
    storiesSource: p.storiesSource || null,
    lotSqFt,
    // footprintUnknown wins over any explicit footprint in the payload — the
    // admin client re-derives profile.footprint = homeSqFt / stories when
    // building the request, and a positive value here would bypass the
    // pricing-side derivation guard entirely (codex P1 #2721).
    //
    // Below that guard, the operator's typed Home Sq Ft / Stories wins over the
    // lookup's measured footprint (owner ruling 2026-08-01). The admin form
    // re-derives profile.footprint from those two fields on every calculate,
    // but profile.footprintSqFt is spread in from the property-lookup response
    // and is never recleared — so reading footprintSqFt first made the typed
    // square footage silently inert on pest pricing (the engine's
    // resolvePestFootprint takes footprintSqFt before homeSqFt, and this
    // translator never forwards `footprint`). Same silent-drop class as the
    // attachedGarage key note in EstimatePage.jsx.
    // A recomputed type-default suite (above) keeps the client's own suite
    // rule — footprint IS the suite's homeSqFt, single-story, never divided
    // by the building's story count — off the CORRECTED size, not the stale
    // one buildTurfRequestProfile forwarded in p.footprint/p.footprintSqFt.
    // A recomputed suite default is one floor's area until the operator
    // confirms a story count (storiesSource 'manual'); then it divides like
    // any building (Codex #4840 r11 P1).
    footprintSqFt: p.footprintUnknown === true ? 0 : (Number(suiteTypeDefaultSqFt) > 0
      ? (['manual', 'verified'].includes(p.storiesSource) && Number(p.stories) >= 1 ? Math.round(homeSqFt / Number(p.stories)) : homeSqFt)
      : (p.footprint ?? p.footprintSqFt)),
    footprintUnknown: p.footprintUnknown === true || undefined,
    // A suite sized off the business-type default (no DBPR license, no
    // operator measurement) is a GUESS — the estimate engine reads this to
    // grade every commercial line LOW rather than MEDIUM (primary review of
    // PR #4840 r4 P1 / r5 P1). A license_seats-sourced suite is a real state
    // record and stays MEDIUM (this stays undefined for it, same as every
    // non-suite property). Gated on PROVENANCE (_homeSqFtManuallyEdited,
    // stamped by buildTurfRequestProfile whenever the operator typed into
    // the Home Sq Ft box), never a numeric comparison against the default
    // value (primary review of PR #4840 r7 P2) — an operator who typed or
    // confirmed a size EQUAL to the default has still measured it, and a
    // value === check kept that case wrongly flagged as an estimate forever.
    footprintSizeEstimated: suiteSizeEstimated || undefined,
    // ...and not a measured building: every measured-only guard (termite,
    // rodent, roach, bed bug) falls to a manual quote, exactly as the call
    // engine's suite_type_default does; recurring pest alone prices off it
    // via allowEstimatedFootprint (Codex #4840 r11 P1).
    ...(commercialProfile && suiteSizeEstimated ? { buildingSizeMeasured: false } : {}),
    // One unit inside a building (unit-address lookup): its living area
    // still sizes recurring pest, but it is interior floor space — never a
    // slab, attic, or exterior perimeter — so the termite pricers withhold
    // every DERIVED footprint and require a measurement (codex r3 P1 #4862).
    // Follows the PRICED type: staff correcting a unit to a whole structure
    // (townhome, single family) takes it out of unit scope (codex r5 P2).
    unitScoped: p.residentialUnitLookup && (v1PropertyType === 'condo_ground' || v1PropertyType === 'condo_upper')
      ? true : undefined,
    perimeterLF: perimeterLF ?? perimeter,
    perimeterSource: p.perimeterSource || null, termiteBaitWalls: p.termiteBaitWalls, firstFloor: p.firstFloor,
    propertyType: commercialProfile ? 'commercial' : v1PropertyType,
    category: p.category || o.category || null,
    grassType: track,
    isCommercial: commercialProfile,
    commercialSubtype,
    commercialRiskType,
    commercialPestCadence,
    commercialLawnCadence,
    commercialInteriorService,
    treeShrubDensity,
    mosquitoPressure,
    measuredTurfSf: p.measuredTurfSf,
    // Unobservable-imagery profiles (vacant-roll bare land / stale tiles):
    // the confirmed outdoor entry that clears needsTurfManualConfirmation
    // must also be what MOSQUITO prices on — otherwise the calculator
    // rebuilds treatable area from lot − footprint − hardscape, the exact
    // default geometry the gate exists to block (Codex r3 P1 #4639).
    // Confirmed turf plus the operator-entered bed area (the vision bed
    // reading was discarded with the rest).
    ...(p.turfObservation === 'unobservable' && confirmedOutdoorAreaSf(p) > 0
      ? { mosquitoTreatableSqFt: confirmedOutdoorAreaSf(p) }
      : {}),
    ...resolvePixelTurfFieldsForEngine(p, lotSqFt),
    countyTurfPriorSf: p.countyTurfPriorSf ?? null,
    // The ceiling is only forwarded when the request's dimensions still match
    // the county dimensions it was computed from (codex #3224 P1): both
    // estimator pages spread the looked-up profile and overwrite
    // homeSqFt/lotSqFt/stories on operator edit, and a corrected lot/home
    // must not leave the engine clamping vision turf against stale geometry.
    // footprintTurfParts records the ceiling's own inputs; a mismatch — or
    // parts missing entirely, which leaves nothing to validate against —
    // drops the ceiling for this request (the heuristic max still applies).
    countyTurfCeilingSf: countyCeilingStillValid(p, { homeSqFt, lotSqFt, stories })
      ? p.countyTurfCeilingSf
      : null,
    turfCappedToParcel: p.turfCappedToParcel === true,
    imperviousSurfacePercent: p.imperviousSurfacePercent,
    imperviosSurfacePercent: p.imperviosSurfacePercent,
    estimatedBedAreaSf: p.estimatedBedAreaSf,
    estimatedBedAreaPercent: p.estimatedBedAreaPercent,
    bedArea: p.estimatedBedAreaSf,
    bedAreaSource: p.bedAreaSource === 'manual' ? 'manual' : p.estimatedBedAreaSf !== undefined && p.estimatedBedAreaSf !== null && p.estimatedBedAreaSf !== ''
      ? 'estimated'
      : undefined,
    // Hedge / bed linear feet (owner 2026-10-21): the operator's typed value,
    // else the aerial read. Rides the PROPERTY block only — never
    // services.treeShrub — so it persists in the stored engineRequest without
    // touching the price until the spray-volume model is calibrated.
    // Presence is checked before coercion on BOTH legs: Number(null) is 0,
    // which would persist an unmeasured aerial read as an "estimated" zero
    // (Codex #6398 r8).
    ...(() => {
      const present = (v) => v !== undefined && v !== null && String(v).trim() !== '';
      const nonNegative = (v) => present(v) && Number.isFinite(Number(v)) && Number(v) >= 0;
      if (nonNegative(p.hedgeLinearFt)) return { hedgeLinearFt: Number(p.hedgeLinearFt), hedgeLinearFtSource: 'manual' };
      if (nonNegative(p.estimatedHedgeLinearFt)) return { hedgeLinearFt: Number(p.estimatedHedgeLinearFt), hedgeLinearFtSource: 'estimated' };
      return { hedgeLinearFt: undefined, hedgeLinearFtSource: undefined };
    })(),
    palmCount: positiveIntegerValue(p.palmCount),
    // The AI estimate leg honors the stamped trust verdict (same `!== false`
    // contract as the client prefill): a distrusted count must not be
    // promoted into palmInventory.palmCount here either — the client
    // request spreads the whole profile, so the raw field can arrive even
    // after the UI cleared it. A REAL stored inventory count is not an AI
    // read and always stands.
    palmInventory: (() => {
      const estimateLeg = p.palmCountTrusted === false ? undefined : p.estimatedPalmCount;
      const resolved = positiveIntegerValue(p.palmInventory?.palmCount, estimateLeg);
      return {
        ...(p.palmInventory || {}),
        ...(resolved !== undefined ? { palmCount: resolved } : {}),
      };
    })(),
    features,
    yearBuilt: p.yearBuilt,
    constructionMaterial: p.constructionMaterial,
    foundationType: p.foundationType,
    // The trust verdicts the WDO price reads: a posted true stamp, or field-specific evidence from a non-satellite source; else untrusted.
    // With them the size verdict: under a wrong-premise flag the looked-up size is no size until a person confirms it.
    ...structuralTrustVerdicts(p),
    roofType: p.roofType,
    nearWater: p.nearWater,
    waterProximity: p.waterProximity,
    waterDistance: p.waterDistance,
    hasDock: p.hasDock === true,
    nearWaterManualOverride: p.nearWaterManualOverride === true,
    isHOA: p.isHOA,
    hoaFee: p.hoaFee,
    isRental: p.isRental,
    isNewHomeowner: p.isNewHomeowner,
    fenceType: p.fenceType,
    outbuildingCount: p.outbuildingCount,
    attachedGarage: p.attachedGarage,
    maintenanceCondition: p.maintenanceCondition,
    overallPestPressure: p.overallPestPressure,
    atticSqFt: p.atticSqFt,
    atticAreaSqFt: p.atticAreaSqFt,
    rawWoodSqFt: p.rawWoodSqFt,
    woodTreatmentSqFt: p.woodTreatmentSqFt,
    slabSqFt: p.slabSqFt,
    foundationSqFt: p.foundationSqFt,
    buildingSlabSqFt: p.buildingSlabSqFt,
    newConstructionSlabSqFt: p.newConstructionSlabSqFt,
    recurringCustomer,
    fleaExterior: !!o.fleaExterior,
    fleaExteriorAreaSqFt: o.fleaExteriorAreaSqFt,
    fleaExteriorAreaSource: o.fleaExteriorAreaSource,
    fleaExteriorZones: Array.isArray(o.fleaExteriorZones) ? o.fleaExteriorZones : [],
    pricingMetadata: {
      ...pricingMetadata,
      warnings: [...new Set(pricingMetadata.warnings)],
      manualReviewReasons: [...new Set(pricingMetadata.manualReviewReasons)],
    },
    // Step 2b-4: pass-through. v1 engine applies it to recurring annual
    // after WaveGuard, capped at base — exact mirror of v2 calcTotals.
    manualDiscount: o.manualDiscount || null,
    serviceSpecificDiscounts: Array.isArray(o.serviceSpecificDiscounts) ? o.serviceSpecificDiscounts : [],
    // Per-line operator price overrides ({ [service]: { price, reason } }).
    // Forwarded raw so the engine's own validation runs (same rule as the
    // roach fee override) and so a persisted engineRequest replays them.
    ...(o.linePriceOverrides && typeof o.linePriceOverrides === 'object'
      ? { linePriceOverrides: o.linePriceOverrides }
      : {}),
    services,
  };
}

// existingCustomerId → the account's WaveGuard-qualifying families via the
// canonical loader (waveguard-existing-services). Empty when no customer is
// matched; the loader is injectable for tests. Throws on lookup failure
// (the route refuses retryably).
// Existing-customer evidence for the estimator preview, split by purpose
// exactly as the save splits it (codex #3591 r34 P1): the TIER list is
// property-scoped (grouped estimate / non-primary street → only that
// street's plans count) while the rodent SETUP-WAIVER list is account-wide.
// Same shared resolver as admin-estimate-persistence, fed the same signals
// the save body carries (address + group anchor) — never a client key list.
async function resolveCalculateQualifyingEvidence(options = {}, resolver = null) {
  const empty = { priorQualifyingServices: [], setupWaiverPriorQualifyingServices: [], recurringCustomer: false };
  const customerId = String(options?.existingCustomerId ?? '').trim();
  if (!customerId) return empty;
  const resolve = resolver || (async (id, scope) => {
    const db = require('../models/db');
    const { resolveCustomerQualifyingEvidence, isActivePlanCustomer } = require('../services/waveguard-existing-services');
    const res = await resolveCustomerQualifyingEvidence(db, { customerId: id, ...scope, logger });
    const recurringCustomer = await isActivePlanCustomer(db, id, { strict: true });
    return { ...res, recurringCustomer };
  });
  const evidence = await resolve(String(customerId), {
    address: typeof options.address === 'string' && options.address.trim() ? options.address.trim() : null,
    groupedEstimate: !!(options.groupWithEstimateId || options.estimateGroupId),
  });
  const clean = (keys) => (Array.isArray(keys) ? keys.filter((k) => typeof k === 'string' && k) : []);
  return {
    priorQualifyingServices: clean(evidence?.tierKeys),
    setupWaiverPriorQualifyingServices: clean(evidence?.setupWaiverKeys),
    recurringCustomer: evidence?.recurringCustomer === true,
    // The property scope the save's membership snapshot uses — the tick
    // list below must list exactly the rows a save would freeze.
    groupedEstimate: evidence?.groupedEstimate === true,
    perPropertyStreetScope: evidence?.perPropertyStreetScope || null,
  };
}

// What the customer already has, on the preview's input: qualifying services, and quarterly pest at the quoted home.
async function stampCustomerServices(v1Input, options, lead) {
  const evidence = await resolveCalculateQualifyingEvidence(options);
  v1Input.priorQualifyingServices = evidence.priorQualifyingServices;
  v1Input.setupWaiverPriorQualifyingServices = evidence.setupWaiverPriorQualifyingServices;
  await stampQuarterlyPestAtHome(v1Input, require('../models/db'), { customerId: options.existingCustomerId, lead, address: options.address });
  return evidence;
}

// Free termite station setup is an admin's choice: refused for a technician who posts here directly.
const { operatorTermiteTermsReplay, postedOperatorTermiteTerms, stampQuarterlyPestAtHome } = require('../services/pricing-engine/termite-operator-terms');
function refuseTermiteTermsForTechnician(req, res, next) {
  if (req.techRole !== 'admin' && req.body?.operatorTermiteTerms) {
    return res.status(403).json({ error: 'Only an admin can waive the termite station setup.' });
  }
  return next();
}

router.post('/calculate-estimate', refuseTermiteTermsForTechnician, async (req, res) => {
  try {
    const { profile, selectedServices, options, lead, operatorSetupFeeWaiver, operatorFirstVisitDiscount } = req.body;
    if (!profile) return res.status(400).json({ error: 'Profile required' });
    // A technician pricing an estimate of a client on their route changes prices as the office does. Only the server sets
    // this, once tech-price-terms.js has settled what they may change.
    const officePrices = [req.techRole === 'admin', req._technicianPriceTerms].includes(true);
    const turfConfirmation = needsTurfManualConfirmation(profile, selectedServices || [], options || {});
    if (turfConfirmation) {
      return res.status(400).json({
        error: turfConfirmation.message,
        code: 'TURF_CONFIRMATION_REQUIRED',
        turfConfirmation,
      });
    }

    const pricingEngine = require('../services/pricing-engine');
    const { mapV1ToLegacyShape } = require('../services/pricing-engine/v1-legacy-mapper');
    if (pricingEngine.needsSync && pricingEngine.needsSync()) {
      await pricingEngine.syncConstantsFromDB();
    }
    const FirstVisitDiscount = require('../services/estimate-first-visit-discount');
    let previewFirstVisitDiscount = null;
    if (operatorFirstVisitDiscount !== undefined && operatorFirstVisitDiscount !== null) {
      if (!officePrices) {
        return res.status(403).json({ error: 'Only an admin can apply a first-visit discount.' });
      }
      previewFirstVisitDiscount = FirstVisitDiscount.normalizeFirstVisitDiscount(operatorFirstVisitDiscount, { requireReason: true });
      if (!previewFirstVisitDiscount) {
        return res.status(400).json({ error: 'Enter a valid amount and internal reason for the first-visit discount.' });
      }
    }
    // Admin manual $99 WaveGuard setup-fee waiver preview (owner 2026-11-29).
    // Mirrors the save path (admin-estimate-persistence sanitizeClientSetupFeeWaivers):
    // admin-only, requires a non-empty internal reason, and zeroes the fee before mapping.
    let manualSetupFeeWaived = false;
    if (operatorSetupFeeWaiver && operatorSetupFeeWaiver.waiveSetupFee === true) {
      if (!officePrices) {
        return res.status(403).json({ error: 'Only an admin can waive the WaveGuard setup fee.' });
      }
      if (!String(operatorSetupFeeWaiver.internalReason || '').trim()) {
        return res.status(400).json({ error: 'Enter an internal reason to waive the WaveGuard setup fee.' });
      }
      manualSetupFeeWaived = true;
    }
    // Moving PR B1 (GATE_MOVING_ESTIMATE): a new-home estimate previews with
    // the $99 setup fee waived, exactly as its save stamps it (owner Q2). The
    // move is checked first, so staff never price a move that cannot get one.
    let moveSetupFeeWaived = false;
    if (options?.moveId) {
      // Admin only, like the Moving card: this router also admits technicians.
      if (req.techRole !== 'admin') return res.status(403).json({ error: 'Only an admin can price a new-home estimate.' });
      const Moves = require('../services/customer-moves');
      try {
        await Moves.verifyMoveForEstimate({ moveId: options.moveId, customerId: options.existingCustomerId, address: options.address });
      } catch (moveErr) {
        if (moveErr instanceof Moves.MoveError) return res.status(moveErr.status).json({ error: moveErr.message, code: moveErr.code });
        throw moveErr;
      }
      moveSetupFeeWaived = true;
    } else if (options?.moveEstimateId) {
      // Reopening a saved new-home estimate: its revise carries the stored
      // waiver whatever the move's status now, so its preview does too.
      if (!officePrices) return res.status(403).json({ error: 'Only an admin can price a new-home estimate.' });
      const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      const stored = UUID.test(String(options.moveEstimateId))
        ? await require('../models/db')('estimates').where({ id: String(options.moveEstimateId) }).first('customer_id', 'estimate_data')
        : null;
      const storedData = stored && (typeof stored.estimate_data === 'string'
        ? (() => { try { return JSON.parse(stored.estimate_data); } catch { return null; } })()
        : stored.estimate_data);
      moveSetupFeeWaived = !!(storedData && storedData.move && typeof storedData.move === 'object'
        && String(stored.customer_id || '') === String(options.existingCustomerId || ''));
    }
    let v1Input = { ...translateV2CallToV1Input(profile, selectedServices || [], options || {}), ...(req._technicianPriceTerms ? operatorTermiteTermsReplay : postedOperatorTermiteTerms)(req.body) }; // a technician's are the saved ones, floors and all
    // Canonical qualifying families of the MATCHED account (codex #3591 r16
    // P1): the estimator forwards only existingCustomerId (+ the quoted
    // address / group anchor); the keys are derived server-side through the
    // same resolver the save uses (never a client-supplied list) — the TIER
    // list property-scoped, the rodent SETUP-WAIVER list account-wide
    // (codex #3591 r34 P1) — so the preview prices exactly as the save-time
    // recompute will. A lookup failure refuses (retryable) rather than
    // previewing a different result than the save persists.
    let evidence;
    try {
      evidence = await stampCustomerServices(v1Input, options || {}, lead);
      require('../services/estimate-client-identity-fields').applyAuthoritativeRecurringCustomer(v1Input, evidence);
      if (v1Input.isCommercial && v1Input.services?.germanRoach && options?.existingCustomerId) {
        const { hasActiveMonthlyCommercialPestPlan } = require('../services/waveguard-existing-services');
        v1Input.verifiedActiveMonthlyCommercialPestPlan = await hasActiveMonthlyCommercialPestPlan(
          require('../models/db'),
          String(options.existingCustomerId),
        );
      }
    } catch (lookupErr) {
      return res.status(503).json({
        error: 'Account service lookup is temporarily unavailable — please retry in a moment.',
        code: 'PRIOR_SERVICES_UNAVAILABLE',
        retryable: true,
      });
    }
    // Returning customer $99 rule (GATE_RETURNING_SETUP_FEE_GAP): the matched customer's visit history, read as
    // the save reads it (null while the gate is off). A failed read refuses, like the lookup above, so the
    // preview never shows a fee the save would waive, or the reverse. A builder that holds only a lead (picking
    // one clears its customer) names the lead and the typed contact: the save prices for the lead's customer
    // (leadCustomerIdForEstimate), so the rule reads that customer's visits here too.
    const Returning = require('../services/returning-setup-fee-waiver');
    let returningVisitHistory = null;
    try {
      const database = require('../models/db');
      const returningCustomerId = options?.existingCustomerId
        || (Returning.returningSetupFeeGapLive()
          ? await require('../services/admin-estimate-persistence').leadCustomerIdForPreview(database, lead) : null);
      returningVisitHistory = await Returning.loadReturningVisitHistory(database, {
        customerId: returningCustomerId,
        ...(options?.address ? { address: options.address } : {}),
      });
    } catch (historyErr) {
      return res.status(503).json({
        error: 'Visit history lookup is temporarily unavailable — please retry in a moment.',
        code: 'PRIOR_SERVICES_UNAVAILABLE',
        retryable: true,
      });
    }
    // The add-ons' yearly-limit history of the matched customer's property (read here; the engine never queries).
    v1Input = await require('../services/area-addon-limits').attachQuoteAreaAddOnHistory(require('../models/db'), v1Input, options, { requesterRole: req.techRole });
    // Existing recurring pest member free Tier-1 Paper Wasp / Mud Dauber yearly usage (GATE_MEMBER_FREE_TIER1_WASP).
    v1Input = await require('../services/member-free-wasp-usage').attachMemberFreeWaspUsageForQuote(require('../models/db'), v1Input, options, req.techRole);
    v1Input = await require('../services/pricing-engine/trusted-catalog-pricing')
      .withTrustedCatalogPricing(v1Input);
    let fleaRecord = null, storedBlobForPriceRaise = null; await require('../services/termite-bait-length-source').setPreviewBaitLength(v1Input, req); await require('../services/estimate-tree-shrub-knob-replay').keepIntakePriceLists(v1Input, req._intakeEstimateId);
    if (options?.reviseEstimateId && officePrices) {
      const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      if (UUID.test(String(options.reviseEstimateId))) {
        const storedRow = await require('../models/db')('estimates').where({ id: String(options.reviseEstimateId) }).first('status', 'sent_at', 'address', 'pricing_authority', 'estimate_data');
        const storedBlob = storedRow && (typeof storedRow.estimate_data === 'string'
          ? (() => { try { return JSON.parse(storedRow.estimate_data); } catch { return null; } })()
          : storedRow.estimate_data);
        if (storedBlob) {
          storedBlobForPriceRaise = storedBlob; fleaRecord = require('../services/estimate-flea-size-replay').fleaPriceRecord(storedRow, storedBlob, { translate: translateV2CallToV1Input, nextAddress: options?.address });
          v1Input.year1PrepayNoPercent = require('../services/estimate-converter').estimateHasNoYear1PrepayPercent(storedBlob);
          require('../services/estimate-tree-shrub-knob-replay').applyUnchangedRevisionPricingKnobs(v1Input, storedBlob, storedRow);
          require('../services/commercial-floor-replay').applyStoredCommercialAutoPriceSignal(v1Input, storedBlob);
        }
      }
    }
    const v1 = require('../services/pricing-engine/line-price-raises').generateWithPriceRaiseGuard(require('../services/estimate-flea-size-replay').generateWithFleaRecord, require('../services/pricing-engine/operator-price-adjustments').bindGenerateEstimateAdjustments(pricingEngine.generateEstimate, req._operatorAdjustmentsAllowed), v1Input, fleaRecord, { enforce: true, isAdmin: officePrices, storedEstimateData: storedBlobForPriceRaise });
    // The same zeroing the save-time recompute applies to a waived setup fee
    // (pest initialFee + solo mosquito membershipSetupFeeWaived), before the mapper sums it.
    const setupFeeWaivedByOperatorOrMove = moveSetupFeeWaived || manualSetupFeeWaived;
    if (setupFeeWaivedByOperatorOrMove) {
      Returning.waiveSetupFeeOnEngineResult(v1);
    }
    // The same decision the save-time recompute makes, on the same server-priced plan (a move's or
    // explicit staff waiver already covers the fee). The tool shows the reason; dates are admin-only.
    const { mapped, waiver: returningWaiver } = Returning.mapWithReturningWaiver(
      v1, mapV1ToLegacyShape, { history: setupFeeWaivedByOperatorOrMove ? null : returningVisitHistory },
    );
    if (moveSetupFeeWaived) mapped.moveSetupFeeWaived = true;
    if (
      manualSetupFeeWaived
      && !moveSetupFeeWaived
      && v1Input.recurringCustomer !== true
      && !(Array.isArray(v1Input.priorQualifyingServices) && v1Input.priorQualifyingServices.length > 0)
      && require('../services/estimate-converter').recurringMixHasMembershipFeeService(mapped?.recurring?.services || [])
    ) {
      mapped.operatorSetupFeeWaived = true;
    }
    if (returningWaiver) mapped.returningSetupFeeWaiver = req.techRole === 'admin' ? returningWaiver : { rule: returningWaiver.rule };
    if (previewFirstVisitDiscount) {
      FirstVisitDiscount.applyFirstVisitDiscountToMappedResult(mapped, previewFirstVisitDiscount);
    }
    // Good / Better / Best (GATE_ESTIMATE_OFFER_TIERS): tell the estimate tool
    // when this result may be marked for the tier picker, so it can default
    // the option on. Same stored-facts predicate the save applies (plus the
    // account evidence this request resolved); never a price field.
    try {
      const OfferTiers = require('../services/estimate-offer-tiers');
      if (OfferTiers.offerTiersGateLive()) {
        const { isCommercialEstimateData } = require('../services/estimate-delivery-options');
        const memberEvidence = (Array.isArray(v1Input.priorQualifyingServices) && v1Input.priorQualifyingServices.length > 0)
          || v1Input.recurringCustomer === true || v1Input.isRecurringCustomer === true;
        const verdict = OfferTiers.offerTiersSaveEligibility({
          gateOn: true,
          estData: { result: mapped },
          commercial: isCommercialEstimateData({ result: mapped }),
          memberEvidence,
        });
        if (verdict.eligible) mapped.offerTiersAvailable = true;
      }
    } catch (_) { /* a convenience flag; the save decides */ }
    // Shared gate flags exposed to Admin EstimateToolViewV2 independently of replayed line stamps.
    Object.assign(mapped, require('../config/feature-gates').lawnV2FeatureFlags(), { bedBugMethodPrices: require('../services/bed-bug-method-prices').bedBugMethodPrices(v1Input, req.techRole), beetleFurnitureAdvice: furnitureReplaceAdvice(v1Input.services) }); require('../services/pricing-engine/line-price-raises').attachAdminPriceRaiseFlag(mapped, officePrices);
    // The linked member's current services at the tier this quote moves
    // them to, for staff to tick (owner 2026-10-30 option B). Read-only; a
    // failure only leaves the list off.
    // ADMIN ONLY, like /api/admin/estimates/customer-spend: the list carries
    // contracted prices and margins, and this router also admits technicians.
    if (options?.existingCustomerId && req.techRole === 'admin') {
      try {
        const { currentServiceTierOffer } = require('../services/estimate-membership-context');
        const offer = await currentServiceTierOffer(require('../models/db'), {
          customerId: String(options.existingCustomerId),
          estData: { result: mapped },
          groupedEstimate: evidence.groupedEstimate,
          perPropertyStreetScope: evidence.perPropertyStreetScope,
        });
        if (offer) mapped.currentServiceTierOffer = offer;
      } catch (_) { /* the list is a convenience; the quote stands */ }
    }
    res.json(mapped);
  } catch (err) {
    console.error('[estimate-v1-adapter] Calculation error:', err.message, err.stack);
    res.status(err.statusCode || err.status || 500).json({
      error: err.message,
      code: err.code,
      metadata: err.metadata,
    });
  }
});

// ─────────────────────────────────────────────
// MERGE AI ANALYSES
// ─────────────────────────────────────────────
// Vision models occasionally emit confidenceScore on a 0..1 decimal scale
// (e.g. 0.92 instead of 92). Scale strictly-fractional values to 0..100 so
// Math.round never collapses a 92% read to 1%.
function normalizeConfidencePercent(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return value;
  if (n > 0 && n < 1) return Math.round(n * 100);
  return n;
}

// Non-mutating repair for cached ai_analysis payloads stored before decimal
// confidence normalization (where Math.round(0.92) left confidenceScore === 1
// while _geminiConfidence retained 0.92). Zero API calls on cache hits.
function repairDecimalAiConfidence(ai) {
  if (!ai || typeof ai !== 'object' || Array.isArray(ai)) return ai;
  const providerKeys = Object.keys(ai).filter((k) => /^_[a-z0-9]+Confidence$/i.test(k) && !/^_(structureAttachment|bedArea|treeCount|palmCount)Confidence$/.test(k));
  const fieldConfKeys = ['_structureAttachmentConfidence', '_bedAreaConfidence', '_treeCountConfidence', '_palmCountConfidence'];
  const isDecimal = (v) => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 && n < 1;
  };

  let changed = false;
  let repairedProvider = false;
  const out = { ...ai };
  const providerScores = [];

  for (const key of providerKeys) {
    const raw = out[key];
    if (isDecimal(raw)) {
      out[key] = Math.round(Number(raw) * 100);
      changed = true;
      repairedProvider = true;
    }
    const num = Number(out[key]);
    if (Number.isFinite(num) && num > 0) providerScores.push(num);
  }

  for (const key of fieldConfKeys) {
    if (isDecimal(out[key])) {
      out[key] = Math.round(Number(out[key]) * 100);
      changed = true;
    }
  }

  if (isDecimal(out.confidenceScore)) {
    out.confidenceScore = Math.round(Number(out.confidenceScore) * 100);
    changed = true;
  } else if (repairedProvider && Number(out.confidenceScore) <= 1 && providerScores.length > 0) {
    out.confidenceScore = Math.round(providerScores.reduce((sum, n) => sum + n, 0) / providerScores.length);
    changed = true;
  }

  return changed ? out : ai;
}

function mergeAiAnalyses(providerResults) {
  const sorted = providerResults
    .map(({ provider, analysis }) => ({ provider, analysis: normalizeSatelliteAnalysis(analysis) }))
    .sort((a, b) => (b.analysis?.confidenceScore || 0) - (a.analysis?.confidenceScore || 0));
  const primary = sorted[0];
  const merged = { ...primary.analysis };

  // Use higher confidence for key fields when models disagree
  const fieldsToValidate = ['propertyUse', 'commercialUseType', 'structureAttachment', 'pool', 'poolCage', 'poolCageSize', 'fenceType', 'shrubDensity', 'treeDensity', 'landscapeComplexity', 'nearWater', 'waterDistance', 'overallPestPressureEstimate'];

  const divergences = [];
  for (const { provider, analysis } of sorted.slice(1)) {
    for (const field of fieldsToValidate) {
      if (analysis[field] && merged[field] && String(analysis[field]).toUpperCase() !== String(merged[field]).toUpperCase()) {
        divergences.push({ field, primary: primary.provider, [primary.provider]: merged[field], [provider]: analysis[field] });
        if ((analysis.confidenceScore || 0) > (merged.confidenceScore || 0) + 10) {
          merged[field] = analysis[field];
        }
      }
    }

    // Fill gaps from every secondary provider.
    for (const [key, val] of Object.entries(analysis)) {
      if ((merged[key] === null || merged[key] === undefined || merged[key] === '') && val) {
        merged[key] = val;
      }
    }
  }

  const confidences = sorted.map((r) => Number(r.analysis?.confidenceScore)).filter(Number.isFinite);
  if (confidences.length) {
    merged.confidenceScore = Math.round(confidences.reduce((sum, n) => sum + n, 0) / confidences.length);
  }
  merged._sources = sorted.map((r) => r.provider); merged._sharedWallCounts = sorted.map((r) => r.analysis?.sharedWallCount);
  merged.aiSources = merged._sources;
  for (const { provider, analysis } of sorted) {
    merged[`_${provider}Confidence`] = analysis?.confidenceScore || null;
  }

  // Track divergences for field verification
  if (divergences.length) {
    merged.aiDivergences = divergences;
    merged.analysisNotes = (merged.analysisNotes || '') + ` AI models diverged on: ${divergences.map(d => d.field).join(', ')}.`;
  }

  // Confidence behind the FINAL structureAttachment value — the max confidence
  // among the providers that actually reported THAT value, not the blended
  // average. structureAttachment can be gap-filled from a single low-confidence
  // provider while two high-confidence providers omitted it; the pricing guard
  // (satelliteAttachmentIsConfident) keys off this so a lone low-confidence read
  // can't average its way past the bar and reprice a home (codex P1).
  if (merged.structureAttachment) {
    const want = String(merged.structureAttachment).toUpperCase();
    const supporters = sorted.filter(
      (r) => String(r.analysis?.structureAttachment || '').toUpperCase() === want
    );
    merged._structureAttachmentConfidence = supporters.reduce(
      (mx, r) => Math.max(mx, Number(r.analysis?.confidenceScore) || 0), 0
    );
    merged._structureAttachmentSupport = supporters.length;
  }

  // Numeric field reads for the divergence sets below: null/blank means the
  // provider DIDN'T measure (the gap-fill loop treats it as missing too) —
  // Number(null) is 0, which would masquerade as an explicit observed zero
  // and falsely flag divergence against a valid positive read. Only real
  // numbers (including a genuine 0) participate.
  const numericRead = (raw) => {
    if (raw === null || raw === undefined || String(raw).trim() === '') return null;
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 ? n : null;
  };

  // Confidence behind the FINAL bed-area value — same rationale as
  // structureAttachment above. estimatedBedAreaSf is not divergence-tracked
  // and the gap-fill loop can adopt it from a lone low-confidence provider
  // while the other providers' high scores hold the blended average above
  // the pricing floor. The T&S bed-area trust predicate keys off this stamp
  // so a gap-filled read can't average its way into a customer price.
  const mergedBedArea = Number(merged.estimatedBedAreaSf);
  if (Number.isFinite(mergedBedArea) && mergedBedArea > 0) {
    // Divergence considers explicit ZEROS too — an observed no-beds read
    // materially contradicts a positive one, and dropping it would leave a
    // 2600-vs-0 disagreement looking like a single supported read (only
    // ABSENT reads are excluded). The stamp's supporters stay keyed to the
    // winning positive value.
    const bedReads = sorted
      .map((r) => ({ provider: r.provider, value: numericRead(r.analysis?.estimatedBedAreaSf), conf: Number(r.analysis?.confidenceScore) || 0 }))
      .filter((r) => r.value !== null);
    const maxRead = Math.max(...bedReads.map((r) => r.value));
    const minRead = Math.min(...bedReads.map((r) => r.value));
    // Two providers disagreeing MATERIALLY on the bed area (>25% of the
    // larger) is a conflict no single provider's confidence can launder —
    // the winner is whichever provider sorted first, not a measurement.
    // Zero the stamp so the trust predicate routes the estimate to its
    // reviewed lot-inference fallback, and record the divergence.
    const bedAreaDivergent = bedReads.length > 1 && (maxRead - minRead) > maxRead * 0.25;
    if (bedAreaDivergent) {
      merged._bedAreaConfidence = 0;
      merged.aiDivergences = [
        ...(merged.aiDivergences || []),
        {
          field: 'estimatedBedAreaSf',
          primary: primary.provider,
          ...Object.fromEntries(bedReads.map((r) => [r.provider, r.value])),
        },
      ];
    } else {
      merged._bedAreaConfidence = bedReads
        .filter((r) => r.value === mergedBedArea)
        .reduce((mx, r) => Math.max(mx, r.conf), 0);
    }
  }

  // Same stamp for the tree count — it feeds per-tree labor minutes AND the
  // per-tree material term, and like the bed area it can be gap-filled from
  // a lone low-confidence provider outside divergence tracking. The
  // absolute-difference guard (>2 trees) keeps small-count noise (4 vs 3)
  // from flagging.
  const mergedTreeCount = Number(merged.estimatedTreeCount);
  if (Number.isFinite(mergedTreeCount) && mergedTreeCount > 0) {
    // Explicit zero counts join divergence detection (same rationale as
    // the bed area above); only absent reads are excluded.
    const countReads = sorted
      .map((r) => ({ provider: r.provider, value: numericRead(r.analysis?.estimatedTreeCount), conf: Number(r.analysis?.confidenceScore) || 0 }))
      .filter((r) => r.value !== null);
    const maxCount = Math.max(...countReads.map((r) => r.value));
    const minCount = Math.min(...countReads.map((r) => r.value));
    const treeCountDivergent = countReads.length > 1
      && (maxCount - minCount) > 2
      && (maxCount - minCount) > maxCount * 0.25;
    if (treeCountDivergent) {
      merged._treeCountConfidence = 0;
      merged.aiDivergences = [
        ...(merged.aiDivergences || []),
        {
          field: 'estimatedTreeCount',
          primary: primary.provider,
          ...Object.fromEntries(countReads.map((r) => [r.provider, r.value])),
        },
      ];
    } else {
      merged._treeCountConfidence = countReads
        .filter((r) => r.value === mergedTreeCount)
        .reduce((mx, r) => Math.max(mx, r.conf), 0);
    }
  }

  // And the palm count — it prefills the estimator's palm field (owner
  // ruling 2026-08-10) and, submitted, prices per-palm injection. Same
  // gap-fill/divergence exposure, same stamp.
  // An observed ZERO is stamped too (a provider really returned "no palms"):
  // the T&S draft path needs that confidence to tell a trusted zero from an
  // unknown one (draft-builder servicesWithTreeShrubPalms). Only an ABSENT
  // read goes unstamped; buildEnrichedProfile's synthetic no-AI zero never
  // passes through here, so it stays unstamped.
  const mergedPalmCount = numericRead(merged.estimatedPalmCount);
  if (mergedPalmCount !== null) {
    // Explicit zero counts join divergence detection (a confident "no
    // palms" read contradicts a confident 7); only absent reads are
    // excluded.
    const palmReads = sorted
      .map((r) => ({ provider: r.provider, value: numericRead(r.analysis?.estimatedPalmCount), conf: Number(r.analysis?.confidenceScore) || 0 }))
      .filter((r) => r.value !== null);
    const maxPalm = Math.max(...palmReads.map((r) => r.value));
    const minPalm = Math.min(...palmReads.map((r) => r.value));
    const palmCountDivergent = palmReads.length > 1
      && (maxPalm - minPalm) > 2
      && (maxPalm - minPalm) > maxPalm * 0.25;
    if (palmCountDivergent) {
      merged._palmCountConfidence = 0;
      merged.aiDivergences = [
        ...(merged.aiDivergences || []),
        {
          field: 'estimatedPalmCount',
          primary: primary.provider,
          ...Object.fromEntries(palmReads.map((r) => [r.provider, r.value])),
        },
      ];
    } else {
      merged._palmCountConfidence = palmReads
        .filter((r) => r.value === mergedPalmCount)
        .reduce((mx, r) => Math.max(mx, r.conf), 0);
    }
  }

  return merged;
}

// Required measurements and pricing inputs from the prompt. A JSON object
// without these fields is a failed read, not evidence of zero service area.
function isValidSatelliteVisionAnalysis(analysis) {
  if (!analysis || typeof analysis !== 'object' || Array.isArray(analysis)) return false;
  for (const field of ['estimatedTurfSf', 'estimatedBedAreaSf', 'estimatedPalmCount', 'estimatedTreeCount', 'sharedWallCount', 'outbuildingCount']) {
    if (!Number.isFinite(analysis[field]) || analysis[field] < 0) return false;
  }
  for (const field of ['confidenceScore', 'imperviousSurfacePercent', 'shadeCoveragePercent']) {
    if (!Number.isFinite(analysis[field]) || analysis[field] < 0 || analysis[field] > 100) return false;
  }
  const enums = {
    propertyUse: ['RESIDENTIAL', 'COMMERCIAL', 'MIXED', 'UNKNOWN'],
    structureAttachment: ['DETACHED', 'ATTACHED_END', 'ATTACHED_INTERIOR', 'STACKED', 'UNKNOWN'],
    pool: ['YES', 'NO', 'POSSIBLE'],
    poolCage: ['YES', 'NO', 'POSSIBLE'],
    poolCageSize: ['NONE', 'SMALL', 'MEDIUM', 'LARGE', 'OVERSIZED'],
    largeDriveway: ['YES', 'NO'],
    shrubDensity: ['LIGHT', 'MODERATE', 'HEAVY'],
    treeDensity: ['LIGHT', 'MODERATE', 'HEAVY'],
    landscapeComplexity: ['SIMPLE', 'MODERATE', 'COMPLEX'],
    nearWater: ['NONE', 'CANAL_ADJACENT', 'POND_ON_PROPERTY', 'RETENTION_NEARBY', 'LAKE_ADJACENT', 'WETLAND_ADJACENT'],
    waterDistance: ['ON_PROPERTY', 'ADJACENT', 'WITHIN_200FT', 'WITHIN_500FT', 'NONE'],
    overallPestPressureEstimate: ['LOW', 'MODERATE', 'HIGH', 'VERY_HIGH'],
  };
  return Object.entries(enums).every(([field, values]) => values.includes(analysis[field]));
}

// Hedge linear feet (owner 2026-10-21, spray-volume groundwork) is a new,
// OPTIONAL read: a non-numeric or negative value is dropped rather than
// failing the whole analysis, so an older model answer still validates.
function dropInvalidOptionalHedgeRead(normalized) {
  const v = normalized.estimatedHedgeLinearFt;
  if (v != null && !(Number.isFinite(v) && v >= 0)) delete normalized.estimatedHedgeLinearFt;
}

// Optional, tile-only read (owner 2026-11-19): a missing answer stays missing,
// any present value outside the enum becomes UNKNOWN.
function normalizeRoofTileStyle(value) {
  const text = String(value ?? '').trim().toUpperCase();
  return ['BARREL', 'FLAT'].includes(text) ? text : 'UNKNOWN';
}

// Backfills SWFWMD 2023 50-ft water/wetland GIS on cached rows predating it.
// Mirrors _floodZone backfill: skipped on cacheOnly, fail-open on outages, and
// persists clean zero-hits so dry inland parcels aren't re-queried for 180d.
async function backfillCachedWaterGis(address, cached, { cacheOnly, persist }) {
  if (cacheOnly || !cached?.property_record || cached.property_record._waterGis !== undefined) return;
  const lat = Number(cached.lat);
  const lng = Number(cached.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return;
  const waterGis = await lookupWaterGisByParcel({
    lat,
    lng,
    polygon: cached.property_record._parcel?.polygon || null,
  }).catch(() => null);
  if (!waterGis) return;
  cached.property_record._waterGis = waterGis;
  if (persist && typeof attachWaterGisToCachedLookup === 'function') {
    await attachWaterGisToCachedLookup(address, waterGis);
  }
}

// A lookup saved by the website, or before GATE_COUNTY_PHOTO_LAWN was on, has no county photo reading: staff's first
// look adds it once. A lawn size already confirmed on site needs none.
async function backfillCachedCountyPhotoLawn(address, cached, options) {
  const { visionProviderTimeoutMs } = getLookupTimingConfig();
  const reading = await addCountyPhotoLawn({
    record: cached.property_record, aiAnalysis: cached.ai_analysis, lat: Number(cached.lat), lng: Number(cached.lng),
    hasTime: options.prioritizeAccuracy && !options.cacheOnly && !cached.verified_overrides?.measuredTurfSf,
    readViews: async (views) => (await dispatchPropertyViews({
      address, record: cached.property_record, views, timeoutMs: visionProviderTimeoutMs * 2, maxAttemptMs: visionProviderTimeoutMs,
    })).json,
  });
  if (reading && options.persist !== false) {
    await attachCountyPhotoLawnToCachedLookup(address, reading, { attemptId: cached.payload_attempt_id, dataSavedAt: cached.data_saved_at });
  }
}

// Live-path FEMA NFHL + SWFWMD 2023 50-ft water GIS queries run in parallel
// so SWFWMD adds zero sequential latency to fresh lookups.
async function attachLiveGeoEvidence(result, geo) {
  if (!geo || geo.partialMatch || !Number.isFinite(geo.lat) || !Number.isFinite(geo.lng)) return;
  const polygon = result.propertyRecord?._parcel?.polygon || null;
  const [floodZone, waterGis] = await Promise.all([
    lookupFloodZoneByPoint(geo.lat, geo.lng).catch(() => null),
    lookupWaterGisByParcel({ lat: geo.lat, lng: geo.lng, polygon }).catch(() => null),
  ]);
  if (floodZone) result.propertyRecord._floodZone = floodZone;
  if (waterGis) result.propertyRecord._waterGis = waterGis;
}

function resolveWaterSignals(ai) {
  const waterProximity = String(ai?.waterProximity || ai?.nearWater || 'NONE').toUpperCase();
  const rawDistance = String(ai?.waterDistance || '').toUpperCase();
  const waterDistance = waterProximity === 'NONE' ? 'NONE' : (rawDistance || 'NONE');
  return { waterProximity, waterDistance };
}

// Authoritative water precedence (owner 2026-12-01 "gis 50ft"):
// 1) County-recorded dock (hasDock === true) -> waterfront/adjacent.
// 2) SWFWMD 2023 LULC 50-ft parcel-edge check (_waterGis.checked === true) ->
//    mapped water type or clean NONE (overrides noisy 500-ft AI vision guesses).
// 3) Satellite AI vision fallback only when GIS was unavailable/unqueried.
function resolveEnrichedWaterSignals(rc, ai) {
  const gis = rc?._waterGis?.checked === true ? rc._waterGis : null;
  if (rc?.hasDock === true) {
    return {
      waterProximity: (gis?.nearWater && gis.waterProximity) || 'CANAL_ADJACENT',
      waterDistance: 'ADJACENT',
      waterSource: 'county_dock',
    };
  }
  if (gis) {
    return {
      waterProximity: gis.nearWater ? (gis.waterProximity || 'LAKE_ADJACENT') : 'NONE',
      waterDistance: gis.nearWater ? (gis.waterDistance || 'ADJACENT') : 'NONE',
      waterSource: 'swfwmd_gis',
    };
  }
  const vision = resolveWaterSignals(ai);
  const visionObserved = Boolean(ai?.waterProximity || ai?.nearWater);
  return {
    ...vision,
    waterSource: visionObserved ? 'vision' : null,
  };
}

function normalizeSatelliteAnalysis(analysis = {}) {
  const normalized = { ...analysis };
  if (normalized.roofTileStyle != null) normalized.roofTileStyle = normalizeRoofTileStyle(normalized.roofTileStyle);
  if (normalized.imperviousSurfacePercent == null && normalized.imperviosSurfacePercent != null) {
    normalized.imperviousSurfacePercent = normalized.imperviosSurfacePercent;
  }
  if (normalized.imperviosSurfacePercent == null && normalized.imperviousSurfacePercent != null) {
    normalized.imperviosSurfacePercent = normalized.imperviousSurfacePercent;
  }
  // Models sometimes quote measurements. Accept finite numeric strings,
  // while leaving blanks, nulls and booleans for the validator to reject.
  for (const field of ['estimatedTurfSf', 'estimatedBedAreaSf', 'estimatedHedgeLinearFt', 'estimatedPalmCount', 'estimatedTreeCount', 'sharedWallCount', 'outbuildingCount', 'confidenceScore', 'imperviousSurfacePercent', 'imperviosSurfacePercent', 'shadeCoveragePercent']) {
    const value = normalized[field];
    if (typeof value === 'string' && value.trim() && Number.isFinite(Number(value))) {
      normalized[field] = Number(value);
    }
  }
  if (Number.isFinite(normalized.confidenceScore)) {
    normalized.confidenceScore = normalizeConfidencePercent(normalized.confidenceScore);
  }
  dropInvalidOptionalHedgeRead(normalized);
  if (normalized.nearWater || normalized.waterProximity || normalized.waterDistance) {
    const { waterProximity, waterDistance } = resolveWaterSignals(normalized);
    normalized.nearWater = waterProximity;
    normalized.waterProximity = waterProximity;
    normalized.waterDistance = waterDistance;
  } else {
    normalized.waterDistance = 'NONE';
  }
  for (const key of ['propertyUse', 'commercialUseType', 'structureAttachment']) {
    if (normalized[key]) normalized[key] = String(normalized[key]).toUpperCase();
  }
  return normalized;
}

function buildSatelliteVisionPrompt(address, propertyRecord, visionContext = null) {
  const rcContext = propertyRecord ? `Property record: ${propertyRecord.formattedAddress || address}, ${propertyRecord.squareFootage || 'unknown'} sf, ${propertyRecord.lotSize || 'unknown'} sf lot, built ${propertyRecord.yearBuilt || 'unknown'}, ${propertyRecord.stories || 'unknown'} story, pool record: ${poolRecordContext(propertyRecord)}, construction:${propertyRecord.constructionMaterial || 'UNKNOWN'}, foundation: ${propertyRecord.foundationType || 'UNKNOWN'}` : 'No public property record available.';
  return `Analyze these satellite images of a Southwest Florida property at ${address}. Closest images come first and should carry the most weight. ${rcContext}${visionContextPromptBlock(visionContext)}

For pool cages, classify the visible screen enclosure service burden. SMALL is a compact lanai/cage under roughly 300 sq ft, MEDIUM is a typical 300-600 sq ft enclosure, LARGE is roughly 600-900 sq ft or clearly larger than a standard cage, and OVERSIZED is a very large or multi-section enclosure. If poolCage is not YES, return poolCageSize as NONE.

For structureAttachment, judge whether THIS home shares walls with neighbors: a free-standing home with gaps on both sides is DETACHED; an end unit on a continuous shared roofline is ATTACHED_END; a unit boxed between two others in that row is ATTACHED_INTERIOR; an apartment/condo building with stacked floors is STACKED. New SWFL communities mix detached homes and attached townhomes/villas on one street — judge the structure, not the community. Return UNKNOWN if you truly cannot tell.

Return ONLY valid JSON with these fields:
{
  "propertyUse": "RESIDENTIAL" | "COMMERCIAL" | "MIXED" | "UNKNOWN",
  "commercialUseType": "OFFICE_RETAIL" | "WAREHOUSE_LIGHT" | "RESTAURANT_FOOD_SERVICE" | "MEDICAL_OFFICE" | "INDUSTRIAL" | "SCHOOL_DAYCARE" | "GOVERNMENT_MUNICIPAL" | "HOA_COMMON_AREA" | "MULTIFAMILY_COMMON_AREA" | "OTHER" | "NONE",
  "structureAttachment": "DETACHED" | "ATTACHED_END" | "ATTACHED_INTERIOR" | "STACKED" | "UNKNOWN",
  "sharedWallCount": number (0 free-standing, 1 end unit, 2 interior row unit),
  "structureAttachmentNotes": "string — continuous shared roofline / party walls / row of identical units / stacked floors with separate entries",
  "pool": "YES" | "NO" | "POSSIBLE",
  "poolCage": "YES" | "NO" | "POSSIBLE",
  "poolCageSize": "NONE" | "SMALL" | "MEDIUM" | "LARGE" | "OVERSIZED",
  "poolNotes": "string",
  "largeDriveway": "YES" | "NO",
  "drivewaySurfaceType": "CONCRETE" | "PAVER" | "ASPHALT" | "GRAVEL" | "UNKNOWN",
  "fenceType": "NONE" | "PRIVACY_WOOD" | "PRIVACY_VINYL" | "CHAIN_LINK" | "ALUMINUM" | "PARTIAL" | "UNKNOWN",
  "fenceNotes": "string",
  "roofMaterial": "TILE" | "SHINGLE" | "METAL" | "FLAT" | "UNKNOWN",
  "roofTileStyle": "BARREL" | "FLAT" | "UNKNOWN" (ONLY when roofMaterial is TILE, otherwise omit it: BARREL = rounded S-shaped or half-pipe tile rows whose open ends show at the eave, FLAT = flat interlocking concrete tiles with a smooth, even surface),
  "roofNotes": "string",
  "constructionVisible": "CBS" | "WOOD_FRAME" | "METAL" | "BRICK" | "UNKNOWN",
  "shrubDensity": "LIGHT" | "MODERATE" | "HEAVY" (density of ornamental shrubs/hedges in the landscape beds: LIGHT = sparse foundation plantings with open mulch between them, MODERATE = typical SWFL foundation beds, HEAVY = packed hedges or mass plantings, or beds wrapping most of the home),
  "treeDensity": "LIGHT" | "MODERATE" | "HEAVY" (LIGHT = 0-2 trees / open yard, MODERATE = typical 3-6 trees, HEAVY = dense canopy or >35% tree cover),
  "landscapeComplexity": "SIMPLE" | "MODERATE" | "COMPLEX" (SIMPLE = plain lawn + basic foundation beds, MODERATE = typical beds/walkways, COMPLEX = tiered/island beds, water features, or heavy stonework),
  "estimatedPalmCount": number,
  "estimatedTreeCount": number (count of ORNAMENTAL trees a tree & shrub program would treat — small/medium landscape trees under roughly 25 ft such as crape myrtle, ligustrum, holly, magnolia, citrus or bottlebrush, in or beside the beds; EXCLUDE palms (they belong in estimatedPalmCount) and large native canopy trees such as mature oaks, pines and cypress, which are not sprayed; 0 when none),
  "estimatedBedAreaSf": number (estimated LANDSCAPE BED area in sq ft — the mulch/rock/planted foundation and island beds holding shrubs, hedges, groundcover or ornamental trees; measure the bed footprint ONLY: exclude turf, driveways/walkways/patios, the pool deck and everything inside a screened pool cage, bare dirt with no plantings, and tree canopy hanging over grass; a typical SWFL single-family home runs roughly 300-1,500 sq ft; 0 when there are no beds),
  "estimatedHedgeLinearFt": number (estimated total LINEAR FEET of shrub/hedge line a technician would spray — the running length of planted bed edge along the foundation, fences, drives and islands, measured along the bed, not around it; use the scale lines; exclude bare mulch with no shrubs and the cage interior; a typical SWFL single-family home runs roughly 80-300 ft; 0 when there are no shrubs),
  "turfCondition": "GOOD" | "FAIR" | "POOR" | "UNKNOWN",
  "possibleGrassType": "ST_AUGUSTINE" | "BERMUDA" | "BAHIA" | "ZOYSIA" | "MIXED" | "UNKNOWN",
  "shadeCoveragePercent": number,
  "imperviousSurfacePercent": number,
  "estimatedTurfSf": number (estimated treatable turf area in sq ft — GRASS ONLY: exclude driveways/walkways/patios, mulch/rock beds, water, and the ENTIRE footprint of any screened pool enclosure/cage — nothing under a cage is treatable lawn),
  "mulchBeds": "YES" | "NO" | "UNKNOWN",
  "rockBeds": "YES" | "NO" | "UNKNOWN",
  "bedMaterial": "MULCH" | "ROCK" | "MIXED" | "BARE" | "UNKNOWN",
  "irrigationVisible": "YES" | "NO" | "UNKNOWN",
  "nearWater": "NONE" | "CANAL_ADJACENT" | "POND_ON_PROPERTY" | "RETENTION_NEARBY" | "LAKE_ADJACENT" | "WETLAND_ADJACENT" (NONE if no standing water visible within ~500 ft; never count swimming pools),
  "waterDistance": "ON_PROPERTY" | "ADJACENT" | "WITHIN_200FT" | "WITHIN_500FT" | "NONE" (ON_PROPERTY/ADJACENT = water touches parcel line; NONE whenever nearWater is NONE),
  "woodedAdjacency": "NONE" | "PARTIAL" | "HEAVY",
  "woodedNotes": "string",
  "outbuildingCount": number,
  "outbuildingNotes": "string",
  "maintenanceCondition": "WELL_MAINTAINED" | "AVERAGE" | "DEFERRED" | "UNKNOWN",
  "maintenanceNotes": "string",
  "vegetationOnStructure": "NONE" | "MINOR" | "SIGNIFICANT",
  "vegetationNotes": "string",
  "overallPestPressureEstimate": "LOW" | "MODERATE" | "HIGH" | "VERY_HIGH",
  "pestPressureFactors": ["string"],
  "confidenceScore": number (integer 0-100, e.g. 85 — NOT a 0-1 decimal),
  "analysisNotes": "string"
}`;
}

module.exports = router;
module.exports.performPropertyLookup = performPropertyLookup;
module.exports.buildEnrichedProfile = buildEnrichedProfile;
module.exports.VACANT_SQFT_FLAG_COPY = VACANT_SQFT_FLAG_COPY;
module.exports.translateV2CallToV1Input = translateV2CallToV1Input;
module.exports.needsTurfManualConfirmation = needsTurfManualConfirmation;
module.exports.resolveCalculateQualifyingEvidence = resolveCalculateQualifyingEvidence;
module.exports.countyCeilingStillValid = countyCeilingStillValid;
module.exports.parcelOverlayEnabled = parcelOverlayEnabled;
module.exports.buildSatelliteUrlSet = buildSatelliteUrlSet;
module.exports.buildParcelOverlayParam = buildParcelOverlayParam;
module.exports._private = {
  calcConstructionModifier,
  calcTermiteConstructionMult,
  calcWDOTimeMult,
  applyCommercialSuiteSize,
  commercialSuiteSizeStampIsFresh,
  listingSizeVerifyFlag,
  listingStampNeedsRefresh,
  countyRollAnswer,
  campusParcelMeta,
  reconcileCommercialSuiteSubtype,
  resolveCommercialSuiteScope,
  buildResultFromCachedLookup,
  suiteUnitKeyForProfile,
  occupancyOption,
  withoutParentParcelUnlessOptedIn,
  cachedParentParcelUnchecked,
  businessIdentityBypassed,
  prepareBusinessIdentity,
  cachedAggregateResolvesToOwnUnit,
  cachedUnitFolioStale,
  subdivisionMedianEstimate,
  permitBuildingFactsEstimate,
  permitStreetMatchesTyped,
  inFlightLookups,
  lookupCoalesceKey,
  applyParcelTurfBound,
  typedNumberDisagreesWithRecord,
  countyRecordVouchesTypedNumber,
  applySatelliteAttachmentType,
  applyVisionPropertyTypeEvidence,
  buildFallbackPropertyDataQuality,
  computeFootprintTurf,
  buildFieldVerifyFlags,
  buildParcelOverlayParam,
  buildSatelliteVisionPrompt,
  buildVisionContext,
  classifyPoolCageSize,
  imageWidthFt,
  mergeAiAnalyses,
  mergePool,
  normalizeConfidencePercent,
  repairDecimalAiConfidence,
  resolveEnrichedWaterSignals,
  parcelTurfBoundSqft,
  geocodeAddress,
  parseGeocodeResult,
  poolRecordContext,
  poolSource,
  propertyTypeFromAttachment,
  recordPropertyTypeIsWeak,
  recordCommercialSignalTrusted,
  detectCategory,
  resolveCommercialSubtype,
  resolveCommercialDetectionSource,
  isCommercialProfile,
  turfRiskReasons,
  visionContextPromptBlock,
  // The satellite read's production contract, for the ops bake-off
  // (ops/agents/satellite-vision-model-bakeoff.js) so a model is scored
  // against the same validator the lookup applies.
  normalizeSatelliteAnalysis,
  normalizeRoofTileStyle,
  isValidSatelliteVisionAnalysis,
};
