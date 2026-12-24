/**
 * Intelligence Bar — cover one invoice with the customer's account credit
 * server/services/intelligence-bar/apply-credit-tools.js
 *
 * Owner ruling 2026-12-24 (bar access to money actions; reverses the earlier "never apply account credit" rule for the
 * owner login only). apply_account_credit runs the Invoices "Apply account credit" handler in process
 * (admin-invoices.js applyCreditFromBar): whole balance only, invoice becomes prepaid.
 *
 * Always a confirm card, owner login only (FULL_ACCESS_TWO_STEP_TOOL_NAMES), never owner-direct, platform path only,
 * dark behind GATE_IB_APPLY_CREDIT.
 *
 *   unconfirmed -> a PREVIEW: nothing is written. `_version` pins what the card showed.
 *   confirmed   -> re-derives the preview, refuses with preview_changed on any drift, then runs the handler once with the
 *                  approved amount, balance and plan, which the handler checks again under its locks. The visit the card named is
 *                  kept with the settlement for the closeout retry.
 * Checked by the handler alone, at Confirm (reading them can write or needs Stripe): a pay-page payment in progress and an
 * unsettled saved-card charge. Both refuse before any credit moves.
 */
const db = require('../../models/db');
const logger = require('../logger');
const { UUID_RE } = require('./task-context');
const { assertInvoiceCollectible, invoiceAmountDue, invoiceWithdrawnFromCustomer, neverRanVisitStatus } = require('../invoice-helpers');
const CustomerCredit = require('../customer-credit');

const APPLY_CREDIT_TOOLS = [
  {
    name: 'apply_account_credit',
    description: `Cover ONE open invoice with the customer's own account credit: the Invoices page "Apply account credit". The first call returns a PREVIEW and changes nothing; the owner approves on the confirmation card. Owner login only.
Give invoice_id; when the owner names an invoice by number or customer, look it up first. Credit must cover the whole balance due: there is no part use, and this never adds credit.
Effects: the credit is used, the invoice becomes prepaid, its reminders stop and an active payment plan on it is completed. No card is charged and no receipt is sent.
Refused: not enough credit, an invoice already paid, prepaid, processing or void, one billed to a payer, an annual-plan invoice, and one whose visit was cancelled, skipped or a no-show.
Use for: "use her credit on that invoice", "apply his account credit", "pay this invoice from their credit".`,
    input_schema: {
      type: 'object',
      properties: { invoice_id: { type: 'string', format: 'uuid', description: 'The invoice to cover' } },
      required: ['invoice_id'],
    },
    _sideEffects: true,
  },
];

const refusal = (error, code, extra = {}) => ({ error, code, ...extra });
const toCents = (value) => Math.round((Number(value) || 0) * 100);
const dollars = (cents) => `$${(cents / 100).toFixed(2)}`;

function invoiceRefusal(invoice) {
  if (invoice.payer_id || invoice.payer_statement_id || invoiceWithdrawnFromCustomer(invoice)) {
    return refusal('This invoice is billed to a payer, so the customer’s credit can’t be used on it.', 'payer_billed');
  }
  try {
    assertInvoiceCollectible(invoice);
  } catch (err) {
    return refusal(err.message, 'not_collectible');
  }
  return invoiceAmountDue(invoice) > 0 ? null : refusal('Nothing is due on this invoice.', 'nothing_due');
}

// As record_payment's card: only the customer's own debt, and an annual-plan invoice (it starts a prepaid year) stays on the page.
// A read that fails throws, so no card is offered.
async function ownerAndPlanRefusal(invoice) {
  if (!(await require('../open-balance').rowIsSelfPayDue(invoice.customer_id, invoice))) {
    return refusal('This invoice is billed to a payer, so the customer’s credit can’t be used on it.', 'payer_billed');
  }
  return await require('../invoice-prepay').resolveInvoiceTermId(invoice, db, { strict: true })
    ? refusal('This is an annual-plan invoice. Apply the credit from the Invoices page.', 'annual_plan_invoice') : null;
}

