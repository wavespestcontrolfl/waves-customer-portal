'use strict';

/**
 * Free public-record facts for every customer's home (owner 2026-12-30: "Yes" to county sizes, "I like a lot of these"
 * to the rest). An hourly pass reads each active home from the county parcel map and property record, the FEMA flood
 * map, the state water map, the synced pool permits and the public building outlines, and keeps the answer in
 * customer_properties.county_facts. It works from the home's row, so it does not matter how the customer was added.
 *
 * No paid lookup, no AI, nothing sent. It never writes a size a person can enter: the facts have their own column and
 * every reader puts them last. GATE_COUNTY_HOME_FACTS turns the pass and the reading on together.
 *
 * Facts are kept only when the parcel's own house number and street are the home's. Sizes are kept only when they are
 * one home's: a unit in a shared building gets none. Logs carry counts only (PII rule).
 */

const db = require('../models/db');
const logger = require('./logger');
const { gateEnvValue } = require('../config/feature-gates');
const { addressKey } = require('./customer-properties');

const BATCH = 40;
const PAUSE_MS = 1000; // county sites: one home at a time, slowly
const OUTAGES_BEFORE_STOP = 3;
const DAY_MS = 86400000;
const RECHECK_DAYS = Object.freeze({ matched: 180, partial: 7, no_match: 30 });
const OUTAGE_RETRY_MS = 6 * 3600000;
const ATTACHED_RE = /condo|town|villa|duplex|triplex|multi|apartment/i;

const countyHomeFactsLive = () => gateEnvValue('GATE_COUNTY_HOME_FACTS');
const positive = (...values) => values.map(Number).find((n) => Number.isFinite(n) && n > 0) || null;
const known = (value) => {
  const text = String(value ?? '').trim();
  return text && !/^unknown$/i.test(text) ? text : null;
};
const addressLine = (row) => [
  [row.address_line1, row.address_line2].filter(Boolean).join(' '), row.city, `${row.state || 'FL'} ${row.zip || ''}`.trim(),
].filter(Boolean).join(', ');

// The home's own parcel, or null when the map has none that is provably this address. Throws when the county did not answer.
async function parcelForHome(row, address) {
  const gis = require('./property-lookup/county-parcel-gis');
  const { _private: match } = require('./property-lookup/ai-property-lookup');
  const diag = { errors: [] };
  const found = await gis.lookupCountyParcelByPoint(Number(row.latitude), Number(row.longitude), { diag });
  if (!found) {
    if (diag.errors.length) throw new Error('county parcel map did not answer');
    return null;
  }
  const parcel = found.aggregated ? gis.unitParcelFromAggregate(found, match.leadingHouseNumber(address)) : found;
  return parcel && match.situsHouseNumberExactMatch(address, parcel.situsAddress, address) ? parcel : null;
}

function buildingFacts(parcel, record) {
  return {
    yearBuilt: positive(record?.yearBuilt, parcel.yearBuilt),
    wallType: known(record?.constructionMaterial),
    foundation: known(record?.foundationType),
    roofType: known(record?.roofType),
    use: known(parcel.landUseDescription) || known(record?.propertyType),
    units: positive(parcel.residentialUnits, record?.unitCount),
    pavedSqft: positive(parcel.imperviousAreaSf, record?.imperviousAreaSf),
    pool: parcel.poolFlag === true || record?.hasPool === true ? true : (parcel.poolFlag ?? null),
    openPoolPermit: parcel.openPoolPermit === true,
  };
}

// One home's sizes, or {} when the parcel's may be a whole building's.
function sizeFacts(row, parcel, record, facts) {
  // The unit may be typed on the street line ("104 Sample Way Apt 4"), and Charlotte gives no unit count to catch it.
  const { _private: { addressHasSubpremise } } = require('./property-lookup/ai-property-lookup');
  const shared = String(row.address_line2 || '').trim() || addressHasSubpremise(addressLine(row)) || facts.units > 1 || parcel.association
    || (record?.unitCount > 1) || record?._raw?.multiSitusParcel;
  if (shared) return {};
  return {
    homeSqft: positive(record?.squareFootage, parcel.livingAreaSqft),
    lotSqft: positive(parcel.lotSqft, record?.lotSize),
    stories: positive(record?.stories, parcel.stories),
  };
}

