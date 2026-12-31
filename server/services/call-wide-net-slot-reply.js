'use strict';

/**
 * Phase 2a: Exact 1/2 Structured SMS Reply Handler for Wide-Net Route Slot Offers
 * (owner 2026-12-18 "go all", gated strictly behind GATE_CALL_ROUTE_SLOT_OFFER).
 *
 * Contract (docs/public-route-contracts.md):
 *   - Strictly exact trimmed single digit "1" or "2" ONLY; every punctuation
 *     variant, question, or sentence returns null and falls through untouched
 *     to the normal Messages inbox.
 *   - Matches exact sending Waves line, enforces reply chronology & no newer
 *     competing conversation, acquires canonical scheduling locks in global
 *     order (Rung 1 occupancy:<date> -> Rung 6 customer-comms:<customerId> ->
 *     offer row FOR UPDATE), re-checks conflicts (including technician-NULL rows)
 *     and live findAvailableSlots before booking via createScheduledService.
 *   - Post-booking / slot-taken SMS reply notices answer the customer's own text, so
 *     they go out at any hour and outside the 2/24h touch cap (owner 2026-12-30). STOP,
 *     DNC and past-decline vetoes still hold, and a notice never rolls back a booking.
 *   - A booking whose confirmation did not go out rings the office.
 */

const defaultDb = require('../models/db');
const logger = require('./logger');
const featureGates = require('../config/feature-gates');
const { sendCustomerMessage, classifyDeliveryCertainty } = require('./messaging/send-customer-message');
const { findAvailableSlots } = require('./scheduling/find-time');
const { acquireOccupancyLock, findConflictingVisits } = require('./scheduling/occupancy');
const { createScheduledService } = require('./booking/create-scheduled-service');
const { assertCapabilitiesActive } = require('./technician-capabilities');
const { isReServiceCatalogRow } = require('./call-booking-catalog');
const { excludeUnresolvedSendReservations } = require('./messaging/review-ask-reservation');
const { phoneIdentitySql } = require('./sms-response-policy');
const { lockCustomerComms } = require('../utils/customer-comms-lock');
const { KNOWN_CALLER_PHONE_COLS } = require('../utils/known-caller-phone');
const { dateOnlyString } = require('../utils/date-only');
const { parseETDateTime } = require('../utils/datetime-et');
const {
  SERVICE_CONTACT_COLUMNS,
  phoneLast10,
  normalizeUsSmsPhone,
  isAuthorizedAccountCaller,
  addressSnapshotMatchesCustomer,
  isPositivelyServedTerritory,
  buildWideNetSmsCopy,
  checkSmsVetoes,
  hasPendingRescheduleOffer,
  callAlreadyHasBookedVisit,
} = require('./call-wide-net-sms-guards');

const OFFERS_TABLE = 'call_wide_net_sms_offers';
const orNull = (v) => (v == null ? null : v);

function parseJson(val) {
  if (!val) return null;
  if (typeof val === 'object') return val;
  try { return JSON.parse(val); } catch { return null; }
}

// Strict exact trimmed "1" or "2" ONLY (matches docs/public-route-contracts.md).
function parseSlotChoiceReply(body) {
  const trimmed = String(body || '').trim();
  if (trimmed === '1') return 1;
  if (trimmed === '2') return 2;
  return null;
}

function readLiveSlotTuple(s) {
  const row = s || {};
  const techId = (row.technician && row.technician.id) || row.technician_id || row.technicianId || '';
  return {
    date: dateOnlyString(row.date || row.dateET) || '',
    start: String(row.window_start || row.windowStart || row.start_time || '').slice(0, 5),
    end: String(row.window_end || row.windowEnd || row.end_time || '').slice(0, 5),
    techId: String(techId),
  };
}

function liveSlotMatchesChoice(s, chosen) {
  const live = readLiveSlotTuple(s);
  const endOk = !chosen.windowEnd || !live.end || live.end === chosen.windowEnd;
  return [
    live.date === chosen.dateET,
    live.start === chosen.windowStart,
    endOk,
    Boolean(chosen.technicianId),
    live.techId === String(chosen.technicianId),
  ].every(Boolean);
}