async function visitRefusal(invoice) {
  if (!invoice.scheduled_service_id) return null;
  const visit = await db('scheduled_services').where({ id: invoice.scheduled_service_id }).first('status');
  const neverRan = neverRanVisitStatus(visit?.status);
  return neverRan ? refusal(`This invoice’s visit is ${neverRan.replace('_', '-')}. Void or reissue the invoice first.`, 'visit_never_ran') : null;
}

// The visit a paid invoice would close, as record_payment's card pins it.
const closeoutPin = (visit) => (visit ? {
  visitId: visit.visitId, serviceType: visit.serviceType, date: visit.date, status: visit.status,
  updatedAtMs: visit.updatedAt ? new Date(visit.updatedAt).getTime() : null,
} : null);

// Invoice facts behind two card lines: the review request a paid visit may lead to, and an open pay-page session.
const cardFactsOf = (invoice) => ({
  mayAskReview: Boolean(invoice.service_record_id || invoice.visit_completion_packet_id),
  paySession: invoice.stripe_payment_intent_id || null,
});

async function buildPlan(input) {
  if (!UUID_RE.test(String(input.invoice_id))) return refusal('A valid invoice_id is required', 'invalid_target');
  const invoice = await db('invoices').where({ id: input.invoice_id }).first();
  if (!invoice) return refusal('Invoice not found', 'invoice_not_found');
  const refused = invoiceRefusal(invoice) || await ownerAndPlanRefusal(invoice) || await visitRefusal(invoice);
  if (refused) return refused;
  const due = toCents(invoiceAmountDue(invoice));
  const balance = toCents(await CustomerCredit.getBalance(invoice.customer_id));
  if (balance < due) return refusal(`Not enough credit: the balance is ${dollars(balance)} and the invoice needs ${dollars(due)}.`, 'insufficient_credit');
  // noHold: a settlement whose card pins its visit never holds that visit for the report, so the card names it.
  const closeout = closeoutPin(await require('../invoice-issued-closeout').issuedCloseoutTarget(invoice, { trigger: 'paid', noHold: true }));
  const facts = cardFactsOf(invoice);
  const paymentPlanId = (await db('payment_plans').where({ invoice_id: invoice.id, status: 'active' }).first('id'))?.id || null;
  const customer = await db('customers').where({ id: invoice.customer_id }).first('first_name', 'last_name', 'company_name');
  return {
    preview: true,
    tool: 'apply_account_credit',
    invoice_id: invoice.id,
    invoice_number: invoice.invoice_number,
    customer_name: [customer.first_name, customer.last_name].filter(Boolean).join(' ') || customer.company_name,
    credit_used: dollars(due),
    credit_left: dollars(balance - due),
    closes_visit: closeout ? `${closeout.serviceType || 'visit'} on ${closeout.date}` : null,
    ends_payment_plan: Boolean(paymentPlanId),
    has_pay_session: Boolean(facts.paySession),
    may_ask_review: facts.mayAskReview,
    _approved: { dueCents: due, balanceCents: balance, paymentPlanId, closeout, facts },
    _version: {
      invoice_id: invoice.id, customer_id: invoice.customer_id, status: invoice.status, due, balance, closeout,
      payment_plan: paymentPlanId, facts,
    },
    note: 'PREVIEW ONLY: no credit has been used. Confirm uses exactly this amount once.',
  };
}

async function actorOf(technicianId) {
  if (!technicianId) return { technicianId: null };
  const tech = await db('technicians').where({ id: technicianId }).first('name', 'email');
  return { technicianId, name: tech?.name || null, email: tech?.email || null };
}

// The handler threw. Its credit and invoice changes are one transaction, so the invoice's status says whether it committed.
async function afterFailure(plan, err) {
  const base = { invoice_id: plan.invoice_id, invoice_number: plan.invoice_number };
  const row = await db('invoices').where({ id: plan.invoice_id }).first('status').catch(() => null);
  logger.error(`[intelligence-bar:apply-credit] apply on invoice ${plan.invoice_id} threw (${err.code || err.name || 'error'}); status now ${row?.status || 'unreadable'}`);
  if (row && row.status === plan._version.status) {
    return { ...base, failed: true, code: 'apply_failed', error: 'The credit could not be applied. No credit was used.' };
  }
  return { ...base, outcome_unknown: true, code: 'execution_interrupted', error: 'The credit may have been used. Check this invoice before trying again.' };
}

