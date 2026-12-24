/**
 * Intelligence Bar — refund a card or bank payment taken through Stripe
 * server/services/intelligence-bar/refund-tools.js
 *
 * Owner ruling 2026-12-24 (bar access to money actions; reverses the earlier "refunds stay closed" rule for the
 * owner login only). refund_payment runs the customer page's own Refund handler in process
 * (admin-customers.js refundPaymentFromBar), so the audit row, the refund amount, the ledger and the customer's refund
 * email are the page's own (StripeService.refund).
 *
 * Always a confirm card, owner login only (FULL_ACCESS_TWO_STEP_TOOL_NAMES), never owner-direct, platform path only,
 * dark behind GATE_IB_REFUND_PAYMENT.
 *
 *   unconfirmed -> a PREVIEW: nothing is written and Stripe is not called. `_version` pins what the card showed.
 *   confirmed   -> re-derives the preview, refuses with preview_changed on any drift, then runs the handler once.
 *                  A refund whose outcome is unknown is reported as unknown, never as failed.
 */
const db = require('../../models/db');
const logger = require('../logger');
const { UUID_RE } = require('./task-context');
const { computeRefundSurcharge } = require('../stripe-pricing');
const { dateOnlyString } = require('../../utils/date-only');

const REFUND_TOOLS = [
  {
    name: 'refund_payment',
    description: `Refund ONE payment a customer made by card or bank through Stripe: the customer page's Refund button. Real money goes back to the customer. The first call returns a PREVIEW and moves nothing; the owner approves on the confirmation card. Owner login only.
Give customer_id, and either full_refund true (everything still refundable) or amount (dollars, before any card surcharge; the matching share of the surcharge is added). Never guess which: if the owner did not say full or an amount, ask. Leave payment_id out unless you know it: with one refundable payment it is used, with several the call returns the list to choose from.
Effects: the money goes back to the original card or bank account, and the customer is emailed a refund notice. A full refund also marks the invoice it paid as refunded.
Refused: cash, check and other payments taken outside Stripe, a payment that covered several invoices at once, a payer's payment, an invoice also paid partly by hand, and a payment with an unfinished refund.
Use for: "refund her last payment", "give him $40 back on his card", "refund the full amount".`,
    input_schema: {
      type: 'object',
      properties: {
        customer_id: { type: 'string', format: 'uuid', description: 'The customer who paid' },
        payment_id: { type: 'string', format: 'uuid', description: 'The payment to refund, when known (from this tool\'s own list)' },
        amount: { type: 'number', exclusiveMinimum: 0, description: 'Dollars to refund, before any card surcharge. Not with full_refund.' },
        full_refund: { type: 'boolean', description: 'true = refund everything still refundable. Not with amount.' },
      },
      required: ['customer_id'],
    },
    _sideEffects: true,
  },
];

const refusal = (error, code, extra = {}) => ({ error, code, ...extra });
const toCents = (value) => Math.round((Number(value) || 0) * 100);
const dollars = (cents) => `$${(cents / 100).toFixed(2)}`;

function metaOf(payment) {
  if (!payment.metadata) return {};
  if (typeof payment.metadata !== 'string') return payment.metadata;
  try { return JSON.parse(payment.metadata) || {}; } catch { return {}; }
}

// What is left on a payment, as the customer page's Refund form works it out: the entry is before surcharge.
function balanceOf(payment) {
  const paid = toCents(payment.amount);
  const refunded = toCents(payment.refund_amount);
  const surcharge = Math.max(0, Number(payment.surcharge_amount_cents) || 0);
  const surchargeBack = Math.min(surcharge, Math.max(0, Number(payment.refunded_surcharge_cents) || 0));
  const remaining = Math.max(0, paid - refunded);
  const base = remaining - Math.min(surcharge - surchargeBack, remaining);
  return { paid, refunded, surcharge, surchargeBack, remaining, maxEntry: base > 0 ? base : remaining };
}

// The total Stripe sends for an entry: the shared surcharge calculation, capped at what is left.
function grossFor(entry, b) {
  const share = computeRefundSurcharge({
    refundBaseCents: entry,
    originalBaseCents: Math.max(0, b.paid - b.surcharge),
    originalSurchargeCents: b.surcharge,
    totalRefundedBaseCents: Math.max(0, b.refunded - b.surchargeBack),
    alreadyRefundedSurchargeCents: b.surchargeBack,
  });
  return Math.min(entry + share, Math.max(entry, b.remaining));
}

// The rows the customer page shows a Refund button on.
const hasRefundButton = (p) => p.processor === 'stripe' && Boolean(p.stripe_payment_intent_id)
  && p.status === 'paid' && p.refund_status !== 'full' && balanceOf(p).remaining > 0;