// The feet around a detached home from its public building outline, by the visit sheet's own trust rule. The rule needs
// the living area and the floors to check the outline against, so without both nothing is kept.
async function outlineFeet(row, parcel, facts) {
  const type = `${facts.use || ''} ${row.property_type || ''}`;
  if (!facts.homeSqft || !facts.stories || ATTACHED_RE.test(type) || /commercial/i.test(type)) return null;
  const { fetchStarterFootprint } = require('./exclusion-starter-footprint');
  const { cropBounds, buildMetricFrame } = require('./roof-imagery-geometry');
  const { trustedOutline } = require('./closeout-dosage-hints');
  const [lat, lng] = [Number(row.latitude), Number(row.longitude)];
  const [xmin, ymin, xmax, ymax] = cropBounds(lat, lng, 60);
  const outline = await fetchStarterFootprint(lat, lng, parcel.county, buildMetricFrame({ xmin, ymin, xmax, ymax }, 512, 512, lat));
  if (!outline) return null;
  const trusted = trustedOutline({ linearFtPerimeter: outline.perimeterFt, footprintSqft: outline.areaSqFt }, {
    estimateDims: {}, estimateSizing: {}, lookupDims: { homeSqFt: facts.homeSqft, stories: facts.stories },
  });
  return positive(trusted.linearFtPerimeter) ? Math.round(trusted.linearFtPerimeter) : null;
}

async function poolPermit(parcel, address) {
  if (parcel.county !== 'Manatee') return null;
  const { findSyncedPoolPermit, looseKeyFromFreeform } = require('./property-lookup/manatee-permit-sync');
  const permit = await findSyncedPoolPermit({ parcelPin: parcel.paoParcelId, looseKey: looseKeyFromFreeform(address) });
  return permit ? { issuedAt: permit.issuedAt, status: permit.status } : null;
}

/** The facts for one home. Throws only when the county map did not answer; a smaller source that is away leaves its fact out. */
async function collectCountyFacts(row) {
  const address = addressLine(row);
  const stamp = { addressKey: addressKey(row), checkedAt: new Date().toISOString() };
  const parcel = await parcelForHome(row, address);
  if (!parcel) return { ...stamp, status: 'no_match' };
  const { lookupPropertyFromCountyByParcel } = require('./property-lookup/ai-property-lookup');
  const { lookupFloodZoneByPoint } = require('./property-lookup/fema-nfhl');
  const { lookupWaterGisByParcel } = require('./property-lookup/swfwmd-water');
  const [lat, lng] = [Number(row.latitude), Number(row.longitude)];
  const [record, flood, water, permit] = await Promise.all([
    lookupPropertyFromCountyByParcel(parcel, address),
    lookupFloodZoneByPoint(lat, lng),
    lookupWaterGisByParcel({ lat, lng, polygon: parcel.polygon }),
    poolPermit(parcel, address).catch(() => null),
  ]);
  const facts = buildingFacts(parcel, record);
  Object.assign(facts, sizeFacts(row, parcel, record, facts));
  facts.linearFt = await outlineFeet(row, parcel, facts).catch(() => null);
  return {
    ...stamp, status: record && flood && water ? 'matched' : 'partial', county: parcel.county, ...facts,
    floodZone: flood?.floodZone || null, floodRisk: flood?.sfha ?? null,
    nearWater: water ? water.nearWater : null, waterType: water?.nearWater ? water.waterProximity : null, poolPermit: permit,
  };
}

/** The saved facts, while the switch is on and they are still this address's. Null otherwise. */
function savedCountyFacts(property) {
  if (!countyHomeFactsLive() || !property?.county_facts) return null;
  let facts = property.county_facts;
  if (typeof facts === 'string') { try { facts = JSON.parse(facts); } catch { return null; } }
  if (!facts || !['matched', 'partial'].includes(facts.status) || facts.addressKey !== addressKey(property)) return null;
  return facts;
}

const SHOWN = ['homeSqft', 'stories', 'linearFt', 'lotSqft', 'pavedSqft', 'units', 'yearBuilt', 'wallType', 'foundation', 'roofType',
  'pool', 'poolPermit', 'openPoolPermit', 'waterType', 'floodZone', 'floodRisk'];