function hasLiveSlotPrerequisites(chosen, customer) {
  if (!chosen || !chosen.dateET || !chosen.windowStart || !chosen.technicianId || !customer) return false;
  if (!chosen.windowStart.endsWith(':00')) return false;
  if (customer.lat == null || customer.lng == null) return false;
  const addr = chosen.address || {};
  return isPositivelyServedTerritory(addr.city || customer.city, addr.zip || customer.zip);
}

async function slotStillAvailableLive(chosen, customer, opts) {
  const findSlotsFn = (opts && opts.findSlotsFn) || findAvailableSlots;
  if (!hasLiveSlotPrerequisites(chosen, customer)) return false;
  const res = await findSlotsFn({
    lat: customer.lat,
    lng: customer.lng,
    durationMinutes: Number(chosen.durationMinutes) || 60,
    serviceKey: chosen.serviceKey || null,
    dateFrom: chosen.dateET,
    dateTo: chosen.dateET,
    technicianId: chosen.technicianId,
    includeWeekends: true,
    customerFacing: true,
    slotStepMinutes: 60,
    everyStepStart: true,
    topN: 12,
  });
  return ((res && res.slots) || []).some((s) => liveSlotMatchesChoice(s, chosen));
}

// Any message after sentAt (including messages arriving after repliedAt while waiting on a lock) supersedes the choice.
async function hasNewerCompetingConversation(conn, { phoneKey, wavesLineLast10, sentAt, smsLogId, providerMessageId }) {
  if (!sentAt || !wavesLineLast10) return false;
  let q = excludeUnresolvedSendReservations(conn('sms_log'))
    .whereRaw(`${phoneIdentitySql("CASE WHEN direction = 'inbound' THEN from_phone ELSE to_phone END")} = ?`, [phoneKey])
    .whereRaw(`${phoneIdentitySql("CASE WHEN direction = 'inbound' THEN to_phone ELSE from_phone END")} = ?`, [wavesLineLast10])
    .where('created_at', '>', sentAt);
  if (smsLogId) q = q.whereNot('id', smsLogId);
  if (providerMessageId) q = q.whereRaw("COALESCE(twilio_sid, '') <> ?", [providerMessageId]);
  return Boolean(await q.first('id'));
}

function buildBookedVisitInsertData(offer, chosen, customer) {
  const addr = chosen.address || {};
  const cust = customer || {};
  return {
    customer_id: offer.customer_id,
    technician_id: chosen.technicianId,
    service_id: chosen.serviceId,
    service_type: chosen.serviceType || 'Waves Assessment',
    estimated_duration_minutes: Number(chosen.durationMinutes) || 60,
    estimated_price: chosen.estimatedPrice != null ? chosen.estimatedPrice : null,
    create_invoice_on_complete: Boolean(chosen.createInvoiceOnComplete),
    scheduled_date: chosen.dateET,
    window_start: chosen.windowStart,
    window_end: orNull(chosen.windowEnd),
    status: 'confirmed',
    source_call_log_id: offer.call_log_id,
    service_address_line1: orNull(addr.address_line1 || cust.address_line1),
    service_address_line2: orNull(addr.address_line2 || cust.address_line2),
    service_address_city: orNull(addr.city || cust.city),
    service_address_zip: orNull(addr.zip || cust.zip),
  };
}

async function bookChosenSlotForOffer(trx, { offer, chosen, customer, smsLogId, messageSid, choice, now, deps }) {
  const createSvc = deps.createScheduledService || createScheduledService;
  const cols = deps.scheduledServicesCols || await trx('scheduled_services').columnInfo();
  const created = await createSvc({
    trx,
    cols,
    source: { sourceAction: 'call_wide_net_slot_reply', bookingSource: 'sms_slot_offer' },
    idempotencyKey: `wide-net-slot:${offer.call_log_id}`,
    insertData: buildBookedVisitInsertData(offer, chosen, customer),
  });
  if (created) {
    const ensurePkg = deps.ensurePackageFollowUpVisit || require('./package-followup-booking').ensurePackageFollowUpVisit;
    await ensurePkg({ trx, primary: created, cols });
  }
  await trx(OFFERS_TABLE).where({ id: offer.id }).update({
    status: 'replied_booked',
    replied_choice: choice,
    replied_sms_log_id: orNull(smsLogId),
    replied_message_sid: orNull(messageSid),
    booked_service_id: orNull(created && created.id),
    closed_reason: 'booked_via_sms_choice',
    updated_at: now,
  });
  return created;
}

