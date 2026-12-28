'use strict';

/**
 * What a stored German roach cleanout was sold at (owner 2026-12-26: a NEW home quote is $350, 2 visits; saved quotes stay).
 * Every view, accept and re-save re-prices a stored estimate under today's code, so a home quote sold as the retired 3-visit
 * ($450) or 4-visit ($550) program needs its own stored terms:
 *  - a stored, priced home cleanout row replays its own price, visits and severity;
 *  - an estimate that kept only its inputs replays the retired severity level those inputs name;
 *  - a restaurant / commercial row, an unpriced row or no cleanout at all injects nothing.
 * The key is set on every replay (undefined when empty), so a copy inside the browser-controlled inputs never prices.
 *
 * The stand-alone cockroach treatment follows the same rule (owner 2026-12-27: a NEW home quote is $350, 2 visits; it was priced by
 * home size before): a stored row replays the price it was made at, and an estimate that kept only its inputs replays the size scale.
 */
const { storedRows } = require('./estimate-flea-size-replay');
const { rowVisits } = require('./estimate-one-time-copy');
const { SPECIALTY } = require('./pricing-engine/constants');

const LEGACY_LEVELS = { light: 'light', low: 'light', moderate: 'moderate', medium: 'moderate', heavy: 'heavy', high: 'heavy', severe: 'heavy' };
const legacyLevelOf = (value) => LEGACY_LEVELS[String(value || '').trim().toLowerCase()] || null;
const positive = (value) => (Number(value) > 0 ? Number(value) : null);
// A row saved with no service key is known by its name, as the estimate page knows it.
const rowName = (row) => [row.name, row.label, row.displayName].filter(Boolean).join(' ');
const isCleanoutRow = (row) => !!row && (row.service ? row.service === 'german_roach' : /roach.*cleanout|cleanout.*roach/i.test(rowName(row)));
const isCommercialRow = (row) => row.isCommercial === true || row.commercialPricingMode === 'auto_estimate' || /\bcommercial\b/i.test(rowName(row));

// The visits a stored row was sold with, or null when nothing on it says: its own count, else its level's, else its list price's.
function provenVisitsOf(row) {
  const tiers = SPECIALTY.germanRoach.legacyTiers;
  const tier = tiers[legacyLevelOf(row.severity)] || Object.values(tiers).find((one) => one.price === soldPriceOf(row));
  return rowVisits(row) || tier?.visits || null;
}

// A staff price raise is stored apart (linePriceOverrides) and applied again after pricing, so read the price under it.
const soldPriceOf = (row) => positive(row.engineTotal) || positive(row.enginePrice) || positive(row.total) || positive(row.price) || positive(row.amount);

const parsed = (value) => { try { return typeof value === 'string' ? JSON.parse(value) : value; } catch { return null; } };

// The options of a saved estimator request that picked a German roach cleanout (read the way property-lookup-v2 reads it), or null.
function germanRequestOptions({ options, selectedServices } = {}) {
  const { normalizeRoachType } = require('./pricing-engine/service-pricing');
  const o = { roachType: 'REGULAR', ...options };
  if (o.germanRoachCleanoutSelected) return o;
  const picked = [].concat(selectedServices).includes('ROACH') && !o.standaloneRoachTreatment;
  return picked && normalizeRoachType(o.roachType).roachType === 'german' ? o : null;
}

// Whether a stored result says what was sold. An empty one says nothing, except a server reprice's: there, nothing is left.
function resultDecides(data) {
  if (data.result && String(data.pricingAuthorityAtLock || '').toUpperCase() === 'SERVER') return true;
  const { hasPricedLines } = require('./estimate-pricing-audit');
  return storedRows(data, Boolean).length > 0 || [data.result, data.engineResult].filter(Boolean).some((one) => hasPricedLines(one));
}

// What an estimate that kept only its inputs asked for: null (no cleanout, or a stored result decides), else { severity } with
// the retired level, or null for none.
function cleanoutRequest(estData) {
  const data = parsed(estData) || {};
  if (resultDecides(data)) return null;
  const o = germanRequestOptions(data.engineRequest || {});
  if (o) return { severity: legacyLevelOf(o.germanRoachSeverity || o.roachSeverity) };
  const service = (data.engineInputs || data.inputs)?.services?.germanRoach;
  return service ? { severity: legacyLevelOf(service.severity) } : null;
}

function legacyTermsFromInputs(estData) {
  const severity = cleanoutRequest(estData)?.severity;
  return severity ? { ...SPECIALTY.germanRoach.legacyTiers[severity], severity } : null;
}

