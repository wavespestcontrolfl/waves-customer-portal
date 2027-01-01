/**
 * Property-lookup cache + tech-verified overrides.
 *
 * Every successful lookup persists to property_lookups keyed on a sha256 of
 * the normalized address. Repeat lookups inside the TTL return the stored
 * record (fast, free, and day-to-day consistent); tech field-verified values
 * live in verified_overrides on the same row and NEVER expire — they
 * re-apply to cache hits and to every fresh lookup of the same address.
 *
 * Fail-open everywhere: any DB error degrades to a live lookup.
 *
 * Tunables:
 *   PROPERTY_LOOKUP_CACHE_TTL_DAYS — cached-data lifetime (default 180)
 *   PROPERTY_LOOKUP_VACANT_TTL_DAYS — lifetime for unassessed-vacant-parcel
 *     records (vacant roll parcel, no building record; default 21 — often
 *     new construction, and the county posts the home after CO, so these
 *     must re-fetch soon; applied on read AND write)
 *   PROPERTY_LOOKUP_ROLL_MISS_TTL_DAYS — lifetime for records with no
 *     county/cadastral evidence (mistyped street, land-lease park cached
 *     before the multi-situs fix, new plat; default 21 — the county lookup
 *     keeps improving at exactly these addresses; applied on read AND write)
 *   PROPERTY_LOOKUP_CACHE_DISABLED=1 — kill switch (reads AND writes skip;
 *     verified overrides still apply — they are corrections, not cache)
 *
 * Stale failures (address-match PR 3): a roll-miss row also records the
 * county-roll matcher's version (property_record._rollMatcherVersion,
 * ai-property-lookup ROLL_MATCHER_VERSION). On read, a roll-miss row with no
 * marker or an older one is a miss at once, whatever its TTL: the matcher
 * that failed it has changed, so the live lookup gets another try. Keyed on
 * the record, not the cache key, so verified overrides on the same row are
 * untouched.
 *
 * All logs are prefixed `[lookup-cache]` so they're greppable in Railway.
 */

const crypto = require('crypto');
const { normalizeConstruction, normalizeFoundation } = require('../pricing-engine/structural-facts');
const db = require('../../models/db');
const logger = require('../logger');
const { normalizeLeadAddress } = require('../../utils/address-normalizer');
const { buildPropertyDataQuality, detectUnassessedVacantParcel, detectStaleImageryTurfConflict, detectVacantRollBareLandImagery, hasCountyEvidence, hasCountyPricingCore, hasUnconfirmedCountyEvidence, isPreMarkerParkRecord, ROLL_MATCHER_VERSION } = require('./ai-property-lookup');

const DEFAULT_TTL_DAYS = 180;
// Unassessed vacant parcel (vacant roll parcel, no building record — often
// new construction): the county posts the home after CO / the next roll
// update, and a 180-day TTL would pin the "? sf" record long past that.
// Short TTL so the lookup self-heals; a tech-verified save still
// invalidates the hit immediately. Enforced on WRITE (expires_at) and on
// READ (rows cached before this shipped carry the old 180-day expiry).
const VACANT_PARCEL_TTL_DAYS = 21;

// Roll-miss records (no county/cadastral evidence at all — a mistyped
// street, a land-lease park cached before the multi-situs situs-cell split,
// a brand-new plat) keep the same short window: the county lookup keeps
// getting better at exactly these addresses (the multi-situs fix being the
// motivating case), and the base 180-day TTL would pin the records a
// re-run could now correct. Enforced on WRITE (expires_at) and on READ
// (rows cached before this shipped carry the old expiry).
const ROLL_MISS_TTL_DAYS = 21;

// Fields a tech may verify from the field. Mirrors the estimator's editable
// dimensions; anything else in a /verify payload is dropped.
const VERIFIABLE_FIELDS = new Set([
  'squareFootage',
  'lotSize',
  'stories',
  'propertyType',
  'yearBuilt',
  'constructionMaterial',
  'roofType',
  'foundationType',
  'hasPool',
  // Total units on the parcel (codex P1 r4 on the unitCount plumbing): the
  // AI path now reports counts, so a wrong cached count must be correctable
  // — a false multi-unit result otherwise forces unit-address public quotes
  // into the site-confirmed path until the cache expires. A verified count
  // carries parcel-scoped provenance (PARCEL_SCOPED_UNIT_COUNT_SOURCES), so
  // it both votes and may suppress/exempt.
  'unitCount',
]);

// Evidence weight for tech-verified values — above live county (100): a
// person who stood on the property beats every remote source.
const VERIFIED_SOURCE_WEIGHT = 110;

// Overrides never expire and out-rank county data, so one bad save would
// poison every future estimate for the address — values are sanity-bounded
// before persisting and anything out of range is dropped.
function intInRange(value, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return undefined;
  const rounded = Math.round(n);
  return rounded >= min && rounded <= max ? rounded : undefined;
}

// Construction/roof/foundation overrides must land on the canonical enums
// the pricing modifiers compare against (CBS / TILE / RAISED / …) — a stored
// "tile" would clear the field-verify nudge while leaving the rodent/termite
// modifiers at baseline. Mirrors the route's normalizers, but unrecognized
// values are DROPPED rather than stored as UNKNOWN.
// Construction and foundation text go through the one shared normalizer pair (pricing-engine/structural-facts.js).
const normalizeVerifiedConstruction = normalizeConstruction;
const normalizeVerifiedFoundation = normalizeFoundation;

function normalizeVerifiedRoof(raw) {
  const s = String(raw || '').toUpperCase();
  if (/TILE|CLAY|BARREL/.test(s)) return 'TILE';
  if (/SHINGLE|ASPHALT|COMP/.test(s)) return 'SHINGLE';
  if (/METAL|STANDING SEAM|TIN/.test(s)) return 'METAL';
  if (/FLAT|BUILT-UP|TPO|MEMBRANE/.test(s)) return 'FLAT';
  return undefined;
}

