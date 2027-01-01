'use strict';

/**
 * Property sizing sync & batch loader (`service_area_measurements.estimateSizing`).
 *
 * Copies saved estimate property measurements (homeSqFt, groundSqFt, turfSqFt, bedSqFt,
 * atticSqFt, mosquitoSqFt, palmCount, treeCount, shrubAccessMinutes, baitStations) into the JSONB column
 * `customer_properties.service_area_measurements.estimateSizing` keyed by
 * `addressKey(property)`. Never overwrites `property_sqft`, `bed_sqft`,
 * reviewed `areas`, or `fertilizerMap`.
 */

const logger = require('./logger');
const { addressKey } = require('./customer-properties');
const { normStreet, normalizeZip } = require('./customer-property-address-keys');
const { confirmedLawnSqftFromEstimate } = require('./lawn-size-sync');
const { reviewedAreas, sameCustomerAddress } = require('./property-service-areas');
const { dateOnlyString } = require('../utils/date-only');
const { savepointRead } = require('../utils/savepoint-read');
const { etDateString } = require('../utils/datetime-et');
const { isOneTimeLawnName } = require('../config/one-time-lawn-names');
const { isTermiteCheck } = require('./scheduling/service-time-standards');

const BOUNDS = Object.freeze({
  homeSqFt: [200, 200000],
  groundSqFt: [200, 200000],
  turfSqFt: [100, 1000000],
  bedSqFt: [50, 500000],
  atticSqFt: [100, 200000],
  mosquitoSqFt: [100, 1000000],
  palmCount: [1, 500],
  palmTreatmentCount: [1, 500],
  treeCount: [1, 500],
  shrubAccessMinutes: [0, 60], // 0 = easy access, which clears an older quote's extra minutes
  baitStations: [1, 80],
  visitPerimeterFt: [40, 20000],
});

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
const positiveFeet = (value) => (Number(value) > 0 ? Number(value) : null);
const errCode = (err) => err?.code || err?.name || 'error';