function buildBookedPromiseFields(kind, serviceId, chosen) {
  if (kind !== 'slot_booked' || !serviceId) return { input: {}, meta: {} };
  const slotAt = chosen?.dateET && chosen?.windowStart
    ? parseETDateTime(`${chosen.dateET}T${chosen.windowStart}:00`)
    : null;
  const renderedSlotMs = slotAt && !Number.isNaN(slotAt.getTime()) ? slotAt.getTime() : null;
  return {
    input: { appointmentId: serviceId, ...(Number.isFinite(renderedSlotMs) ? { renderedSlotMs } : {}) },
    meta: { scheduled_service_id: serviceId },
  };
}

async function sendGuardedReplyNotice(db, { offer, phoneNorm, kind, firstName, whenLabel, serviceId, chosen, deps }) {
  try {
    if (deps.skipReplyGuardDb !== true && await checkSmsVetoes(db, phoneNorm.e164)) return false;
    const sendMsg = deps.sendCustomerMessage || sendCustomerMessage;
    const body = buildWideNetSmsCopy(kind, { firstName, whenLabel });
    const promise = buildBookedPromiseFields(kind, serviceId, chosen);
    const outcome = await sendMsg({
      channel: 'sms',
      audience: 'customer',
      purpose: 'appointment',
      conversationalContext: true,
      to: phoneNorm.e164,
      customerId: offer.customer_id,
      ...promise.input,
      identityTrustLevel: 'service_contact_authorized',
      entryPoint: `call_wide_net_${kind}`,
      body,
      metadata: {
        original_message_type: `call_wide_net_${kind}`,
        wideNetOfferId: offer.id,
        fromNumber: orNull(offer.from_phone_e164),
        ...promise.meta,
      },
    });
    return classifyDeliveryCertainty(outcome) === 'sent';
  } catch (err) {
    logger.warn(`[call-wide-net-sms] reply notice failed (${err?.code || err?.name || 'error'})`);
    return false;
  }
}

// The visit is on the calendar and the customer has not been told: a person has to tell them. Never throws.
async function ringBookedWithoutNotice({ customer, whenLabel, serviceId, deps }) {
  try {
    const { fitAction } = require('./admin-alert-names');
    const { raiseAdminAlert } = require('./admin-alert-compose');
    const name = [customer.first_name, customer.last_name].filter(Boolean).join(' ') || 'the customer';
    await (deps.raiseAdminAlert || raiseAdminAlert)('appointment', {
      area: 'Schedule',
      action: fitAction('Schedule', name, [(who) => `tell ${who} their visit is booked`]),
      why: `They picked ${whenLabel} by text, and our confirmation text did not go through.`,
      severity: 'needs-you',
      link: `/admin/customers?customerId=${encodeURIComponent(customer.id)}`,
      subject: { type: 'visit', id: String(serviceId) },
      doneWhen: 'customer_contacted',
      who: 'person',
    }, {
      bell: true,
      dedupeKey: `slot-reply-unconfirmed:${serviceId}`,
      metadata: { scheduledServiceId: serviceId, customerId: customer.id },
    });
  } catch (err) {
    logger.error(`[call-wide-net-sms] no confirmation went out for visit ${serviceId} and the office bell failed (${err?.code || err?.name || 'error'})`);
  }
}

async function findMatchingSentOffer(conn, { phoneLast10Val, toLineLast10, now }) {
  if (!toLineLast10) return null;
  const offer = await conn(OFFERS_TABLE)
    .where({ phone_last10: phoneLast10Val, offer_kind: 'route_slot_offer', status: 'sent' })
    .where('expires_at', '>', now)
    .orderBy('sent_at', 'desc')
    .first();
  if (!offer) return null;
  const offerLine = phoneLast10(offer.from_phone_e164);
  if (!offerLine || offerLine !== toLineLast10) return null;
  if (offer.sent_at && now < new Date(offer.sent_at)) return null;
  return offer;
}

