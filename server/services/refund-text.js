/**
 * The refund text (GATE_REFUND_TEXT, owner 2026-12-24): "Waves refunded $129.00 on September 15."
 * Until now a refund was only emailed (payment-lifecycle-email.js sendRefundIssued, which calls this).
 *
 * One scheduled sms_log row per customer and refund; the scheduled-SMS executor sends it, so quiet hours, retries,
 * opt-outs, the template switch and the current phone number are its rules, not this module's. Both the admin refund
 * and the Stripe webhook report the same refund: the row is keyed on the refund id under an advisory lock, so the
 * second caller adds nothing.
 *
 * hasEmailLeg: the refund email is its own send, so a customer who chose Email only for payment receipts is not texted
 * and nobody gets a second email.
 */
const db = require('../models/db');
const logger = require('./logger');
const { refundTextLive } = require('../config/feature-gates');

const TEMPLATE_KEY = 'refund_issued';
const ENTRY_POINT = 'refund_issued_deferred';

async function queueRefundText({ customerId, paymentId, refundId, amount, refundDate }) {
  if (!refundTextLive() || !(Number(amount) > 0)) return false;
  const customer = await db('customers').where({ id: customerId }).first('id', 'first_name', 'phone');
  if (!customer?.phone) return false;
  const body = await require('./sms-template-renderer').renderSmsTemplate(TEMPLATE_KEY, {
    first_name: String(customer.first_name || '').trim() || 'there',
    amount: Number(amount).toFixed(2),
    refund_date: refundDate,
  }, { workflow: TEMPLATE_KEY, entity_type: 'payment', entity_id: paymentId });
  if (!body) return false; // switched off, or could not be filled in (logged by the renderer)

  const eventKey = `refund-issued:${refundId}:${customer.id}`;
  return db.transaction(async (trx) => {
    await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [eventKey]);
    const existing = await trx('sms_log')
      .where({ customer_id: customer.id, message_type: TEMPLATE_KEY })
      .whereRaw("metadata->>'notificationEventKey' = ?", [eventKey])
      .first('id');
    if (existing) return false;
    await trx('sms_log').insert({
      customer_id: customer.id,
      direction: 'outbound',
      from_phone: require('../config/twilio-numbers').getOutboundNumber(),
      to_phone: customer.phone,
      message_body: body,
      status: 'scheduled',
      scheduled_for: new Date(),
      message_type: TEMPLATE_KEY,
      metadata: JSON.stringify({
        entry_point: ENTRY_POINT,
        requires_registered_dispatch: true,
        replay_purpose: 'payment_receipt',
        billingDeliveryCategory: 'payment_receipt',
        notificationEventKey: eventKey,
        hasEmailLeg: true,
        template_key: TEMPLATE_KEY,
        payment_id: paymentId,
        refund_id: refundId,
        refresh_customer_phone: true,
        resolve_from_by_customer: true,
      }),
    });
    logger.info(`[refund-text] queued for payment ${paymentId}`);
    return true;
  });
}

// Before the send: a refund the bank returned must not be announced, and turning the gate off stops a waiting text.
async function recheckRefundText(meta) {
  if (!refundTextLive()) return { eligible: false, reason: 'refund-text-gate-off' };
  const payment = await db('payments').where({ id: meta.payment_id }).first('metadata');
  if (!payment) return { eligible: false, reason: 'payment-not-found' };
  const metadata = typeof payment.metadata === 'string' ? JSON.parse(payment.metadata) : payment.metadata;
  const bounced = metadata?.failed_refund_ids;
  if (Array.isArray(bounced) && bounced.includes(meta.refund_id)) return { eligible: false, reason: 'refund-bounced' };
  return { eligible: true };
}

module.exports = { queueRefundText, recheckRefundText };
