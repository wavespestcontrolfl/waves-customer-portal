/** Reviewed service areas on the existing property record. Lookup estimates
 * remain estimates; visit coverage and application actuals never write here. */
const { createHash } = require('crypto');
const db = require('../models/db');
const { addressKey } = require('./customer-properties');
const { normalizeZip, normStreet } = require('./customer-property-address-keys');
const { gateEnvValue } = require('../config/feature-gates');
const { technicianCurrentVisitFilter, lockOwnedLiveVisit } = require('./technician-visit-scope');
const logger = require('./logger');

const AREA_KEYS = ['beds', 'lawn', 'mosquito'];
const fertilizerMap = require('../../shared/fertilizer-map.json');
const AREA_SOURCES = ['imagery', 'field', 'recorded', 'computed'];
const propertyServiceAreasEnabled = () => gateEnvValue('GATE_PROPERTY_SERVICE_AREAS');
const fail = (message, status = 400) => Object.assign(new Error(message), {
  status, statusCode: status, isOperational: true,
  ...(status === 409 ? { code: 'property_service_area_changed' } : {}),
});

// A live lookup is a paid upstream call reachable by any assigned tech. Repeat
// refreshes for one address inside this window are served from the lookup
// cache (estimates only) instead of going back upstream. The claim lives on
// the shared property_lookups row, so it holds across replicas and deploys.
const LOOKUP_REFRESH_COOLDOWN_SECONDS = 2 * 60;
const claimLookupRefresh = address => require('./property-lookup/lookup-cache')
  .claimLiveRefresh(address, LOOKUP_REFRESH_COOLDOWN_SECONDS);

function areaNumber(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 1000000 ? value : null;
}

function reviewedAreas(property) {
  const saved = property.service_area_measurements || {};
  if (saved.addressKey !== addressKey(property)) return {};
  return Object.fromEntries(AREA_KEYS.filter(key => areaNumber(saved.areas?.[key]?.sqft) !== null
    && AREA_SOURCES.includes(saved.areas[key].source) && saved.areas[key].reviewedAt && saved.areas[key].reviewedBy
    && (key !== 'beds' || saved.areas[key].sqft === property.bed_sqft)
    && (key !== 'lawn' || saved.areas[key].sqft === property.property_sqft))
    .map(key => [key, saved.areas[key]]));
}

function areaVersion(property, primaryLawnSqft = null) {
  return createHash('sha256').update(JSON.stringify([
    property.id, addressKey(property), property.is_primary, property.bed_sqft,
    property.property_sqft, primaryLawnSqft, property.service_area_measurements || {},
  ])).digest('hex');
}

// The plan belongs to this service address. Changing a property address must
// never show a previous home's boundaries to either crew.
function savedFertilizerMap(property) {
  const saved = property.service_area_measurements;
  return saved?.addressKey === addressKey(property) ? saved.fertilizerMap || null : null;
}

function savedEstimateSizing(property) {
  const saved = property.service_area_measurements;
  return saved?.addressKey === addressKey(property) ? saved.estimateSizing || null : null;
}

// How many small, medium and large palms this address has, once a technician has set them.
const PALM_KEYS = require('../../shared/palm-feed-sizes.json').map(size => size.key);
function savedPalmSizes(property) {
  const saved = property.service_area_measurements;
  return saved?.addressKey === addressKey(property) ? saved.palms || null : null;
}

// The visit card's own answers: the bed size (as a reviewed field measurement), the palm sizes, or both.
async function saveTreeShrubSizes(scope, req, input, knex = db) {
  const { bedSqft, palms } = input || {};
  if (bedSqft === undefined && palms === undefined) throw fail('Enter the bed size or the palms.');
  if (palms !== undefined && !PALM_KEYS.every(key => Number.isInteger(palms?.[key]) && palms[key] >= 0 && palms[key] <= 500)) {
    throw fail('Enter how many small, medium and large palms there are.');
  }
  return knex.transaction(async trx => {
    if (bedSqft !== undefined) {
      const property = await loadAreaProperty(scope, req, trx);
      const version = areaVersion(property, await primaryLawnArea(property, trx));
      await saveAreaMeasurements(scope, req, { version, areas: { beds: { sqft: bedSqft, source: 'field' } } }, { knex: trx });
    }
    if (palms !== undefined) {
      const property = await loadAreaProperty(scope, req, trx, { lock: true });
      const key = addressKey(property);
      const previous = property.service_area_measurements;
      const saved = Object.fromEntries(PALM_KEYS.map(size => [size, palms[size]]));
      await trx('customer_properties').where({ id: property.id }).update({
        service_area_measurements: { ...(previous?.addressKey === key ? previous : {}), addressKey: key, palms: saved }, updated_at: trx.fn.now(),
      });
      await require('./audit-log').recordAuditEvent({
        actor_type: req.techRole === 'admin' ? 'admin' : 'technician', actor_id: req.technicianId,
        action: 'property_palm_sizes_saved', resource_type: 'customer_property', resource_id: property.id,
        metadata: { service_id: scope.serviceId || null, before: savedPalmSizes(property), after: saved },
        critical: true, trx,
      });
    }
    return { saved: true };
  });
}