function deriveConflictWindowEnd(windowStart, durationMinutes, explicitEnd) {
  const parseMin = (hhmm) => {
    const m = /^(\d{2}):(\d{2})/.exec(String(hhmm || ''));
    if (!m) return null;
    const h = Number(m[1]);
    const min = Number(m[2]);
    return h <= 23 && min <= 59 ? h * 60 + min : null;
  };
  const startMin = parseMin(windowStart);
  const dur = Number(durationMinutes);
  if (startMin == null || !Number.isFinite(dur) || dur < 15 || dur > 480) return null;
  const explicitMin = parseMin(explicitEnd);
  const endMin = explicitMin != null && explicitMin > startMin ? Math.max(explicitMin, startMin + dur) : startMin + dur;
  if (endMin > 23 * 60 + 59) return null;
  return `${String(Math.floor(endMin / 60)).padStart(2, '0')}:${String(endMin % 60).padStart(2, '0')}`;
}

async function techHasActiveCapabilityUnderLock(trx, chosen, deps) {
  const checkCap = deps.assertCapabilitiesActive || assertCapabilitiesActive;
  try {
    await checkCap(
      trx,
      chosen.technicianId,
      [{ id: null, service_id: chosen.serviceId, service_key: chosen.serviceKey, service_type: chosen.serviceType }],
      (_rowId, why) => Object.assign(new Error(why), { code: 'TECH_CAPABILITY_INACTIVE' }),
    );
    return true;
  } catch (err) {
    if (err && err.code === 'TECH_CAPABILITY_INACTIVE') return false;
    throw err;
  }
}

async function isSlotClearUnderLock(trx, { chosen, customer, deps }) {
  const windowEnd = deriveConflictWindowEnd(chosen.windowStart, chosen.durationMinutes || 60, chosen.windowEnd);
  if (!windowEnd) return false;
  if (!await techHasActiveCapabilityUnderLock(trx, chosen, deps)) return false;
  const findConflicts = deps.findConflictingVisits || findConflictingVisits;
  const conflicts = await findConflicts({
    db: trx,
    date: chosen.dateET,
    windowStart: chosen.windowStart,
    windowEnd,
    technicianId: chosen.technicianId,
  });
  if (conflicts && conflicts.length > 0) return false;
  return slotStillAvailableLive(chosen, customer, { findSlotsFn: deps.findAvailableSlots || findAvailableSlots });
}

async function loadLockedAuthorizedCustomer(trx, customerId, phoneLast10Val, chosen) {
  const cols = [...new Set([
    'id', 'first_name', 'last_name', 'active', 'service_preferences', 'service_contacts_consent_at',
    'address_line1', 'address_line2', 'city', 'zip',
    'latitude as lat', 'longitude as lng',
    ...KNOWN_CALLER_PHONE_COLS,
    ...SERVICE_CONTACT_COLUMNS,
  ])];
  const customer = await trx('customers').where({ id: customerId }).whereNull('deleted_at').first(...cols);
  if (!isAuthorizedAccountCaller(customer, phoneLast10Val)) return null;
  if (!addressSnapshotMatchesCustomer(chosen && chosen.address, customer)) return null;
  return customer;
}

async function checkOfferReplyConflicts(trx, { offer, phoneNorm, toLineLast10, smsLogId, now, deps }) {
  if (deps.skipRescheduleConflictCheck !== true && await hasPendingRescheduleOffer(trx, offer.customer_id, now)) {
    return { matched: false, ambiguousWithReschedule: true };
  }
  const booked = await callAlreadyHasBookedVisit(trx, offer.call_log_id, {
    customerId: offer.customer_id,
    since: offer.created_at || offer.sent_at,
    phone: phoneNorm.e164,
  });
  if (booked) return { matched: false };
  const competing = deps.skipCompetingConversationCheck !== true && await hasNewerCompetingConversation(trx, {
    phoneKey: phoneNorm.last10, wavesLineLast10: toLineLast10 || phoneLast10(offer.from_phone_e164),
    sentAt: offer.sent_at, smsLogId, providerMessageId: offer.provider_message_id,
  });
  return competing ? { matched: false } : null;
}

