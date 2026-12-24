'use strict';

/**
 * Work a quote may never send by itself: termite (WDO included) and
 * commercial. Owner 2026-11-23: "the only thing i want to hold for now it
 * termite work" (said after holding commercial proposals); again 2026-12-01.
 *
 * The one definition for every sender that acts with nobody watching: the
 * lead sender, the call sender and the group claim. It reads the quote's
 * service names wherever a draft keeps them (a lead draft keeps its own under
 * automation.draftEstimateAutomation), never the raw JSON: every lead quote
 * carries pricing stamps with "termite" in their names.
 */

const { draftRequestedServicesFromEstimate } = require('./estimate-draft-requested-services');
const { isCommercialEstimateData } = require('./estimate-delivery-options');

const HELD_WORDS_RE = /\b(termite|termites|wdo|wood[\s-]?destroying|subterranean|drywood|tenting|fumigation|bora[\s-]?care|sentricon|trelona|commercial|restaurant|warehouse|office\s+building|property\s+management|hoa|condo\s+association|apartment\s+complex|multi[\s-]?family|bid|rfp|proposal)\b/i;

// The estimate tool's own names for termite work. A draft the office reopened
// and saved carries these in its form (`inputs`).
const TERMITE_WORK = ['svcTermiteBait', 'svcWdo', 'svcTrenching', 'svcBoracare', 'svcPreslab', 'svcFoam', 'svcFoamRecurring'];

// Service names as words, so "commercialPest" and "termite_bait" read like a label does.
const asWords = (key) => String(key || '').replace(/([a-z])([A-Z])/g, '$1 $2').replace(/_/g, ' ');

const plainObject = (value) => (value && typeof value === 'object' && !Array.isArray(value) ? value : {});

// Every service map a draft can carry: a call or office draft, then a lead draft.
function serviceNames(data, automation) {
  const maps = [data.services, plainObject(data.engineInputs).services, plainObject(data.engineInput).services,
    automation.services, plainObject(automation.engineInput).services];
  const lines = plainObject(data.engineResult).lineItems;
  return [
    ...maps.flatMap((map) => Object.keys(plainObject(map))),
    ...(Array.isArray(lines) ? lines : []).map((line) => plainObject(line).service),
  ].map(asWords);
}

function estimateCarriesHeldScope(estimate = {}, data = {}) {
  const automation = plainObject(plainObject(data.automation).draftEstimateAutomation);
  const words = [
    estimate.service_interest, estimate.serviceInterest, estimate.category, automation.serviceInterest,
    ...serviceNames(data, automation),
  ].filter(Boolean).join(' | ');
  if (HELD_WORDS_RE.test(words)) return true;
  if (data.isCommercial === true || data.is_commercial === true || isCommercialEstimateData(data)) return true;
  const quoted = draftRequestedServicesFromEstimate(estimate, data) || {};
  const form = plainObject(data.inputs);
  return TERMITE_WORK.some((name) => quoted[name] === true || form[name] === true);
}

const HOLD_CODE = 'TERMITE_OR_COMMERCIAL_HOLD';

// The same rule as a refusal, for a quote an automatic send would publish
// beside the one it was asked to send (the other property of a group).
function assertNoHeldScope(estimate, data) {
  if (!estimateCarriesHeldScope(estimate, data || {})) return;
  throw Object.assign(
    new Error('it includes termite or commercial work, which is never sent automatically. Review it and send it by hand.'),
    { statusCode: 422, code: HOLD_CODE },
  );
}

module.exports = { HOLD_CODE, estimateCarriesHeldScope, assertNoHeldScope };
