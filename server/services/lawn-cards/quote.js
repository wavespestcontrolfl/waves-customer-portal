'use strict';

/**
 * The live lawn quote behind a card report: { url, per_visit, visits } or null.
 * The price is the one the quote page itself leads with, never recomputed here
 * and never from a model. A report link outlives a relink, so the quote is only
 * ever the customer's whom the link was first released to (quoteCustomerId). Only the same customer's quote for the same home, only
 * while it can still be accepted. Anything unsure shows no quote.
 */

const db = require('../../models/db');
const logger = require('../logger');
const { quoteCustomerId } = require('../assessment-staff-edits');
const { openingEntryForService, displayedPerApplication } = require('../estimate-pricing-bundle-utils');

const LIVE_STATUSES = ['sent', 'viewed'];
const NEWEST = 5;

async function lawnQuoteOf(estimate) {
  const { isEstimateAcceptActive, reconcileFrozenMembershipSnapshot, buildPricingBundle, estimatePublicBlockingState, resolveEstimateQuoteRequirement } = require('../../routes/estimate-public');
  const { parseJson } = require('../estimate-walkthrough-snapshot');
  if (!estimate.token || !isEstimateAcceptActive(estimate)) return null;
  // The quote page's own first step: a lapsed member's saved discount is not a price we may show.
  if ((await reconcileFrozenMembershipSnapshot(estimate, { strictMembership: true }))?.ok === false) return null;
  const estData = parseJson(estimate.estimate_data, {});
  const bundle = await buildPricingBundle(estimate);
  if (await estimatePublicBlockingState(estimate, { estData, quoteRequirement: resolveEstimateQuoteRequirement(bundle, estData) })) return null;
  const shown = displayedPerApplication(openingEntryForService(bundle, 'lawn_care'));
  return shown ? { url: `/estimate/${estimate.token}`, per_visit: shown.amount, visits: shown.visits } : null;
}

async function liveLawnQuote(diagnostic, { knex = db, preview = false } = {}) {
  const customerId = quoteCustomerId(diagnostic, { preview });
  if (!customerId) return null;
  try {
    const { assessmentIsForEstimate } = require('../estimate-photo-assessment');
    const estimates = await knex('estimates').where({ customer_id: customerId }).whereIn('status', LIVE_STATUSES)
      .whereNull('archived_at').orderBy('created_at', 'desc').limit(NEWEST);
    for (const estimate of estimates) {
      const quote = await assessmentIsForEstimate(diagnostic, estimate, knex) ? await lawnQuoteOf(estimate) : null;
      if (quote) return quote;
    }
  } catch (err) {
    logger.warn(`[lawn-cards] quote not shown: ${err?.code || err?.name || 'Error'}`);
  }
  return null;
}

module.exports = { liveLawnQuote };