async function commitApply(input, actionContext) {
  const pinned = input._verified_apply_credit_version;
  if (!pinned) return refusal('Use the confirmation card to approve this.', 'approval_required');
  const plan = await buildPlan(input);
  if (plan.error) return refusal(`No credit was used: ${plan.error}`, plan.code, { preview_changed: true });
  if (JSON.stringify(plan._version) !== JSON.stringify(pinned)) {
    return refusal('The invoice or the credit changed after the card was shown, so no credit was used. Ask again for a fresh card.', 'preview_changed', { preview_changed: true });
  }
  const actor = await actorOf(actionContext.technicianId);
  let result;
  try {
    result = await require('../../routes/admin-invoices').applyCreditFromBar({
      invoiceId: plan.invoice_id, actor, approvedCredit: plan._approved,
    });
  } catch (err) {
    return afterFailure(plan, err);
  }
  const base = { invoice_id: plan.invoice_id, invoice_number: plan.invoice_number };
  if (result.status !== 200) return { ...base, failed: true, code: 'apply_refused', error: `No credit was used: ${result.json?.error || 'the Invoices page refused it'}` };
  logger.info(`[intelligence-bar:apply-credit] applied credit to invoice ${plan.invoice_id}`);
  return { ...base, success: true, credit_left: dollars(toCents(result.json.balance)),
    note: `${dollars(toCents(result.json.applied))} of credit covered invoice ${plan.invoice_number}. It is marked prepaid and ${dollars(toCents(result.json.balance))} of credit is left.` };
}

function cardLines(preview) {
  if (preview?.preview !== true) return [];
  const lines = [
    [true, 'billing', `Use ${preview.credit_used} of ${preview.customer_name || 'this customer'}’s account credit on invoice ${preview.invoice_number}`],
    [true, 'billing', `The invoice is marked prepaid. ${preview.credit_left} of credit is left.`],
    [preview.ends_payment_plan, 'billing', 'This ends the payment plan on the invoice.'],
    [preview.has_pay_session, 'billing', 'The customer’s open payment page session is closed. A payment already in progress stops this.'],
    [preview.closes_visit, 'operational', `Also completes the linked visit (${preview.closes_visit}) without a report or text.`],
    [true, 'operational', 'Payment reminders for this invoice stop.'],
    [true, 'comms', 'No receipt is sent.'],
    [preview.may_ask_review, 'comms', 'The customer may get a review request later, as after any paid visit.'],
  ];
  return lines.filter(([show]) => show).map(([, kind, text]) => ({ kind, text }));
}

async function executeApplyCreditTool(toolName, input = {}, actionContext = {}) {
  if (toolName !== 'apply_account_credit') return { error: `Unknown tool: ${toolName}` };
  if (actionContext.fullAccess !== true) return refusal('Applying account credit from the bar is limited to the owner account.', 'permission_denied');
  if (!require('../../config/feature-gates').ibApplyCreditLive()) return refusal('Applying account credit from the bar is switched off.', 'gate_off');
  try {
    // Only /confirm-action sets confirmed (route-derived, never a model param).
    return input.confirmed === true ? await commitApply(input, actionContext) : await buildPlan(input);
  } catch (err) {
    logger.error(`[intelligence-bar:apply-credit] ${toolName} failed (${err.code || err.name || 'error'})`);
    return input.confirmed === true
      ? { failed: true, code: 'apply_failed', error: 'This could not be checked, so it was not started. No credit was used.' }
      : { error: 'Could not prepare this' };
  }
}

module.exports = { APPLY_CREDIT_TOOLS, executeApplyCreditTool, cardLines, cardFactsOf };
