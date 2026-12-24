/**
 * Intelligence Bar — charge a saved card or bank account for one invoice
 * server/services/intelligence-bar/charge-card-tools.js
 *
 * Owner ruling 2026-12-24 (bar access to money actions; reverses the earlier "never charge a card" rule for the owner
 * login only). charge_saved_card runs the Invoices "Card on file" pair in process: the same quote
 * (StripeService.quoteInvoiceSavedCardCharge) and the same charge handler (admin-invoices.js chargeSavedCardFromBar),
 * with the quoted total bound into the charge as the sheet binds it.
 *
 * Always a confirm card, owner login only (FULL_ACCESS_TWO_STEP_TOOL_NAMES), never owner-direct, platform path only,
 * dark behind GATE_IB_CHARGE_SAVED_CARD.
 *
 *   unconfirmed -> a PREVIEW: the quote. Nothing is charged or written. `_version` pins what the card showed.
 *   confirmed   -> re-derives the preview, refuses with preview_changed on any drift, then runs the handler once.
 *                  A charge whose outcome is unknown is reported as unknown, never as failed.
 */
const db = require('../../models/db');
const logger = require('../logger');
const { UUID_RE } = require('./task-context');
const { invoiceAmountDue } = require('../invoice-helpers');

const CHARGE_CARD_TOOLS = [
  {
    name: 'charge_saved_card',
    description: `Charge ONE open invoice to a card or bank account the customer has saved: the "Card on file" charge. Real money is taken from the customer. The first call returns a PREVIEW with the exact total and charges nothing; the owner approves on the confirmation card. Owner login only.
Give invoice_id; when the owner names an invoice by number or customer, look it up first. It always charges the whole balance due; there is no part charge. Leave payment_method_id out unless you know it: with one saved method it is used, with several the call returns the list, and you ask which. Never pick for the owner.
Effects: account credit the customer lets us use is applied first, a credit card adds the card surcharge, the invoice is marked paid (a bank account shows processing until it clears), its reminders stop, and the customer gets a receipt.
Refused: an invoice already paid, processing, void or billed to a payer, and a customer with no saved method.
Use for: "charge her card on file for that invoice", "run invoice WPC-2026-0534 on the Visa".`,
    input_schema: {
      type: 'object',
      properties: {
        invoice_id: { type: 'string', format: 'uuid', description: 'The invoice to collect' },
        payment_method_id: { type: 'string', format: 'uuid', description: 'The saved method to charge, when known (from this tool\'s own list)' },
      },
      required: ['invoice_id'],
    },
    _sideEffects: true,
  },
];

const refusal = (error, code, extra = {}) => ({ error, code, ...extra });
const toCents = (value) => Math.round((Number(value) || 0) * 100);
const dollars = (value) => `$${(toCents(value) / 100).toFixed(2)}`;
const isBank = (method) => String(method.method_type || '').toLowerCase() !== 'card';
const methodLabel = (m) => `${isBank(m) ? (m.bank_name || 'Bank account') : (m.card_brand || 'Card')} ending ${m.last_four || 'unknown'}`;
// The services word their refusals for staff; a database error carries its SQL, so it is not repeated.
const staffWords = (message) => (message && !/^\s*(select|insert|update|delete|with)\b/i.test(message) ? String(message).slice(0, 300) : 'it could not be completed');

async function loadInvoice({ invoice_id: id }) {
  if (!UUID_RE.test(String(id || ''))) return refusal('A valid invoice_id is required', 'invalid_target');
  const invoice = await db('invoices').where({ id }).first();
  return invoice ? { invoice } : refusal('Invoice not found', 'invoice_not_found');
}

async function chooseMethod(customerId, methodId) {
  const saved = (await db('payment_methods').where({ customer_id: customerId }).orderBy('is_default', 'desc'))
    .filter((m) => m.stripe_payment_method_id);
  if (methodId) {
    const method = saved.find((m) => String(m.id) === String(methodId));
    return method ? { method } : refusal('That saved method is not on this customer.', 'method_not_found');
  }
  if (!saved.length) return refusal('This customer has no saved card or bank account.', 'no_saved_method');
  if (saved.length === 1) return { method: saved[0] };
  return refusal('This customer has more than one saved method. Ask which one, then call again with its payment_method_id.',
    'method_choice_required', { methods: saved.map((m) => ({ payment_method_id: m.id, method: methodLabel(m) })) });
}