// No home cleanout was ever sold below the lightest level, so a lower stored figure is not a sold price.
const isSoldHomeRow = (row) => !isCommercialRow(row) && !row.quoteRequired && !row.requiresCustomQuote
  && soldPriceOf(row) >= SPECIALTY.germanRoach.legacyTiers.light.price;

// { price, visits, severity } a stored estimate sold its home cleanout at, or null.
function germanRoachSoldTerms(estData) {
  const rows = storedRows(estData, isCleanoutRow);
  if (!rows.length) return legacyTermsFromInputs(estData);
  const row = rows.find(isSoldHomeRow);
  return row ? { price: soldPriceOf(row), visits: provenVisitsOf(row) || SPECIALTY.germanRoach.visits, severity: legacyLevelOf(row.severity) } : null;
}

// A stand-alone treatment's row, or one saved with no marker (then only the estimate's own request tells it from the first-visit fee
// a pest plan adds).
const isTreatmentRow = (row) => !!row && row.service === 'pest_initial_roach' && String(row.roachType || 'regular').toLowerCase() === 'regular'
  && row.autoFiredFromRecurringPest !== true;

function asksForTreatment(data) {
  const o = data.engineRequest?.options || {};
  if (o.standaloneRoachTreatment) return true;
  if ([].concat(data.engineRequest?.selectedServices).includes('ROACH')) return !germanRequestOptions(data.engineRequest);
  return [data.engineInputs, data.engineInput, data.inputs].some((one) => one?.services?.pestInitialRoach);
}

// { price } a stored estimate sold its stand-alone cockroach treatment at, or null when it sold none. `sized` marks one sold by home
// size, whose row carries the footprint it read: it keeps that size's review, and its scale prices it when it kept no price.
function cockroachSoldTerms(estData) {
  const data = parsed(estData) || {};
  const row = storedRows(data, isTreatmentRow)
    .find((one) => !one.quoteRequired && !one.requiresCustomQuote && (one.standalone === true || asksForTreatment(data)));
  if (!row) return !resultDecides(data) && asksForTreatment(data) ? { sized: true } : null;
  const price = positive(row.bracketPrice) || (!row.priceOverridden && soldPriceOf(row));
  return !price || positive(row.footprintUsed) ? { ...(price ? { price } : {}), sized: true } : { price };
}

// Whether a quote sold a German roach cleanout, a home's or a restaurant's, so its visits still book as sold. An estimate that kept
// only its inputs counts when they name a retired level; without one it prices as the Cockroach Treatment.
const soldGermanCleanout = (estData) => storedRows(estData, isCleanoutRow).length > 0 || !!legacyTermsFromInputs(estData);

const germanRoachReplayOverrides = (estData) => ({
  germanRoachReplay: germanRoachSoldTerms(estData) || undefined,
  cockroachReplay: cockroachSoldTerms(estData) || undefined,
});

async function atCommercialProperty(conn, visit, data) {
  const { isCommercialProperty, normalizePropertyType } = require('./pricing-engine/commercial-helpers');
  if ([data.engineInputs, data.inputs, data.engineRequest?.profile].some((one) => isCommercialProperty(one || {}, data.engineRequest?.options))) return true;
  const property = visit.property_id && await conn('customer_properties').where({ id: visit.property_id }).first('property_type');
  const typed = property?.property_type ? property : await conn('customers').where({ id: visit.customer_id }).first('property_type');
  return normalizePropertyType(typed?.property_type) === 'commercial';
}

// Whether a german_roach visit 1 was sold as the two-visit home cleanout, which owes one free visit 2. Only its own estimate
// proves it: a retired program, a restaurant's or a cleanout with no quote looks the same, and the office books those visits.
async function soldAsTwoVisitCleanout(conn, visit) {
  if (!visit.source_estimate_id) return false;
  const estimate = await conn('estimates').where({ id: visit.source_estimate_id }).first('estimate_data');
  const data = parsed(estimate?.estimate_data);
  if (require('./estimate-delivery-options').isCommercialEstimateData(data)) return false;
  const rows = storedRows(data, isCleanoutRow);
  if (rows.length) return !rows.some(isCommercialRow) && provenVisitsOf(rows.find(isSoldHomeRow) || {}) === 2;
  const request = cleanoutRequest(data);
  if (!request || (SPECIALTY.germanRoach.legacyTiers[request.severity] || SPECIALTY.germanRoach).visits !== 2) return false;
  return !(await atCommercialProperty(conn, visit, data));
}

module.exports = { cockroachSoldTerms, germanRoachSoldTerms, germanRoachReplayOverrides, soldGermanCleanout, soldAsTwoVisitCleanout };
