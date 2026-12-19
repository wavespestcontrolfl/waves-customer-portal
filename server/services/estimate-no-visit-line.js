'use strict';

/**
 * How Waves quotes without a visit, in one sentence (owner 2026-11-21, his exact words).
 *
 * In the four weeks to Nov 15, 9 of 16 calls about how the estimate works asked whether someone comes out to quote.
 * Two places say the sentence:
 *   - the office's call script line (services/csr/weekly-call-outcomes.js), and
 *   - the estimate email, as the payload variable {{estimate_no_visit_line}} that migration 20261122030000 put in a
 *     paragraph under the price rows of estimate.delivery.
 *
 * The email carries it for a home estimate only. estimate.delivery also goes out for a commercial estimate that has
 * no proposal, and the sentence speaks of a home and yard. The renderer drops a paragraph whose content renders
 * blank, so an estimate that is not a home estimate gets the email it got before.
 *
 * The rule reads the ESTIMATE, never the account: a business owner's quote for their own house is a home estimate.
 * Measured on the estimates sent in the 90 days to Nov 21: 176 of the 183 residential ones get the line. The other
 * seven are six condos and one row with a commercial mark.
 */

const logger = require('./logger');

const NO_VISIT_QUOTE_LINE = 'We measure your home and yard from county records and satellite images, so most quotes need no visit.';
const NO_VISIT_LINE_VARIABLE = 'estimate_no_visit_line';

// The sentence for a home estimate, '' for every other one. Fails closed, in three steps:
// - a proposal gets none;
// - a row whose category is not RESIDENTIAL (the column default) gets none;
// - a row that says commercial anywhere gets none. isCommercialEstimateRow (plan-start-eligibility.js) is the one
//   full reading of that: the tier, the service label, a proposal or its scaffold, and every commercial mark or
//   commercial service key in the estimate data (the scans of the save and of the booking path are inside it).
//   It gets the estimate data as the row holds it: the check parses a serialized payload itself, and it reads a
//   payload that is one plain text (a bare service key such as "commercial_pest") too.
//   It is asked with a manager present (its strictest reading), because the role of the contact is on the customer
//   and an optional line does not earn a customer lookup in the send path. Under that reading a condo says
//   commercial whoever the contact is: a condo's contact can be its property manager, and a condo has no yard.
//   A single-family home, a townhome, a duplex and a mobile home read as homes under both readings.
// The line is optional and the estimate email is not: a row that cannot be read gets no line, never a failed send.
function noVisitLineFor(estimate = {}, { proposalMode = false } = {}) {
  if (proposalMode || require('./field-finding-publication').isYardFindingEstimate(estimate)) return '';
  if (String(estimate?.category || '').trim().toUpperCase() !== 'RESIDENTIAL') return '';
  try {
    const { isCommercialEstimateRow } = require('./plan-start-eligibility');
    const row = { ...estimate, estimate_data: estimate.estimate_data ?? estimate.estimateData };
    return isCommercialEstimateRow(row, true) ? '' : NO_VISIT_QUOTE_LINE;
  } catch (err) {
    logger.warn(`[estimate-no-visit-line] estimate ${estimate?.id || '(no id)'} could not be read as home or commercial; no line: ${err.message}`);
    return '';
  }
}

// A reviewed or scheduled send carries the email the office reviewed, and a business never gets the home-and-yard
// sentence. The review keeps the line (messages.email.noVisitLine) only when the value changes the reviewed email
// (buildEstimateSendPreview renders it with and without). At the send, `lineNow` is the line as the row reads at
// that moment (its category, tier or service label can change with no change to the saved offer, and the
// template content hash does not cover payload values):
// - no review: the send carries lineNow;
// - the review kept the line and the row still gets it: the send carries it;
// - the review kept the line and the row no longer gets it (the estimate was made commercial after the review):
//   STALE. The send is refused and the office reviews again. The approved words are never sent to an estimate
//   they no longer fit, and never dropped in silence;
// - the review kept no line: the send carries none, whatever the row reads now. That is an email the line does
//   not change (the updated-estimate email, a template an admin rewrote), an estimate that had no line, and a
//   review or a schedule made before this line existed (the template version it pinned has no paragraph).
//   Nothing is stale there: a sentence the office did not see is left out, never added.
// The SMTP copy has no line, so an SMTP review keeps none.
function reviewedNoVisitLine(reviewedMessages) {
  const reviewedEmail = reviewedMessages?.email;
  if (!reviewedEmail || reviewedEmail.provider === 'smtp') return '';
  return typeof reviewedEmail.noVisitLine === 'string' ? reviewedEmail.noVisitLine : '';
}
function noVisitLineStale(reviewedMessages, lineNow) {
  const reviewed = reviewedNoVisitLine(reviewedMessages);
  return reviewed !== '' && reviewed !== lineNow;
}
function noVisitLineForSend(reviewedMessages, lineNow) {
  if (!reviewedMessages) return lineNow || '';
  const reviewed = reviewedNoVisitLine(reviewedMessages);
  return reviewed !== '' && reviewed === lineNow ? reviewed : '';
}

// The estimate page's copy of the line (owner 2026-11-22, option B: under the satellite photo in the Waves AI card). It is
// the `noVisitLine` key of GET /api/estimates/:token/data, and it is there only for an estimate the email's rule above
// reads as a home estimate, so the page and the email never disagree about who is a home customer. The route asks only
// for an open estimate whose every service is priced from the measured home and yard alone (estimateIsRemoteMeasured in
// routes/estimate-public.js). A row that cannot be read gets no key, never a failed page.
function noVisitLinePageBlock(estimate) {
  try {
    const { normalizeProposal } = require('./estimate-proposal');
    const line = noVisitLineFor(estimate, { proposalMode: normalizeProposal(estimate).enabled });
    return line ? { noVisitLine: line } : {};
  } catch (err) {
    logger.warn(`[estimate-no-visit-line] page line skipped for estimate ${estimate?.id || '(no id)'}: ${err.message}`);
    return {};
  }
}

module.exports = {
  NO_VISIT_QUOTE_LINE, NO_VISIT_LINE_VARIABLE, noVisitLineFor, noVisitLineStale, noVisitLineForSend, noVisitLinePageBlock,
};
