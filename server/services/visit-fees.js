'use strict';
/**
 * What Stripe kept of the money each finished visit was paid with, in whole cents (Pricing > Margins). Read-only.
 *
 * The fee is the one Stripe reported on its balance transaction (stripe_payout_transactions, as Banking and the books read it), less the
 * card surcharge the customer paid on top of the bill: a visit's revenue never holds that surcharge, so only the rest is a cost to us. It is
 * below zero when the surcharge was more than the fee. A refund does not bring the fee back, a refunded surcharge does count again.
 *
 * A charge is split over its bills by the amount paid on each, and a bill over the visits on it by what each one billed, so a charge always
 * adds up to the cent. A setup line on a bill goes with the visits beside it. A paid year is split evenly over the visits it covers, the ones
 * still to come included: their share is not on any visit yet.
 *
 * Nothing is estimated. A visit has no fee when its bill is unpaid or was paid off Stripe (cash, check, Zelle, credit). `known` is false when
 * the visit billed money and the fee cannot be told: no bill on file (monthly dues), a payment that Stripe has not reported yet or is still
 * clearing, or a bill that says it was paid by card and has no charge behind it. A payer's statement is one charge for all its bills, whoever
 * they are for: its fee is split over them by total, and a bill on a statement paid by card or bank with no charge on file is not known.
 */
const { lineOwnVisitId, PREPAY_UNCOUNTED_VISIT_STATUSES } = require('./job-costing');
const { FIRST_APPLICATION_READS, findFirstApplicationInvoicesForVisits } = require('./estimate-first-application-invoice');
const { metadataInvoiceId } = require('./payment-refund-facts');
const { OFF_STRIPE_PAYMENT_METHODS } = require('./accounting/stripe-gap-guard');

const DEAD_BILL = ['void', 'voided', 'cancelled', 'canceled', 'draft'];
const CHARGED = ['paid', 'refunded', 'disputed', 'processing'];
const CHARGE_TYPES = ['charge', 'payment']; // a card, and a bank account
const PAID = ['paid', 'prepaid', 'processing'];

const cents = (dollars) => Math.round((Number(dollars) || 0) * 100);
const sum = (list, valueOf) => list.reduce((total, item) => total + valueOf(item), 0);
const listOf = (groups, key) => groups.get(key) || [];

/** `total` cents over `parts` by weight, evenly when none has any. Each part is the step of a running total, so they always add up. */
function split(total, parts, whole = null) {
  const weights = parts.map(({ weight }) => Math.max(0, weight));
  const given = sum(weights, (weight) => weight);
  const [each, over] = whole || given > 0 ? [weights, whole || given] : [parts.map(() => 1), parts.length];
  let run = 0;
  return parts.map(({ id }, i) => {
    const before = Math.round((total * run) / over);
    run += each[i];
    return { id, cents: Math.round((total * run) / over) - before };
  });
}

const NUMBER = "substring(description from '^(\\?:Invoice|Waves statement) ([^ ]+)')"; // \\? is a plain question mark to knex
const statementNumber = (id) => `S-${id}`;

const chargeOf = (payment) => payment.stripe_payment_intent_id || payment.stripe_charge_id;

/** The one of `unlinked` that is this payment's, each used once. None when more payments could be the same one than Stripe has reported: which of them it is cannot be told. */
function ownOf(unlinked, charges, taken) {
  const rivals = charges.filter((other) => other.unlinked.some((row) => unlinked.includes(row)));
  const own = rivals.length > unlinked.length ? [] : unlinked.filter((row) => !taken.has(row)).slice(0, 1);
  for (const row of own) taken.add(row);
  return own;
}

