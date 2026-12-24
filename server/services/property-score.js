'use strict';

/**
 * Unified customer-facing Property Score.
 *
 * Aggregates the EXISTING per-domain engines — nothing here computes a new
 * judgment about a property:
 *   - Pest / Termite / Mosquito: protection PRESENCE only (program, bond,
 *     stations). No visit is scored for the customer (owner 2026-12-24).
 *   - Lawn and Trees & Shrubs are not scored (owner 2026-12-22), so they are
 *     not on this card; the visit reports show their photos and findings.
 *   - Irrigation: latest `lawn_water_intake_snapshots` status — surfaced as
 *     a status chip with the snapshot's own interpretation, never a number.
 *
 * Every reader fails soft: a broken domain query degrades that component to
 * `not_monitored`/`pending` rather than breaking the endpoint.
 */

const db = require('../models/db');
const { loadOwnedRecurringServiceKeys } = require('./waveguard-existing-services');
const { getAreaRainfall } = require('./lawn-water-area');
const { dateOnlyString } = require('../utils/date-only');
// ET calendar discipline: elapsed-millisecond day math drifts across DST
// seams, so windows come from the shared ET helpers.
const { etDateString, addETDays } = require('../utils/datetime-et');

// Active recurring coverage — the canonical OWNERSHIP mechanism end to
// end: loadOwnedRecurringServiceKeys applies the WaveGuard lane's full
// lifecycle evidence (past phantoms, callbacks, one-time booking sources
// excluded; live in-progress rows honored) and catalog-authoritative
// family classification. Loaded ONCE per request in buildPropertyScore
// and shared across every component check. A throw (catalog join failure
// fails closed there) degrades to "no programs claimed".
const OWNERSHIP_KEY_TO_LINE = {
  pest_control: 'pest',
  mosquito: 'mosquito',
  termite_bait: 'termite',
  // foam_recurring rows classify as termite_foam in the ownership
  // vocabulary (distinct from termite_bait so foam never suppresses a
  // bait-station quote) — for the score card both mean termite protection.
  termite_foam: 'termite',
};
async function loadActiveLineSet(customerId, knex) {
  const keys = await loadOwnedRecurringServiceKeys(knex, customerId).catch(() => []);
  const lines = new Set();
  for (const key of keys) {
    const line = OWNERSHIP_KEY_TO_LINE[key];
    if (line) lines.add(line);
  }
  return lines;
}

async function pestComponent(activeLines) {
  const base = { key: 'pest', label: 'Pest' };
  if (activeLines.has('pest')) {
    return { ...base, status: 'active', reason: 'Your pest protection program is active.' };
  }
  return { ...base, status: 'not_monitored', reason: 'No pest protection program on this property.' };
}

async function termiteComponent(customerId, knex, activeLines) {
  const base = { key: 'termite', label: 'Termite' };
  const bond = await knex('termite_bonds')
    .where({ customer_id: customerId, status: 'active' })
    .orderBy('renews_at', 'desc')
    .first('renews_at')
    .catch(() => null);
  if (bond) {
    const renews = dateOnlyString(bond.renews_at);
    return {
      ...base,
      status: 'active',
      reason: renews ? `Termite bond active — renews ${renews}.` : 'Termite bond active.',
    };
  }
  // program-scoped: termite_stations also carries rodent/trapping stations,
  // which must not activate the Termite component.
  const stationRow = await knex('termite_stations')
    .where({ customer_id: customerId, is_active: true, program: 'termite' })
    .count('id as count')
    .first()
    .catch(() => null);
  const stations = Number(stationRow?.count || 0);
  if (stations > 0) {
    return {
      ...base,
      status: 'active',
      reason: `${stations} monitoring station${stations === 1 ? '' : 's'} active on your property.`,
    };
  }
  // Recurring-only termite coverage (e.g. foam_recurring) carries no bond
  // row and may predate any station rows — still protection.
  const recurring = activeLines.has('termite');
  if (recurring) {
    return { ...base, status: 'active', reason: 'Recurring termite protection active.' };
  }
  return { ...base, status: 'not_monitored', reason: 'No termite protection on file.' };
}

async function mosquitoComponent(customerId, knex, activeLines) {
  const base = { key: 'mosquito', label: 'Mosquito' };
  const monitored = activeLines.has('mosquito');
  if (monitored) {
    return { ...base, status: 'active', reason: 'Your mosquito program is active.' };
  }
  return { ...base, status: 'not_monitored', reason: 'No mosquito program on this property.' };
}