function parseJsonObject(raw) {
  if (isObj(raw)) return raw;
  if (typeof raw !== 'string') return {};
  try {
    const parsed = JSON.parse(raw);
    return isObj(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function boundedInt(val, [min, max]) {
  if (val === null || val === undefined || val === '' || typeof val === 'boolean') return null;
  const n = Number(val);
  if (!Number.isFinite(n) || n < 0) return null;
  const rounded = Math.round(n);
  return rounded >= min && rounded <= max ? rounded : null;
}

function firstBoundedInt(candidates, bounds) {
  for (const c of candidates) {
    const n = boundedInt(c, bounds);
    if (n !== null) return n;
  }
  return null;
}

function quotedPalmTreatmentCount(data, inp, eng, draftEng = {}) {
  const result = parseJsonObject(data.result);
  const resPalm = result.results?.injection;
  const lineItems = [result.lineItems, data.engineResult?.lineItems].filter(Array.isArray).flat();
  const palmLine = lineItems.find(
    (row) => row && String(row.service || '').toLowerCase() === 'palm_injection' && row.quoteRequired !== true,
  );
  const serviceBlocks = [data.engineRequest?.services, inp.services, eng.services, draftEng.services]
    .map(parseJsonObject)
    .flatMap((svc) => [svc.palmInjection?.palmCount, svc.palm?.palmCount]);
  return firstBoundedInt([
    resPalm && resPalm.quoteRequired !== true ? (resPalm.palmCount ?? resPalm.palms) : null,
    palmLine?.palmCount ?? palmLine?.palms,
    ...serviceBlocks,
    inp.palmTreatmentCount,
    draftEng.palmTreatmentCount,
  ], BOUNDS.palmTreatmentCount);
}

// The ground floor: its own size, else the living area over its floors. A condo's living area says nothing about it, and neither does
// a home's with no floor count: `profiles` are the pricing engine's, which then write one floor (the lookup marks its own guess
// 'default') and a footprint that is just the living area again.
function groundFloorSizes(inputs, profiles) {
  const all = [...inputs, ...profiles];
  if (all.some((source) => /condo/i.test(source.propertyType || '') || source.footprintUnknown === true)) return [];
  const { countyFirstFloorSqFt, resolveGroundFootprint } = require('./pricing-engine/property-calculator');
  const drawn = all.find((source) => countyFirstFloorSqFt(source) > 0);
  if (drawn) return [resolveGroundFootprint(drawn)];
  const living = (source) => Number(source.homeSqFt ?? source.livingAreaSqFt);
  // The estimator form saves the lookup's guessed floor count with no mark on it; the profile beside it says it was a guess.
  const guessed = all.filter((source) => source.storiesSource === 'default').map((source) => Number(source.stories) || 1);
  const floors = (source) => (source.storiesSource === 'default' || guessed.includes(Number(source.stories)) ? 0 : Number(source.stories));
  // `footprint` first: an estimate edited after its lookup recomputes it and still carries the lookup's footprintSqFt.
  const guessedGround = all.filter((source) => source.storiesSource === 'default').map(living);
  const footprints = all.flatMap((source) => [source.footprint, source.footprintSqFt]).filter((size) => !guessedGround.includes(Number(size)));
  if ([...inputs, ...profiles.filter((source) => source.storiesSource || source.storiesAssumed === false)].some((source) => floors(source) > 0)) {
    return [...footprints, ...all.map((source) => (floors(source) > 0 ? living(source) / floors(source) : null))];
  }
  return footprints.filter((footprint) => !all.some((source) => living(source) === Number(footprint)));
}

// The measured distance around the home a quote was costed with, never one worked out from its footprint nor a condo's.
function measuredPerimeters(inputs, profiles) {
  if ([...inputs, ...profiles].some((source) => /condo/i.test(source.propertyType || '') || source.unitScoped === true)) return [];
  return [...inputs.flatMap((source) => [source.perimeterLF, source.perimeterLf]),
    ...profiles.filter((source) => source.perimeterSource === 'property_perimeter').map((source) => source.perimeter)];
}

// The routine palms and the extra minutes for getting around the beds that a tree and shrub quote was priced with.
function quotedShrubVisit(data, engineInputs) {
  const line = [data.result?.lineItems, data.engineResult?.lineItems].flatMap((lines) => lines || []).find((row) => row?.service === 'tree_shrub');
  const asked = engineInputs.map((input) => input.services?.treeShrub).find(isObj);
  const access = line?.access || data.engineRequest?.options?.treeShrubAccess || (asked && (asked.access || 'easy'));
  return { palmCounts: [line?.palmCount, asked?.palmCount], accessMinutes: require('./pricing-engine/constants').TREE_SHRUB.accessMinutes[access] };
}

function quotedBaitStations(data) {
  const [result, engineResult] = [data.result, data.engineResult].map(parseJsonObject);
  const lines = [result.lineItems, engineResult.lineItems, result.recurring?.services].filter(Array.isArray).flat();
  return lines.find((line) => Number(line?.stations) > 0 && (line.service === 'rodent_bait' || isRodentBait(line.name || '')))?.stations ?? result.results?.rodBait?.stations;
}

function setBoundedField(out, key, candidates) {
  const value = firstBoundedInt(candidates, BOUNDS[key]);
  if (value !== null) out[key] = value;
}

/**
 * Extract bounded positive property measurements from an estimate's `estimate_data`.
 * Confirmed lawn sizes (Admin V2 / priced lines) take precedence ahead of estimates.
 * Returns null if no usable measurements exist.
 */
function extractEstimateSizing(estimateData) {
  const data = parseJsonObject(estimateData);
  const inp = parseJsonObject(data.inputs);
  const eng = parseJsonObject(data.engineInputs);
  const engSingle = parseJsonObject(data.engineInput);
  const draftEng = parseJsonObject(data.automation?.draftEstimateAutomation?.engineInput);
  const reqProf = parseJsonObject(data.engineRequest?.profile);
  const prop = parseJsonObject(data.property);
  const resProp = parseJsonObject(data.result?.property);
  const engProp = parseJsonObject(data.engineResult?.property);
  const lawnMeta = parseJsonObject(data.result?.results?.lawnMeta || data.result?.lawnMeta || data.lawnMeta);
  const confirmedLawn = confirmedLawnSqftFromEstimate(data)?.sqft ?? null;

  const out = {};
  setBoundedField(out, 'homeSqFt', [
    inp.homeSqFt, inp.footprint, eng.homeSqFt, eng.footprint, engSingle.homeSqFt, engSingle.footprint,
    draftEng.homeSqFt, draftEng.footprint, reqProf.homeSqFt, reqProf.footprint,
    prop.homeSqFt, prop.livingAreaSqFt, prop.footprintSqFt, prop.footprint,
    resProp.homeSqFt, resProp.livingAreaSqFt, resProp.footprint,
    engProp.homeSqFt, engProp.livingAreaSqFt, engProp.footprint,
  ]);
  const [quoteInputs, quoteProfiles] = [[inp, eng, engSingle, draftEng, reqProf], [prop, resProp, engProp]];
  setBoundedField(out, 'groundSqFt', groundFloorSizes(quoteInputs, quoteProfiles));
  // For visit minutes only: the closeout dosage hints read `perimeterFt`, and a quote's number never sets a spray amount.
  setBoundedField(out, 'visitPerimeterFt', measuredPerimeters(quoteInputs, quoteProfiles));
  setBoundedField(out, 'baitStations', [quotedBaitStations(data)]);
  setBoundedField(out, 'turfSqFt', [
    confirmedLawn, reqProf.measuredTurfSf, reqProf.lawnSqFt,
    inp.measuredTurfSf, inp.lawnSqFt, inp.turfSf, eng.measuredTurfSf, eng.lawnSqFt, eng.turfSf,
    engSingle.measuredTurfSf, engSingle.lawnSqFt, draftEng.measuredTurfSf, draftEng.lawnSqFt, draftEng.turfSf,
    prop.turfSf, prop.lawnSqFt, resProp.turfSf, resProp.lawnSqFt, engProp.turfSf, engProp.lawnSqFt,
    lawnMeta.lsf, lawnMeta.turfSf,
  ]);
  setBoundedField(out, 'bedSqFt', [
    inp.bedArea, inp.bedSqFt, inp.ornamentalBedSqFt, eng.bedArea, eng.bedSqFt,
    engSingle.bedArea, engSingle.bedSqFt, draftEng.bedArea, draftEng.bedSqFt, draftEng.ornamentalBedSqFt,
    reqProf.bedArea, reqProf.estimatedBedAreaSf,
    prop.bedArea, prop.bedSqFt, resProp.bedArea, engProp.bedArea,
  ]);
  setBoundedField(out, 'atticSqFt', [
    inp.atticSqFt, inp.atticSf, eng.atticSqFt, eng.atticSf, draftEng.atticSqFt, draftEng.atticSf,
    reqProf.atticSqFt, prop.atticSqFt, prop.atticSf, resProp.atticSqFt, engProp.atticSqFt,
  ]);
  setBoundedField(out, 'mosquitoSqFt', [
    inp.mosquitoTreatableSqFt, inp.treatableSqFt, eng.mosquitoTreatableSqFt,
    draftEng.mosquitoTreatableSqFt, draftEng.treatableSqFt, reqProf.mosquitoTreatableSqFt,
    prop.mosquitoTreatableSqFt, resProp.mosquitoTreatableSqFt, engProp.mosquitoTreatableSqFt,
  ]);
  const shrubVisit = quotedShrubVisit(data, [eng, engSingle, draftEng, inp]);
  setBoundedField(out, 'palmCount', [
    ...shrubVisit.palmCounts, inp.palmCount, eng.palmCount, draftEng.palmCount, reqProf.palmCount, prop.palmCount, resProp.palmCount, engProp.palmCount,
  ]);
  setBoundedField(out, 'palmTreatmentCount', [quotedPalmTreatmentCount(data, inp, eng, draftEng)]);
  setBoundedField(out, 'treeCount', [
    inp.treeCount, eng.treeCount, draftEng.treeCount, reqProf.treeCount, prop.treeCount, resProp.treeCount, engProp.treeCount,
  ]);

  setBoundedField(out, 'shrubAccessMinutes', [shrubVisit.accessMinutes]);

  return Object.keys(out).length ? out : null;
}

function reviewedOrFallback(reviewedVal, fallbacks, bounds) {
  if (reviewedVal === 0) return null;
  return firstBoundedInt([reviewedVal, ...fallbacks], bounds);
}

/**
 * Resolve highest-trust property measurements for a `customer_properties` row.
 * Reuses `reviewedAreas` so reviewer metadata & column agreement are enforced.
 */
function sizingFromPropertyRow(propertyRow, turfProfileSqft = null) {
  if (!propertyRow || typeof propertyRow !== 'object') return null;
  const saved = parseJsonObject(propertyRow.service_area_measurements);
  const key = addressKey(propertyRow);
  const sameKey = Boolean(key && saved.addressKey === key);
  const areas = reviewedAreas(propertyRow);
  const est = sameKey && isObj(saved.estimateSizing) ? saved.estimateSizing : {};

  const out = {};
  const turfSqFt = reviewedOrFallback(areas.lawn?.sqft, [turfProfileSqft, propertyRow.property_sqft, est.turfSqFt], BOUNDS.turfSqFt);
  if (turfSqFt !== null) out.turfSqFt = turfSqFt;

  const bedSqFt = reviewedOrFallback(areas.beds?.sqft, [propertyRow.bed_sqft, est.bedSqFt], BOUNDS.bedSqFt);
  if (bedSqFt !== null) out.bedSqFt = bedSqFt;

  const mosquitoSqFt = reviewedOrFallback(areas.mosquito?.sqft, [est.mosquitoSqFt], BOUNDS.mosquitoSqFt);
  if (mosquitoSqFt !== null) out.mosquitoSqFt = mosquitoSqFt;

  const homeSqFt = boundedInt(est.homeSqFt, BOUNDS.homeSqFt);
  if (homeSqFt !== null) out.homeSqFt = homeSqFt;

  setBoundedField(out, 'groundSqFt', [est.groundSqFt]);
  setBoundedField(out, 'baitStations', [est.baitStations]);
  setBoundedField(out, 'visitPerimeterFt', [est.visitPerimeterFt]);

  const atticSqFt = boundedInt(est.atticSqFt, BOUNDS.atticSqFt);
  if (atticSqFt !== null) out.atticSqFt = atticSqFt;

  const palmCount = firstBoundedInt([propertyRow.palm_count, est.palmCount], BOUNDS.palmCount);
  if (palmCount !== null) out.palmCount = palmCount;

  const palmTreatmentCount = boundedInt(est.palmTreatmentCount, BOUNDS.palmTreatmentCount);
  if (palmTreatmentCount !== null) out.palmTreatmentCount = palmTreatmentCount;

  const treeCount = boundedInt(est.treeCount, BOUNDS.treeCount);
  if (treeCount !== null) out.treeCount = treeCount;

  setBoundedField(out, 'shrubAccessMinutes', [est.shrubAccessMinutes]);

  return Object.keys(out).length ? out : null;
}

function partialAddressMatches(parsed, property) {
  const parsedBase = addressKey({
    address_line1: parsed.address_line1,
    address_line2: parsed.address_line2 || null,
    city: null,
    zip: null,
  });
  const propBase = addressKey({
    address_line1: property.address_line1,
    address_line2: property.address_line2 || null,
    city: null,
    zip: null,
  });
  if (!parsedBase || parsedBase !== propBase) return false;
  const pZip = normalizeZip(parsed.zip);
  const propZip = normalizeZip(property.zip);
  const pCity = normStreet(parsed.city);
  const propCity = normStreet(property.city);
  if (pZip && propZip && pZip !== propZip) return false;
  if (pCity && propCity && pCity !== propCity) return false;
  if (pZip || pCity) {
    return Boolean((pZip && propZip && pZip === propZip) || (pCity && propCity && pCity === propCity));
  }
  return true;
}

function sameEstimateAddress(estimateAddress, property) {
  if (!estimateAddress || !String(estimateAddress).trim()) return true;
  const { parseEstimateAddress } = require('./estimate-property-linkage');
  const parsed = parseEstimateAddress(estimateAddress);
  if (!parsed || !parsed.address_line1) return false;
  if (parsed.partial) return partialAddressMatches(parsed, property);
  const estKey = addressKey({
    address_line1: parsed.address_line1,
    address_line2: parsed.address_line2 || null,
    city: parsed.city || null,
    zip: parsed.zip || null,
  });
  return Boolean(estKey && estKey === addressKey(property));
}

function sizingValuesEqual(a, b) {
  if (!isObj(a) || !isObj(b)) return false;
  return Object.keys(BOUNDS).every((k) => (a[k] ?? null) === (b[k] ?? null));
}

function resolveTargetProperty(props, { propertyId = null, estimateAddress = null } = {}) {
  if (propertyId) {
    const byId = props.find((p) => String(p.id) === String(propertyId));
    if (!byId) return { reason: 'address_mismatch', target: null };
    if (estimateAddress && !sameEstimateAddress(estimateAddress, byId)) return { reason: 'address_mismatch', target: null };
    return { reason: null, target: byId };
  }
  if (estimateAddress) {
    const matches = props.filter((p) => sameEstimateAddress(estimateAddress, p));
    return matches.length === 1 ? { reason: null, target: matches[0] } : { reason: 'address_mismatch', target: null };
  }
  const target = props.length === 1 ? props[0] : null;
  return target ? { reason: null, target } : { reason: 'address_mismatch', target: null };
}

function mergeSizingFields(prevSizing, nextSizing, preferExisting = false) {
  const out = {};
  for (const key of Object.keys(BOUNDS)) {
    const prevVal = prevSizing?.[key] ?? null;
    const nextVal = nextSizing?.[key] ?? null;
    const chosen = preferExisting ? (prevVal ?? nextVal) : (nextVal ?? prevVal);
    if (chosen !== null) out[key] = chosen;
  }
  return out;
}

function unseenSizingFields(sizing, seenSet) {
  if (!seenSet || !seenSet.size) return sizing;
  const out = {};
  for (const [k, v] of Object.entries(sizing)) {
    if (!seenSet.has(k)) out[k] = v;
  }
  return Object.keys(out).length ? out : null;
}

function recordSeenFields(seenFieldsByProperty, propertyId, sizing) {
  if (!seenFieldsByProperty || propertyId == null || !sizing) return;
  const pid = String(propertyId);
  if (!seenFieldsByProperty.has(pid)) seenFieldsByProperty.set(pid, new Set());
  const set = seenFieldsByProperty.get(pid);
  for (const k of Object.keys(sizing)) set.add(k);
}

function buildSyncedMeasurements(target, sizing, estimateId, { preferExistingFields = false } = {}) {
  const key = addressKey(target);
  if (!key) return { skipReason: 'no_address_key' };
  const existing = parseJsonObject(target.service_area_measurements);
  const sameKey = existing.addressKey === key;
  const prevSizing = sameKey && isObj(existing.estimateSizing) ? existing.estimateSizing : {};
  const merged = mergeSizingFields(prevSizing, sizing, preferExistingFields);
  if (sameKey && isObj(existing.estimateSizing) && sizingValuesEqual(prevSizing, merged)) {
    return { skipReason: 'already_synced' };
  }
  const sourceEstimateId = preferExistingFields
    ? (prevSizing.sourceEstimateId || estimateId || null)
    : (estimateId || prevSizing.sourceEstimateId || null);
  return {
    merged,
    nextMeasurements: {
      ...(sameKey ? existing : {}),
      addressKey: key,
      estimateSizing: {
        ...merged,
        ...(sourceEstimateId ? { sourceEstimateId } : {}),
        syncedAt: new Date().toISOString(),
      },
    },
  };
}

async function lockAndMergeMeasurements(conn, {
  targetId, customerId, expectedAddressKey, sizing, estimateId, dryRun, preferExistingFields = false,
}) {
  const runWrite = async (trx) => {
    let q = trx('customer_properties').where({ id: targetId, customer_id: customerId, active: true });
    if (!dryRun && typeof q.forUpdate === 'function') q = q.forUpdate();
    const fresh = (typeof q.first === 'function' ? await q.first('*') : (await q.select('*'))?.[0]) || null;
    if (!fresh) return { status: 'skipped', reason: 'no_active_property' };
    if (expectedAddressKey && addressKey(fresh) !== expectedAddressKey) {
      return { status: 'skipped', reason: 'address_mismatch', propertyId: fresh.id };
    }
    const { skipReason, merged, nextMeasurements } = buildSyncedMeasurements(
      fresh, sizing, estimateId, { preferExistingFields },
    );
    if (skipReason) return { status: 'skipped', reason: skipReason, propertyId: fresh.id };
    if (!dryRun) {
      await trx('customer_properties')
        .where({ id: fresh.id })
        .update({ service_area_measurements: JSON.stringify(nextMeasurements), updated_at: trx.fn.now() });
    }
    return { status: dryRun ? 'would_update' : 'updated', propertyId: fresh.id, sizing: merged };
  };
  if (!dryRun && !conn.isTransaction && typeof conn.transaction === 'function') {
    return conn.transaction(runWrite);
  }
  return runWrite(conn);
}

async function applyTargetSizing(conn, {
  target, customerId, sizing, estimateId, dryRun, skipPropertyIds, preferExistingFields, seenFieldsByProperty,
}) {
  if (skipPropertyIds && skipPropertyIds.has(String(target.id))) {
    return { status: 'skipped', reason: 'already_synced', propertyId: target.id };
  }
  const sizingToApply = unseenSizingFields(sizing, seenFieldsByProperty?.get(String(target.id)));
  if (!sizingToApply) return { status: 'skipped', reason: 'already_synced', propertyId: target.id };

  const expectedAddressKey = addressKey(target);
  if (!expectedAddressKey) return { status: 'skipped', reason: 'no_address_key', propertyId: target.id };

  const res = await lockAndMergeMeasurements(conn, {
    targetId: target.id, customerId, expectedAddressKey, sizing: sizingToApply, estimateId, dryRun, preferExistingFields,
  });
  if (res.status === 'updated' || res.status === 'would_update' || res.reason === 'already_synced') {
    recordSeenFields(seenFieldsByProperty, target.id, sizingToApply);
  }
  return res;
}

/**
 * Copy `estimateSizing` onto a matching active `customer_properties` row under
 * `service_area_measurements.estimateSizing` inside a row lock without touching
 * `property_sqft`, `bed_sqft`, `areas`, or `fertilizerMap`.
 */
async function syncPropertySizingFromEstimate(conn, {
  customerId, propertyId = null, estimateId = null, estimateData, estimateAddress = null,
  dryRun = false, skipPropertyIds = null, preferExistingFields = false, seenFieldsByProperty = null,
} = {}) {
  try {
    if (!conn || !customerId) return { status: 'skipped', reason: 'missing_customer' };
    const sizing = extractEstimateSizing(estimateData);
    if (!sizing) return { status: 'skipped', reason: 'no_measurements' };

    const runSync = async (c) => {
      const props = await c('customer_properties')
        .where({ customer_id: customerId, active: true })
        .select('id', 'customer_id', 'is_primary', 'address_line1', 'address_line2', 'city', 'state', 'zip', 'service_area_measurements');
      if (!props.length) return { status: 'skipped', reason: 'no_active_property' };

      const { reason, target } = resolveTargetProperty(props, { propertyId, estimateAddress });
      if (!target) return { status: 'skipped', reason };

      return applyTargetSizing(c, {
        target, customerId, sizing, estimateId, dryRun, skipPropertyIds, preferExistingFields, seenFieldsByProperty,
      });
    };

    if (conn.isTransaction && typeof conn.transaction === 'function') {
      return await conn.transaction((sp) => runSync(sp));
    }
    return await runSync(conn);
  } catch (err) {
    logger.warn(`[property-sizing-sync] sync skipped customer=${customerId} code=${errCode(err)}`);
    return { status: 'error', reason: errCode(err) };
  }
}

async function readSizingTables(conn, customerIds) {
  const query = async (c) => {
    const props = await c('customer_properties')
      .whereIn('customer_id', customerIds)
      .where({ active: true })
      .select(
        'id', 'customer_id', 'is_primary', 'address_line1', 'address_line2', 'city', 'state', 'zip',
        'property_sqft', 'bed_sqft', 'palm_count', 'linear_ft_perimeter', 'property_type', 'service_area_measurements',
      );
    const turfs = await c('customer_turf_profiles')
      .whereIn('customer_id', customerIds)
      .select('customer_id', 'lawn_sqft');
    const customers = await c('customers')
      .whereIn('id', customerIds)
      .select('id', 'address_line1', 'address_line2', 'city', 'zip');
    return { props, turfs, customers };
  };
  if (conn.isTransaction && typeof conn.transaction === 'function') {
    return conn.transaction((savepoint) => query(savepoint));
  }
  return query(conn);
}

function indexSizingTables({ props, turfs, customers }) {
  const turfByCustomer = new Map();
  for (const t of (turfs || [])) {
    if (t?.customer_id != null && t.lawn_sqft != null) turfByCustomer.set(String(t.customer_id), t.lawn_sqft);
  }
  const customerById = new Map();
  for (const c of (customers || [])) {
    if (c?.id != null) customerById.set(String(c.id), c);
  }
  const propsByCustomer = new Map();
  const propById = new Map();
  for (const p of (props || [])) {
    if (!p) continue;
    propById.set(String(p.id), p);
    const cid = String(p.customer_id);
    if (!propsByCustomer.has(cid)) propsByCustomer.set(cid, []);
    propsByCustomer.get(cid).push(p);
  }
  return { turfByCustomer, customerById, propsByCustomer, propById };
}

function resolvePropertyForStopRow(row, propsByCustomer, propById) {
  if (row.property_id) {
    const byId = propById.get(String(row.property_id)) || null;
    return byId && String(byId.customer_id) === String(row.customer_id) ? byId : null;
  }
  const list = propsByCustomer.get(String(row.customer_id)) || [];
  if (row.service_address_line1 && String(row.service_address_line1).trim()) {
    const stamped = {
      address_line1: row.service_address_line1,
      address_line2: row.service_address_line2 || null,
      city: row.service_address_city || null,
      zip: row.service_address_zip || null,
    };
    const key = addressKey(stamped);
    if (key) {
      const exact = list.filter((p) => addressKey(p) === key);
      if (exact.length === 1) return exact[0];
    }
    if (!stamped.city || !stamped.zip) {
      const partial = list.filter((p) => partialAddressMatches(stamped, p));
      if (partial.length === 1) return partial[0];
    }
    return null;
  }
  return list.find((p) => p.is_primary) || (list.length === 1 ? list[0] : null);
}

function reviewedZeroKeys(prop) {
  const areas = reviewedAreas(prop);
  const out = new Set();
  if (areas.lawn?.sqft === 0) out.add('turfSqFt');
  if (areas.beds?.sqft === 0) out.add('bedSqFt');
  if (areas.mosquito?.sqft === 0) out.add('mosquitoSqFt');
  return out;
}

function attachSizingToRow(row, { turfByCustomer, customerById, propsByCustomer, propById }) {
  if (!row?.customer_id) return null;
  const prop = resolvePropertyForStopRow(row, propsByCustomer, propById);
  if (!prop) return null;
  const cid = String(row.customer_id);
  const turfSqft = prop.is_primary && sameCustomerAddress(customerById.get(cid), prop)
    ? (turfByCustomer.get(cid) ?? null)
    : null;
  const sizing = sizingFromPropertyRow(prop, turfSqft);
  if (sizing) row.property_sizing = sizing;
  return { prop, excluded: reviewedZeroKeys(prop) };
}

async function readHoldEstimates(conn, estimateIds) {
  const query = (c) => c('estimates').whereIn('id', estimateIds).select('id', 'address', 'estimate_data');
  if (conn.isTransaction && typeof conn.transaction === 'function') {
    return conn.transaction((savepoint) => query(savepoint));
  }
  return query(conn);
}

function estimateMatchesStopAddress(est, row, customer) {
  if (row.customer_id == null || String(row.customer_id).trim() === '') return true;
  if (!est.address || !String(est.address).trim()) return true;
  const stopAddr = row.service_address_line1 && String(row.service_address_line1).trim()
    ? {
      address_line1: row.service_address_line1,
      address_line2: row.service_address_line2 || null,
      city: row.service_address_city || null,
      zip: row.service_address_zip || null,
    }
    : customer;
  return Boolean(stopAddr && stopAddr.address_line1 && sameEstimateAddress(est.address, stopAddr));
}

function isInitialEstimateStop(row) {
  return Object.hasOwn(row, 'recurring_parent_id')
    && row.recurring_parent_id == null
    && row.is_callback !== true
    && row.followup_included !== true;
}

function applyHoldEstimateRow(row, entry, meta, customerById) {
  const isHold = row.customer_id == null || String(row.customer_id).trim() === '';
  if (isHold || isInitialEstimateStop(row)) row.is_new_visit = true;
  if (!entry || !entry.sizing) return;
  const fallbackRef = row.property_id ? null : (customerById?.get(String(row.customer_id)) || null);
  const addrRef = isHold ? null : (meta?.prop || fallbackRef);
  if (!estimateMatchesStopAddress(entry.est, row, addrRef)) return;
  const filtered = unseenSizingFields(entry.sizing, meta?.excluded);
  if (!filtered) return;
  const merged = mergeSizingFields(row.property_sizing || {}, filtered, true);
  if (filtered.palmTreatmentCount != null) merged.palmTreatmentCount = filtered.palmTreatmentCount;
  if (Object.keys(merged).length) row.property_sizing = merged;
}

async function attachHoldEstimateSizing(conn, fallbackRows, customerById, rowMeta) {
  const estimateIds = [...new Set(
    fallbackRows.map((r) => String(r.source_estimate_id || '').trim()).filter(Boolean),
  )];
  if (!estimateIds.length) return;
  const estimates = await readHoldEstimates(conn, estimateIds);
  const byId = new Map();
  for (const est of (estimates || [])) {
    if (!est || est.id == null) continue;
    const sizing = extractEstimateSizing(est.estimate_data);
    if (sizing) byId.set(String(est.id), { est, sizing });
  }
  for (const row of fallbackRows) {
    applyHoldEstimateRow(row, byId.get(String(row.source_estimate_id)), rowMeta?.get(row) || null, customerById);
  }
}

const isRodentBait = (name) => /rodent.*bait/i.test(name) && !/commercial/i.test(name);
const isLawn = (name) => /lawn|turf/i.test(name);
const isPest = (name) => /pest/i.test(name) && !/rodent|re-?service/i.test(name) && !isOneTimeLawnName(name);
// A visit still being tried has a stand-in id ('__candidate__') the database cannot compare.
const isBooked = (id) => /^[0-9a-f-]{36}$/i.test(id || '');
const addFacts = (row, facts) => { row.property_sizing = { ...row.property_sizing, ...facts }; };

// The distance around a home for its pest and termite station minutes: measured, else from the ground floor the property lookup has. A condo keeps the
// flat minutes its quote was costed with, whatever its building measures.
async function attachGroundSizes(conn, rows, rowMeta) {
  const { addressKey: lookupKey, getStoredGroundSizes } = require('./property-lookup/lookup-cache');
  const whole = ({ address_line1: street, property_type: type }) => street && !/condo/i.test(type || '');
  const homes = rows.filter((row) => (isPest(row.service_type || '') || isTermiteCheck(row.service_type)) && whole(rowMeta.get(row)?.prop || {})).map((row) => {
    const { address_line1: street, address_line2: unit, city, state, zip } = rowMeta.get(row).prop;
    return { row, hash: lookupKey([[street, unit].filter(Boolean).join(' '), city, state || 'FL', zip].filter(Boolean).join(', ')).hash };
  });
  if (!homes.length) return;
  const sizes = await savepointRead(conn, (c) => getStoredGroundSizes(c, [...new Set(homes.map(({ hash }) => hash))]));
  for (const { row, hash } of homes) {
    const found = sizes.get(hash) || {};
    const perimeterFt = positiveFeet(rowMeta.get(row).prop.linear_ft_perimeter) ?? row.property_sizing?.visitPerimeterFt ?? found.perimeterFt;
    const groundSqFt = row.property_sizing?.groundSqFt ?? boundedInt(found.groundSqFt, BOUNDS.groundSqFt);
    if (perimeterFt || groundSqFt) addFacts(row, { ...(groundSqFt ? { groundSqFt } : {}), ...(perimeterFt ? { perimeterFt } : {}) });
  }
}

// The station map is the main home's: another property of the same customer goes by its own quote and size.
const isMainHome = (row, place) => (place ? place.prop.is_primary !== false : !row.property_id && !row.service_address_line1);

// A termite check's stations: those on the home's map on the visit's day, else the count a new quote gives the feet of wall around it.
async function attachTermiteStations(conn, rows, rowMeta) {
  const checks = rows.filter((row) => row.customer_id && isTermiteCheck(row.service_type));
  if (!checks.length) return;
  const { stationRowsOnVisitDay } = require('./termite-stations');
  const { countNewQuoteStations } = require('./pricing-engine/service-pricing');
  const { calculatePerimeter } = require('./pricing-engine/property-calculator');
  const mapped = await savepointRead(conn, (c) => c('termite_stations').whereIn('customer_id', [...new Set(checks.map((row) => row.customer_id))])
    .where({ program: 'termite' }).select('customer_id', 'is_active', 'created_at', 'retired_at'));
  for (const row of checks) {
    const own = isMainHome(row, rowMeta.get(row)) ? mapped.filter((station) => String(station.customer_id) === String(row.customer_id)) : [];
    const { perimeterFt, visitPerimeterFt, groundSqFt } = row.property_sizing || {};
    const wallFt = perimeterFt || visitPerimeterFt || (groundSqFt && calculatePerimeter(groundSqFt));
    const termiteStations = stationRowsOnVisitDay(own, dateOnlyString(row.scheduled_date)).length || (wallFt && countNewQuoteStations(wallFt));
    if (termiteStations) addFacts(row, { termiteStations });
  }
}

// A lawn visit's stored pattern and its date decide spreader or sprayer (scheduling/lawn-visit-method.js). Few schedule reads carry the
// pattern, and the route simulations' own rows drop the date.
async function attachLawnPatterns(conn, rows) {
  const lawns = rows.filter((row) => row.id && isLawn(row.service_type || '') && row.property_sizing?.turfSqFt);
  if (!lawns.length) return;
  const stored = await savepointRead(conn, (c) => c('scheduled_services').whereIn('id', lawns.map((row) => row.id).filter(isBooked)).select('id', 'recurring_pattern', 'scheduled_date'));
  const byId = new Map(stored.map((visit) => [String(visit.id), visit]));
  for (const row of lawns) {
    const { recurring_pattern: lawnPattern, scheduled_date: lawnDate } = byId.get(String(row.id)) || {};
    const date = dateOnlyString(row.scheduled_date || lawnDate);
    addFacts(row, { ...(lawnPattern ? { lawnPattern } : {}), ...(date ? { lawnDate: date } : {}) });
  }
}

const VISIT_PLACE = ['id', 'customer_id', 'property_id', 'technician_id', 'service_address_line1', 'service_address_line2',
  'service_address_city', 'service_address_zip', 'scheduled_date', 'service_type'].map((column) => `scheduled_services.${column}`);
const NOT_DONE = ['cancelled', 'skipped', 'rescheduled', 'no_show'];
const CUSTOMER_PLACE = ['address_line1', 'address_line2', 'city', 'zip'].map((column) => `customers.${column} as customer_${column}`);

// A bait visit's minutes: the stations on the home's map on the visit's day (else its quote's), whether the same technician has a pest
// visit at that home that day, and whether it installs them: no station on the map before that day and no other bait visit there before it. A row may lack
// its date, technician or address; the stored visit fills those in.
async function attachBaitFacts(conn, rows, rowMeta) {
  const bait = rows.filter((row) => row.customer_id && isRodentBait(row.service_type || ''));
  if (!bait.length) return;
  const { stationRowsOnVisitDay } = require('./termite-stations');
  const { samePlace } = require('./auto-dispatch/current-conflict');
  const { excludeHeld } = require('./visit-hold');
  const customerIds = [...new Set(bait.map((row) => row.customer_id))];
  const [stations, booked] = await savepointRead(conn, async (c) => {
    const visits = () => c('scheduled_services').leftJoin('customers', 'scheduled_services.customer_id', 'customers.id').select(...VISIT_PLACE, ...CUSTOMER_PLACE);
    const own = await visits().whereIn('scheduled_services.id', bait.map((row) => row.id).filter(isBooked));
    const days = [...new Set([...bait, ...own].map((row) => dateOnlyString(row.scheduled_date)).filter(Boolean))];
    return [
      await c('termite_stations').whereIn('customer_id', customerIds).where({ program: 'rodent' }).select('customer_id', 'is_active', 'created_at', 'retired_at'),
      { own, earlier: await excludeHeld(visits()).whereIn('scheduled_services.customer_id', customerIds)
        // Bait booked as its own visit, or inside another one.
        .where((q) => q.where('scheduled_services.service_type', 'ilike', '%rodent%bait%')
          .orWhereIn('scheduled_services.id', c('scheduled_service_addons').where('service_name', 'ilike', '%rodent%bait%').select('scheduled_service_id')))
        .whereNotIn('scheduled_services.status', NOT_DONE),
      sameDays: await excludeHeld(visits()).whereIn('scheduled_services.customer_id', customerIds).whereIn('scheduled_services.scheduled_date', days)
        .whereNotIn('scheduled_services.status', NOT_DONE) },
    ];
  });
  const pest = booked.sameDays.filter((row) => isPest(row.service_type || ''));
  for (const row of bait) {
    const stored = booked.own.find(({ id }) => String(id) === String(row.id));
    const visit = { ...row, ...stored, technician_id: row.technician_id ?? stored?.technician_id, scheduled_date: row.scheduled_date || stored?.scheduled_date };
    const day = dateOnlyString(visit.scheduled_date);
    const own = !isMainHome(row, rowMeta.get(row)) ? [] : stations.filter((station) => String(station.customer_id) === String(row.customer_id));
    const baitStations = boundedInt(stationRowsOnVisitDay(own, day).length, BOUNDS.baitStations);
    const here = (other) => String(other.customer_id) === String(visit.customer_id) && samePlace(other, visit);
    const baitWithPest = pest.some((other) => dateOnlyString(other.scheduled_date) === day
      && (other.technician_id ?? null) === (visit.technician_id ?? null) && here(other));
    const baitInstall = !own.some((station) => etDateString(new Date(station.created_at)) < day)
      && !booked.earlier.some((other) => String(other.id) !== String(row.id) && dateOnlyString(other.scheduled_date) < day && here(other));
    addFacts(row, { ...(baitStations ? { baitStations } : {}), ...(baitInstall ? { baitInstall } : {}), baitWithPest, baitDay: day });
  }
}

/** The bait visit as it would be on `day` with `beside`, the technician's other visits at that home. */
function baitVisitBeside(visit, day, beside) {
  if (visit.property_sizing?.baitWithPest === undefined) return visit;
  return { ...visit, property_sizing: { ...visit.property_sizing, baitDay: day, baitWithPest: beside.some((other) => isPest(other.service_type || '')) } };
}

/**
 * The services booked inside each visit (`scheduled_service_addons`), as visits of their own at the same home and day, so each one is
 * sized and planned by the rules its own visit would have (owner 2026-12-26).
 */
async function readAddOnVisits(conn, rows) {
  const visits = rows.filter((row) => row && isBooked(row.id) && !row.property_sizing?.addOnVisits);
  if (!visits.length) return [];
  const lines = await savepointRead(conn, (c) => c('scheduled_service_addons').whereIn('scheduled_service_id', [...new Set(visits.map((row) => row.id))])
    .orderBy('id').select('scheduled_service_id', 'service_name', 'recurring_pattern'));
  // One visit can be here twice: as booked, and as the visit being moved.
  return visits.flatMap((visit) => lines.filter((line) => String(line.scheduled_service_id) === String(visit.id)).map((line) => {
    const { property_sizing: _sizing, notes: _notes, is_callback: _callback, followup_included: _followUp, ...place } = visit;
    return { visit, addOn: { ...place, service_type: line.service_name, ...(line.recurring_pattern ? { recurring_pattern: line.recurring_pattern } : {}) } };
  }));
}

// They ride on the visit's sizing, the one field every copy of a route stop keeps.
function putAddOnsOnVisits(found) {
  for (const { visit, addOn } of found) {
    const inside = [visit, ...found.filter((other) => other.visit === visit).map((other) => other.addOn)];
    if (isRodentBait(addOn.service_type) && inside.some((line) => isPest(line.service_type || ''))) addFacts(addOn, { baitPestInside: true });
  }
  for (const { visit, addOn } of found) {
    const { service_type, is_recurring, is_new_visit, recurring_pattern, property_sizing } = addOn;
    addFacts(visit, { addOnVisits: [...(visit.property_sizing?.addOnVisits || []), { service_type, is_recurring, is_new_visit, recurring_pattern, property_sizing }] });
    if (isRodentBait(visit.service_type || '') && isPest(service_type)) addFacts(visit, { baitPestInside: true });
  }
}

/** The services inside each visit, without home sizes: for reads that plan every visit at its flat time (fail-open). */
async function attachAddOnVisits(conn, rows) {
  if (!conn || !Array.isArray(rows) || !rows.length) return rows;
  try {
    putAddOnsOnVisits(await readAddOnVisits(conn, rows));
  } catch (err) {
    logger.warn(`[property-sizing-sync] add-on load failed code=${errCode(err)}`);
  }
  return rows;
}

/**
 * Batch-attach `row.property_sizing` onto scheduled_services stop rows (fail-open).
 * Matches `row.property_id` first, then stamped `service_address_*`, else primary;
 * customerless live holds and unsized fields fill from `source_estimate_id`.
 * The services booked inside a visit are sized with it and ride on `property_sizing.addOnVisits`.
 */
async function attachPropertySizing(conn, rows) {
  if (!conn || !Array.isArray(rows) || !rows.length) return rows;
  const unsized = rows.filter((r) => r && !r.property_sizing);
  const addOns = await readAddOnVisits(conn, rows).catch((err) => {
    logger.warn(`[property-sizing-sync] add-on load failed code=${errCode(err)}`);
    return [];
  });
  const pending = [...rows, ...addOns.map(({ addOn }) => addOn)];
  const initialUnsized = new Set([...unsized, ...addOns.map(({ addOn }) => addOn)]);
  const customerPending = pending.filter(
    (r) => initialUnsized.has(r) && r.customer_id != null && String(r.customer_id).trim() !== '',
  );
  try {
    let customerById = null;
    const rowMeta = new Map();
    if (customerPending.length) {
      const customerIds = [...new Set(customerPending.map((r) => r.customer_id))];
      const indexes = indexSizingTables(await readSizingTables(conn, customerIds));
      customerById = indexes.customerById;
      for (const row of customerPending) rowMeta.set(row, attachSizingToRow(row, indexes));
    }
    const estimateFallbackPending = pending.filter(
      (r) => initialUnsized.has(r) && r.source_estimate_id != null && String(r.source_estimate_id).trim() !== '',
    );
    if (estimateFallbackPending.length) {
      await attachHoldEstimateSizing(conn, estimateFallbackPending, customerById, rowMeta);
    }
    await attachGroundSizes(conn, customerPending, rowMeta);
    await attachTermiteStations(conn, customerPending, rowMeta);
    await attachBaitFacts(conn, customerPending, rowMeta);
    await attachLawnPatterns(conn, [...initialUnsized].filter((r) => r));
  } catch (err) {
    logger.warn(`[property-sizing-sync] batch load failed code=${errCode(err)}`);
  }
  putAddOnsOnVisits(addOns);
  return rows;
}

module.exports = {
  extractEstimateSizing,
  sizingFromPropertyRow,
  syncPropertySizingFromEstimate,
  attachPropertySizing,
  attachAddOnVisits,
  baitVisitBeside,
  _internals: { BOUNDS, boundedInt, parseJsonObject, sameEstimateAddress, sizingValuesEqual },
};