/** Every Stripe charge of some customers, and of the statements their bills are on: its net fee in cents (null while Stripe has not reported it) and what it paid on each bill. */
async function chargesOf(db, customerIds, invoices, onStatement) {
  const payments = (await db('payments').where((q) => q.whereIn('customer_id', customerIds).orWhereIn('statement_id', [...onStatement.keys()])).whereIn('status', CHARGED).orderBy('id')
    .select('id', 'customer_id', 'statement_id', 'amount', 'status', 'metadata', 'stripe_payment_intent_id', 'stripe_charge_id', 'surcharge_amount_cents', 'refunded_surcharge_cents')).filter(chargeOf);
  const reported = await db('stripe_payout_transactions').whereIn('payment_id', payments.map(({ id }) => id))
    // A bank payment comes with no link to its payment, only with the bill's or the statement's number in the description we gave it.
    .orWhere((q) => q.whereNull('payment_id').whereNull('invoice_id').whereIn('type', CHARGE_TYPES)
      .whereIn(db.raw(NUMBER), [...invoices.map(({ invoice_number: number }) => number), ...[...onStatement.keys()].map(statementNumber)]))
    .select('payment_id', 'type', 'amount', 'fee', db.raw(`${NUMBER} AS number`));
  const byPayment = Map.groupBy(reported, (row) => row.payment_id);
  const byNumber = Map.groupBy(reported.filter((row) => !row.payment_id), (row) => row.number);
  const invoiceById = new Map(invoices.map((invoice) => [invoice.id, invoice]));
  const byIntent = new Map(invoices.filter((invoice) => invoice.stripe_payment_intent_id).map((invoice) => [invoice.stripe_payment_intent_id, invoice]));
  const charges = [...Map.groupBy(payments, chargeOf).values()].map((rows) => {
    const bills = rows.flatMap((row) => (row.statement_id ? listOf(onStatement, row.statement_id).map((invoice) => ({ invoice, weight: cents(invoice.total) })) : [{ invoice: invoiceById.get(metadataInvoiceId(row.metadata)) || byIntent.get(row.stripe_payment_intent_id), weight: cents(row.amount) }])).filter(({ invoice }) => invoice);
    const amount = sum(rows, (row) => cents(row.amount));
    const numbers = new Set([...bills.map(({ invoice }) => invoice.invoice_number), ...rows.map((row) => row.statement_id && statementNumber(row.statement_id))].filter(Boolean));
    const linked = rows.flatMap((row) => listOf(byPayment, row.id));
    const unlinked = linked.length ? [] : [...numbers].flatMap((number) => listOf(byNumber, number)).filter((row) => cents(row.amount) === amount);
    const surcharge = sum(rows, (row) => (Number(row.surcharge_amount_cents) || 0) - (Number(row.refunded_surcharge_cents) || 0));
    return { bills: bills.map(({ invoice, weight }) => ({ id: invoice.id, weight })), linked, unlinked, surcharge };
  });
  const taken = new Set();
  return charges.map(({ bills, linked, unlinked, surcharge }) => {
    const told = linked.length ? linked : ownOf(unlinked, charges, taken);
    return { bills, fee: told.some((row) => CHARGE_TYPES.includes(row.type)) ? sum(told, (row) => cents(row.fee)) - surcharge : null };
  });
}

const paidOnStripe = ({ status, payment_method: method, statement_method: onStatement }) => PAID.includes(status) && [method, onStatement].some((one) => one && !OFF_STRIPE_PAYMENT_METHODS.includes(one));

/** Each bill's fee in cents, null while it is not known. */
function feesByInvoice(invoices, charges) {
  const shares = charges.flatMap(({ bills, fee }) => (fee == null ? bills.map(({ id }) => ({ id, cents: null })) : split(fee, bills)));
  const byInvoice = Map.groupBy(shares, ({ id }) => id);
  return new Map(invoices.map((invoice) => {
    const own = listOf(byInvoice, invoice.id);
    if (!own.length) return [invoice.id, paidOnStripe(invoice) ? null : 0];
    return [invoice.id, own.some((share) => share.cents == null) ? null : sum(own, (share) => share.cents)];
  }));
}

/** The visits a bill names: the one it is for, and each one on its lines. */
function visitsOn(invoice, visitByRecord) {
  const lines = Array.isArray(invoice.line_items) ? invoice.line_items.filter(Boolean) : [];
  const ids = [invoice.scheduled_service_id, visitByRecord.get(invoice.service_record_id), ...lines.flatMap((line) => [lineOwnVisitId(line), visitByRecord.get(line.service_record_id)])];
  return new Set(ids.filter(Boolean));
}

/**
 * The visits that billed money and share the first bill of their estimate without being named on it, by that bill (estimate-first-application-invoice.js
 * decides). One that is named on a bill of its own shares the first bill only when it is stamped with it: a match by date could be that own bill's.
 */
function onFirstBill(counted, named, loaded) {
  const anywhere = new Set([...named.values()].flatMap((ids) => [...ids]));
  const first = findFirstApplicationInvoicesForVisits(counted.filter((visit) => !visit.annual_prepay_term_id && cents(visit.billed) > 0), loaded);
  const shares = counted.filter(({ id, first_application_invoice_id: stamp }) => {
    const bill = first.get(id)?.invoice;
    return bill && !named.get(bill.id)?.has(id) && (!anywhere.has(id) || bill.id === stamp);
  });
  return Map.groupBy(shares, ({ id }) => first.get(id).invoice.id);
}

