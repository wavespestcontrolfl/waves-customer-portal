'use strict';

const crypto = require('crypto');
const { generateEstimate } = require('./pricing-engine');
const { moneyCents } = require('./estimate-pricing-bundle-utils');
const logger = require('./logger');

/**
 * A quote made automatically from a lead (the website, or an email inquiry) keeps its priced request under the
 * automation record, not in engineInputs. With a recurring lawn line and no request, the page has no current lawn
 * schedule to offer and refuses the quote as an old one. So the request is read from there, but only when the page will
 * then open on the price that was sent:
 *  - lawn alone, or lawn with quarterly pest. Beside pest, a quote made before 2026-12-30 shows the one lawn schedule it
 *    was sold on; a newer one saved every choice (lawnChoicesStamp below). The page opens on quarterly pest, so a quote
 *    sent on another pest schedule stays with the office. So does an older one with any other service.
 *  - the request still gives every saved amount to the cent, on the saved schedule. A quote edited since, or priced
 *    under older rates, stays with the office too.
 */
function leadLawnDraftInput(estData = {}) {
  const draft = estData.automation?.draftEstimateAutomation;
  const input = draft?.engineInput;
  const lines = estData.engineResult?.lineItems;
  if (!input?.services || !Array.isArray(lines)) return null;
  // Held for the office to price, or rebuilt by the office since (`result`): the request no longer speaks for it.
  if (draft.status !== 'generated' || estData.quoteRequired || estData.result) return null;
  const sold = lines.map((line) => line.service).sort().join();
  const quarterlyPest = sold === 'lawn_care,pest_control' && input.services.pest?.frequency === 'quarterly';
  return sold === 'lawn_care' || quarterlyPest ? input : null;
}

// What a saved line and a fresh one both carry: every amount, then the schedule sold (compactLineItem in
// lead-estimate-automation.js saves the discounted figure under the plain name).
const soldAs = (line) => JSON.stringify([
  ...['annual', 'monthly', 'price', 'total'].map((key) => moneyCents(line[`${key}AfterDiscount`] ?? line[key] ?? 0)),
  ...['perApp', 'perVisit', 'initialFee', 'manualFinalAnnual', 'manualFinalOneTime'].map((key) => moneyCents(line[key] ?? 0)),
  ...['service', 'tier', 'cadence', 'visitsPerYear', 'visits'].map((key) => line[key] ?? null),
  line.frequency ?? line.visitsPerYear ?? null,
]);

// Once the customer has picked a schedule online, the row's totals are that schedule's, not the ones sent.
function rowTotalsMatch(estimate, summary) {
  if (!estimate || estimate.accepted_frequency_key) return true;
  const oneTime = ['oneTimeTotal', 'specialtyTotal', 'installationTotal'].reduce((sum, key) => sum + Number(summary[key] || 0), 0);
  return [
    [estimate.annual_total, summary.recurringAnnualAfterDiscount],
    [estimate.monthly_total, summary.recurringMonthlyAfterDiscount],
    [estimate.onetime_total, oneTime],
  ].every(([sent, now]) => sent == null || moneyCents(sent) === moneyCents(now || 0));
}

const sortKeys = (_key, value) => (value && typeof value === 'object' && !Array.isArray(value)
  ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)))
  : value);
// The database does not keep the order of keys, so they are sorted first.
const fingerprint = (value) => crypto.createHash('sha256').update(JSON.stringify(value, sortKeys)).digest('hex');

/**
 * Lawn beside another service saves the choices the page offers (`result`), like a staff quote. This says what was sold
 * when they were made, so leadLawnChoicesStale can tell a quote edited since.
 */
function lawnChoicesStamp(result, lines, { annual, monthly, oneTimeTotal }) {
  return { result: fingerprint(result), lines: fingerprint(lines.map(soldAs)), annual, monthly, oneTimeTotal };
}

// A customer's own switch on the page (a preference, a plan level) moves the row's totals and leaves these behind.
const customerMovedTotals = (estData) => estData.preferences != null || estData.baseMonthly != null;

/**
 * True when the saved choices no longer stand for the quote: a saved amount, schedule or total changed, or it is held
 * for the office. It then stays with the office, as any edited lead lawn quote does. Choices the office rebuilt, or an
 * accept wrote, are not ours to judge.
 */
function leadLawnChoicesStale(estData, estimate) {
  const stamp = estData?.lawnChoices;
  if (!stamp || !estData.result || fingerprint(estData.result) !== stamp.result) return false;
  if (estData.automation?.draftEstimateAutomation?.status !== 'generated' || estData.quoteRequired) return true;
  if (fingerprint((estData.engineResult?.lineItems || []).map(soldAs)) !== stamp.lines) return true;
  if (estimate.accepted_frequency_key || customerMovedTotals(estData)) return false;
  return [['annual_total', stamp.annual], ['monthly_total', stamp.monthly], ['onetime_total', stamp.oneTimeTotal]]
    .some(([column, sent]) => estimate[column] != null && moneyCents(estimate[column]) !== moneyCents(sent || 0));
}

// The page's offer, refused like an old lawn quote when its saved choices are stale.
function holdStaleLawnChoices(bundle, estData, estimate) {
  return leadLawnChoicesStale(estData, estimate)
    ? { ...bundle, quoteRequired: true, quoteRequiredReason: 'legacy_lawn_pricing_requote' }
    : bundle;
}

// `extract` is the page's own reader (estimate-public extractEngineInputs), so the request replays like any saved one.
function replayLeadLawnDraft(estData, estimate, extract) {
  const engineInputs = leadLawnDraftInput(estData || undefined);
  if (!engineInputs) return null;
  try {
    const inputs = extract({ ...estData, engineInputs });
    // A draft saved before the lawn minimum was stamped reads as 0 here: today's minimum prices it, so no schedule on
    // the page is offered below it.
    inputs.lawnMinimumPerVisitAfterDiscount = inputs.lawnMinimumPerVisitAfterDiscount || undefined;
    const fresh = generateEstimate(inputs);
    const same = String(fresh.lineItems.map(soldAs)) === String(estData.engineResult.lineItems.map(soldAs));
    return same && rowTotalsMatch(estimate, fresh.summary) ? inputs : null;
  } catch (err) {
    logger.warn(`[lead-lawn-draft] saved request no longer prices: ${err.message}`);
    return null;
  }
}

module.exports = { replayLeadLawnDraft, lawnChoicesStamp, holdStaleLawnChoices };
