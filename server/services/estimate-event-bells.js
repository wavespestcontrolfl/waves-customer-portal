'use strict';

/**
 * The bell for a customer's first look at an estimate, and for a decline. The estimate page raises them as they happen;
 * attention-bells.js closes them once the estimate is accepted, declined, expired, archived or sent again, and
 * admin-alert-relevance.js once a person has called, texted or emailed the customer.
 */

const logger = require('./logger');
const { raiseBell } = require('./attention-bells');
const { isUndeliveredSelfServe } = require('./self-serve-estimates');
const { estimateItem } = require('./attention-bell-kinds');

// Never throws: the page's own work must not fail over a bell.
async function ring(prefix, estimate, template, detail) {
  try {
    const { id, spec, metadata } = estimateItem(estimate, {
      templates: [template], doneWhen: 'estimate_decided', why: detail || 'Open the estimate to see it.',
    });
    return await raiseBell('estimate', `${prefix}${id}`, spec, { metadata });
  } catch (err) {
    logger.error(`[estimate-event-bells] ${prefix} not raised for estimate ${estimate?.id}: ${err.code || err.name}`);
    return null;
  }
}

// A quote the customer made themselves and nobody sent promises no follow-up (self-serve-estimates.js).
const ringEstimateViewed = async (estimate) => (isUndeliveredSelfServe(estimate?.source, estimate?.estimate_data) ? null : ring('estimate-viewed:', estimate, (who) => `${who} viewed their estimate`, estimate?.address));
const ringEstimateDeclined = (estimate, reason) => ring('estimate-declined:', estimate, (who) => `${who} declined their estimate`, reason);

module.exports = { ringEstimateViewed, ringEstimateDeclined };