function fertilizerMapView(property) {
  return { propertyId: property.id, version: areaVersion(property), map: savedFertilizerMap(property) };
}

async function readFertilizerMap(scope, req, knex = db) {
  return fertilizerMapView(await loadAreaProperty(scope, req, knex));
}

async function saveFertilizerMap(scope, req, input, knex = db) {
  const { cells, landmarks, version } = input || {};
  if (typeof cells !== 'string' || cells.length !== fertilizerMap.rows * fertilizerMap.columns
    || [...cells].some(cell => !Object.hasOwn(fertilizerMap.assignments, cell))) {
    throw fail('Review the fertilizer map assignments.');
  }
  if (typeof landmarks !== 'string' || landmarks.length > 600 || (!landmarks.trim() && /[^.]/.test(cells))) {
    throw fail('Describe the boundaries on site in 600 characters or fewer.');
  }
  return knex.transaction(async trx => {
    const property = await loadAreaProperty(scope, req, trx, { lock: true });
    if (version !== areaVersion(property)) throw fail('The property changed. Reload the map before saving.', 409);
    const key = addressKey(property);
    const previous = property.service_area_measurements;
    const map = { cells, landmarks: landmarks.trim(), reviewedAt: new Date().toISOString(), reviewedBy: req.technicianId };
    const measurements = { ...(previous?.addressKey === key ? previous : {}), addressKey: key, fertilizerMap: map };
    const [updated] = await trx('customer_properties').where({ id: property.id })
      .update({ service_area_measurements: measurements, updated_at: trx.fn.now() }).returning('*');
    await require('./audit-log').recordAuditEvent({
      actor_type: req.techRole === 'admin' ? 'admin' : 'technician', actor_id: req.technicianId,
      action: 'property_fertilizer_map_reviewed', resource_type: 'customer_property', resource_id: property.id,
      metadata: { service_id: scope.serviceId || null, before: savedFertilizerMap(property), after: map },
      critical: true, trx,
    });
    return fertilizerMapView(updated);
  });
}

// The customer row and its primary property name the same address. addressKey
// keys locality on the ZIP when there is one, else the city, so a ZIP on only
// one side never matches (prod 10-06: a property saved without its ZIP hid the
// customer's lawn size and the lawn sheet asked the tech). With a ZIP on one
// side only, street + unit + city decide; two different ZIPs still differ.
function sameCustomerAddress(customer, property) {
  if (!customer || !property) return false;
  if (addressKey(customer) === addressKey(property)) return true;
  if (!normalizeZip(customer.zip) === !normalizeZip(property.zip)) return false;
  if (!normStreet(customer.city) || !normStreet(property.city)) return false;
  return addressKey({ ...customer, zip: null }) === addressKey({ ...property, zip: null });
}

async function primaryLawnArea(property, knex) {
  if (!property.is_primary) return null;
  const customer = await knex('customers').where({ id: property.customer_id }).first();
  if (!sameCustomerAddress(customer, property)) return null;
  const profile = await knex('customer_turf_profiles').where({ customer_id: property.customer_id }).first();
  return areaNumber(profile?.lawn_sqft);
}

// Dark-shipped column: legacy writers (the turf-profile editor) run before
// migration 20260927010000 on a fresh deploy. Only a positive answer is
// cached; a negative one is re-checked so the first post-migration write works.
let areaColumnKnown = false;
async function hasAreaMeasurementsColumn(knex = db) {
  if (areaColumnKnown) return true;
  const present = await knex.schema.hasColumn('customer_properties', 'service_area_measurements').catch(() => false);
  if (present) areaColumnKnown = true;
  return present;
}

