/**
 * Canonical lawn grass-context loader.
 *
 * A customer's grass type and protocol track live on
 * `customer_turf_profiles` (grass_type enum + track_key + sun_exposure +
 * irrigation_type + lawn_sqft). Several services historically read
 * `customers.grass_type` / `customers.grass_track` — columns that do not
 * exist — so they silently defaulted every lawn to St. Augustine / Track
 * "A". This helper reads the real source so all consumers agree.
 *
 * `track_key` is the WaveGuard v4 protocol track id (e.g. 'st_augustine').
 * Sun exposure is treated as a treatment modifier, not a separate track,
 * so we do NOT synthesize legacy A/B/C1/C2/D codes here.
 */
const db = require('./../models/db');
const { isBahiaGrass, isPlainBahiaName } = require('./lawn-program');

const GRASS_TYPE_LABELS = {
  st_augustine: 'St. Augustine',
  bermuda: 'Bermuda',
  zoysia: 'Zoysia',
  bahia: 'Bahia',
  mixed: 'Mixed',
  unknown: 'Unknown',
};

// Who set customer_turf_profiles.grass_type (grass_type_source, migration
// 20261007100000). NULL = set before the column existed. Only a STAFF value
// (the turf-profile editor) is never replaced by a later photo AI read.
const GRASS_SOURCE = Object.freeze({ STAFF: 'staff', ESTIMATE: 'estimate', PHOTO_AI: 'photo_ai' });
// The four grasses with a lawn track, and the vague values a photo AI read
// that names one of them may replace.
const KNOWN_TRACK_GRASS = new Set(['st_augustine', 'bermuda', 'zoysia', 'bahia']);
const AI_REPLACEABLE_GRASS = new Set(['mixed', 'unknown']);

// Whether a photo AI read writes its grass to the turf profile. A blank grass
// fills either way. A Mixed or Unknown grass is replaced by a read that names
// one known grass (owner 2026-10-06), only from photos of the current home
// (`fresh`) and never over a grass staff set in the turf-profile editor.
function photoAiWritesGrass({ prior, read, fresh }) {
  if (!read) return false;
  if (!prior?.grass_type) return true;
  return !!fresh
    && AI_REPLACEABLE_GRASS.has(prior.grass_type)
    && KNOWN_TRACK_GRASS.has(read)
    && prior.grass_type_source !== GRASS_SOURCE.STAFF;
}

function grassTypeLabel(grassType) {
  if (!grassType) return null;
  return GRASS_TYPE_LABELS[grassType] || grassType;
}

// Legacy `customers.lawn_type` is free text (e.g. "St. Augustine Full Sun",
// "Floratam") rather than a canonical key. Normalize it to a GRASS_TYPE_LABELS
// key so it matches protocol/knowledge lookups and segments consistently;
// return null when no grass family is recognizable.
function normalizeGrassType(raw) {
  if (!raw) return null;
  const key = String(raw).trim().toLowerCase();
  if (Object.prototype.hasOwnProperty.call(GRASS_TYPE_LABELS, key)) return key;
  if (/augustine|floratam|palmetto|seville|bitter\s*blue|citra\s*blue|provista|captiva/.test(key)) return 'st_augustine';
  if (/bermuda|celebration|tifway|tifgrand|latitude\s*36/.test(key)) return 'bermuda';
  if (/zoysia|empire|zeon|geo|jamur|palisades/.test(key)) return 'zoysia';
  if (isBahiaGrass(key)) return 'bahia';
  if (/\bmix(ed)?\b/.test(key)) return 'mixed';
  return null;
}

// The one grass an older lawn text names, for a new quote. A text that names Bahia and something else too ("Bahia / Zoysia") is a mixed lawn:
// no track prices it, so the office scopes it.
const singleGrassType = (raw) => (isBahiaGrass(raw) && !isPlainBahiaName(raw) ? 'mixed' : normalizeGrassType(raw));

// The same for a plan, where a grass with a program of its own is the lawn and Bahia its patches ("St. Augustine with Bahia patches").
// "Bahia / Paspalum" stays a mixed lawn, and its weed killers wait.
function plannedGrassType(raw) {
  const grass = normalizeGrassType(raw);
  return grass === 'bahia' ? singleGrassType(raw) : grass;
}

// A profile's track, except an old Bahia code ('D') beside a grass somebody recorded: the recorded grass outranks it, "unknown" included.
const profileTrackKey = (profile) => (profile?.grass_type && isBahiaGrass(profile.track_key) ? null : profile?.track_key);