function sanitizeVerifiedValue(field, value) {
  switch (field) {
    // squareFootage covers association aggregates / commercial buildings —
    // the enriched profile publishes summed living area up to 200k
    // (AGGREGATE_DIM_CAP_SQFT), and a 50k cap silently dropped a rep's
    // downward correction on any complex bigger than that, so the county
    // aggregate won every re-lookup (codex P2 #2721). The range is a typo
    // guard, NOT a pricing bound — a tech's verified 270k warehouse or
    // 40-acre parcel is a fact and must not be silently discarded; pricing
    // clamps apply downstream.
    case 'squareFootage': return intInRange(value, 100, 2000000);
    case 'lotSize': return intInRange(value, 100, 10000000);
    // Mid/high-rise condo associations exceed 4 stories, and a verified
    // story count is exactly how an unknown-stories aggregate resolves —
    // dropping a tech's "6" here would pin footprintUnknown forever.
    case 'stories': return intInRange(value, 1, 50);
    // Strict integer — a fractional or ranged entry is a typo, and this
    // count drives commercial classification (same bound as the parsers).
    case 'unitCount': {
      const n = Number(value);
      return Number.isInteger(n) && n >= 1 && n <= 2000 ? n : undefined;
    }
    case 'yearBuilt': return intInRange(value, 1880, new Date().getFullYear() + 2);
    case 'hasPool': {
      if (typeof value === 'boolean') return value;
      const text = String(value).trim().toUpperCase();
      if (['TRUE', 'YES', 'Y', '1'].includes(text)) return true;
      if (['FALSE', 'NO', 'N', '0'].includes(text)) return false;
      return undefined;
    }
    case 'constructionMaterial': return normalizeVerifiedConstruction(value);
    case 'roofType': return normalizeVerifiedRoof(value);
    case 'foundationType': return normalizeVerifiedFoundation(value);
    case 'propertyType': {
      const text = String(value ?? '').trim();
      return text && text.length <= 60 ? text : undefined;
    }
    default: return undefined;
  }
}

function cacheTtlDays() {
  const n = Number(process.env.PROPERTY_LOOKUP_CACHE_TTL_DAYS);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_TTL_DAYS;
}

function vacantParcelTtlDays() {
  const n = Number(process.env.PROPERTY_LOOKUP_VACANT_TTL_DAYS);
  const days = Number.isFinite(n) && n > 0 ? n : VACANT_PARCEL_TTL_DAYS;
  // Never longer than the base TTL — the vacant window is the short case.
  return Math.min(days, cacheTtlDays());
}

function rollMissTtlDays() {
  const n = Number(process.env.PROPERTY_LOOKUP_ROLL_MISS_TTL_DAYS);
  const days = Number.isFinite(n) && n > 0 ? n : ROLL_MISS_TTL_DAYS;
  return Math.min(days, cacheTtlDays());
}

function isCacheDisabled() {
  return process.env.PROPERTY_LOOKUP_CACHE_DISABLED === '1'
    || process.env.PROPERTY_LOOKUP_CACHE_DISABLED === 'true';
}

function addressKey(address) {
  const normalized = normalizeLeadAddress({ raw: address });
  const canonical = (normalized.fullAddress || normalized.raw || String(address || '')).toUpperCase();
  return {
    hash: crypto.createHash('sha256').update(canonical).digest('hex'),
    normalizedAddress: canonical,
  };
}

function overridesNewerThanData(row) {
  const overrides = row?.verified_overrides || {};
  const entries = Object.values(overrides);
  if (!entries.length) return false;
  // Rows written before data_saved_at existed (or stubs) cannot prove the
  // data is newer than the correction — fail toward the live lookup.
  const dataSavedAt = row?.data_saved_at ? new Date(row.data_saved_at).getTime() : 0;
  if (!dataSavedAt) return true;
  return entries.some((entry) => {
    const verifiedAt = entry?.verifiedAt ? new Date(entry.verifiedAt).getTime() : 0;
    return verifiedAt > dataSavedAt;
  });
}

// Does this address carry ANY verified override — a technician's correction
// to a pricing fact (square footage, hasPool)?
//
// A cache-only consumer that falls back to OLDER evidence on a miss needs
// this (codex #3367 PR r12 + the pre-push P0 on its first form): the
// service-report cross-sell prices from an accepted estimate's engineInputs
// when the lookup misses, and a correction supersedes that estimate too, so
// pricing from it publishes an exact price on a fact staff already fixed.
//
// Deliberately NOT "does the correction postdate the cached data" — that was
// the first attempt and it fails open three ways: the corrected row can
// expire, the cache kill switch makes every read a miss, and neither says
// anything about whether the SEED predates the correction. Presence alone is
// the honest question, and it self-heals: a live lookup folds the correction
// in and re-saves, hits resume, and there is no miss left to demote.
//
// Not gated on isCacheDisabled: overrides are staff corrections stored
// alongside the cache, not cache data, and the kill switch must not make
// them invisible. THROWS on a read failure — a consumer that publishes a
// price must fail closed, and "the probe broke" must never read as "no
// corrections exist".
async function hasVerifiedOverrides(address) {
  const { hash } = addressKey(address);
  const row = await db('property_lookups').where({ address_hash: hash }).first('verified_overrides');
  return Object.keys(row?.verified_overrides || {}).length > 0;
}

// `strict` reads (getCachedLookup, getVerifiedOverrides): a failed read THROWS
// instead of answering null. For a caller that prices with nobody watching
// (the plan start offer): to it, "the read failed" must never look like "no
// row" or "no corrections". The error carries a code only, by the same rule
// as the warnings below: a PG error can quote the failing row, and a cache
// row holds a customer street address.
function strictReadFailure(what, err) {
  return Object.assign(new Error(`property lookup ${what} read failed`), {
    code: 'LOOKUP_CACHE_READ_FAILED',
    causeCode: err?.code || null,
  });
}

// Cached lookup data — null when the cache is disabled, the row is missing,
// the data slot is empty (override-only stub row), or the row expired.
// A failed read is also null, unless the caller asked for `strict`.
async function getCachedLookup(address, { strict = false } = {}) {
  if (isCacheDisabled()) return null;
  try {
    const { hash } = addressKey(address);
    const row = await db('property_lookups').where({ address_hash: hash }).first();
    if (!row || !row.property_record) return null;
    const reason = cachedRowMissReason(row);
    if (reason) {
      if (reason !== 'expired' && reason !== 'no_coordinates') logger.info(`[lookup-cache] ${reason} — treating as miss`);
      return null;
    }
    return row;
  } catch (err) {
    // err.code only across this module (codex #3382 r1 P1): PG errors can
    // quote the failing row, and cache rows carry normalized_address — a
    // customer street address in the logs (AGENTS.md PII-in-logs rule).
    logger.warn('[lookup-cache] read failed', { code: err?.code || 'none' });
    if (strict) throw strictReadFailure('cache', err);
    return null;
  }
}

