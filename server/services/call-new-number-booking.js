'use strict';

// GATE_CALL_NEW_NUMBER_BOOKING: a caller from a number we did not have, matched by exact full name and address to one
// account, may book. The link itself stays unconfirmed (call-crm-address-link.js): the number gets no text, no login,
// no pay link, and changes nothing that exists. The visit carries one office card, and while that card is open nothing
// is charged automatically for it (call-billing-payer-guard.js reads it with its own billing hold).

const { phoneIdentityKey, toE164 } = require('../utils/phone');
const { normalizeNamePart } = require('../utils/name-match');
const { lockTriageCall, syncCallReviewStatus } = require('../utils/triage-locks');
const { lockSmsPhone } = require('../utils/customer-comms-lock');
const { owedCustomerOpenTargets } = require('../utils/missing-first-name-card');
const crmLink = require('./call-crm-address-link');
const { buildTriageItem } = require('./call-routing-gates');
const { CREDIT_FREE_CARD_EVENT_SOURCE } = require('./inspection-credit');

const NEW_NUMBER_BOOKING_FLAG = 'new_number_booking';
const ALREADY_BOOKED = 'call_already_has_its_visit';
const LIVE = ['open', 'in_progress'];
const parse = (v) => { try { return typeof v === 'string' ? JSON.parse(v) : v || {}; } catch { return {}; } };

const confirmedStart = (v2) => v2?.scheduling?.status === 'confirmed' && require('./call-recording-processor').v2IsoToEtWallClock(v2.scheduling.confirmed_start_at);

// Does this call's card already ask this account about the number, or did staff take the number off there?
const numberCardAsks = async (conn, callId, customerId) => Boolean(await conn('triage_items').where({ call_log_id: callId, reason_code: NEW_NUMBER_BOOKING_FLAG })
  .whereRaw("(status IN ('open', 'in_progress') OR payload->>'unlinked' = 'true')").whereRaw("payload->'customer_ids' @> ?::jsonb", [JSON.stringify([String(customerId)])]).first('id'));

// Two cases the office books itself: staff removed the number after this very call, or the account has an inspection credit
// in its window, which a booking would turn into spendable money before anyone confirmed who booked.
async function officeMustBook(conn, callId, customerId) {
  return Boolean(await conn('triage_items').where({ call_log_id: callId, reason_code: NEW_NUMBER_BOOKING_FLAG }).whereRaw("payload->>'unlinked' = 'true'").first('id')
    || await conn('inspection_credit_offers').where({ customer_id: customerId }).where('expires_at', '>=', new Date()).first('id')
    // Promised at a closeout whose offer never saved: the hourly sweep still adds it, dated back to the closeout.
    || await conn('service_records as r').join('scheduled_services as s', 's.id', 'r.scheduled_service_id').leftJoin('inspection_credit_offers as o', 'o.source_scheduled_service_id', 's.id')
      .where('s.customer_id', customerId).whereRaw("(r.service_data->>'inspectionCreditOptIn') = 'true'").whereNull('o.id').first('r.id'));
}

// Confirm saves US numbers only, so only those may book.
const canBeConfirmed = (phone) => require('./sms-household-link')._shared.usAutoLinkE164(phone);

// May this call book? Its own words are matched again, now, exactly as the link itself is (call-crm-address-link.js):
// the strongest tier, to this one account, with the number still held here, unconfirmed, and by nobody else. An earlier
// match earns nothing. The name must also be the account's exactly (no nickname). `address`, when given, is judged in
// place of the addresses the caller stated. The approved extraction must itself give the confirmed start (there is
// none when the call was held, when V2 is only watching, or when only a day was agreed).
async function strongLinkMayBook(conn, { customerId, link, crmArgs, address = null }) {
  if (require('../config/feature-gates').callNewNumberBookingLive?.() !== true || !customerId || !canBeConfirmed(crmArgs.callerAni)) return false;
  if (!confirmedStart(crmArgs.v2ApprovedExtraction) || !crmLink.isCallLinkedByCrmAddress(crmArgs.call, customerId, link?.linked)) return false;
  const now = await crmLink.currentCrmLinkDecision(conn, crmArgs, address);
  if (now.action !== 'link' || now.tier !== 'strong_full_name' || !now.alreadyHeldOnTarget || now.customerId !== String(customerId)) return false;
  if (await officeMustBook(conn, crmArgs.call.id, customerId)) return false;
  const account = await conn('customers').where({ id: customerId }).first('first_name', 'last_name');
  return ['first_name', 'last_name'].every((k) => normalizeNamePart(crmArgs.extracted?.[k]) && normalizeNamePart(crmArgs.extracted[k]) === normalizeNamePart(account?.[k]));
}