// The turf-profile irrigation_type is a 4-value enum; some sinks (e.g.
// treatment_outcomes.irrigation_system) are a boolean "has an automatic
// irrigation system". Map the unambiguous cases; null for ambiguous/missing.
const IRRIGATION_HAS_SYSTEM = {
  in_ground: true,
  mixed: true,
  manual: false,
  none: false,
};

function irrigationTypeHasSystem(irrigationType) {
  return IRRIGATION_HAS_SYSTEM[irrigationType] ?? null;
}

// Resolve the lawn's track IDENTITY, mirroring waveguard-plan-engine.js: an
// explicit track_key wins when it names a known track; otherwise the
// canonical grass type doubles as the track id (st_augustine / bermuda /
// zoysia / bahia). 'mixed'/'unknown' have no track.
//
// This is identity: a bahia lawn keeps trackKey 'bahia' when GATE_LAWN_V13 is
// on, so the warnings and the historical readers (the service report context,
// analytics, the wiki) still know which grass the lawn is. The track it PLANS
// from is lawn-program.js plannedLawnTrack.
function resolveTrackKey(trackKey, grassType) {
  // An older profile keeps Bahia as a letter code ('D', 'D_Bahia').
  if (isBahiaGrass(trackKey)) return 'bahia';
  if (trackKey && KNOWN_TRACK_GRASS.has(trackKey)) return trackKey;
  if (grassType && KNOWN_TRACK_GRASS.has(grassType)) return grassType;
  return null;
}

// Whether a lawn record names bahia: the profile's grass type, its track key, or (only when no profile
// grass or track is recorded) the legacy lawn text. The rule behind the product warnings, so a
// conflicting record warns the same everywhere.
function recordedGrassNamesBahia(profile, legacyGrass) {
  const profileRecorded = [profile?.track_key, profile?.grass_type].some((value) => String(value || '').trim());
  return [profile?.grass_type, profile?.track_key, profileRecorded ? null : legacyGrass].some(isBahiaGrass);
}

function emptyContext() {
  return {
    grassType: null,
    grassTypeLabel: null,
    grassTypeSource: null,
    trackKey: null,
    sunExposure: null,
    irrigationSystem: null,
    propertySqft: null,
  };
}

/**
 * Load a customer's grass context from the canonical source.
 * Falls back to `customers.lawn_type` / `customers.property_sqft` when no
 * active turf profile exists. By default never throws — returns an
 * all-null context on any DB error so callers can degrade gracefully.
 * strict: propagate DB errors instead — callers that persist state keyed
 * on this context (pre-visit brief grounding hash) must not read a
 * transient outage as "unknown track".
 */
async function loadCustomerGrassContext(customerId, knex = db, { strict = false } = {}) {
  if (!customerId) return emptyContext();

  const soft = (promise) => (strict ? promise : promise.catch(() => null));
  const [profile, customer] = await Promise.all([
    soft(knex('customer_turf_profiles')
      .where({ customer_id: customerId, active: true })
      .first()),
    soft(knex('customers').where({ id: customerId }).first()),
  ]);

  // A profile that names Bahia only by its track is a Bahia lawn, whatever the older customer text says.
  const profileGrass = profile?.grass_type || (recordedGrassNamesBahia(profile, null) ? 'bahia' : null);
  const grassType = profileGrass || normalizeGrassType(customer?.lawn_type);

  return {
    grassType,
    grassTypeLabel: grassTypeLabel(grassType),
    // Who set it (GRASS_SOURCE, or null when the profile predates the
    // column); 'customer_record' when the grass came from customers.lawn_type
    // because there is no profile grass.
    grassTypeSource: profileGrass ? (profile.grass_type_source || null) : (grassType ? 'customer_record' : null),
    trackKey: resolveTrackKey(profile?.track_key, grassType),
    sunExposure: profile?.sun_exposure || null,
    irrigationSystem: profile?.irrigation_type || null,
    propertySqft: profile?.lawn_sqft || customer?.property_sqft || null,
  };
}

module.exports = {
  singleGrassType,
  plannedGrassType,
  profileTrackKey,
  GRASS_TYPE_LABELS,
  GRASS_SOURCE,
  KNOWN_TRACK_GRASS,
  AI_REPLACEABLE_GRASS,
  photoAiWritesGrass,
  grassTypeLabel,
  normalizeGrassType,
  irrigationTypeHasSystem,
  resolveTrackKey,
  recordedGrassNamesBahia,
  loadCustomerGrassContext,
};