/** Each bill with the visits that share its fee. `whole` is what a paid year is divided by: every visit it was sold with. */
function sharesOf(invoices, { counted, terms, named, firstBilled }) {
  const byTerm = Map.groupBy(counted, (visit) => visit.annual_prepay_term_id);
  const byId = new Map(counted.map((visit) => [visit.id, visit]));
  const termOf = new Map(terms.map((term) => [term.prepay_invoice_id, term]));
  return invoices.map((invoice) => {
    const term = termOf.get(invoice.id) || terms.find(({ id }) => id === invoice.annual_prepay_term_id);
    if (term) {
      const own = listOf(byTerm, term.id);
      return { invoice, whole: Math.max(own.length, Number(term.coverage_visit_count) || 0), parts: own.map(({ id }) => ({ id, weight: 1 })) };
    }
    return { invoice, whole: null, parts: [...named.get(invoice.id), ...listOf(firstBilled, invoice.id).map(({ id }) => id)].map((id) => byId.get(id)).filter(Boolean).map(({ id, billed }) => ({ id, weight: cents(billed) })) };
  });
}

/** The fee of each finished visit of job_costs `rows`, as { cents, known }, by cost row. A row can name its visit or only the record of it. Of two rows for one visit, one holds the fee. */
async function feesByVisit(db, rows) {
  const customerIds = [...new Set(rows.map((row) => row.customer_id).filter(Boolean))];
  if (!customerIds.length) return new Map();
  // Their bills, dead ones too: one can still say which first bill covers a visit. And every other bill on a statement one of theirs is on.
  const loaded = await db('invoices').whereIn('customer_id', customerIds).orWhereIn('payer_statement_id', db('invoices').whereIn('customer_id', customerIds).whereNotNull('payer_statement_id').select('payer_statement_id')).orderBy('id')
    .select(...FIRST_APPLICATION_READS.invoice, 'invoice_number', 'payment_method', 'service_record_id', 'annual_prepay_term_id', 'stripe_payment_intent_id', 'payer_statement_id', 'total');
  const customers = new Set(customerIds);
  // A bill on a statement waits as a draft, and is one again once the statement's payment is refunded or disputed: what Stripe kept of it stays a cost.
  const invoices = loaded.filter(({ customer_id: customerId, status, payer_statement_id: onOne }) => customers.has(customerId) && (!DEAD_BILL.includes(status) || (status === 'draft' && onOne)));
  const statementIds = [...new Set(invoices.map((invoice) => invoice.payer_statement_id).filter(Boolean))];
  const methods = new Map((await db('payer_statements').whereIn('id', statementIds).select('id', 'payment_method')).map((row) => [row.id, row.payment_method]));
  for (const invoice of invoices) invoice.statement_method = methods.get(invoice.payer_statement_id);
  const onStatement = Map.groupBy(loaded.filter((invoice) => methods.has(invoice.payer_statement_id) && invoice.status !== 'void'), (row) => row.payer_statement_id);
  const terms = await db('annual_prepay_terms').whereIn('customer_id', customerIds).select('id', 'prepay_invoice_id', 'coverage_visit_count');
  // A visit that is not costed yet takes its share of a bill by its price.
  const visits = await db('scheduled_services as ss').leftJoin('job_costs as jc', 'jc.scheduled_service_id', 'ss.id').whereIn('ss.customer_id', customerIds).groupBy('ss.id').orderBy(['ss.scheduled_date', 'ss.id'])
    .select(...FIRST_APPLICATION_READS.visit.map((column) => `ss.${column}`), 'ss.status', 'ss.annual_prepay_term_id', db.raw('COALESCE(MAX(jc.revenue), MAX(ss.estimated_price), 0) AS billed'));
  const visitByRecord = new Map((await db('service_records').whereIn('customer_id', customerIds).whereNotNull('scheduled_service_id').select('id', 'scheduled_service_id')).map((row) => [row.id, row.scheduled_service_id]));
  const counted = visits.filter((visit) => !PREPAY_UNCOUNTED_VISIT_STATUSES.includes(visit.status));
  const named = new Map(invoices.map((invoice) => [invoice.id, visitsOn(invoice, visitByRecord)]));
  const firstBilled = onFirstBill(counted, named, { visits, invoices: loaded });
  const fees = feesByInvoice(invoices, await chargesOf(db, customerIds, invoices, onStatement));
  const byVisit = new Map();
  for (const { invoice, whole, parts } of sharesOf(invoices, { counted, terms, named, firstBilled })) {
    const fee = fees.get(invoice.id);
    for (const share of split(fee || 0, parts, whole)) {
      const own = byVisit.get(share.id) || { cents: 0, known: true };
      byVisit.set(share.id, { cents: own.cents + share.cents, known: own.known && fee != null });
    }
  }
  const placed = new Set();
  return new Map(rows.toSorted((a, b) => Boolean(b.scheduled_service_id) - Boolean(a.scheduled_service_id)).map((row) => {
    const visitId = row.scheduled_service_id || visitByRecord.get(row.service_record_id);
    if (placed.has(visitId)) return [row.id, { cents: 0, known: true }];
    if (visitId) placed.add(visitId);
    return [row.id, byVisit.get(visitId) || { cents: 0, known: !(cents(row.revenue) > 0) }];
  }));
}

module.exports = { feesByVisit, split };