const listed = (p) => ({
  payment_id: p.id, date: dateOnlyString(p.payment_date), amount: dollars(toCents(p.amount)),
  refundable: dollars(balanceOf(p).maxEntry), description: p.description || null, card_last_four: p.card_last_four || null,
});

async function choosePayment(input) {
  const query = db('payments').where({ customer_id: input.customer_id });
  if (input.payment_id) {
    const payment = await query.where({ id: input.payment_id }).first();
    return payment ? { payment } : refusal('That payment is not on this customer.', 'payment_not_found');
  }
  const open = (await query.where({ processor: 'stripe', status: 'paid' }).orderBy('payment_date', 'desc')).filter(hasRefundButton);
  if (!open.length) return refusal('This customer has no card or bank payment that can be refunded.', 'nothing_refundable');
  if (open.length === 1) return { payment: open[0] };
  return refusal('This customer has more than one refundable payment. Ask which one, then call again with its payment_id.',
    'payment_choice_required', { payments: open.slice(0, 10).map(listed), more: open.length > 10 });
}

async function paidPartlyByHand(invoiceId) {
  if (!invoiceId) return false;
  return Boolean(await db('payments').where({ status: 'paid' })
    .whereRaw("metadata::jsonb ->> 'invoice_id' = ?", [String(invoiceId)])
    .whereRaw("metadata::jsonb ->> 'partial_payment' = 'true'")
    .first('id'));
}

// StripeService.refund's own refusals, plus the rows with no Refund button and a payer's money (left to the page).
async function paymentRefusal(payment, meta) {
  if (payment.processor !== 'stripe' || !payment.stripe_payment_intent_id) {
    return refusal('This payment was not taken through Stripe, so it cannot be refunded to a card. Return it the way it was paid.', 'not_stripe');
  }
  if (meta.combined_payment) {
    return refusal('This payment covered several invoices in one charge, so the bar can’t refund part of it. Refund the whole charge in the Stripe dashboard.', 'combined_payment');
  }
  if (payment.payer_id || payment.statement_id) return refusal('A payer made this payment, so the bar can’t refund it.', 'payer_payment');
  if (meta.pending_refund_key) {
    return refusal('An earlier refund on this payment has not been confirmed. Check it in Stripe before starting another.', 'refund_unresolved');
  }
  if (!hasRefundButton(payment)) return refusal('Nothing is left to refund on this payment, or it has not been collected.', 'nothing_refundable');
  if (await paidPartlyByHand(meta.invoice_id)) {
    return refusal('This invoice was also paid partly by hand, so a card refund would not match the bill. Handle this refund by hand.', 'part_payment');
  }
  return null;
}

function entryCents(input, balance) {
  if ((input.full_refund === true) === (input.amount != null)) {
    return refusal('Say either the full refund or a dollar amount, not both.', 'amount_required');
  }
  const cents = input.full_refund === true ? balance.maxEntry : toCents(input.amount);
  if (cents <= 0 || cents > balance.maxEntry) {
    return refusal(`The refund must be between $0.01 and ${dollars(balance.maxEntry)}.`, 'invalid_amount');
  }
  return { cents };
}

async function buildPlan(input) {
  if (!UUID_RE.test(String(input.customer_id || ''))) return refusal('A valid customer_id is required', 'invalid_target');
  const choice = await choosePayment(input);
  if (choice.error) return choice;
  const { payment } = choice;
  const meta = metaOf(payment);
  const refused = await paymentRefusal(payment, meta);
  if (refused) return refused;
  const balance = balanceOf(payment);
  const entry = entryCents(input, balance);
  if (entry.error) return entry;
  const customer = await db('customers').where({ id: input.customer_id }).first('first_name', 'last_name', 'company_name');
  const gross = grossFor(entry.cents, balance);
  return {
    preview: true,
    tool: 'refund_payment',
    customer_id: input.customer_id,
    customer_name: [customer?.first_name, customer?.last_name].filter(Boolean).join(' ') || customer?.company_name || null,
    payment_id: payment.id,
    payment: `${dollars(balance.paid)} on ${dateOnlyString(payment.payment_date)}${payment.card_last_four ? `, card ending ${payment.card_last_four}` : ''}`,
    refund_total: dollars(gross),
    surcharge_included: dollars(gross - entry.cents),
    left_after: dollars(balance.remaining - gross),
    is_full: gross >= balance.remaining,
    _entry_cents: entry.cents,
    _version: {
      payment_id: payment.id, customer_id: input.customer_id, entry: entry.cents, gross, status: payment.status, paid: balance.paid,
      refunded: balance.refunded, surcharge: balance.surcharge, surcharge_back: balance.surchargeBack, invoice_id: meta.invoice_id || null,
    },
    note: 'PREVIEW ONLY: no money has moved. Confirm refunds exactly this amount once.',
  };
}

