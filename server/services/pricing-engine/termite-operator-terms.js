'use strict';

/**
 * Staff-entered terms on a residential Trelona yearly termite quote (owner 2026-12-24 "ok good"): no station setup,
 * and optionally a yearly price the customer already pays elsewhere, which we meet down to a floor.
 *
 * estimate_data.operatorTermiteTerms on the saved row is the only home. The staff save writes it, every replay reads
 * it from the row, and `operatorTermiteTerms` in a posted engine input is dropped (CLIENT_IDENTITY_FIELDS).
 * Neither the terms nor the floors reach a customer, and the browser price copy does not carry them.
 */
const { TERMITE } = require('./constants');

const OPERATOR_TERMITE_TERMS_KEY = 'operatorTermiteTerms';
const MAX_OTHER_YEARLY_PRICE = 5000;

function otherYearlyPriceOf(value) {
  const text = typeof value === 'string' ? value.trim() : value;
  // Number(null), Number('') and Number(false) are 0; "$240" and "abc" are NaN. All mean no price was given.
  const n = typeof text === 'number' || (typeof text === 'string' && text !== '') ? Number(text) : NaN;
  return Number.isFinite(n) && n > 0 && n <= MAX_OTHER_YEARLY_PRICE ? Math.round(n * 100) / 100 : null;
}

// Our lowest yearly price when meeting another price, with and without a pest plan: Settings only, no number in code.
// The save keeps both on the row, so a later settings edit cannot move a sent quote. An amount outside its band is none.
function yearlyFloorsOf(source) {
  const usable = (v, { min, max }) => (Number.isInteger(v) && v >= min && v <= max ? v : null);
  const { matchMinWithPest, matchMinAlone } = TERMITE.annualPlanBounds;
  return { withPest: usable(source.withPest, matchMinWithPest), alone: usable(source.alone, matchMinAlone) };
}
const liveYearlyFloors = () => yearlyFloorsOf({
  withPest: TERMITE.annualPlan.matchMinWithPest, alone: TERMITE.annualPlan.matchMinAlone,
});

function normalizeOperatorTermiteTerms(raw) {
  if (!raw || typeof raw !== 'object' || raw.waiveSetup !== true) return null;
  return {
    waiveSetup: true,
    otherYearlyPrice: otherYearlyPriceOf(raw.otherYearlyPrice),
    ...(raw.quarterlyPestAtHome === true ? { quarterlyPestAtHome: true } : {}),
    ...(raw.yearlyFloors && typeof raw.yearlyFloors === 'object' ? { yearlyFloors: yearlyFloorsOf(raw.yearlyFloors) } : {}),
  };
}

// The terms as the pricer takes them, or null when this quote cannot carry them. The lower floor needs QUARTERLY pest
// (owner 2026-12-24), on this quote or already active at this home (the server's own read, kept on the terms).
// Monthly, every-other-month and one-time pest do not count.
function termiteTermsForPricing(input, plan, quarterlyPestQuoted) {
  const terms = plan === 'annual_monitoring' ? normalizeOperatorTermiteTerms(input?.[OPERATOR_TERMITE_TERMS_KEY]) : null;
  if (!terms) return null;
  const needsPestAtHome = !quarterlyPestQuoted && terms.quarterlyPestAtHome === true;
  // Worked out on every pricing, never replayed: a customer who drops pest leaves the withPest floor.
  const floors = terms.yearlyFloors || liveYearlyFloors();
  return { ...terms, needsPestAtHome, yearlyFloor: quarterlyPestQuoted || needsPestAtHome ? floors.withPest : floors.alone };
}

// Never above our price; with no floor set, ours stands. Their cents drop, so the whole-dollar fee is never above what they pay.
function matchedYearlyFee(ourFee, terms) {
  if (!terms || terms.otherYearlyPrice === null || terms.yearlyFloor === null) return ourFee;
  return Math.min(ourFee, Math.max(Math.floor(terms.otherYearlyPrice), terms.yearlyFloor));
}

// Does this saved quote's yearly fee change with quarterly pest?
function savedFeeDependsOnPest(estimateData) {
  const terms = normalizeOperatorTermiteTerms(estimateData?.[OPERATOR_TERMITE_TERMS_KEY]);
  const ours = estimateData?.result?.results?.tmBait?.termiteTermsApplied?.ourAnnualFee;
  if (!terms?.yearlyFloors || !ours) return false;
  const feeAt = (yearlyFloor) => matchedYearlyFee(ours, { ...terms, yearlyFloor });
  return feeAt(terms.yearlyFloors.withPest) !== feeAt(terms.yearlyFloors.alone);
}

// A saved quote's customer page swaps pest schedules without repricing termite. When the met price depends on the
// schedule, only the quoted one is offered: another schedule is a new quote from the office.
function pestTiersOffered(tiers, estimateData, quotedPestVisits) {
  if (!savedFeeDependsOnPest(estimateData)) return tiers;
  return tiers.filter((tier) => Number(tier?.apps || tier?.v) === Number(quotedPestVisits));
}

// The row's own terms for an engine replay. Always set, undefined when the row has none, so a copy inside the
// stored inputs never prices.
function operatorTermiteTermsReplay(estimateData) {
  return { [OPERATOR_TERMITE_TERMS_KEY]: normalizeOperatorTermiteTerms(estimateData?.[OPERATOR_TERMITE_TERMS_KEY]) || undefined };
}