/** The saved facts of each of a customer's homes, the main one first, for the customer page. [] while the switch is off. */
async function customerHomeFacts(customerId, conn = db) {
  if (!countyHomeFactsLive()) return [];
  const rows = await conn('customer_properties').where({ customer_id: customerId, active: true })
    .orderBy([{ column: 'is_primary', order: 'desc' }, { column: 'created_at' }])
    .select('id', 'is_primary', 'address_line1', 'address_line2', 'city', 'zip', 'address_key', 'county_facts');
  return rows.map((row) => ({
    propertyId: row.id,
    isPrimary: row.is_primary === true,
    address: [row.address_line1, row.address_line2].filter(Boolean).join(' '),
    ...Object.fromEntries(Object.entries(savedCountyFacts(row) || {}).filter(([key]) => SHOWN.includes(key))),
  }));
}

// Homes never checked first (newest first, so a new customer's home is done within the hour), then those due again.
// An address edit makes a home due at once: its facts carry the old address's key.
function dueHomes(conn, limit, now) {
  return conn('customer_properties as p').join('customers as c', 'c.id', 'p.customer_id')
    .where('p.active', true).where('c.active', true).whereNull('c.deleted_at')
    .whereRaw('p.latitude IS NOT NULL AND p.longitude IS NOT NULL AND p.latitude <> 0 AND p.longitude <> 0')
    .whereRaw("NULLIF(btrim(p.address_line1), '') IS NOT NULL")
    .whereRaw("(p.county_facts_next_check_at IS NULL OR p.county_facts_next_check_at <= ? OR (p.county_facts IS NOT NULL AND p.county_facts->>'addressKey' IS DISTINCT FROM p.address_key))", [now])
    .orderByRaw('p.county_facts_next_check_at ASC NULLS FIRST, p.created_at DESC')
    .limit(limit)
    .select('p.id', 'p.address_line1', 'p.address_line2', 'p.city', 'p.state', 'p.zip', 'p.latitude', 'p.longitude', 'p.property_type', 'p.address_key', 'p.county_facts');
}

// Only onto the home as it was read: an address or pin changed meanwhile is a different home. updated_at is left alone,
// because the paid backfill reads it as "someone worked on this row".
function saveFacts(conn, row, patch) {
  return conn('customer_properties')
    .where({ id: row.id, active: true, address_key: row.address_key, latitude: row.latitude, longitude: row.longitude })
    .update(patch);
}

async function sweepCountyFacts({ limit = BATCH, now = new Date(), conn = db, pauseMs = PAUSE_MS } = {}) {
  if (!countyHomeFactsLive()) return { skipped: 'gated' };
  if (require('./property-lookup/county-parcel-gis').countyParcelGisDisabled()) return { skipped: 'county_map_off' };
  const result = { checked: 0, matched: 0, partial: 0, no_match: 0, outages: 0 };
  let outagesInARow = 0;
  for (const row of await dueHomes(conn, limit, now)) {
    result.checked += 1;
    let facts;
    try {
      facts = await collectCountyFacts(row);
    } catch (err) {
      logger.warn('[county-facts] county did not answer', { error: err.code || err.name });
      result.outages += 1;
      outagesInARow += 1;
      // Facts already on file stay. The home waits, so one bad pin cannot hold the front of every run.
      await saveFacts(conn, row, { county_facts_next_check_at: new Date(now.getTime() + OUTAGE_RETRY_MS) });
      if (outagesInARow >= OUTAGES_BEFORE_STOP) break;
      continue;
    }
    outagesInARow = 0;
    result[facts.status] += 1;
    await saveFacts(conn, row, {
      county_facts: JSON.stringify({ ...facts, addressKey: row.address_key }),
      county_facts_next_check_at: new Date(now.getTime() + RECHECK_DAYS[facts.status] * DAY_MS),
    });
    if (pauseMs) await new Promise((resolve) => { setTimeout(resolve, pauseMs); });
  }
  return result;
}

module.exports = { countyHomeFactsLive, collectCountyFacts, savedCountyFacts, customerHomeFacts, sweepCountyFacts };
