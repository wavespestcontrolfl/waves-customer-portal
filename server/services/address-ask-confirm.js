/**
 * Confirm on the "check this address" box (owner 2026-12-24): the office has
 * checked the selected address with the customer, so the cards asking about it
 * close. The verdict is worked out again first; a card, call or address that
 * changed since the box was shown closes nothing and answers the new verdict.
 *
 * It settles the ADDRESS, not the call. ADDRESS_CONFIRMED_RULE keeps
 * officeClosedCall from reading it as "the office handled this call", which
 * would drop a held visit from Schedule and silence the missed-booking alert.
 */
const { loadAddressAskNotice } = require('./address-ask-notice');
const { ADDRESS_CONFIRMED_RULE } = require('./triage-auto-resolve');
const { lockTriageCall } = require('../utils/triage-locks');

/** The customer's open address cards, scoped as GET /admin/triage scopes them. */
function openAddressCards(conn, customerId, reasons) {
  return conn('triage_items as t')
    .leftJoin('call_log as c', 'c.id', 't.call_log_id')
    .leftJoin('sms_log as s', 's.id', 't.sms_log_id')
    .whereRaw('COALESCE(c.customer_id, s.customer_id) = ?', [customerId])
    .whereIn('t.status', ['open', 'in_progress'])
    .whereIn('t.reason_code', reasons)
    .whereRaw(
      "NOT (t.reason_code = 'on_file_house_number_conflict' AND COALESCE(t.payload->>'dispute_customer_id', '') NOT IN ('', ?))",
      [String(customerId)],
    )
    .orderBy('t.created_at', 'desc')
    .select('t.id', 't.call_log_id', 't.reason_code', 't.payload', 't.created_at', 't.updated_at');
}

const versions = (cards) => (Array.isArray(cards) ? cards : [])
  .map((c) => `${c?.id}|${new Date(c?.updated_at).getTime()}`).sort().join();

/** { ok, notice }: whether it closed the cards, and what the box should say now. */
async function confirmSelectedAddress({ conn, body, reasons, actorId, closeCard }) {
  const { customer_id: customerId, property_id: propertyId, service_address: serviceAddress } = body;
  const judge = async (c) => loadAddressAskNotice(c, {
    customerId, propertyId, serviceAddress, cards: await openAddressCards(c, customerId, reasons),
  });
  let changed = false;
  await conn.transaction(async (trx) => {
    const refuse = () => { changed = true; throw new Error('address box changed'); }; // all of them close, or none
    // Neither the address nor the calls' customer can change while the cards close. Customer, then the sorted
    // call locks, then the call rows (the relink's fence): the order every writer locks in.
    await trx('customers').where({ id: customerId }).forUpdate().select('id');
    await trx('customer_properties').where({ customer_id: customerId }).orderBy('id').forUpdate().select('id');
    const callIds = [...new Set((await openAddressCards(trx, customerId, reasons)).map((c) => c.call_log_id).filter(Boolean))].sort();
    for (const id of callIds) await lockTriageCall(trx, id);
    await trx('call_log').whereIn('id', callIds).orderBy('id').forUpdate().select('id');
    const seen = (await judge(trx))?.confirm;
    if (!seen || seen.address !== body.address || versions(seen.cards) !== versions(body.cards)) refuse();
    for (const card of seen.cards) {
      const result = await closeCard({
        id: card.id,
        nextStatus: 'resolved',
        note: `Address confirmed: ${seen.address}`,
        assignedTo: actorId,
        expectedUpdatedAt: card.updated_at,
        requireVersion: true,
        conn: trx,
        afterTransition: (t) => t('triage_items').where({ id: card.id }).update({ resolution_rule: ADDRESS_CONFIRMED_RULE }),
      });
      if (result.outcome !== 'ok') refuse();
    }
  }).catch((err) => { if (!changed) throw err; });
  return { ok: !changed, notice: await judge(conn) };
}

module.exports = { confirmSelectedAddress };