// A staff request's own terms: posted floors and a posted pest answer are dropped, so the server supplies both.
function postedOperatorTermiteTerms(body) {
  const { yearlyFloors, quarterlyPestAtHome, ...posted } = body?.[OPERATOR_TERMITE_TERMS_KEY] || {};
  return operatorTermiteTermsReplay({ [OPERATOR_TERMITE_TERMS_KEY]: posted });
}

// Before every preview and save: does this customer already have quarterly pest at the quoted home? A preview that holds
// only a lead names it, and the save's own rule finds its customer. An unreadable address is no; a failed read throws,
// so the caller refuses instead of guessing a price.
async function stampQuarterlyPestAtHome(carrier, database, { customerId, lead, address }) {
  const terms = carrier?.[OPERATOR_TERMITE_TERMS_KEY];
  if (!terms) return;
  const { quarterlyPestAtHome, ...rest } = terms;
  carrier[OPERATOR_TERMITE_TERMS_KEY] = rest;
  if (rest.otherYearlyPrice === null) return;
  const id = customerId || await require('../admin-estimate-persistence').leadCustomerIdForPreview(database, lead);
  const found = await require('../waveguard-existing-services').hasQuarterlyPestAtAddress(database, id, address);
  if (found) carrier[OPERATOR_TERMITE_TERMS_KEY] = { ...rest, quarterlyPestAtHome: true };
}

// An open quote whose fee leaned on that pest plan alone (no quarterly pest on the quote itself), each time it is shown
// or accepted: true once the plan is gone or changed. The caller then asks for a new quote; it never re-prices what was
// sent. A failed read throws: the page keeps the sent quote, and an accept stops with nothing saved.
async function quarterlyPestAtHomeLapsed(estimateData, database, { customer_id: customerId, address }) {
  const { needsPestAtHome } = estimateData?.result?.results?.tmBait?.termiteTermsApplied || {};
  if (needsPestAtHome !== true || !savedFeeDependsOnPest(estimateData)) return false;
  return !(await require('../waveguard-existing-services').hasQuarterlyPestAtAddress(database, customerId, address));
}

// Both accepts, on the row they have locked. An already accepted quote keeps its deal.
async function assertQuarterlyPestAtHome(trx, estimate, estimateData, message) {
  if (estimate.status === 'accepted' || estimate.price_locked_at) return;
  if (await quarterlyPestAtHomeLapsed(estimateData, trx, estimate)) {
    throw Object.assign(new Error(message), { status: 409, statusCode: 409, code: 'membership_lapsed_requote' });
  }
}

// One home per address however it was typed; an address that cannot be read counts as its own home. Fullest addresses
// first, so the answer does not depend on row order.
function distinctHomes(rows) {
  const { normalizedEstimateStreet, sameScopeKey } = require('../estimate-property-linkage');
  const known = (key) => key.split('|').filter(Boolean).length;
  const keys = rows.map(({ address }) => normalizedEstimateStreet(address) || '').sort((a, b) => known(b) - known(a));
  const homes = [];
  for (const key of keys) {
    if (!key || !homes.some((home) => sameScopeKey(home, key))) homes.push(key);
  }
  return homes.length;
}

// Save time: only an admin sets or clears the terms; any other save keeps the row's. Runs after the save has read
// Settings: the floors kept on the row must be today's, so a met price is not saved when they could not be read.
function sanitizeClientOperatorTermiteTerms(trustedEstimateData, { storedEstimateData, allowed, liveConfigVerified } = {}) {
  if (!trustedEstimateData || typeof trustedEstimateData !== 'object') return;
  const kept = allowed === true ? postedOperatorTermiteTerms(trustedEstimateData) : operatorTermiteTermsReplay(storedEstimateData);
  const terms = kept[OPERATOR_TERMITE_TERMS_KEY];
  delete trustedEstimateData[OPERATOR_TERMITE_TERMS_KEY];
  if (!terms) return;
  if (allowed === true && terms.otherYearlyPrice !== null && !liveConfigVerified) {
    throw Object.assign(new Error('Live pricing settings are unavailable. Retry the save; no estimate was saved.'), { statusCode: 503 });
  }
  trustedEstimateData[OPERATOR_TERMITE_TERMS_KEY] = allowed === true ? { ...terms, yearlyFloors: liveYearlyFloors() } : terms;
}

// How a one-time row we charge nothing for reads to the customer on the fallback page and the PDF.
const isNoChargeStationSetup = (row) => row.waived === true && row.service === 'termite_bait_installation';
const includedRowLabel = (row) => (isNoChargeStationSetup(row) ? 'No charge' : 'Included');

module.exports = {
  includedRowLabel,
  isNoChargeStationSetup,
  OPERATOR_TERMITE_TERMS_KEY,
  normalizeOperatorTermiteTerms,
  termiteTermsForPricing,
  matchedYearlyFee,
  pestTiersOffered,
  operatorTermiteTermsReplay,
  postedOperatorTermiteTerms,
  stampQuarterlyPestAtHome,
  quarterlyPestAtHomeLapsed,
  assertQuarterlyPestAtHome,
  distinctHomes,
  sanitizeClientOperatorTermiteTerms,
};