const hold = (reason, visit = {}) => Object.assign(new Error(`${reason}: booking held for office review`), {
  newNumberHold: { reason, existingId: visit.id || null, existingStatus: visit.status || null, existingService: visit.service_type || null },
});

// The address on the visit, when it has one of its own (none means the account's home).
const visitAddress = (visit) => (visit.service_address_line1 ? {
  street_line_1: visit.service_address_line1, street_line_2: visit.service_address_line2, city: visit.service_address_city, postal_code: visit.service_address_zip,
} : null);

// Is the visit still what this pass read: on this account, from this call, live, at the same place? Its row stays locked
// after, so staff cannot move it while this pass builds on it. (Call sites hold the card lock first, as every hold writer does.)
const PLACE = ['property_id', 'service_address_line1', 'service_address_line2', 'service_address_city', 'service_address_zip'];
async function visitUnchanged(trx, visit, { customerId, callId }) {
  const now = await trx('scheduled_services').where({ id: visit.id, customer_id: customerId, source_call_log_id: callId })
    .whereNotIn('status', ['cancelled', 'rescheduled']).forUpdate().first(...PLACE);
  return Boolean(now) && PLACE.every((k) => (now[k] || '') === (visit[k] || ''));
}

// Why this pass books nothing, and whether the office is asked to book by hand. An unconfirmed caller's call that already has
// a live visit, whoever made it, asks for no second one when it is processed again, and stays marked booked (alreadyBooked
// is read for the call's disposition only, so nothing else a booking does is repeated).
async function notBooked(conn, { pending, reason, call, customerId }) {
  const visit = pending && await conn('scheduled_services').where({ customer_id: customerId, source_call_log_id: call.id })
    .whereNull('parent_service_id').whereNotIn('status', ['cancelled', 'rescheduled']).first('id');
  if (!visit) return { reason, askOffice: Boolean(pending) };
  const pendingOfficeReview = await require('./street-level-hold').isStreetLevelHoldVisit(visit.id, conn);
  return { reason: ALREADY_BOOKED, askOffice: false, alreadyBooked: { scheduledServiceId: visit.id, pendingOfficeReview } };
}

