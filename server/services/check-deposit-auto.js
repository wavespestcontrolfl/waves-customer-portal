/**
 * The check record a bill marked "paid by check" writes by itself (owner 2026-12-24 "fix checks"), so the hourly bank matcher
 * (check-deposit-reconciler.js) knows a deposit of that amount is on its way.
 *
 * recordAutomaticCheck runs inside the payment's own transaction, invoice row already locked. It takes no check-deposit-match lock:
 * the Record check window takes that one BEFORE the customer and invoice locks. A bill marked paid while a match commits is the same as
 * one marked a moment later: that deposit already had its one certain answer.
 *
 * Rows from the Record check window keep source 'record_check' and their own path: a payment that already carries a check id never
 * gets a second row. An automatic row never sends a receipt (the office chose send or no send when it marked the bill paid).
 */
const { randomUUID } = require('crypto');
const { etDateString } = require('../utils/datetime-et');
const { isInternalTestContact } = require('./internal-test-customers');

const RECORD_CHECK_SOURCE = 'record_check';
const AUTOMATIC_CHECK_SOURCE = 'invoice_payment';
const CHECK_NUMBER_RE = /^(?:check|chk|ck)?\s*(?:number|no\.?|#)?\s*(\d{1,12})$/i;

// The payment's reference only when it is a check number ("1042", "Check #1042"); any other words stay on the invoice alone.
function checkNumberFromReference(reference) {
  const match = CHECK_NUMBER_RE.exec(String(reference || '').trim());
  return match ? match[1] : null;
}

// Returns the new check's id for the payment's metadata, or undefined (the key is left out) when there is nothing to wait for: another
// tender, no money, or one of the owner's own test customers (their check never reaches the bank).
async function recordAutomaticCheck(trx, { method, invoice, amount, reference, recordedByTechnicianId = null }) {
  const amountCents = Math.round(Number(amount) * 100);
  if (method !== 'check' || !(amountCents > 0)) return undefined;
  const customer = await trx('customers').where({ id: invoice.customer_id }).first('first_name', 'last_name', 'email', 'phone');
  if (!customer || isInternalTestContact({ customerId: invoice.customer_id, firstName: customer.first_name, lastName: customer.last_name, email: customer.email, phone: customer.phone })) return undefined;
  const id = randomUUID();
  await trx('check_deposits').insert({
    id, customer_id: invoice.customer_id, check_number: checkNumberFromReference(reference), amount_cents: amountCents,
    received_date: etDateString(), status: 'received', source: AUTOMATIC_CHECK_SOURCE, recorded_by_tech_id: recordedByTechnicianId,
  });
  await trx('check_deposit_invoices').insert({ check_deposit_id: id, invoice_id: invoice.id, amount_cents: amountCents });
  return id;
}

// Called before the payment row is touched: the bank matcher locks the check first too.
async function voidAutomaticCheck(trx, payment) {
  const checkDepositId = payment.metadata?.check_deposit_id;
  if (!checkDepositId) return;
  const voided = await trx('check_deposits').where({ id: checkDepositId, source: AUTOMATIC_CHECK_SOURCE, status: 'received' })
    .update({ status: 'voided', notes: 'The payment was undone.', updated_at: trx.fn.now() });
  if (voided !== 1) {
    throw Object.assign(new Error('The bank just matched this check to a deposit, so it cannot be undone here.'), { statusCode: 409, isOperational: true, code: 'check_deposit_linked' });
  }
}

module.exports = { RECORD_CHECK_SOURCE, AUTOMATIC_CHECK_SOURCE, checkNumberFromReference, recordAutomaticCheck, voidAutomaticCheck };
