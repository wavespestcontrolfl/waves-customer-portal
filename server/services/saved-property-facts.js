'use strict';

/**
 * The sizes and grass already saved for the property an estimate is for
 * (owner 2026-12-26: new estimates price from the saved sizes first, the
 * satellite only when nothing is saved). Only the linked customer's own
 * property, and only when its address, unit included, is the quoted one.
 */
const db = require('../models/db');
const logger = require('./logger');
const { estimateSavedSizesLive } = require('../config/feature-gates');
const { lawnV13NoBahiaProgram } = require('./lawn-program');
const { canonicalAddressMatches } = require('./outline-reuse');
const { grassConfirmedAfterMove, lawnSqftConfirmedAfterMove } = require('./irrigation-schedule-confirmation');
const { KNOWN_TRACK_GRASS, normalizeGrassType } = require('./lawn-grass-context');
const { reviewedAreas, sameCustomerAddress, savedPalmSizes } = require('./property-service-areas');

const MAX_AREA_SQFT = 1000000;
const MAX_PALMS = 200; // the pricer's own ceiling
const UUID_RE = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

// A grass with no program of its own right now is not offered on the estimate screen either.
const pricedGrass = (grass) => (KNOWN_TRACK_GRASS.has(grass) && !(grass === 'bahia' && lawnV13NoBahiaProgram()) ? grass : null);
const firstSize = (max, ...values) => values.map(Number).find((n) => Number.isInteger(n) && n > 0 && n <= max) || null;

// The turf profile belongs to the customer's own home, never a second property. A move keeps the same rows and stamps
// the preferences (customer-address-fanout.js), so after one only a value confirmed since describes this home: the
// plain columns are never confirmed, a review names its own address. `columns` are the rows whose plain columns count.
async function homeRecords(property, customer, conn) {
  if (!property.is_primary) return { turf: {}, columns: [property] };
  if (!sameCustomerAddress(customer, property)) return { turf: {}, columns: [] };
  const [turf, prefs] = await Promise.all([
    conn('customer_turf_profiles').where({ customer_id: customer.id, active: true }).first('lawn_sqft', 'grass_type'),
    conn('property_preferences').where({ customer_id: customer.id }).first('irrigation_home_changed_at', 'irrigation_confirmed_fields'),
  ]);
  const { irrigation_home_changed_at: movedAt } = prefs || {};
  return {
    turf: {
      lawn_sqft: lawnSqftConfirmedAfterMove(prefs || {}) ? turf?.lawn_sqft : null,
      grass_type: grassConfirmedAfterMove(prefs || {}) ? turf?.grass_type : null,
    },
    columns: movedAt ? [] : [property, customer],
  };
}

// A technician's palm count is the answer, none included. A plain column's 0 is only its default.
function palmsOf(property, columns) {
  const sizes = savedPalmSizes(property);
  if (!sizes) return firstSize(MAX_PALMS, ...columns.map((row) => row.palm_count));
  const palms = Object.values(sizes).reduce((sum, count) => sum + Number(count || 0), 0);
  return palms <= MAX_PALMS ? palms : null;
}

function factsOf(property, { turf, columns }) {
  const reviewed = reviewedAreas(property);
  const grass = [turf.grass_type, ...columns.map((row) => normalizeGrassType(row.lawn_type))].find((value) => value);
  return {
    // A home's property_sqft with no turf profile size may be an old HOUSE size (scripts/repair-house-sqft-in-lawn-mirror.js),
    // so there it does not count. A second property has no turf profile: its own column is the lawn.
    lawnSqFt: firstSize(MAX_AREA_SQFT, turf.lawn_sqft) ?? reviewed.lawn?.sqft ?? firstSize(MAX_AREA_SQFT, property.is_primary ? null : property.property_sqft),
    bedSqFt: reviewed.beds?.sqft ?? firstSize(MAX_AREA_SQFT, ...columns.map((row) => row.bed_sqft)),
    palmCount: palmsOf(property, columns),
    grassType: pricedGrass(grass),
  };
}

/** { lawnSqFt, bedSqFt, palmCount, grassType }, each null when not saved, 0 when recorded as none; null when no one property matches. */
async function loadSavedPropertyFacts({ customerId, address }, conn = db) {
  if (!UUID_RE.test(String(customerId || '')) || !address) return null;
  try {
    const customer = await conn('customers').where({ id: customerId }).whereNull('deleted_at').first();
    if (!customer) return null;
    const rows = await conn('customer_properties').where({ customer_id: customerId, active: true });
    // A new customer's home gets its own row later; until then the customer record is the home.
    const homes = rows.length ? rows : [{ ...customer, is_primary: true }];
    const matches = homes.filter((row) => canonicalAddressMatches(address, row));
    if (matches.length !== 1) return null;
    return factsOf(matches[0], await homeRecords(matches[0], customer, conn));
  } catch (err) {
    // The estimate still prices from the lookup, as it did before.
    logger.warn(`[saved-property-facts] read failed code=${err?.code || err?.name || 'error'}`);
    return null;
  }
}

/**
 * Puts `savedFacts` beside a property lookup whose request asked for them (GATE_ESTIMATE_SAVED_SIZES), never in it.
 * The walk-up route names its own customer; any other technician request names none.
 */
async function attachSavedPropertyFacts(req, result) {
  if (req.body.savedSizes !== true || !estimateSavedSizesLive()) return;
  const named = req.techRole === 'admin' ? req.body.customerId : null;
  const customerId = req._savedSizesCustomerId === undefined ? named : req._savedSizesCustomerId;
  result.savedFacts = await loadSavedPropertyFacts({ customerId, address: req.body.address });
}

module.exports = { loadSavedPropertyFacts, attachSavedPropertyFacts };