// What an unconfirmed caller's booking does inside the booking transaction; nothing for anyone else. A refusal throws,
// so the transaction leaves nothing behind, and heldResult turns it into the booking path's own office hold.
function newNumberBooking({ pending, customerId, link, crmArgs }) {
  if (!pending) return { recheck: async () => {}, reuse: async (_trx, visit) => visit, booked: async () => {} };
  const { call, callerAni } = crmArgs;
  const recheck = async (trx, address = null) => {
    if (!await strongLinkMayBook(trx, { customerId, link, crmArgs, address })) throw hold('pending_crm_address_link');
  };
  // Is the call still this pass's, and still linked here? A newer pass, a relink or an unlink wins. The card lock comes
  // first: every card writer takes it before the call's row.
  const lockCall = async (trx) => {
    await lockTriageCall(trx, call.id);
    const { linked, claimLost } = await crmLink.lockCallStillLinked(trx, crmArgs, customerId);
    // A newer pass owns the call: this one stops here and files nothing.
    if (claimLost) throw Object.assign(new Error('processing claim lost before the booking'), { abortProcessing: true });
    if (!linked) throw hold('pending_crm_address_link');
    // This booking's card replaces the call's "number not on file" card, and an earlier pass's "book this by hand" one.
    await trx('triage_items').where({ call_log_id: call.id }).whereIn('status', LIVE)
      .whereRaw("(reason_code = 'caller_phone_not_on_file' OR (reason_code = 'auto_booking_skipped_after_approval' AND payload->>'skipped_reason' = 'pending_crm_address_link'))")
      .update({ status: 'resolved', resolution_source: 'auto', resolution_note: 'Replaced by the new-number booking card', resolved_at: new Date(), updated_at: new Date() });
  };
  return {
    // Processing takes minutes: ask again under the number's own lock, so an unlink or a new owner since then wins.
    recheck: async (trx) => { await lockSmsPhone(trx, callerAni); await recheck(trx); },
    // A visit found instead of made, handed back when it may be used. The card written with the visit proves this call
    // made it; any other visit, even one staff tied to this call, is not theirs to touch or add to.
    reuse: async (trx, visit) => {
      const own = visit && await trx('triage_items').where({ call_log_id: call.id, reason_code: NEW_NUMBER_BOOKING_FLAG }).whereIn('status', LIVE)
        .whereRaw("payload->>'scheduled_service_id' = ?", [String(visit.id)]).first('id');
      if (visit && !own) throw hold('ambiguous_existing_appointment', visit);
      if (own) {
        await recheck(trx, visitAddress(visit));
        await lockCall(trx);
        if (!await visitUnchanged(trx, visit, { customerId, callId: call.id })) throw hold('ambiguous_existing_appointment', visit);
      }
      return visit;
    },
    // The visit and its hold are written together (a card left by this call's earlier, cancelled visit moves to this one),
    // and only at an address that matches this one account by itself: a
    // match on some other address the caller mentioned does not vouch for this one.
    booked: async (trx, visit) => {
      await recheck(trx, visitAddress(visit));
      await lockCall(trx);
      // This visit never turns into inspection credit, whatever is promised, recovered or cancelled meanwhile: the first
      // booking record of a visit is the one that counts, and this source is the one every credit path leaves out.
      await trx('inspection_credit_booking_events').insert({ customer_id: customerId, scheduled_service_id: visit.id, source: CREDIT_FREE_CARD_EVENT_SOURCE });
      await trx('triage_items').insert(buildTriageItem({
        callLogId: call.id,
        flag: NEW_NUMBER_BOOKING_FLAG,
        extraction: crmArgs.v2CanonicalExtraction || undefined,
        severity: 'advisory',
        extraPayload: {
          card_text: 'A caller booked a visit from a number we did not have. The name and address match this account. Until you confirm the number, it gets no texts and the visit is not charged automatically. Choose Confirm number or Remove number first; Resolve and Dismiss are refused until you do.',
          customer_ids: [String(customerId)], scheduled_service_id: String(visit.id), caller_phone: toE164(callerAni), phone_key: phoneIdentityKey(callerAni),
        },
      })).onConflict(trx.raw("(call_log_id, reason_code) WHERE status IN ('open', 'in_progress')")).merge(['payload', 'updated_at']);
      await syncCallReviewStatus(trx, call.id);
    },
  };
}
const heldResult = (err) => { if (err?.newNumberHold) return { __held: err.newNumberHold }; throw err; };

// The office confirmed or unlinked a customer's number, in this transaction: confirming settles that customer's cards;
// unlinking leaves them open, so the visit is still not charged automatically until someone settles the card. A card
// whose number was removed earlier, or another customer's, is never released by it.
async function settleNewNumberCards(trx, { phone, customerId, action, actorId }) {
  const stillWaiting = (q) => q.where({ reason_code: NEW_NUMBER_BOOKING_FLAG }).whereIn('status', LIVE).whereRaw("COALESCE(payload->>'unlinked', '') <> 'true'");
  const cards = await stillWaiting(trx('triage_items')).whereRaw("payload->>'phone_key' = ?", [phoneIdentityKey(phone)]).orderBy('call_log_id').select('id', 'call_log_id', 'payload');
  for (const card of cards) {
    if (await cardCustomerId(trx, card) !== String(customerId)) continue;
    await lockTriageCall(trx, card.call_log_id);
    const now = new Date();
    const patch = action === 'unlink'
      ? { payload: trx.raw("payload || ?::jsonb", [JSON.stringify({ unlinked: true, card_text: 'The number was removed from this account. The visit it booked is still on the schedule, and is not charged automatically while this card is open. Cancel the visit, or keep it and use Resolve.' })]) }
      : { status: 'resolved', resolution_source: 'human', resolution_note: `Number confirmed by ${actorId}`, resolved_at: now };
    await stillWaiting(trx('triage_items').where({ id: card.id })).update({ ...patch, updated_at: now });
    await syncCallReviewStatus(trx, card.call_log_id);
  }
}

