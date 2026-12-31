'use strict';

/**
 * The office bell for a saved card that was not charged because a promo code waiting on the bill could not be applied.
 * Rung by the automatic charges nobody watches: a grouped-visit closeout, the balance sweep and the failed-card retry
 * (Adam, 2026-12-28). One bell per bill, however often they try. attention-bells.js closes it once the code is settled or
 * the bill is. It sends nothing to a customer or a technician.
 */

const db = require('../models/db');
const logger = require('./logger');
const { raiseBell } = require('./attention-bells');
const { promoChargeBlockedItem, PROMO_CHARGE_BLOCKED_PREFIX } = require('./attention-bell-kinds');

/** Never throws: the closeout, sweep or retry must not fail over a bell. Any other charge error rings nothing here. */
async function ringPromoChargeBlocked(err, invoiceId) {
  if (err?.code !== 'PENDING_PROMO_REQUIRES_SETUP') return null;
  try {
    const invoice = await db('invoices as i').leftJoin('customers as c', 'c.id', 'i.customer_id').where('i.id', invoiceId)
      .first('i.id', 'i.invoice_number', 'c.first_name', 'c.last_name');
    const { id, spec, metadata } = promoChargeBlockedItem(invoice);
    return await raiseBell('billing', `${PROMO_CHARGE_BLOCKED_PREFIX}${id}`, spec, { metadata });
  } catch (bellErr) {
    logger.error(`[promo-charge-bell] not raised for invoice ${invoiceId}: ${bellErr.code || bellErr.name}`);
    return null;
  }
}

module.exports = { ringPromoChargeBlocked };