function validateAreaChanges(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw fail('Enter the areas you reviewed.');
  const entries = Object.entries(input);
  if (!entries.length || entries.some(([key]) => !AREA_KEYS.includes(key))) throw fail('Select a valid property area.');
  const changes = {};
  for (const [key, entry] of entries) {
    if (!entry || areaNumber(entry.sqft) === null || !AREA_SOURCES.includes(entry.source)) {
      throw fail('Area must be a whole number from 0 to 1,000,000 sq ft with a measurement source.');
    }
    changes[key] = { sqft: entry.sqft, source: entry.source };
  }
  return changes;
}

// The property a visit is for: the visit's own link, else the address or sole-property evidence (lawn-assessment-history scopeForAssessment).
// null = it cannot be resolved. The ONE resolver: the area flow below, and the lawn places (lawn-trouble-areas.js propertyOf), use it.
/** The same answer as the property itself, in one read of the customer's: for a caller that needs more than its id. */
async function resolveVisitProperty(visit, knex) {
  const history = require('./lawn-assessment-history');
  const rows = await knex('customer_properties').where({ customer_id: visit.customer_id }).select('*');
  const scope = await history.scopeForAssessment(history.visitEvidence(visit.customer_id, visit), knex, rows);
  return rows.find((property) => property.id === scope.propertyId) || null;
}

async function resolveVisitPropertyId(visit, knex) {
  const history = require('./lawn-assessment-history');
  const scope = await history.scopeForAssessment(history.visitEvidence(visit.customer_id, visit), knex);
  return scope.propertyId || null;
}

async function visitProperty(visit, knex) {
  const propertyId = await resolveVisitPropertyId(visit, knex);
  if (!propertyId) throw fail('The service property needs to be resolved before saving areas.', 409);
  return propertyId;
}

async function loadAreaProperty(scope, req, knex = db, { lock = false } = {}) {
  let { customerId, propertyId } = scope;
  if (scope.serviceId) {
    const visit = lock
      ? await lockOwnedLiveVisit(knex, req, scope.serviceId)
      : await technicianCurrentVisitFilter(req, knex('scheduled_services').where({ id: scope.serviceId })).first();
    if (!visit) throw fail('Service not found.', 404);
    if (customerId && customerId !== visit.customer_id) throw fail('The service property changed. Reload the job.', 409);
    customerId = visit.customer_id;
    propertyId = await visitProperty(visit, knex);
    if (scope.propertyId && scope.propertyId !== propertyId) throw fail('The service property changed. Reload the job.', 409);
  } else if (req.techRole !== 'admin') {
    throw fail('Property not found.', 404);
  }
  const query = knex('customer_properties').where({ id: propertyId, customer_id: customerId, active: true });
  if (lock) query.forUpdate();
  const property = await query.first();
  if (!property || !property.address_line1) throw fail('Property not found.', 404);
  return property;
}

function lookupSuggestions(enriched = {}) {
  const candidate = (value, source) => {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1000000) return null;
    return { sqft: Math.round(value), source, reviewedAt: null, reviewedBy: null };
  };
  const result = {};
  // These are the lookup's area reads, never the pricing engine's density,
  // lot-category proxy, or 2,000-sq-ft default. Review is required to save.
  const beds = candidate(enriched.estimatedBedAreaSf, 'imagery');
  const lawn = ['vision', 'county_prior'].includes(enriched.turfSource) && enriched.turfObservation !== 'unobservable'
    ? candidate(enriched.estimatedTurfSf, enriched.turfSource === 'vision' ? 'imagery' : 'computed') : null;
  if (beds) result.beds = beds;
  if (lawn) result.lawn = lawn;
  // Mosquito coverage has its own scope. Turf + beds is not an observed
  // mosquito treatment area, so staff enter/review that area independently.
  return result;
}

