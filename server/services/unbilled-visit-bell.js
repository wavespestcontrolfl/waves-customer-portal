'use strict';

/**
 * When the "bill Pat's Oct 20 visit" bell (series-price-guards.js raiseUnbilledCompletionAlert) has nothing left to bill.
 * It reads only. Any doubt or failed read leaves the bell open: a money alert never closes on a guess.
 */

// Loaded when used: both reach the texting code, which loads the routes that load this file (attention-bell-kinds.js).
const recovery = () => require('./billing-recovery-bill');
const renewals = () => require('./annual-prepay-renewals');

const UNBILLED_VISIT_PREFIX = 'unbilled-completion:';

// Its own bill, or the one Billing Recovery named for it. Billing Recovery's Bill makes a draft, and a draft has not been
// sent to anyone, so the visit still needs a person.
async function hasLiveBill(conn, visitId) {
  const records = conn('service_records').where({ scheduled_service_id: visitId }).select('id');
  const named = conn('visit_billing_dispositions').where({ scheduled_service_id: visitId }).whereNotNull('invoice_id').select('invoice_id');
  return Boolean(await conn('invoices').whereNotIn('status', [...recovery().deadInvoiceStatuses(), 'draft'])
    .where((q) => q.where({ scheduled_service_id: visitId }).orWhereIn('service_record_id', records).orWhereIn('id', named)).first('id'));
}

/** Why the visit needs no bill by hand, or null. */
async function billedReason(conn, visitId) {
  const visit = await conn('scheduled_services').where({ id: visitId }).first();
  if (!visit) return 'The visit was removed';
  if (await hasLiveBill(conn, visitId)) return 'The visit was billed';
  // A year paid around the time of the visit links it without marking it paid, so the visit's own stamp is not enough.
  if (await renewals().prepayYearBillingVisit(visit, conn)) return "The visit is on the customer's annual prepay";
  const disposition = await recovery().currentDisposition(conn, visitId);
  return disposition && !recovery().INVOICE_BACKED_DISPOSITIONS.includes(disposition.disposition) ? 'The office settled it in Billing Recovery' : null;
}

const UNBILLED_VISIT_KIND = {
  prefix: UNBILLED_VISIT_PREFIX, category: 'billing', raises: false,
  settled: async (conn, ids) => {
    const reasons = new Map();
    for (const id of ids) {
      const reason = await billedReason(conn, id);
      if (reason) reasons.set(id, reason);
    }
    return reasons;
  },
};

module.exports = { UNBILLED_VISIT_PREFIX, UNBILLED_VISIT_KIND, billedReason };