// Why a stored row is NOT served, or null for a hit. One ordered list of
// the cache-validity rules, each a sentence:
//  - expired: the stored expires_at passed.
//  - unconfirmed county evidence: an older AI record inherited county
//    authority from a claimed URL; re-run through the corrected rules.
//  - no coordinates: a partial row (saveLookup refuses to write them) has
//    no satellite to regenerate.
//  - override newer than data: a field verified AFTER the data was cached;
//    the stored aiAnalysis (turf, pool cage, pest pressure) came from the
//    pre-correction facts, and the live re-run folds the correction in.
//  - short-TTL states past their window: unassessed vacant parcel, stale
//    imagery conflict, vacant-roll bare-land imagery, missing pricing
//    dimensions — "the roll / the tiles will catch up" windows, read-side
//    so rows written with the 180-day expiry still age out at 21 days.
//  - pre-marker park row: cached before the park guards, may carry
//    park-wide dimensions under a county-looking source; outright.
//  - roll-miss row (no county evidence): a stale failure when the county
//    matcher that failed it is older than this process's
//    (ROLL_MATCHER_VERSION; a newer marker from an overlapping deploy is
//    accepted, no marker is older than every version), else the 21-day
//    roll-miss TTL.
// Rows without a data timestamp cannot prove freshness: miss.
function cachedRowMissReason(row) {
  const record = row.property_record;
  if (hasUnconfirmedCountyEvidence(record)) return 'old AI record labeled as county evidence';
  if (!row.expires_at || new Date(row.expires_at).getTime() <= Date.now()) return 'expired';
  if (row.lat == null || row.lng == null) return 'no_coordinates';
  if (overridesNewerThanData(row)) return 'cached data predates a verified override';
  const ageMs = row.data_saved_at ? Date.now() - new Date(row.data_saved_at).getTime() : Infinity;
  const shortTtl = shortTtlState(record, row.ai_analysis);
  if (shortTtl && ageMs > vacantParcelTtlDays() * DAY_MS) return `${shortTtl} row past the short TTL`;
  if (isPreMarkerParkRecord(record)) return 'pre-marker park-parcel row';
  if (!hasCountyEvidence(record)) {
    if (String(record._rollMatcherVersion || '') < ROLL_MATCHER_VERSION) return 'roll-miss row from an older county matcher';
    if (ageMs > rollMissTtlDays() * DAY_MS) return 'roll-miss row past the short TTL';
  }
  return null;
}

// The short-TTL state a record is in, or null. Shared by the read rule
// above and the write-side TTL choice, so the two never disagree.
function shortTtlState(record, aiAnalysis) {
  if (detectUnassessedVacantParcel(record)) return 'vacant-parcel';
  if (detectStaleImageryTurfConflict(record, aiAnalysis)) return 'stale-imagery-conflict';
  if (detectVacantRollBareLandImagery(record, aiAnalysis)) return 'vacant-roll-bare-land-imagery';
  if (!hasCountyPricingCore(record)) return 'missing-pricing-dimensions';
  return null;
}

const DAY_MS = 24 * 60 * 60 * 1000;

// Verified overrides are corrections, not cache: read them even when the
// cache is disabled or the row's data slot has expired. A failed read answers
// null (no corrections applied), unless the caller asked for `strict`: a
// cached home served without its corrections prices on sizes staff fixed.
async function getVerifiedOverrides(address, { strict = false } = {}) {
  try {
    const { hash } = addressKey(address);
    const row = await db('property_lookups')
      .where({ address_hash: hash })
      .first('verified_overrides');
    return verifiedOverridesOfRow(row);
  } catch (err) {
    logger.warn('[lookup-cache] override read failed', { code: err?.code || 'none' });
    if (strict) throw strictReadFailure('verified override', err);
    return null;
  }
}

// The corrections stored on one row, in the shape getVerifiedOverrides
// answers: the object, or null when the row has none (or there is no row).
function verifiedOverridesOfRow(row) {
  const overrides = row?.verified_overrides || {};
  return Object.keys(overrides).length ? overrides : null;
}

const MULTI_UNIT_TYPE_RE = /condo|hoa|multi|apartment|townhome_assoc/i;

function isMultiUnitOrCommercialLookup(snap, record) {
  const unitCount = Number(record?.unitCount || snap?.unitCount || 0);
  if (unitCount > 1) return true;
  if (snap?.isMultiUnit === true || snap?.aggregateParcel === true) return true;
  const propType = String(snap?.propertyType || record?.propertyType || '').trim();
  return Boolean(propType && MULTI_UNIT_TYPE_RE.test(propType));
}