async function quoteFor(invoice, method) {
  try {
    return { quote: await require('../stripe').quoteInvoiceSavedCardCharge(invoice.id, method.id) };
  } catch (err) {
    logger.warn(`[intelligence-bar:charge-card] quote refused (${err.code || err.name || 'error'})`);
    return refusal(`This invoice can’t be charged: ${staffWords(err.message)}`, 'not_chargeable');
  }
}

const hasTotal = (quote) => typeof quote?.total === 'number' && Number.isFinite(quote.total);

function versionOf({ invoice, method, quote, holds, plan }) {
  return {
    invoice_id: invoice.id, customer_id: invoice.customer_id, status: invoice.status, total: toCents(invoice.total),
    credit: toCents(invoice.credit_applied), paid: toCents(invoice.amount_paid), method_id: method.id,
    charge: toCents(quote.total), surcharge: toCents(quote.surcharge), credit_after: toCents(quote.projectedCreditApplied),
    holds: holds.map((h) => String(h.id)).sort(), payment_plan: plan?.id || null,
  };
}

async function buildPlan(input) {
  const found = await loadInvoice(input);
  if (found.error) return found;
  const { invoice } = found;
  const chosen = await chooseMethod(invoice.customer_id, input.payment_method_id);
  if (chosen.error) return chosen;
  const { method } = chosen;
  const priced = await quoteFor(invoice, method);
  if (priced.error) return priced;
  const { quote } = priced;
  if (!hasTotal(quote)) return refusal('This charge could not be priced, so nothing was charged.', 'not_priced');
  // The sheet shows a billing dispute beside Charge, and stays shut when it cannot read one (a failed read throws here).
  const holds = (await require('../collections/collection-hold-admin').listCollectionHolds(invoice.customer_id)).filter((h) => h.stops_charges);
  const plan = await db('payment_plans').where({ invoice_id: invoice.id, status: 'active' }).first('id');
  const customer = await db('customers').where({ id: invoice.customer_id }).first('first_name', 'last_name', 'company_name');
  return {
    preview: true,
    tool: 'charge_saved_card',
    // Credit that covers the whole invoice sends no receipt.
    notifies_customer: quote.coveredByCredit !== true,
    invoice_id: invoice.id,
    invoice_number: invoice.invoice_number,
    customer_name: [customer?.first_name, customer?.last_name].filter(Boolean).join(' ') || customer?.company_name || null,
    method: methodLabel(method),
    is_bank: isBank(method),
    charge_total: dollars(quote.total),
    surcharge: dollars(quote.surcharge),
    credit_used: dollars(Math.max(0, invoiceAmountDue(invoice) - quote.base)),
    covered_by_credit: quote.coveredByCredit === true,
    billing_dispute: holds.length > 0,
    ends_payment_plan: Boolean(plan),
    _method_id: method.id,
    _expected_total: quote.total,
    _version: versionOf({ invoice, method, quote, holds, plan }),
    note: 'PREVIEW ONLY: nothing has been charged. Confirm charges exactly this total once.',
  };
}

const UNKNOWN = 'The charge may or may not have gone through. Check Stripe before trying again; do not charge this invoice a second time.';

// 409 is the handler's "Stripe has or may have the money". Any other refusal is a charge that did not happen, unless the
// invoice moved since the card.
async function afterRefusal(plan, status, json) {
  const base = { invoice_id: plan.invoice_id, invoice_number: plan.invoice_number };
  const row = status === 409 ? null : await db('invoices').where({ id: plan.invoice_id }).first('status').catch(() => null);
  const settled = Boolean(row) && row.status === plan._version.status;
  logger.error(`[intelligence-bar:charge-card] charge on invoice ${plan.invoice_id} ${settled ? 'refused' : 'outcome unknown'} (${json?.code || status})`);
  return settled
    ? { ...base, failed: true, code: 'charge_refused', error: `Nothing was charged: ${staffWords(json?.error)}` }
    : { ...base, outcome_unknown: true, code: json?.code || 'execution_interrupted', error: UNKNOWN };
}

function chargedNote(plan, json) {
  if (json.covered_by_credit) return `Account credit covered invoice ${plan.invoice_number}. No card was charged.`;
  if (json.status !== 'paid') return `${dollars(json.amount)} was sent to ${plan.method}. The invoice shows processing until it clears.`;
  return `${dollars(json.amount)} was charged to ${plan.method}. Invoice ${plan.invoice_number} is paid.`;
}