// Plain-language mapping of the snapshot's own interpretation enum — the
// judgment is the snapshot engine's, this is display copy only.
const IRRIGATION_COPY = {
  water_deficit_likely: 'Your lawn is likely getting less water than it needs.',
  water_balance_ok: 'Watering and rainfall look on track.',
  wet_condition_watch: 'Your lawn may be getting more water than it needs.',
  coverage_issue_possible: 'Watering coverage may be uneven.',
};

async function irrigationComponent(customerId, knex) {
  const base = { key: 'irrigation', label: 'Irrigation' };
  // service_date first — opening an old report can self-heal a missing
  // snapshot later, and that backfill must not read as the current picture.
  const snap = await knex('lawn_water_intake_snapshots')
    .where({ customer_id: customerId })
    .orderBy('service_date', 'desc')
    .orderBy('created_at', 'desc')
    .first('status', 'interpretation', 'water_gap_inches', 'service_date')
    .catch(() => null);
  if (snap && snap.status && snap.status !== 'unknown') {
    return {
      ...base,
      status: 'status',
      waterStatus: snap.status, // low | balanced | high
      reason: IRRIGATION_COPY[snap.interpretation] || null,
      asOf: dateOnlyString(snap.service_date),
    };
  }
  if (snap) {
    // A snapshot exists but resolved 'unknown' (rain/irrigation/target data
    // unavailable) — the customer IS serviced; say the data is still
    // building, never "tracking starts with your first service".
    return {
      ...base,
      status: 'pending',
      reason: 'Watering data for your lawn is still being collected.',
      asOf: dateOnlyString(snap.service_date),
    };
  }
  return { ...base, status: 'not_monitored', reason: 'Irrigation tracking starts with your first lawn service.' };
}

async function rainSummary(customerId, knex) {
  const customer = await knex('customers')
    .where({ id: customerId })
    .first('lawn_water_area_id')
    .catch(() => null);
  const areaId = customer?.lawn_water_area_id;
  if (!areaId) return null;
  // getAreaRainfall returns null on a partial window (undercount guard).
  // Window ends YESTERDAY: the daily sync writes today's row from a
  // forecast_days=1 request, so today's total includes rain that hasn't
  // fallen yet — forecast must never read as observed rainfall.
  const raw = await getAreaRainfall(areaId, etDateString(addETDays(new Date(), -7)), etDateString(addETDays(new Date(), -1)), knex);
  if (raw == null) return null;
  // Same calibration the lawn-water engine applies before presenting the
  // property's water picture (adjusted_rain_7day_inches) — the card must
  // agree with the irrigation snapshot and reports.
  const area = await knex('lawn_water_areas')
    .where({ id: areaId })
    .first('rain_adjustment_factor')
    .catch(() => null);
  const factor = Number(area?.rain_adjustment_factor || 1) || 1;
  const inches = Math.round(raw * factor * 100) / 100;
  return {
    inches7d: inches,
    windowDays: 7,
    note: `${inches}" of rain in your service area in the last 7 days.`,
  };
}

// PROPERTY SCOPING: customer_id IS the property scope on this surface. In
// the portal's multi-property model each service property is its own
// `customers` row under a shared account — POST /api/auth/select-property
// (routes/auth.js) re-issues the session token for the TARGET property's
// own customer id, so req.customerId always denotes exactly one property.
// Bonds/stations, snapshots, rainfall area, and
// ownership rows are all keyed to that per-property row; nothing here can
// mix sibling properties. (loadOwnedRecurringServiceKeys' streetScope
// exists for the estimate flow's same-row multi-street edge and stays
// available if that ever applies here.)
async function buildPropertyScore(customerId, knex = db) {
  const settle = (promise, fallback) => promise.catch(() => fallback);
  const activeLines = await loadActiveLineSet(customerId, knex);
  const [pest, termite, mosquito, irrigation, rain] = await Promise.all([
    settle(pestComponent(activeLines), { key: 'pest', label: 'Pest', status: 'not_monitored', reason: null }),
    settle(termiteComponent(customerId, knex, activeLines), { key: 'termite', label: 'Termite', status: 'not_monitored', reason: null }),
    settle(mosquitoComponent(customerId, knex, activeLines), { key: 'mosquito', label: 'Mosquito', status: 'not_monitored', reason: null }),
    settle(irrigationComponent(customerId, knex), { key: 'irrigation', label: 'Irrigation', status: 'not_monitored', reason: null }),
    settle(rainSummary(customerId, knex), null),
  ]);

  const components = [pest, termite, mosquito, irrigation];
  return {
    components,
    rain,
    generatedAt: new Date().toISOString(),
  };
}

module.exports = {
  buildPropertyScore,
  // exported for tests
  _test: { loadActiveLineSet, pestComponent },
};