async function readAreaMeasurements(scope, req, { knex = db, refresh = false, lookup, claimRefresh = claimLookupRefresh } = {}) {
  const property = await loadAreaProperty(scope, req, knex);
  const saved = reviewedAreas(property);
  const lawnSqft = await primaryLawnArea(property, knex);
  const version = areaVersion(property, lawnSqft);
  let estimates = {};
  if (refresh || AREA_KEYS.some(key => !saved[key])) {
    const address = [property.address_line1, property.address_line2, property.city, property.state, property.zip].filter(Boolean).join(', ');
    // A repeat refresh inside the cooldown reuses the cached lookup.
    const liveRefresh = refresh && await claimRefresh(address);
    const performLookup = lookup || require('../routes/property-lookup-v2').performPropertyLookup;
    // Scope decision: lookup-callers.js (property_service_areas: area editor, no suite sizing).
    const { lookupOptionsFor } = require('./property-lookup/lookup-callers');
    // A missing/offline cache cannot hide already saved measurements or
    // turn a successful review save into an apparent failure.
    const result = await performLookup(address, lookupOptionsFor('property_service_areas', liveRefresh ? { refresh: true } : { cacheOnly: true, persist: false }))
      .catch(error => {
        if (!liveRefresh) return null;
        // Upstream messages can name providers, keys, URLs or the street
        // address: log only a stable error code, never the message.
        logger.warn(`[property-service-areas] lookup refresh failed property=${property.id} code=${error?.code || error?.name || 'error'}`);
        throw fail('Property lookup is unavailable right now. Try again in a few minutes.', 502);
      });
    estimates = lookupSuggestions(result?.enriched);
    // A slow lookup cannot return the former property's values after an
    // address change or reassignment. The lookup owns its own address cache.
    const fresh = await loadAreaProperty({ ...scope, propertyId: property.id }, req, knex);
    if (areaVersion(fresh, await primaryLawnArea(fresh, knex)) !== version) throw fail('Property areas changed. Reload and review the current values.', 409);
  }
  const legacy = {};
  if (areaNumber(property.bed_sqft) !== null) legacy.beds = { sqft: property.bed_sqft, source: 'recorded', reviewedAt: null };
  // The primary property's turf profile overrides; otherwise the property's
  // own recorded lawn area (already part of the version hash) is the fallback.
  const recordedLawn = lawnSqft !== null ? lawnSqft : areaNumber(property.property_sqft);
  if (recordedLawn !== null) legacy.lawn = { sqft: recordedLawn, source: 'recorded', reviewedAt: null };
  const areas = Object.fromEntries(AREA_KEYS.map(key => [key, saved[key] || legacy[key] || estimates[key] || null]));
  // addressKey lets the editor tell an address change on the same property
  // row from an ordinary concurrent measurement edit (version mixes both).
  return { enabled: true, propertyId: property.id, customerId: property.customer_id,
    addressKey: addressKey(property), version, areas };
}

async function saveAreaMeasurements(scope, req, input, { knex = db } = {}) {
  const changes = validateAreaChanges(input?.areas);
  if (typeof input?.version !== 'string' || !/^[a-f0-9]{64}$/.test(input.version)) throw fail('Reload the property areas before saving.', 409);
  const initial = await loadAreaProperty(scope, req, knex);
  const { withTurfProfileFence } = require('./customer-pricing-ai');
  await withTurfProfileFence(knex, initial.customer_id, async trx => {
    const property = await loadAreaProperty({ ...scope, customerId: initial.customer_id, propertyId: initial.id }, req, trx, { lock: true });
    if (areaVersion(property, await primaryLawnArea(property, trx)) !== input.version) throw fail('Property areas changed. Reload before saving your correction.', 409);
    const before = reviewedAreas(property);
    const next = { ...before };
    const reviewedAt = new Date().toISOString();
    for (const [key, value] of Object.entries(changes)) next[key] = { ...value, reviewedAt, reviewedBy: req.technicianId };
    const feedingPlan = savedFertilizerMap(property);
    const estimateSizing = savedEstimateSizing(property);
    const palms = savedPalmSizes(property);
    await trx('customer_properties').where({ id: property.id }).update({
      service_area_measurements: { addressKey: addressKey(property), areas: next,
        ...(feedingPlan && { fertilizerMap: feedingPlan }),
        ...(estimateSizing && { estimateSizing }), ...(palms && { palms }) },
      ...(changes.beds ? { bed_sqft: changes.beds.sqft } : {}),
      ...(changes.lawn ? { property_sqft: changes.lawn.sqft } : {}), updated_at: trx.fn.now(),
    });
    const customer = await trx('customers').where({ id: property.customer_id }).first();
    // Existing primary-property readers keep using their existing columns.
    // A secondary property's measurement can never overwrite those mirrors.
    if (property.is_primary && sameCustomerAddress(customer, property)) {
      if (changes.beds) await trx('customers').where({ id: property.customer_id }).update({ bed_sqft: changes.beds.sqft, updated_at: trx.fn.now() });
      if (changes.lawn) {
        await trx('customers').where({ id: property.customer_id }).update({ property_sqft: changes.lawn.sqft, updated_at: trx.fn.now() });
        await trx('customer_turf_profiles').insert({ customer_id: property.customer_id, lawn_sqft: changes.lawn.sqft })
          .onConflict('customer_id').merge({ lawn_sqft: changes.lawn.sqft, updated_at: trx.fn.now() });
        // A reviewed lawn at the customer's own address re-establishes the lawn AREA for the weekly plan after a move
        // (its own ledger entry — codex #6498 r1 P2).
        if (Number(changes.lawn.sqft) > 0) {
          const { confirmIrrigationFields, LAWN_SQFT_CONFIRMED_FIELD } = require('./irrigation-schedule-confirmation');
          await confirmIrrigationFields(trx, property.customer_id, [LAWN_SQFT_CONFIRMED_FIELD]);
        }
      }
    }
    await require('./audit-log').recordAuditEvent({
      actor_type: req.techRole === 'admin' ? 'admin' : 'technician', actor_id: req.technicianId,
      action: 'property_service_areas_reviewed', resource_type: 'customer_property', resource_id: property.id,
      metadata: { customer_id: property.customer_id, service_id: scope.serviceId || null, before, after: next },
      critical: true, trx,
    });
  });
  return readAreaMeasurements(scope, req, { knex });
}

