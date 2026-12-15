'use strict';

/**
 * Open Card Dispute AI Kill-Switch Guard.
 *
 * Blocks automated AI SMS sending and unanswered-reply auto-sending whenever
 * a customer has ANY open billing dispute across Waves' three canonical
 * dispute sources:
 *   1. `payments.status = 'disputed'`
 *   2. Active dispute `collection_hold` flag in `collections_flags`
 *      (via canonical `customerHasActiveCollectionHold`)
 *   3. `annual_prepay_terms.dispute_suspended_at IS NOT NULL`
 *
 * Fail-closed: any database error or missing customerId returns
 * `{ open: true, reasons: ['lookup_failed'] }` so automated AI messaging never
 * sends during a billing/dispute outage.
 */

const db = require('../models/db');
const { customerHasActiveCollectionHold } = require('./collections/collection-hold');

async function hasOpenCustomerDispute(customerId, conn = db) {
  if (!customerId) {
    return { open: true, reasons: ['missing_customer_id'] };
  }
  try {
    const [disputedPayment, collectionHold, prepaySuspended] = await Promise.all([
      conn('payments')
        .where({ customer_id: customerId, status: 'disputed' })
        .first('id'),
      customerHasActiveCollectionHold(customerId, conn),
      conn('annual_prepay_terms')
        .where({ customer_id: customerId })
        .whereNotNull('dispute_suspended_at')
        .first('id'),
    ]);

    const reasons = [];
    if (disputedPayment) reasons.push('disputed_payment');
    if (collectionHold) reasons.push('collection_dispute_hold');
    if (prepaySuspended) reasons.push('annual_prepay_dispute_suspended');
    return { open: reasons.length > 0, reasons };
  } catch {
    return { open: true, reasons: ['lookup_failed'] };
  }
}

module.exports = {
  hasOpenCustomerDispute,
};
