'use strict';

/**
 * German roach cleanout sold terms for estimate replay (owner 2026-12-26: a NEW home quote is one price, $350, 2 visits;
 * "Restaurants and saved quotes stay as they are").
 *
 * Every view, accept and re-save re-prices a stored estimate under the code as it is NOW, so a home quote sold as the retired
 * 3-visit ($450) or 4-visit ($550) program would drop to today's price without its own stored terms:
 *  - a stored, priced home cleanout row replays its own price, visits and severity;
 *  - an estimate that kept only its inputs replays the retired severity level those inputs name;
 *  - a restaurant / commercial row, an unpriced row or no cleanout at all injects nothing.
 * The key is set on every replay (undefined when empty), so a copy inside the browser-controlled inputs never prices.
 */
const { storedRows } = require('./estimate-flea-size-replay');
const { SPECIALTY } = require('./pricing-engine/constants');

const LEGACY_LEVELS = { light: 'light', low: 'light', moderate: 'moderate', medium: 'moderate', heavy: 'heavy', high: 'heavy', severe: 'heavy' };
const legacyLevelOf = (value) => LEGACY_LEVELS[String(value || '').trim().toLowerCase()] || null;
const positive = (value) => (Number(value) > 0 ? Number(value) : null);
const isCleanoutRow = (row) => !!row && row.service === 'german_roach';

// The visit count the row was sold with: its own field, else the "3 Visit Program" in its name.
function soldVisitsOf(row) {
  const named = /(\d+)[\s-]*visit/i.exec(`${row.name || ''} ${row.label || ''}`);
  return positive(row.visits) || (named ? positive(named[1]) : null);
}

// The visits a stored row was sold with, or null when nothing on it says: its own count, else its level's, else its list price's.
function provenVisitsOf(row) {
  const tiers = SPECIALTY.germanRoach.legacyTiers;
  const tier = tiers[legacyLevelOf(row.severity)] || Object.values(tiers).find((one) => one.price === soldPriceOf(row));
  return soldVisitsOf(row) || tier?.visits || null;
}

// A staff price raise is stored apart (linePriceOverrides) and applied again after pricing, so read the price under it.
const soldPriceOf = (row) => positive(row.engineTotal) || positive(row.enginePrice) || positive(row.total) || positive(row.price);

const parsed = (value) => { try { return typeof value === 'string' ? JSON.parse(value) : value; } catch { return null; } };

// The options of a saved estimator request that picked a German roach cleanout (read the way property-lookup-v2 reads it), or null.
function germanRequestOptions({ options, selectedServices } = {}) {
  const { normalizeRoachType } = require('./pricing-engine/service-pricing');
  const o = { roachType: 'REGULAR', ...options };
  if (o.germanRoachCleanoutSelected) return o;
  const picked = [].concat(selectedServices).includes('ROACH') && !o.standaloneRoachTreatment;
  return picked && normalizeRoachType(o.roachType).roachType === 'german' ? o : null;
}

// What an estimate that kept only its inputs asked for: null (no cleanout, or it has a stored result), else { severity } with the
// retired level, or null for none.
function cleanoutRequest(estData) {
  const data = parsed(estData) || {};
  if (data.result || data.engineResult) return null;
  const o = germanRequestOptions(data.engineRequest || {});
  if (o) return { severity: legacyLevelOf(o.germanRoachSeverity || o.roachSeverity) };
  const service = (data.engineInputs || data.inputs)?.services?.germanRoach;
  return service ? { severity: legacyLevelOf(service.severity) } : null;
}

function legacyTermsFromInputs(estData) {
  const severity = cleanoutRequest(estData)?.severity;
  return severity ? { ...SPECIALTY.germanRoach.legacyTiers[severity], severity } : null;
}

// { price, visits, severity } a stored estimate sold its home cleanout at, or null. No home cleanout was ever sold below the
// lightest level, so a lower stored figure is not a sold price.
function germanRoachSoldTerms(estData) {
  const rows = storedRows(estData, isCleanoutRow);
  if (!rows.length) return legacyTermsFromInputs(estData);
  const row = rows.find((one) => one.isCommercial !== true && !one.quoteRequired && !one.requiresCustomQuote);
  const price = row && soldPriceOf(row);
  if (!price || price < SPECIALTY.germanRoach.legacyTiers.light.price) return null;
  return { price, visits: provenVisitsOf(row) || SPECIALTY.germanRoach.visits, severity: legacyLevelOf(row.severity) };
}

const germanRoachReplayOverrides = (estData) => ({ germanRoachReplay: germanRoachSoldTerms(estData) || undefined });

// The visit count a linked estimate proves, or null: its cleanout row's, else the level its inputs name, else (inputs only, no
// level) today's home price. No cleanout on the estimate proves nothing.
function quotedVisits(estData, rows) {
  if (rows.length) return provenVisitsOf(rows[0]);
  if (!cleanoutRequest(estData)) return null;
  return (legacyTermsFromInputs(estData) || SPECIALTY.germanRoach).visits;
}

async function atCommercialProperty(conn, visit) {
  const { normalizePropertyType } = require('./pricing-engine/commercial-helpers');
  const property = visit.property_id
    ? await conn('customer_properties').where({ id: visit.property_id }).first('property_type')
    : null;
  const customer = property?.property_type ? null
    : await conn('customers').where({ id: visit.customer_id }).first('property_type');
  return normalizePropertyType(property?.property_type || customer?.property_type) === 'commercial';
}

// Whether a german_roach visit 1 was sold as the two-visit home cleanout, the one that owes a single second visit. The retired
// 3 and 4 visit programs and the restaurant program have their own visit counts, which the office books. A linked estimate must
// prove two visits. With no estimate, the home price does, or `twoAgreed` (the caller already has proof of two); any other price,
// or none, proves nothing: a single treatment, an older program or a restaurant's.
async function soldAsTwoVisitCleanout(conn, visit, { twoAgreed = false } = {}) {
  if (visit.source_estimate_id) {
    const estimate = await conn('estimates').where({ id: visit.source_estimate_id }).first('estimate_data');
    const rows = storedRows(estimate?.estimate_data, isCleanoutRow);
    if (rows.some((row) => row.isCommercial === true)) return false;
    if (quotedVisits(estimate?.estimate_data, rows) !== 2) return false;
    if (rows.length) return true;
  } else if (!twoAgreed && Number(visit.estimated_price) !== SPECIALTY.germanRoach.price) return false;
  return !(await atCommercialProperty(conn, visit));
}

module.exports = { germanRoachSoldTerms, germanRoachReplayOverrides, soldAsTwoVisitCleanout };
