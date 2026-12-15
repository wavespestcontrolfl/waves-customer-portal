'use strict';

/**
 * Open Card Dispute AI Kill-Switch Guard.
 *
 * Blocks automated AI SMS sending and unanswered-reply auto-sending whenever
 * a customer has ANY currently open billing dispute across Waves' four
 * canonical dispute sources:
 *   1. Open `payments.status = 'disputed'` rows (excluding closed lost
 *      disputes stamped `metadata->>'dispute_final' IS NOT NULL`)
 *   2. Active `collection_hold` flag in `collections_flags`
 *      (via canonical `messagingHeldByCollectionHold`)
 *   3. `annual_prepay_terms.dispute_suspended_at IS NOT NULL`
 *   4. Unresolved partial combined-payment disputes in `stripe_orphan_charges`
 *      (`resolved = false` and `stripe_payment_intent_id LIKE '%:partial-dispute:%'`)
 *
 * Fail-closed: any database error or missing customerId returns
 * `{ open: true, reasons: ['lookup_failed'] }` so automated AI messaging never
 * sends during a billing/dispute outage.
 */

const db = require('../models/db');
const { messagingHeldByCollectionHold } = require('./collections/collection-hold');

const RAW_OPEN_DISPUTE_SQL = `
  SELECT (
    EXISTS (
      SELECT 1 FROM payments
      WHERE status = 'disputed'
        AND (metadata IS NULL OR metadata->>'dispute_final' IS NULL)
        AND (
          customer_id = ?
          OR (
            customer_id IS NULL
            AND (
              metadata->>'waves_customer_id' = ?::text
              OR EXISTS (
                SELECT 1 FROM invoices i
                WHERE i.id::text = metadata->>'combined_anchor_invoice_id'
                  AND i.customer_id = ?
              )
            )
          )
        )
    )
    OR EXISTS (
      SELECT 1 FROM collections_flags
      WHERE customer_id = ? AND flag = 'collection_hold'
        AND released_at IS NULL
    )
    OR EXISTS (
      SELECT 1 FROM annual_prepay_terms apt
      WHERE apt.customer_id = ? AND apt.status = 'payment_pending'
        AND apt.dispute_suspended_at IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM payments fp
          WHERE fp.customer_id = apt.customer_id AND fp.status = 'disputed'
            AND fp.metadata->>'dispute_final' IS NOT NULL
            AND fp.metadata->>'invoice_id' = apt.prepay_invoice_id::text
        )
    )
    OR EXISTS (
      SELECT 1 FROM stripe_orphan_charges soc
      WHERE COALESCE(soc.resolved, false) = false
        AND soc.stripe_payment_intent_id LIKE '%:partial-dispute:%'
        AND (
          soc.customer_id = ?
          OR (
            soc.customer_id IS NULL
            AND (
              EXISTS (
                SELECT 1 FROM payments p
                WHERE p.customer_id = ?
                  AND (
                    (soc.stripe_charge_id IS NOT NULL AND p.stripe_charge_id = soc.stripe_charge_id)
                    OR p.stripe_payment_intent_id = SPLIT_PART(soc.stripe_payment_intent_id, ':partial-dispute:', 1)
                  )
              )
              OR EXISTS (
                SELECT 1 FROM invoices i
                WHERE i.customer_id = ?
                  AND i.stripe_payment_intent_id = SPLIT_PART(soc.stripe_payment_intent_id, ':partial-dispute:', 1)
              )
            )
          )
        )
    )
  ) AS open_dispute
`;

async function hasOpenCustomerDisputeRaw(customerId, conn) {
  const res = await conn.raw(RAW_OPEN_DISPUTE_SQL, [
    customerId, customerId, customerId, customerId, customerId, customerId, customerId, customerId,
  ]);
  const val = res?.rows?.[0]?.open_dispute;
  if (typeof val !== 'boolean') return { open: true, reasons: ['lookup_failed'] };
  return { open: val, reasons: val ? ['open_dispute_raw'] : [] };
}

async function hasOpenCustomerDispute(customerId, conn = db) {
  if (!customerId) {
    return { open: true, reasons: ['missing_customer_id'] };
  }
  try {
    if (typeof conn !== 'function' && conn && typeof conn.raw === 'function') {
      return await hasOpenCustomerDisputeRaw(customerId, conn);
    }
    const cidText = String(customerId);
    const [disputedPayment, collectionHold, prepaySuspended, partialDispute] = await Promise.all([
      conn('payments')
        .where({ status: 'disputed' })
        .whereRaw("(metadata IS NULL OR metadata->>'dispute_final' IS NULL)")
        .whereRaw(
          `(customer_id = ? OR (customer_id IS NULL AND (metadata->>'waves_customer_id' = ? OR EXISTS (SELECT 1 FROM invoices i WHERE i.id::text = metadata->>'combined_anchor_invoice_id' AND i.customer_id = ?))))`,
          [customerId, cidText, customerId],
        )
        .first('id'),
      messagingHeldByCollectionHold(customerId, conn),
      conn('annual_prepay_terms')
        .where({ customer_id: customerId, status: 'payment_pending' })
        .whereNotNull('dispute_suspended_at')
        .whereRaw("NOT EXISTS (SELECT 1 FROM payments fp WHERE fp.customer_id = annual_prepay_terms.customer_id AND fp.status = 'disputed' AND fp.metadata->>'dispute_final' IS NOT NULL AND fp.metadata->>'invoice_id' = annual_prepay_terms.prepay_invoice_id::text)")
        .first('id'),
      conn('stripe_orphan_charges')
        .whereRaw('COALESCE(resolved, false) = false')
        .whereRaw("stripe_payment_intent_id LIKE '%:partial-dispute:%'")
        .whereRaw(
          `(customer_id = ? OR (customer_id IS NULL AND (EXISTS (SELECT 1 FROM payments p WHERE p.customer_id = ? AND ((stripe_orphan_charges.stripe_charge_id IS NOT NULL AND p.stripe_charge_id = stripe_orphan_charges.stripe_charge_id) OR p.stripe_payment_intent_id = SPLIT_PART(stripe_orphan_charges.stripe_payment_intent_id, ':partial-dispute:', 1))) OR EXISTS (SELECT 1 FROM invoices i WHERE i.customer_id = ? AND i.stripe_payment_intent_id = SPLIT_PART(stripe_orphan_charges.stripe_payment_intent_id, ':partial-dispute:', 1)))))`,
          [customerId, customerId, customerId],
        )
        .first('id'),
    ]);

    const reasons = [];
    if (disputedPayment) reasons.push('disputed_payment');
    if (collectionHold && collectionHold.held) {
      reasons.push(collectionHold.reason === 'lookup_failed' ? 'lookup_failed' : 'collection_dispute_hold');
    }
    if (prepaySuspended) reasons.push('annual_prepay_dispute_suspended');
    if (partialDispute) reasons.push('partial_combined_dispute');
    return { open: reasons.length > 0, reasons };
  } catch {
    return { open: true, reasons: ['lookup_failed'] };
  }
}

function openDisputeProviderPreSendCheck({ customerId }) {
  return async (handoffArg = {}) => {
    const conn = typeof handoffArg === 'function' ? handoffArg : (handoffArg && handoffArg.dbi) || db;
    const state = await hasOpenCustomerDispute(customerId, conn);
    return state.open ? { ok: false, code: 'open_dispute_hold', reason: 'open_dispute_hold' } : { ok: true };
  };
}

module.exports = {
  hasOpenCustomerDispute,
  openDisputeProviderPreSendCheck,
};