const UNKNOWN = 'The refund may or may not have gone through. Check this payment in Stripe before trying again; do not start a second refund.';

// The handler threw. The payment keeps its attempt marker until the outcome is known (stripe.js): only a payment with
// no marker and an unchanged refunded total is a refund that did not happen.
async function afterFailure(plan, err) {
  const base = { customer_id: plan.customer_id, payment_id: plan.payment_id };
  const row = await db('payments').where({ id: plan.payment_id }).first('metadata', 'refund_amount').catch(() => null);
  const settled = row && !metaOf(row).pending_refund_key && toCents(row.refund_amount) === plan._version.refunded;
  logger.error(`[intelligence-bar:refund] refund of payment ${plan.payment_id} ${settled ? 'failed' : 'outcome unknown'} (${err.code || err.name || 'error'})`);
  return settled
    ? { ...base, failed: true, code: 'refund_failed', error: 'The refund did not go through. No money was returned.' }
    : { ...base, outcome_unknown: true, code: 'execution_interrupted', error: UNKNOWN };
}

async function commitRefund(input, actor) {
  const pinned = input._verified_refund_version;
  if (!pinned) return refusal('Use the confirmation card to approve this refund.', 'approval_required');
  const plan = await buildPlan(input);
  if (plan.error) return refusal(`No money was returned: ${plan.error}`, plan.code, { preview_changed: true });
  if (JSON.stringify(plan._version) !== JSON.stringify(pinned)) {
    return refusal('The payment changed after the card was shown, so nothing was refunded. Ask again for a fresh card.', 'preview_changed', { preview_changed: true });
  }
  let result;
  try {
    result = await require('../../routes/admin-customers').refundPaymentFromBar({
      customerId: plan.customer_id, paymentId: plan.payment_id, amount: plan._entry_cents / 100, actor,
    });
  } catch (err) {
    return afterFailure(plan, err);
  }
  const base = { customer_id: plan.customer_id, payment_id: plan.payment_id };
  if (result.status !== 200) return { ...base, failed: true, code: 'refund_refused', error: `No money was returned: ${result.json?.error || 'the customer page refused it'}` };
  const issued = dollars(toCents(result.json?.refund_issued_amount));
  logger.info(`[intelligence-bar:refund] refunded payment ${plan.payment_id}`);
  return { ...base, success: true, refunded: issued,
    note: `${issued} was refunded to the original card or bank account. Banks usually take several days to show it.` };
}

function cardLines(preview) {
  if (preview?.preview !== true) return [];
  const billing = (text) => ({ kind: 'billing', text });
  return [
    billing(`Refund ${preview.refund_total} to ${preview.customer_name || preview.customer_id}`),
    billing(`Payment: ${preview.payment}`),
    ...(preview.surcharge_included === '$0.00' ? [] : [billing(`Includes ${preview.surcharge_included} of the card surcharge.`)]),
    billing(preview.is_full
      ? 'This refunds everything left on the payment. The invoice it paid is marked refunded, account credit used on it goes back to the customer, and any annual prepay it paid for ends.'
      : `${preview.left_after} stays collected on this payment.`),
    { kind: 'comms', text: 'The customer is emailed a refund notice if they have an email on file.' },
    billing('A refund cannot be undone.'),
  ];
}

async function executeRefundTool(toolName, input = {}, actionContext = {}) {
  if (toolName !== 'refund_payment') return { error: `Unknown tool: ${toolName}` };
  if (actionContext.fullAccess !== true) return refusal('Refunds from the bar are limited to the owner account.', 'permission_denied');
  if (!require('../../config/feature-gates').ibRefundPaymentLive()) return refusal('Refunding from the bar is switched off.', 'gate_off');
  try {
    // Only /confirm-action sets confirmed (route-derived, never a model param).
    return input.confirmed === true ? await commitRefund(input, { technicianId: actionContext.technicianId || null }) : await buildPlan(input);
  } catch (err) {
    logger.error(`[intelligence-bar:refund] ${toolName} failed (${err.code || err.name || 'error'})`);
    return input.confirmed === true
      ? { failed: true, code: 'refund_failed', error: 'The refund could not be checked, so it was not started. No money was returned.' }
      : { error: 'Could not prepare the refund' };
  }
}

module.exports = { REFUND_TOOLS, executeRefundTool, cardLines };
