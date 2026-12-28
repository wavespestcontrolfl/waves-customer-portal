/**
 * The correction the office may text after undoing a payment the customer was already told about
 * (GATE_UNDO_PAYMENT_CORRECTION; owner 2026-12-28). This module sends nothing: it writes the words. The Undo payment window shows them,
 * a person changes them if they like, and only their own Send goes out, through POST /api/admin/communications/sms with that route's checks.
 */
const db = require('../models/db');
const logger = require('./logger');
const { undoPaymentCorrectionLive } = require('../config/feature-gates');

// What the customer was told about the invoice since the payment: 'receipt', 'message', or null. Read before Undo clears the receipt stamps.
async function customerToldSince(conn, invoice, since) {
  if (invoice.receipt_sent_at || invoice.receipt_sms_sent_at) return 'receipt';
  const sent = await conn('messaging_audit_log')
    .where({ invoice_id: String(invoice.id) }).where('created_at', '>=', since)
    .whereNotNull('sent_at')
    .select('purpose');
  if (!sent.length) return null;
  return sent.some((row) => row.purpose === 'payment_receipt') ? 'receipt' : 'message';
}

function correctionText({ firstName, invoice, amount, told }) {
  return [
    `Hi${firstName ? ` ${firstName}` : ''}, we recorded a $${amount.toFixed(2)} payment on invoice ${invoice.invoice_number} by mistake.`,
    told === 'receipt' ? 'Please disregard the receipt we sent.' : '',
    invoice.status === 'draft' ? '' : 'That invoice is still open.',
    'We are sorry for the mix-up.',
  ].filter(Boolean).join(' ');
}

// { to, customerId, body } for the window, or null: the gate is off, nothing was sent, another party pays the bill, or there is no number.
// The payment is already undone, so a failed read costs the offer and nothing else.
async function correctionDraft({ invoice, amount, told }) {
  if (!undoPaymentCorrectionLive() || !told || invoice.payer_id) return null;
  try {
    const customer = await db('customers').where({ id: invoice.customer_id }).whereNull('deleted_at').first('id', 'first_name', 'phone');
    if (!customer?.phone) return null;
    return { to: customer.phone, customerId: customer.id, body: correctionText({ firstName: customer.first_name, invoice, amount, told }) };
  } catch (err) {
    logger.warn(`[payment-undo-correction] draft failed for invoice ${invoice.id}: ${err.message}`);
    return null;
  }
}

module.exports = { customerToldSince, correctionDraft };