async function verifyOfferAndBookUnderLocks(trx, { offerId, chosen, choice, phoneNorm, toLineLast10, smsLogId, messageSid, now, deps }) {
  if (chosen.isCallback === true || isReServiceCatalogRow({ service_key: chosen.serviceKey })) return { matched: false };
  await (deps.acquireOccupancyLock || acquireOccupancyLock)(trx, chosen.dateET);
  const peek = await trx(OFFERS_TABLE).where({ id: offerId }).first('customer_id');
  if (!peek || !peek.customer_id) return { matched: false };
  await (deps.lockCustomerComms || lockCustomerComms)(trx, peek.customer_id);

  const offer = await trx(OFFERS_TABLE).where({ id: offerId, status: 'sent' }).where('expires_at', '>', now).forUpdate().first();
  if (!offer) return { matched: false };
  const conflictRes = await checkOfferReplyConflicts(trx, { offer, phoneNorm, toLineLast10, smsLogId, now, deps });
  if (conflictRes) return conflictRes;

  const customer = await loadLockedAuthorizedCustomer(trx, offer.customer_id, phoneNorm.identityKey, chosen);
  if (!customer) return { matched: false };
  const stillOpen = await isSlotClearUnderLock(trx, { chosen, customer, deps });
  if (!stillOpen) {
    await trx(OFFERS_TABLE).where({ id: offer.id }).update({
      status: 'slot_taken', replied_choice: choice, replied_sms_log_id: orNull(smsLogId),
      replied_message_sid: orNull(messageSid), closed_reason: 'live_recheck_unavailable', updated_at: now,
    });
    return { matched: true, booked: false, offer, chosen, customer };
  }

  const created = await bookChosenSlotForOffer(trx, { offer, chosen, customer, smsLogId, messageSid, choice, now, deps });
  return { matched: true, booked: Boolean(created), offer, chosen, customer, serviceId: orNull(created && created.id) };
}

function findChosenOption(candidate, choice) {
  const chosen = (parseJson(candidate && candidate.slot_options) || []).find((s) => Number(s.choice) === choice);
  return chosen && chosen.dateET && chosen.windowStart && chosen.technicianId && chosen.serviceId ? chosen : null;
}

async function handleWideNetSlotReply({ db = defaultDb, env = process.env, deps = {}, body, fromPhone, toPhone, repliedAt, smsLogId, messageSid } = {}) {
  if (!featureGates.callRouteSlotOfferLive?.(env)) return { matched: false };
  const choice = parseSlotChoiceReply(body);
  const phoneNorm = choice ? normalizeUsSmsPhone(fromPhone) : null;
  if (!phoneNorm) return { matched: false };

  const now = repliedAt ? new Date(repliedAt) : new Date();
  const toLineLast10 = phoneLast10(toPhone);
  const candidate = await findMatchingSentOffer(db, { phoneLast10Val: phoneNorm.last10, toLineLast10, now });
  const chosen = findChosenOption(candidate, choice);
  if (!chosen) return { matched: false };

  const outcome = await db.transaction((trx) => verifyOfferAndBookUnderLocks(trx, {
    offerId: candidate.id, chosen, choice, phoneNorm, toLineLast10,
    smsLogId, messageSid, now, deps,
  }));
  if (!outcome.matched) return outcome;

  const noticeSent = await sendGuardedReplyNotice(db, {
    offer: outcome.offer,
    phoneNorm,
    kind: outcome.booked ? 'slot_booked' : 'slot_taken',
    firstName: outcome.customer.first_name,
    whenLabel: outcome.chosen.label,
    serviceId: outcome.serviceId,
    chosen: outcome.chosen,
    deps,
  });
  if (outcome.booked && !noticeSent) {
    await ringBookedWithoutNotice({ customer: outcome.customer, whenLabel: outcome.chosen.label, serviceId: outcome.serviceId, deps });
  }
  return { matched: true, booked: outcome.booked, noticeSent, serviceId: orNull(outcome.serviceId) };
}

module.exports = {
  parseSlotChoiceReply,
  liveSlotMatchesChoice,
  slotStillAvailableLive,
  hasNewerCompetingConversation,
  handleWideNetSlotReply,
};