// Runs inside the charge's own transaction, right before money moves: a billing dispute or payment plan the card did not
// show stops the charge instead of being overridden unseen.
const chargeGuard = (version) => async (trx) => {
  const { activeDisputeHolds } = require('../collections/collection-hold');
  const holds = await activeDisputeHolds(trx('collections_flags').where({ customer_id: version.customer_id })).select('id');
  const plan = await trx('payment_plans').where({ invoice_id: version.invoice_id, status: 'active' }).first('id');
  const live = { holds: holds.map((h) => String(h.id)).sort(), payment_plan: plan?.id || null };
  if (JSON.stringify(live) !== JSON.stringify({ holds: version.holds, payment_plan: version.payment_plan })) {
    throw Object.assign(new Error('A billing dispute or payment plan on this account changed after the card was shown. Ask again for a fresh card.'), { statusCode: 409, isOperational: true });
  }
};

async function commitCharge(input, actor) {
  const pinned = input._verified_charge_version;
  if (!pinned) return refusal('Use the confirmation card to approve this charge.', 'approval_required');
  const plan = await buildPlan(input);
  if (plan.error) return refusal(`Nothing was charged: ${plan.error}`, plan.code, { preview_changed: true });
  if (JSON.stringify(plan._version) !== JSON.stringify(pinned)) {
    return refusal('The invoice, the amount or the saved method changed after the card was shown, so nothing was charged. Ask again for a fresh card.', 'preview_changed', { preview_changed: true });
  }
  let result;
  try {
    result = await require('../../routes/admin-invoices').chargeSavedCardFromBar({
      invoiceId: plan.invoice_id, paymentMethodId: plan._method_id, expectedTotal: plan._expected_total, actor,
      assertBeforeMoneyMoves: chargeGuard(plan._version),
    });
  } catch {
    return afterRefusal(plan, 409, null);
  }
  if (result.status !== 200) return afterRefusal(plan, result.status, result.json);
  logger.info(`[intelligence-bar:charge-card] charged invoice ${plan.invoice_id}`);
  return { success: true, invoice_id: plan.invoice_id, invoice_number: plan.invoice_number, status: result.json.status, note: chargedNote(plan, result.json) };
}

function cardLines(preview) {
  if (preview?.preview !== true) return [];
  const lines = [
    [true, preview.covered_by_credit
      ? `Pay invoice ${preview.invoice_number} with account credit. ${preview.method} is not charged.`
      : `Charge ${preview.charge_total} to ${preview.method}`],
    [true, `Invoice ${preview.invoice_number} for ${preview.customer_name || 'this customer'}`],
    [preview.credit_used !== '$0.00', `Uses ${preview.credit_used} of account credit first.`],
    [preview.surcharge !== '$0.00', `Includes a ${preview.surcharge} card surcharge.`],
    [preview.billing_dispute, 'Billing is on hold: the customer disputed a bill. This charge goes past the hold.'],
    [preview.ends_payment_plan, 'This collects the whole balance and ends the payment plan.'],
    [preview.is_bank && !preview.covered_by_credit, 'A bank payment takes days to clear and can still be returned.'],
  ];
  return lines.filter(([show]) => show).map(([, text]) => ({ kind: 'billing', text }));
}

async function executeChargeCardTool(toolName, input = {}, actionContext = {}) {
  if (toolName !== 'charge_saved_card') return { error: `Unknown tool: ${toolName}` };
  if (actionContext.fullAccess !== true) return refusal('Charging a card from the bar is limited to the owner account.', 'permission_denied');
  if (!require('../../config/feature-gates').ibChargeSavedCardLive()) return refusal('Charging a card from the bar is switched off.', 'gate_off');
  try {
    // Only /confirm-action sets confirmed (route-derived, never a model param).
    return input.confirmed === true ? await commitCharge(input, { technicianId: actionContext.technicianId || null }) : await buildPlan(input);
  } catch (err) {
    logger.error(`[intelligence-bar:charge-card] ${toolName} failed (${err.code || err.name || 'error'})`);
    return input.confirmed === true
      ? { failed: true, code: 'charge_failed', error: 'The charge could not be checked, so it was not started. Nothing was charged.' }
      : { error: 'Could not prepare the charge' };
  }
}

module.exports = { CHARGE_CARD_TOOLS, executeChargeCardTool, cardLines };