// The live customer a card is about: a merged one's survivor.
const cardCustomerId = async (conn, card) => String((await owedCustomerOpenTargets(conn, card.payload))[0]?.open_id || '');

// The card's own Confirm / Remove. It acts on the card the admin is looking at or on nothing: the number must still be
// waiting on that customer, and the card open and unchanged, or the whole transaction is undone.
async function settleNumberFromCard(conn, { cardId, action, expectedUpdatedAt, actorId }) {
  const refusal = (status, error) => ({ ok: false, status, error });
  const card = await conn('triage_items').where({ id: cardId, reason_code: NEW_NUMBER_BOOKING_FLAG }).first();
  if (!card) return refusal(404, 'Card not found');
  const phone = parse(card.payload).caller_phone;
  try {
    return await conn.transaction(async (trx) => {
      await lockSmsPhone(trx, phone);
      const customerId = await cardCustomerId(trx, card);
      // Held to the end: a contact staff save meanwhile waits, or is seen here.
      if (customerId) await trx('customers').where({ id: customerId }).forUpdate().first('id');
      const result = await changeNumber(trx, { action, phone, customerId, actorId });
      if (!result.ok) return result;
      await lockTriageCall(trx, card.call_log_id);
      const live = await trx('triage_items').where({ id: cardId }).whereIn('status', LIVE).first('updated_at', 'payload');
      // A card whose number was removed decides nothing about a later link of the same number.
      if (!live || parse(live.payload).unlinked === true || new Date(live.updated_at).getTime() !== new Date(expectedUpdatedAt).getTime()) throw Object.assign(new Error('stale card'), { staleCard: true });
      await settleNewNumberCards(trx, { phone, customerId, action, actorId });
      return result;
    });
  } catch (err) {
    if (err.staleCard) return refusal(409, 'This card changed since it was shown. Reload the page.');
    throw err;
  }
}

// Confirm or remove a number still waiting on the account. One no longer there at all (a merge can drop it) can only be
// removed, which then changes just the card.
async function changeNumber(trx, { action, phone, customerId, actorId }) {
  const state = await crmLink.numberStateOn(trx, customerId, phone);
  if (state === 'confirmed') return { ok: false, status: 409, error: 'This number is already saved on the account. Reload the page and use Resolve.' };
  if (state === 'none') return action === 'unlink' ? { ok: true, status: 200, removed: true } : { ok: false, status: 409, error: 'This number is no longer linked to the account. Use Remove number.' };
  const admin = require('./sms-household-link-admin');
  return (action === 'confirm' ? admin.operatorLinkHouseholdContact : admin.operatorUnlinkHouseholdContact)(trx, { action, phone, customerId, actorId });
}

// Resolve and Dismiss wait for that decision: the number was removed through this card, or is confirmed on its customer's
// account. Who else has the number since does not matter.
async function cardNumberStillPending(conn, rawPayload) {
  const payload = parse(rawPayload);
  return payload.unlinked !== true && await crmLink.numberStateOn(conn, await cardCustomerId(conn, { payload }), payload.caller_phone) !== 'confirmed';
}

module.exports = { NEW_NUMBER_BOOKING_FLAG, ALREADY_BOOKED, strongLinkMayBook, notBooked, newNumberBooking, heldResult, settleNewNumberCards, settleNumberFromCard, cardNumberStillPending, numberCardAsks };