/** Freeze visit coverage inside normal completion (which holds the customer
 * and visit locks), never into property totals. */
async function snapshotVisitArea(input, service, req, knex = db, { treatmentEvidence = true } = {}) {
  if (!input || !propertyServiceAreasEnabled()) return null;
  const { detectServiceLine } = require('./service-report/service-line-configs');
  const kind = { tree_shrub: 'beds', lawn: 'lawn', mosquito: 'mosquito' }[detectServiceLine(service.service_type)];
  if (!kind || input.kind !== kind || areaNumber(input.treatedSqft) === null || typeof input.propertyId !== 'string') {
    throw fail('Review the area treated for this service.', 400);
  }
  const property = await loadAreaProperty({ serviceId: service.id, propertyId: input.propertyId }, req, knex);
  const lawnSqft = await primaryLawnArea(property, knex);
  if (input.version !== areaVersion(property, lawnSqft)) throw fail('Property areas changed. Reload and review the job coverage.', 409);
  const { sqft = null, source = null, reviewedAt = null } = reviewedAreas(property)[kind] || {};
  // A lawn visit treats the whole known lawn, reviewed or not (the same
  // fallbacks readAreaMeasurements shows; with nothing recorded the client sends
  // the estimate), so that is the default an untreated incomplete visit must not freeze. The snapshot itself stays
  // honest: an unreviewed default records no property area or source.
  const defaultSqft = sqft ?? (kind === 'lawn' ? (lawnSqft ?? areaNumber(property.property_sqft) ?? input.treatedSqft) : null);
  // An untreated (incomplete, no products) visit only records coverage the
  // tech set for this visit (explicitVisitArea, or a value that differs from
  // the reviewed default); it never freezes
  // the default as if it had been treated.
  if (!treatmentEvidence && input.explicitVisitArea !== true && defaultSqft === input.treatedSqft) return null;
  return { propertyId: property.id, kind, treatedSqft: input.treatedSqft,
    propertyAreaSqft: sqft, measurementSource: source, reviewedAt };
}

module.exports = { resolveVisitProperty, resolveVisitPropertyId, AREA_KEYS, AREA_SOURCES, propertyServiceAreasEnabled, areaNumber, areaVersion, reviewedAreas,
  savedEstimateSizing, savedPalmSizes, saveTreeShrubSizes, readFertilizerMap, saveFertilizerMap,
  validateAreaChanges, lookupSuggestions, loadAreaProperty, readAreaMeasurements, saveAreaMeasurements, snapshotVisitArea,
  hasAreaMeasurementsColumn, sameCustomerAddress,
  _resetAreaColumnCache: () => { areaColumnKnown = false; } };
