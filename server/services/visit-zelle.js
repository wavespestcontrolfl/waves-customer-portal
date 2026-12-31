/**
 * What the visit's Zelle screen may show for one invoice (GET /admin/invoices/:id/zelle). Read-only.
 *
 * Stricter than the customer's pay page. A transfer started here reaches the bank later, so the invoice stays open meanwhile:
 *   - Auto Pay on: the completion, or a later retry, could charge the saved card for the same invoice. No Zelle.
 *   - Auto Pay paused: when the pause ends, a held first charge or a retry could still take this invoice. No Zelle.
 *   - A card held for this visit: completing the visit charges it, outside Auto Pay. No Zelle.
 *   - The visit was cancelled, skipped or a no-show: its invoice takes no money (visitRefusesSettlement). No Zelle.
 *   - The bank feed carries no memo. It matches a transfer by amount and payer name, and only to an invoice already sent to the
 *     customer with nothing paid on it (openSelfPayInvoicesByIds). Any other invoice would be paid and still look owed. No Zelle.
 */
const db = require('../models/db');
const { liveZelleFacts } = require('./sms-amount-recheck');
const { openSelfPayInvoicesByIds } = require('./open-balance');
const { customerOnAutopay, isPaused } = require('./autopay-eligibility');
const { invoiceVisitId } = require('./bill-by-invoice');
const { invoiceAmountDue, neverRanVisitStatus } = require('./invoice-helpers');

// A card hold that can still be charged, or whose charge nobody has settled yet.
const LIVE_HOLD = ['held', 'charging', 'charge_review'];

const no = (reason) => ({ available: false, reason });

async function onAutoPay(customerId) {
  const customer = await db('customers').where({ id: customerId })
    .first('id', 'autopay_enabled', 'autopay_paused_until', 'autopay_payment_method_id', 'ach_status');
  if (customer?.autopay_enabled !== false && isPaused(customer)) return true;
  return customerOnAutopay(customer, { db, failClosed: true });
}

/** Why the invoice's visit rules Zelle out, or null. */
async function visitRefusal(invoiceId) {
  const visitId = await invoiceVisitId(db, { id: invoiceId });
  if (!visitId) return null;
  const visit = await db('scheduled_services').where({ id: visitId }).first('status');
  if (neverRanVisitStatus(visit?.status)) return 'unavailable';
  const hold = await db('estimate_card_holds').where({ scheduled_service_id: visitId }).whereIn('status', LIVE_HOLD).first('id');
  return hold ? 'card_held' : null;
}

async function offerOrReason({ customerId, invoiceId }) {
  const facts = await liveZelleFacts({ customerId, invoiceId });
  // After the slow Stripe reads above, so an enrollment or a cancellation during them counts.
  if (await onAutoPay(customerId)) return no('auto_pay');
  const refusal = await visitRefusal(invoiceId);
  if (refusal) return no(refusal);
  if (facts.unverifiable) throw new Error('Zelle eligibility could not be checked');
  if (facts.state !== 'offer') return no('unavailable');
  // Read last, and the only source of the number and the amount: an invoice paid, voided or moved since is not in it.
  const [open] = await openSelfPayInvoicesByIds([invoiceId]);
  if (open && String(open.customer_id) === String(customerId)) {
    return { available: true, recipient: facts.recipient, invoiceNumber: open.invoice_number, amountDue: invoiceAmountDue(open) };
  }
  const now = await db('invoices').where({ id: invoiceId }).first('status');
  return no(now?.status === 'draft' ? 'not_sent' : 'unavailable');
}

/**
 * { available: true, recipient, invoiceNumber, amountDue } or { available: false, reason, amountDue }. Throws when it cannot tell.
 * What is owed comes back either way: a part payment takes Zelle away, and cash or check must not then collect the old total.
 */
async function visitZelle({ customerId, invoiceId }) {
  const answer = await offerOrReason({ customerId, invoiceId });
  if (answer.available) return answer;
  const invoice = await db('invoices').where({ id: invoiceId, customer_id: customerId }).first('total', 'credit_applied', 'amount_paid', 'status');
  if (!invoice) throw new Error('the invoice is no longer this customer\'s');
  return { ...answer, amountDue: ['paid', 'prepaid', 'void', 'refunded'].includes(invoice.status) ? 0 : invoiceAmountDue(invoice) };
}

module.exports = { visitZelle };
