/**
 * One invoice can owe a second receipt: a payment the office undid (invoice-manual-payment-undo.js) and the one that replaced it.
 * Every automatic receipt carries a once-per-invoice key, so the second one would be dropped as already sent. After an Undo the keys
 * get a suffix naming that Undo; every other invoice keeps the plain keys.
 */
const db = require('../models/db');
const logger = require('./logger');

const PAYMENT_UNDONE_ACTION = 'invoice.manual_payment_undone';

// { suffix, since }: since = when the last full payment was undone (a receipt from before it says nothing about the payment now); the start of time when none was.
// An unreadable audit row answers the plain keys: a receipt may then be held back, never sent twice.
async function receiptRound(invoiceId, conn = db) {
  try {
    const undone = await conn('audit_log')
      .where({ resource_type: 'invoices', resource_id: invoiceId, action: PAYMENT_UNDONE_ACTION })
      .whereRaw("metadata->>'part' IS NULL")
      .orderBy('created_at', 'desc')
      .first('id', 'created_at');
    if (undone?.id) return { suffix: `:after-undo:${undone.id}`, since: undone.created_at };
  } catch (err) {
    logger.warn(`[receipt-round] undo look-up failed for invoice ${invoiceId}: ${err.message}`);
  }
  return { suffix: '', since: new Date(0) };
}

const receiptEventKey = async (invoiceId, conn = db) => `invoice:${invoiceId}:receipt${(await receiptRound(invoiceId, conn)).suffix}`;
const autoReceiptEmailKey = async (invoiceId) => `receipt_email_auto:${invoiceId}${(await receiptRound(invoiceId)).suffix}`;

module.exports = { PAYMENT_UNDONE_ACTION, receiptRound, receiptEventKey, autoReceiptEmailKey };