function positiveDim(...vals) {
  for (const val of vals) {
    const n = Number(val);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return null;
}

function isCountySnapshotSafe(snap, record) {
  if (!snap || typeof snap !== 'object' || !record || typeof record !== 'object') return false;
  if (snap.unassessedVacantParcel || hasUnconfirmedCountyEvidence(record)) return false;
  if (isPreMarkerParkRecord(record) || !hasCountyEvidence(record)) return false;
  return !isMultiUnitOrCommercialLookup(snap, record);
}

function extractStoredDimensions(row) {
  if (!row) return null;
  const overrides = row.verified_overrides || {};
  const allowSnapshot = !isCacheDisabled() && isCountySnapshotSafe(row.enriched_snapshot, row.property_record);
  const safe = allowSnapshot ? row.enriched_snapshot : {};
  const homeSqFt = positiveDim(overrides.squareFootage?.value, safe.homeSqFt, safe.livingAreaSqFt);
  const lotSqFt = positiveDim(overrides.lotSize?.value, safe.lotSqFt, safe.lotSizeSqFt);
  const footprintSqFt = positiveDim(safe.footprintSqFt, safe.footprint);
  return (homeSqFt || lotSqFt || footprintSqFt) ? { homeSqFt, lotSqFt, footprintSqFt } : null;
}

// Read-only $0 fallback for closeout dosage sizing when the 180-day Estimator
// vision TTL expired (or a newer tech override invalidated vision cache).
async function getStoredPropertyDimensions(address) {
  if (!address) return null;
  try {
    const { hash } = addressKey(address);
    const row = await db('property_lookups')
      .where({ address_hash: hash })
      .first('enriched_snapshot', 'property_record', 'verified_overrides');
    return extractStoredDimensions(row);
  } catch (err) {
    logger.warn('[lookup-cache] stored dimensions read failed', { code: err?.code || 'none' });
    return null;
  }
}

// The parts of a stored lookup that say how big a home's ground floor is, without the parcel outlines and photo readings beside them.
const GROUND_SIZE_COLUMNS = `address_hash, verified_overrides,
  jsonb_build_object('footprintSqFt', enriched_snapshot->'footprintSqFt', 'footprint', enriched_snapshot->'footprint',
    'homeSqFt', enriched_snapshot->'homeSqFt', 'livingAreaSqFt', enriched_snapshot->'livingAreaSqFt', 'storiesSource', enriched_snapshot->'storiesSource',
    'propertyType', enriched_snapshot->'propertyType', 'unitCount', enriched_snapshot->'unitCount', 'isMultiUnit', enriched_snapshot->'isMultiUnit',
    'aggregateParcel', enriched_snapshot->'aggregateParcel', 'unassessedVacantParcel', enriched_snapshot->'unassessedVacantParcel') AS enriched_snapshot,
  jsonb_build_object('_source', property_record->'_source', '_raw', property_record->'_raw', '_fieldEvidence', property_record->'_fieldEvidence',
    'unitCount', property_record->'unitCount', 'propertyType', property_record->'propertyType', '_countyWalls', property_record->'_countyWalls',
    '_parcel', (property_record->'_parcel')::jsonb - 'polygon') AS property_record`;

/** Ground floors and county wall lengths of many homes at once: Map of address hash to { groundSqFt, perimeterFt }. Starts no lookup. */
async function getStoredGroundSizes(conn, addressHashes) {
  const rows = await conn('property_lookups').whereIn('address_hash', addressHashes).select(conn.raw(GROUND_SIZE_COLUMNS));
  return new Map((rows || []).map((row) => {
    const { _countyWalls: walls, _parcel: parcel } = row.property_record || {};
    const found = extractStoredDimensions(row);
    const safe = !isCacheDisabled() && isCountySnapshotSafe(row.enriched_snapshot, row.property_record);
    // A footprint over a guessed single floor is the whole living area again.
    const { homeSqFt, livingAreaSqFt, storiesSource } = row.enriched_snapshot || {};
    const guessed = storiesSource === 'default' && [homeSqFt, livingAreaSqFt].some((living) => Number(living) === found?.footprintSqFt);
    return [row.address_hash, {
      groundSqFt: guessed ? null : found?.footprintSqFt ?? null,
      perimeterFt: safe && walls?.ok && walls.parcelId === String(parcel?.paoParcelId) ? positiveDim(walls.wallsFt) : null,
    }];
  }));
}

// Backfill patch for rows cached BEFORE the FEMA NFHL provider shipped:
// their stored property_record has no _floodZone key and the default TTL
// keeps them for 180 days. Attaches the evidence to the stored JSON via an
// ATOMIC jsonb merge guarded on key absence — a read-modify-write could
// clobber a concurrent saveLookup's fresh record; `||` only adds the key to
// whatever is current, and the guard makes replays no-ops. Deliberately
// does NOT touch data_saved_at/expires_at: this is additive evidence, not
// fresh data, so override-invalidation and expiry stay anchored to the
// original lookup. The `?` operator is written `\\?` here: knex reads a bare
// `?` as a binding slot, and `\?` in a JS string IS a bare `?`. The real
// database is asked in property-lookup-evidence-saves.db.test.js.
// Whitelisted evidence keys -> precomposed key-absence guards. Literal key
// strings keep the raw fragment exactly the prod-verified shape; the
// whitelist means no caller-supplied text ever reaches SQL.
const EVIDENCE_BACKFILL_KEYS = {
  _floodZone: "NOT (property_record \\? '_floodZone')",
  _waterGis: "NOT (property_record \\? '_waterGis')",
  _poolPermits: "NOT (property_record \\? '_poolPermits')",
  _addressAudit: "NOT (property_record \\? '_addressAudit')",
  // A suite stamp REPLACES an absent or aged-out one — freshness is
  // enforced by the reader (commercialSuiteSizeStampIsFresh), and the
  // newest sourced resolution is always the one to keep.
  _commercialSuiteSize: 'TRUE',
  // Shadow-only Manatee 2025 RGB+NIR pixel-turf measurement (PR 1, never changes price).
  // Allows a later successful retry to replace a transient fallback while preserving an existing 'ok'.
  _pixelTurfShadow: "(NOT (property_record \\? '_pixelTurfShadow') OR COALESCE(property_record->'_pixelTurfShadow'->>'status', '') <> 'ok')",
  // Concise attempt diagnostics (status, reason, elapsedMs, flightYear) for Manatee pixel-turf misses/retries.
  _pixelTurfDiag: 'TRUE',
  // On-demand live Accela building permit facts: only fills missing/null/zero-sqft stamps so
  // an existing resolved permit is never overwritten by a later null.
  _permitBuildingFacts: "(NOT (property_record \\? '_permitBuildingFacts') OR property_record->'_permitBuildingFacts' = 'null'::jsonb OR COALESCE((property_record->'_permitBuildingFacts'->>'conditionedSqft')::int, 0) <= 0)",
  _permitLiveStatus: 'TRUE',
  // The lawn read off the county's newer photo (county-photo-lawn.js). A read of a newer photo set replaces an older one.
  _countyPhotoLawn: 'TRUE',
  // The lot's size from the county photo and the height survey (lawn-height.js), for comparison with today's.
  _lawnHeight: 'TRUE',
  // County wall lengths (termite-bait-walls.js). A drawing of this row's parcel is never replaced, only completed with
  // its photo (`replaces`), so one that finishes late cannot overwrite a newer one.
  _countyWalls: "(property_record->'_countyWalls' IS NULL OR property_record->'_countyWalls'->>'parcelId' IS DISTINCT FROM property_record->'_parcel'->>'paoParcelId')",
};

// The profile as it may be stored. Google's Places policies allow storing a
// place ID and nothing else, and Places only suggests (owner 2026-10-03), so
// what a Places listing put on the profile for one screen is dropped: the
// listed business, the suggested scope, the flags resting on the listing
// and, while staff have not answered, the open question itself. What staff
// answered (the decision and the answer) is theirs and stays.
function enrichedSnapshotForStorage(enriched) {
  if (!enriched || typeof enriched !== 'object') return enriched;
  if (!('businessIdentity' in enriched) && !('serviceScopeDecision' in enriched)) return enriched;
  const {
    businessIdentity: _identity, serviceScopeSuggestion: _suggestion, ...rest
  } = enriched;
  if (!rest.occupancyAnswer) {
    delete rest.serviceScopeDecision;
    delete rest.serviceScopeQuestion;
    delete rest.occupancyAnswer;
  }
  if (Array.isArray(rest.fieldVerifyFlags)) {
    rest.fieldVerifyFlags = rest.fieldVerifyFlags.filter((f) => f?.source !== 'google_places');
  }
  return rest;
}

function applyRowVersionGuard(query, { attemptId, dataSavedAt } = {}) {
  if (attemptId) {
    query.where({ payload_attempt_id: attemptId });
    return true;
  }
  if (dataSavedAt) {
    query.whereNull('payload_attempt_id').where({ data_saved_at: dataSavedAt });
    return true;
  }
  return false;
}

async function attachEvidenceToCachedLookup(
  address,
  key,
  value,
  { attemptId, dataSavedAt, requireRowVersionGuard = false, replaces = null, parcelId = null } = {},
) {
  if (isCacheDisabled() || !value) return;
  const guard = EVIDENCE_BACKFILL_KEYS[key];
  if (!guard) return;
  try {
    const { hash } = addressKey(address);
    const query = db('property_lookups')
      .where({ address_hash: hash })
      .whereNotNull('property_record');
    if (replaces) query.whereRaw('property_record->? = ?::jsonb', [key, JSON.stringify(replaces)]);
    else query.whereRaw(guard);
    if (parcelId) query.whereRaw("property_record->'_parcel'->>'paoParcelId' = ?", [parcelId]);
    const guarded = applyRowVersionGuard(query, { attemptId, dataSavedAt });
    if (requireRowVersionGuard && !guarded) return;
    await query.update({
      property_record: db.raw('property_record || ?::jsonb', [
        JSON.stringify({ [key]: value }),
      ]),
      updated_at: db.fn.now(),
    });
  } catch (err) {
    logger.warn('[lookup-cache] evidence backfill failed', { key, code: err?.code || 'none' });
  }
}

async function attachFloodZoneToCachedLookup(address, floodZone) {
  return attachEvidenceToCachedLookup(address, '_floodZone', floodZone);
}

async function attachWaterGisToCachedLookup(address, waterGis) {
  return attachEvidenceToCachedLookup(address, '_waterGis', waterGis);
}

// Written only to the lookup and parcel it was measured for, and only over the drawing it completes (`replaces`).
async function attachCountyWallsToCachedLookup(address, walls, { replaces = null, attemptId, dataSavedAt } = {}) {
  return attachEvidenceToCachedLookup(address, '_countyWalls', walls, {
    replaces, parcelId: walls.parcelId, attemptId, dataSavedAt, requireRowVersionGuard: true,
  });
}

async function attachPoolPermitsToCachedLookup(address, poolPermits) {
  return attachEvidenceToCachedLookup(address, '_poolPermits', poolPermits);
}

async function attachAddressAuditToCachedLookup(address, addressAudit) {
  return attachEvidenceToCachedLookup(address, '_addressAudit', addressAudit);
}

async function attachCommercialSuiteSizeToCachedLookup(address, stamp) {
  return attachEvidenceToCachedLookup(address, '_commercialSuiteSize', stamp);
}

async function attachCountyPhotoLawnToCachedLookup(address, reading, { attemptId, dataSavedAt }) {
  return attachEvidenceToCachedLookup(address, '_countyPhotoLawn', reading, { attemptId, dataSavedAt, requireRowVersionGuard: true });
}

async function attachPixelTurfShadowToCachedLookup(address, shadow, attemptId) {
  return attachEvidenceToCachedLookup(address, '_pixelTurfShadow', shadow, { attemptId });
}

async function attachPixelTurfDiagToCachedLookup(address, diag, attemptId, { dataSavedAt } = {}) {
  return attachEvidenceToCachedLookup(address, '_pixelTurfDiag', diag, {
    attemptId,
    dataSavedAt,
    requireRowVersionGuard: true,
  });
}

async function attachPixelTurfToCachedLookup(
  address,
  pixelTurf,
  { attemptId, dataSavedAt, diag, enrichedPatch } = {},
) {
  if (isCacheDisabled() || !pixelTurf) return false;
  try {
    const { hash } = addressKey(address);
    const recordPatch = diag
      ? { _pixelTurf: pixelTurf, _pixelTurfDiag: diag }
      : { _pixelTurf: pixelTurf };
    const nextVersion = String(pixelTurf.version || '');
    const query = db('property_lookups')
      .where({ address_hash: hash })
      .whereNotNull('property_record')
      .whereRaw(
        "(NOT (property_record \\? '_pixelTurf') OR (COALESCE(property_record->'_pixelTurf'->>'version', '') <> '' AND property_record->'_pixelTurf'->>'version' <> ?))",
        [nextVersion],
      );
    if (!applyRowVersionGuard(query, { attemptId, dataSavedAt })) return false;
    const updatePayload = {
      property_record: db.raw('property_record || ?::jsonb', [JSON.stringify(recordPatch)]),
      updated_at: db.fn.now(),
    };
    if (enrichedPatch && typeof enrichedPatch === 'object') {
      updatePayload.enriched_snapshot = db.raw(
        "CASE WHEN enriched_snapshot IS NOT NULL AND NOT (COALESCE(verified_overrides, '{}'::jsonb) \\? 'measuredTurfSf') THEN enriched_snapshot || ?::jsonb ELSE enriched_snapshot END",
        [JSON.stringify(enrichedPatch)],
      );
    }
    const updated = await query.update(updatePayload);
    return Number(updated) > 0;
  } catch (err) {
    logger.warn('[lookup-cache] pixel turf backfill failed', { code: err?.code || 'none' });
    return false;
  }
}

// The county photo reading on this parcel's saved lookup, expired or not. Throws when it cannot be read, so the caller
// does not pay for a reading it may already have.
async function getStoredCountyPhotoLawn(address, parcel) {
  if (isCacheDisabled()) return undefined;
  const row = await db('property_lookups').where({ address_hash: addressKey(address).hash }).first('property_record');
  const saved = row?.property_record;
  return saved?._parcel?.parcelId === parcel?.parcelId ? saved?._countyPhotoLawn : undefined;
}

// The newest lawn-height reading of this lot, on whichever address it was looked up (lawn-height.js).
async function getStoredLawnHeight(parcel, version) {
  if (isCacheDisabled()) return undefined;
  const row = await db('property_lookups')
    .where({ parcel_id: parcel.parcelId })
    .whereRaw("property_record->'_parcel'->>'county' = ?", [parcel.county])
    .whereRaw("property_record->'_lawnHeight'->>'version' = ? AND property_record->'_lawnHeight'->>'status' = 'ok'", [version])
    .orderBy('data_saved_at', 'desc')
    .first('property_record');
  return row?.property_record._lawnHeight;
}

async function getStoredLivePermitEvidence(address) {
  if (isCacheDisabled()) return { facts: null, poolPermits: null };
  try {
    const { hash } = addressKey(address);
    const row = await db('property_lookups')
      .where({ address_hash: hash })
      .whereNotNull('property_record')
      .first('property_record');
    const rec = row?.property_record || {};
    const facts = rec._permitBuildingFacts;
    const pool = rec._poolPermits;
    const poolPermit = pool?.poolPermit?.source === 'accela_live' ? pool.poolPermit : null;
    const enclosurePermit = pool?.enclosurePermit?.source === 'accela_live' ? pool.enclosurePermit : null;
    return {
      facts: facts && Number(facts.conditionedSqft) > 0 ? facts : null,
      poolPermits: poolPermit || enclosurePermit ? { poolPermit, enclosurePermit } : null,
    };
  } catch {
    return { facts: null, poolPermits: null };
  }
}

async function attachPermitBuildingFactsToCachedLookup(address, facts) {
  return attachEvidenceToCachedLookup(address, '_permitBuildingFacts', facts);
}

async function attachPermitLiveStatusToCachedLookup(address, status) {
  return attachEvidenceToCachedLookup(address, '_permitLiveStatus', status);
}

// Atomic non-clobbering merge for _poolPermits: fills null/absent poolPermit
// or enclosurePermit fields from a live permit discovery while preserving any
// already-found permit on the cached row.
async function mergePoolPermitsToCachedLookup(address, incoming) {
  if (isCacheDisabled() || !incoming || (!incoming.poolPermit && !incoming.enclosurePermit)) return;
  try {
    const { hash } = addressKey(address);
    const patch = {};
    if (incoming.poolPermit) patch.poolPermit = incoming.poolPermit;
    if (incoming.enclosurePermit) patch.enclosurePermit = incoming.enclosurePermit;
    await db('property_lookups')
      .where({ address_hash: hash })
      .whereNotNull('property_record')
      .update({
        property_record: db.raw(
          "jsonb_set(property_record, '{_poolPermits}', jsonb_strip_nulls(?::jsonb) || jsonb_strip_nulls(COALESCE(property_record->'_poolPermits', '{}'::jsonb)), true)",
          [JSON.stringify(patch)],
        ),
        updated_at: db.fn.now(),
      });
  } catch (err) {
    logger.warn('[lookup-cache] pool permit merge failed', { code: err?.code || 'none' });
  }
}

// ── Attempt lifecycle (owner ruling 2026-08-11) ─────────────────
// "No property_lookups row at all" was an observability hole: a lookup
// that failed before saveLookup (incomplete address, geocode failure, no
// providers) left NOTHING behind, so the unresolved population could not
// even be counted, let alone segmented by failure reason. Every attempt
// now stamps the row — status 'pending' at start, a failure-reason status
// at the end. The stamps live BESIDE the cached data (attempt columns
// only) and never touch property_record/expires_at, so cache semantics are
// unchanged: a stub row with no property_record is still a cache miss.
// Both writers are fail-open — a stamp failure must never sink a lookup —
// and tolerate the columns not existing yet (pre-migration deploys).
// Only statuses a live code path can emit today — the condo unit-matching
// classifier (PR3 of this lane) adds its own outcomes when it ships;
// advertising empty segments ahead of that would misread as coverage.
const LOOKUP_ATTEMPT_STATUSES = new Set([
  'pending', 'resolved', 'no_parcel', 'no_record', 'geocode_failed',
  'incomplete_address', 'vacant_or_unassessed', 'provider_timeout',
  // A cache HIT is an attempt too — the contract is "every attempt stamps
  // the row", and counting only live lookups undercounts served traffic
  // (codex r36 P1).
  'cache_hit',
  // Terminal stamp for a lookup that THREW after the pending stamp — a
  // pending row must mean "running", never "died mid-pipeline".
  'error',
  // Terminal stamp for a lookup whose PROCESS died after the pending
  // stamp — the throw-wrapper can't fire across a process boundary, so a
  // deploy landing mid-lookup left the row pending forever (observed
  // 2026-08-28/29, both inside the overnight deploy window). Written only
  // by sweepStalePendingAttempts below.
  'interrupted',
]);

// attemptId identifies the attempt (one id per lookup, shared with the
// payload saveLookup stores). It is stamped on EVERY attempt write — pending,
// the finalize, a cache hit, an error — and an absent id writes NULL, never
// leaves the previous attempt's id behind: a stamp that cannot name its
// attempt must read as "no payload of this attempt" to the replay harness.
// The sweep below moves status only and keeps the dead attempt's id.
function attemptIdOrNull(attemptId) {
  return attemptId || null;
}

async function markLookupAttempt(address, status, reason = null, attemptId) {
  if (isCacheDisabled()) return;
  if (!LOOKUP_ATTEMPT_STATUSES.has(status)) return;
  try {
    const { hash, normalizedAddress } = addressKey(address);
    // Attempt timing lives in last_attempt_at ONLY — updated_at is the
    // DATA freshness the route reports as meta.cachedAt, and stamping it
    // on every cache hit made months-old property data read as newly
    // cached (codex r58 P2). saveLookup keeps writing updated_at on real
    // data mutations.
    const stamp = {
      last_attempt_at: db.fn.now(),
      last_attempt_status: status,
      last_attempt_reason: reason ? String(reason).slice(0, 250) : null,
      last_attempt_id: attemptIdOrNull(attemptId),
    };
    await db('property_lookups')
      .insert({
        address_hash: hash,
        normalized_address: normalizedAddress,
        attempt_count: 1,
        ...stamp,
      })
      .onConflict('address_hash')
      .merge({
        ...stamp,
        // Only the attempt START increments the counter; the finalize stamp
        // for the same attempt re-uses it. A cache hit is a complete
        // attempt in one write, so it increments too.
        ...(status === 'pending' || status === 'cache_hit'
          ? { attempt_count: db.raw('COALESCE(property_lookups.attempt_count, 0) + 1') }
          : {}),
      });
  } catch (err) {
    logger.warn('[lookup-cache] attempt stamp failed', { status, error: err.message });
  }
}

// Shared cooldown for caller-forced live refreshes (a paid upstream call).
// One conditional upsert on the address row claims the refresh only when no
// forced refresh was claimed inside the window, so the limit holds across
// replicas and deploys. The claim has its own column: attempt stamps move on
// every lookup outcome (cache hits included) and never hold or release it.
// Fails closed (including before its migration): when the claim cannot be
// written, callers serve the cache instead of going upstream.
async function claimLiveRefresh(address, cooldownSeconds) {
  try {
    const { hash, normalizedAddress } = addressKey(address);
    const { rows } = await db.raw(`
      INSERT INTO property_lookups (address_hash, normalized_address, live_refresh_claimed_at)
      VALUES (?, ?, now())
      ON CONFLICT (address_hash) DO UPDATE SET live_refresh_claimed_at = now()
      WHERE property_lookups.live_refresh_claimed_at IS NULL
         OR property_lookups.live_refresh_claimed_at < now() - make_interval(secs => ?)
      RETURNING address_hash`, [hash, normalizedAddress, cooldownSeconds]);
    return rows.length > 0;
  } catch (err) {
    // Driver text can echo bound values (the normalized address): code only.
    logger.warn('[lookup-cache] live refresh claim failed', { code: err?.code || err?.name || 'error' });
    return false;
  }
}

// A 'pending' stamp with no terminal follow-up means the PROCESS exited
// mid-lookup — the performPropertyLookup throw-wrapper stamps 'error' on any
// throw, but nothing can stamp across a process boundary, so a deploy landing
// mid-lookup leaves the row pending forever and it only self-heals if the same
// address is ever looked up again. The pipeline's internal provider/image
// timeouts keep a live lookup far under STALE_PENDING_MINUTES, so anything
// older is dead, not running. Called from the scheduler's 15-min sweep; throws
// to the caller (the cron logs) rather than swallowing like the stamp above,
// because a silently failing sweep would recreate the exact blind spot it
// closes.
const STALE_PENDING_MINUTES = 15;

async function sweepStalePendingAttempts() {
  return db('property_lookups')
    .where('last_attempt_status', 'pending')
    .where('last_attempt_at', '<', db.raw(`now() - interval '${STALE_PENDING_MINUTES} minutes'`))
    .update({
      last_attempt_status: 'interrupted',
      // last_attempt_at is left as-is on purpose: it records when the dead
      // attempt started, which is the fact worth keeping.
      last_attempt_reason: `pending >${STALE_PENDING_MINUTES}m — process exited mid-lookup (deploy/restart)`,
    });
}

// attemptId: the attempt that produced `result`. Stored as payload_attempt_id
// beside the payload, so a row whose last_attempt_id differs (a later failed
// refresh kept this payload) is provably stale. A save with no id clears it:
// the payload is replaced, so the old id must not vouch for it. Evidence
// backfills and override saves do not replace the payload and never touch it.
async function saveLookup(address, result, attemptId) {
  if (isCacheDisabled()) return;
  // Never cache a failed lookup — a transient outage must not become a
  // 180-day "no data" answer.
  if (!result?.propertyRecord) return;
  // A context-only record (parent parcel, no facts: every fact provider
  // failed or found nothing) is the same failed lookup with a note attached.
  if (result.propertyRecord._contextOnly === true) return;
  // Same rule for partial lookups: no geocode means no satellite imagery and
  // no vision pass — a cached no-geometry row would skip both for the whole
  // TTL (neither the estimator UI nor the public route sends refresh).
  if (!Number.isFinite(result.satellite?.lat) || !Number.isFinite(result.satellite?.lng)) return;
  // And for vision: a lookup where all three vision models failed has no
  // turf/pool/pest-pressure analysis — caching it would serve defaulted
  // pricing inputs for the whole TTL. Let the next lookup retry instead.
  if (!result.aiAnalysis) return;
  try {
    const { hash, normalizedAddress } = addressKey(address);
    const record = result.propertyRecord;
    // Anchor the data timestamp to the lookup START (meta.timestamp = t0,
    // captured before the route's overrides snapshot): an override verified
    // mid-lookup wasn't applied to this result, and anchoring here makes it
    // compare as newer than the data so the next hit invalidates.
    const dataAsOf = result.meta?.timestamp ? new Date(result.meta.timestamp) : new Date();
    // The TTL decision is the read rule's twin (shortTtlState): a short-TTL
    // state or a roll miss gets the short window, everything else the base.
    const shortTtl = shortTtlState(record, result.aiAnalysis);
    const rollMiss = !hasCountyEvidence(record);
    const ttlDays = shortTtl ? vacantParcelTtlDays() : rollMiss ? rollMissTtlDays() : cacheTtlDays();
    // A roll-miss row remembers which matcher failed it (read rule above).
    const stored = rollMiss ? { ...record, _rollMatcherVersion: ROLL_MATCHER_VERSION } : record;
    const expiresAt = new Date(Date.now() + ttlDays * 24 * 60 * 60 * 1000);
    const payload = {
      address_hash: hash,
      normalized_address: normalizedAddress,
      parcel_id: record._parcel?.parcelId || null,
      county: record.county || record._parcel?.county || null,
      lat: Number.isFinite(result.satellite?.lat) ? result.satellite.lat : null,
      lng: Number.isFinite(result.satellite?.lng) ? result.satellite.lng : null,
      property_record: JSON.stringify(stored),
      ai_analysis: JSON.stringify(result.aiAnalysis),
      parcel: record._parcel ? JSON.stringify(record._parcel) : null,
      providers: JSON.stringify(record._aiProviders || []),
      enriched_snapshot: result.enriched ? JSON.stringify(enrichedSnapshotForStorage(result.enriched)) : null,
      lookup_ms: Number.isFinite(result.meta?.lookupMs) ? result.meta.lookupMs : null,
      // Freshness anchor for the override-vs-data comparison in
      // getCachedLookup (updated_at also moves on override saves).
      data_saved_at: dataAsOf,
      payload_attempt_id: attemptIdOrNull(attemptId),
      expires_at: expiresAt,
      updated_at: db.fn.now(),
    };
    // Upsert preserves verified_overrides — they are deliberately absent
    // from the merge payload.
    await db('property_lookups').insert(payload).onConflict('address_hash').merge(payload);
    // Shadow-only Manatee pixel-turf measurement runs ONLY after a fresh upsert succeeds
    // with the exact payload_attempt_id written above (0 ms added lookup latency; dark by default).
    require('./manatee-pixel-turf').maybeScheduleManateePixelTurfShadow(
      address,
      result,
      attachPixelTurfShadowToCachedLookup,
      payload.payload_attempt_id,
    );
    require('./lawn-height').recordLawnHeight({
      result,
      attach: (reading) => attachEvidenceToCachedLookup(address, '_lawnHeight', reading, {
        attemptId: payload.payload_attempt_id, dataSavedAt: dataAsOf, requireRowVersionGuard: true,
      }),
    });
    logger.info('[lookup-cache] saved lookup', {
      county: payload.county, hasParcel: Boolean(record._parcel), ttlDays, shortTtl: shortTtl || undefined,
    });
    return true;
  } catch (err) {
    logger.warn('[lookup-cache] write failed', { code: err?.code || 'none' });
  }
}

// Merge one or more verified field values into the row (creating an
// override-only stub row when the address was never cached). The merge is a
// single atomic JSONB `||` upsert — concurrent /verify requests for the same
// address each fold in their own fields without clobbering the other's.
// Returns the stored overrides map.
async function saveVerifiedOverride(address, fields, verifiedBy) {
  const now = new Date().toISOString();
  const additions = {};
  for (const [field, value] of Object.entries(fields || {})) {
    if (!VERIFIABLE_FIELDS.has(field)) continue;
    const sanitized = sanitizeVerifiedValue(field, value);
    if (sanitized === undefined) continue;
    additions[field] = { value: sanitized, verifiedBy: verifiedBy || null, verifiedAt: now };
  }
  if (!Object.keys(additions).length) return null;

  const { hash, normalizedAddress } = addressKey(address);
  await db('property_lookups')
    .insert({
      address_hash: hash,
      normalized_address: normalizedAddress,
      verified_overrides: JSON.stringify(additions),
      verified_by: verifiedBy || null,
      verified_at: db.fn.now(),
      // No cached data and nothing to expire — an override-only stub carries
      // the corrections until the next live lookup fills the row.
      expires_at: null,
    })
    .onConflict('address_hash')
    .merge({
      verified_overrides: db.raw('property_lookups.verified_overrides || excluded.verified_overrides'),
      verified_by: verifiedBy || null,
      verified_at: db.fn.now(),
      updated_at: db.fn.now(),
    });

  const row = await db('property_lookups')
    .where({ address_hash: hash })
    .first('verified_overrides');
  logger.info('[lookup-cache] verified override saved', {
    fields: Object.keys(additions),
  });
  return row?.verified_overrides || additions;
}

// Surgically apply overrides to a merged property record: overwrite the
// field value and its _fieldEvidence entry so the UI shows "tech verified"
// winning and the field-verify nudge clears. Leaves all other evidence
// untouched (re-merging a merged record would flatten per-field provenance).
// The evidence carries a generic 'tech' provider — verifier identity stays in
// the DB row only, because enriched.fieldEvidence flows verbatim through the
// UNAUTHENTICATED public estimator response.
function applyVerifiedOverrides(record, overrides) {
  if (!record || !overrides) return record;
  const applied = [];
  for (const [field, entry] of Object.entries(overrides)) {
    if (!VERIFIABLE_FIELDS.has(field) || entry?.value === undefined) continue;
    const priorEvidence = record._fieldEvidence?.[field]?.evidence || [];
    record[field] = entry.value;
    record._fieldEvidence = record._fieldEvidence || {};
    record._fieldEvidence[field] = {
      value: entry.value,
      confidence: 'high',
      sourceType: 'verified',
      sourceLabel: 'tech verified',
      winningSource: null,
      winningProvider: 'tech',
      score: VERIFIED_SOURCE_WEIGHT,
      disagreement: false,
      fieldVerify: false,
      verifiedAt: entry.verifiedAt || null,
      evidence: [
        {
          field,
          value: entry.value,
          provider: 'tech',
          url: null,
          sourceType: 'verified',
          sourceQuality: VERIFIED_SOURCE_WEIGHT,
          confidence: 'high',
        },
        ...priorEvidence,
      ],
    };
    applied.push(field);
  }
  if (applied.length) {
    record._verifiedFields = applied;
    if (record._raw) record._raw._verifiedFields = applied;
    // The aggregate quality summary drives the weak-data banner
    // (buildFieldVerifyFlags reads _dataQuality.level / fieldVerifyCount) —
    // recompute it so verifying the flagged fields actually clears it.
    record._dataQuality = buildPropertyDataQuality(record._fieldEvidence, record._aiProviders || []);
    if (record._raw) record._raw._dataQuality = record._dataQuality;
  }
  return record;
}

module.exports = {
  addressKey,
  applyVerifiedOverrides,
  getCachedLookup,
  getStoredPropertyDimensions,
  getStoredGroundSizes,
  hasVerifiedOverrides,
  getVerifiedOverrides,
  verifiedOverridesOfRow,
  isCacheDisabled,
  attachFloodZoneToCachedLookup,
  attachCountyWallsToCachedLookup,
  attachWaterGisToCachedLookup,
  attachCountyPhotoLawnToCachedLookup,
  getStoredCountyPhotoLawn,
  getStoredLawnHeight,
  attachPoolPermitsToCachedLookup,
  attachAddressAuditToCachedLookup,
  attachCommercialSuiteSizeToCachedLookup,
  attachPixelTurfShadowToCachedLookup,
  attachPixelTurfDiagToCachedLookup,
  attachPixelTurfToCachedLookup,
  getStoredLivePermitEvidence,
  attachPermitBuildingFactsToCachedLookup,
  attachPermitLiveStatusToCachedLookup,
  mergePoolPermitsToCachedLookup,
  saveLookup,
  enrichedSnapshotForStorage,
  markLookupAttempt,
  claimLiveRefresh,
  sweepStalePendingAttempts,
  saveVerifiedOverride,
  sanitizeVerifiedValue,
  VERIFIABLE_FIELDS,
  VERIFIED_SOURCE_WEIGHT,
};
