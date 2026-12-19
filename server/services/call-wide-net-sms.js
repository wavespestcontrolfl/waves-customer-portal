'use strict';

/**
 * Phase 2a: Gated Wide-Net Call SMS Offer Sweep
 * (owner 2026-12-18 "go all", merges DARK behind 4 separate OFF gates).
 *
 * Four independent call-time gates (server/config/feature-gates.js):
 *   1. GATE_CALL_MISSED_INSTANT_SMS   -> 1-min missed-call / lead-voicemail SMS
 *   2. GATE_CALL_PRICE_LINK_SMS       -> verified published residential price link SMS
 *   3. GATE_CALL_ROUTE_SLOT_OFFER     -> 2 nearby open route slots (1/2 reply in call-wide-net-slot-reply.js)
 *   4. GATE_CALL_ADDRESS_CLARIFY_SMS  -> 1-fact street-address clarify SMS
 *
 * Every gate defaults OFF. While all 4 are OFF, the sweep exits with zero DB queries.
 */

const defaultDb = require('../models/db');
const logger = require('./logger');
const {
  callMissedInstantSmsLive,
  callPriceLinkSmsLive,
  callRouteSlotOfferLive,
  callAddressClarifySmsLive,
} = require('../config/feature-gates');
const { classifyCallBookingPolicy, NEXT_ACTIONS } = require('./call-booking-policy');
const { sendCustomerMessage, classifyDeliveryCertainty } = require('./messaging/send-customer-message');
const { findAvailableSlots } = require('./scheduling/find-time');
const { whereNotSandboxCall } = require('./voice-agent/relay-protocol');
const { etDateString, addETDays } = require('../utils/datetime-et');
const { dateOnlyString } = require('../utils/date-only');
const { callEndedAt } = require('../utils/call-timeline');
const { arrivalWindowRange, formatSmsTimeRange } = require('../utils/sms-time-format');
const { KNOWN_CALLER_PHONE_COLS } = require('../utils/known-caller-phone');
const { lockSmsPhone } = require('../utils/customer-comms-lock');
const { runExclusive } = require('../utils/cron-lock');
const { ASSESSMENT_SERVICE_KEY } = require('./assessment-booking');
const { isCommercialEstimateData } = require('./estimate-delivery-options');
const { etWallClockOfConfirmedStart } = require('./call-triage-flags');
const {
  loadBookableCallServices,
  loadCallReServiceRows,
  hasCallReServiceIntent,
  isReServiceCatalogRow,
  reServiceLaneForRow,
  resolveCallBookingCatalogService,
  resolveCallBookingPrice,
  resolveTwoVisitSplitInstallment,
  callBookingInvoiceOnComplete,
} = require('./call-booking-catalog');
const { inactiveCapabilitiesForServices } = require('./technician-capabilities');
const { autoTextHoldReason } = require('./messaging/auto-text-holds');
const { phoneIdentityKey } = require('../utils/phone');
const {
  MAX_TOUCHES_24H,
  SERVICE_CONTACT_COLUMNS,
  UNAUTHORIZED_CALLER_RELATIONSHIPS,
  normStreetKey,
  normalizeUsSmsPhone,
  isDirectAccountHolderPhone,
  isAuthorizedAccountCaller,
  resolveEligibleOutboundWavesLine,
  statedStreetOf,
  propertiesMatchForBooking,
  isPositivelyServedTerritory,
  checkCallerAndEtQuietHours,
  buildWideNetSmsCopy,
  countRecentOutboundTouches24h,
  checkSmsVetoes,
  hasCompetingOpenQuestion,
  acquireMissedCallAtomicClaim,
  settleMissedCallAtomicClaim,
  hasMissedCallLaneClaim,
  hasNewerAnsweredCall,
  callAlreadyHasBookedVisit,
} = require('./call-wide-net-sms-guards');

const OFFERS_TABLE = 'call_wide_net_sms_offers';
const MAX_SENDS_PER_TICK = 4;
const OFFER_EXPIRY_HOURS = 12;
const SCAN_LOOKBACK_MINUTES = 60;
const orNull = (v) => (v == null ? null : v);

const ACTION_TO_OFFER = Object.freeze({
  [NEXT_ACTIONS.INSTANT_MISSED_CALL_REPLY]: { kind: 'missed_instant', minMin: 1, maxMin: 30, gate: callMissedInstantSmsLive },
  [NEXT_ACTIONS.SEND_PRICE_LINK]: { kind: 'price_link', minMin: 3, maxMin: 45, gate: callPriceLinkSmsLive },
  [NEXT_ACTIONS.OFFER_TWO_SLOTS]: { kind: 'route_slot_offer', minMin: 10, maxMin: 45, gate: callRouteSlotOfferLive },
  [NEXT_ACTIONS.CLARIFY_ADDRESS]: { kind: 'address_clarify', minMin: 3, maxMin: 45, gate: callAddressClarifySmsLive },
});

function anyWideNetGateLive(env = process.env) {
  return callMissedInstantSmsLive(env)
    || callPriceLinkSmsLive(env)
    || callRouteSlotOfferLive(env)
    || callAddressClarifySmsLive(env);
}

function parseJson(val) {
  if (!val) return null;
  if (typeof val === 'object') return val;
  try { return JSON.parse(val); } catch { return null; }
}

function formatSlotLabel(dateET, windowStart) {
  const d = new Date(`${dateET}T12:00:00Z`);
  const dayLabel = Number.isNaN(d.getTime())
    ? dateET
    : d.toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric' });
  const hhmm = String(windowStart || '').slice(0, 5);
  const range = hhmm ? arrivalWindowRange(hhmm) : null;
  return range ? `${dayLabel} (${formatSmsTimeRange(range)})` : dayLabel;
}

// Verified inbound caller ANI only (rejects disclaimed caller IDs and unverified extracted numbers).
function resolveVerifiedCallPhone(call, extraction) {
  if (extraction && extraction.caller && extraction.caller.caller_id_disclaimed === true) return null;
  const outbound = String((call && call.direction) || '').toLowerCase().startsWith('outbound');
  const raw = outbound ? (call && call.to_phone) : (call && call.from_phone);
  return normalizeUsSmsPhone(raw);
}

function checkAgeWindow(call, cfg, now) {
  const ended = callEndedAt(call) || (call && call.created_at ? new Date(call.created_at) : null);
  const endMs = ended ? ended.getTime() : NaN;
  const ageMin = Number.isNaN(endMs) ? -1 : (now.getTime() - endMs) / 60000;
  if (ageMin < cfg.minMin) return 'too_fresh';
  if (ageMin > cfg.maxMin) return 'window_expired';
  return null;
}

function serviceAddressOf(extraction) {
  const prop = extraction && extraction.property;
  return (prop && prop.service_address) || {};
}

function listOf(val) {
  return Array.isArray(val) ? val : [];
}

function computeRoutingAllowed(dec, aiRouting) {
  if (aiRouting && aiRouting.allowed === false) return false;
  if (dec) return dec.auto_routed === true || dec.action === 'auto_book';
  return Boolean(aiRouting && aiRouting.allowed === true);
}

const ROUTING_REASON_WRAPPERS = new Set(['', 'triage_flags', 'ok', 'auto_routable']);

function buildPersistedRoutingResult(dec, aiVal, aiRouting) {
  const blocked = listOf(dec && dec.blocked_reasons).filter((r) => !ROUTING_REASON_WRAPPERS.has(String(r || '')));
  const blockingFlags = [
    ...listOf(aiRouting && aiRouting.appointment_blocking_flags),
    ...listOf(aiVal.appointment_blocking_flags),
  ];
  if (!dec && !aiRouting && !blockingFlags.length) return null;
  return {
    allowed: computeRoutingAllowed(dec, aiRouting),
    reason: orNull(aiRouting && aiRouting.reason),
    flags: listOf(aiRouting && aiRouting.flags),
    blockedReasons: blocked,
    appointmentBlockingFlags: blockingFlags,
  };
}

function normalizePersistedRouting(call) {
  const row = call || {};
  const dec = parseJson(row.enforce_decision);
  const aiVal = parseJson(row.ai_validation) || {};
  const av = parseJson(row.ai_address_validation) || aiVal.on_file_address_validation || aiVal.address_validation || null;
  return {
    routingResult: buildPersistedRoutingResult(dec, aiVal, aiVal.routing || null),
    addressValidation: av,
    knownCallerPropertyCount: Number(aiVal.known_caller_property_count) || 0,
  };
}

function requiresPositiveTerritory(offerKind) {
  return offerKind === 'route_slot_offer' || offerKind === 'price_link';
}

function territoryCheckPasses(offerKind, sa, input) {
  const city = sa.city || input.customerCity;
  const zip = sa.postal_code || input.customerZip;
  if (requiresPositiveTerritory(offerKind)) return isPositivelyServedTerritory(city, zip);
  if (!city && !zip) return true;
  return isPositivelyServedTerritory(city, zip);
}

function evaluateCallWideNetCandidate(ctx, options) {
  const input = ctx || {};
  const opts = options || {};
  const now = opts.now || new Date();
  const env = opts.env || process.env;
  const policy = classifyCallBookingPolicy({ ...input, now });
  const cfg = ACTION_TO_OFFER[policy.nextAction];
  if (!cfg) return { eligible: false, offerKind: null, reason: `policy:${policy.reasonCode}`, policy };
  if (!opts.ignoreGates && !cfg.gate(env)) return { eligible: false, offerKind: cfg.kind, reason: 'gate_off', policy };

  const phoneNorm = resolveVerifiedCallPhone(input.call, input.extraction);
  if (!phoneNorm) return { eligible: false, offerKind: cfg.kind, reason: 'invalid_phone', policy };
  if (!territoryCheckPasses(cfg.kind, serviceAddressOf(input.extraction), input)) {
    return { eligible: false, offerKind: cfg.kind, reason: 'excluded_territory', policy };
  }
  const ageBlock = checkAgeWindow(input.call, cfg, now);
  if (ageBlock) return { eligible: false, offerKind: cfg.kind, reason: ageBlock, policy };

  const quiet = checkCallerAndEtQuietHours(phoneNorm.e164, now);
  if (!quiet.allowed) return { eligible: false, offerKind: cfg.kind, reason: quiet.reason, policy, phoneNorm };
  return { eligible: true, offerKind: cfg.kind, reason: null, policy, phoneNorm };
}

function extractSlotTechId(s) {
  if (!s) return null;
  if (s.technician && s.technician.id) return s.technician.id;
  return orNull(s.technician_id || s.technicianId);
}

function readSlotWindow(s) {
  const row = s || {};
  return {
    dateET: dateOnlyString(row.date || row.dateET) || '',
    windowStart: String(row.window_start || row.windowStart || row.start_time || '').slice(0, 5),
    windowEnd: String(row.window_end || row.windowEnd || row.end_time || '').slice(0, 5),
    technicianId: extractSlotTechId(row),
  };
}

function normalizeCandidateSlot(s, meta, choice) {
  const { dateET, windowStart, windowEnd, technicianId } = readSlotWindow(s);
  if (!dateET || !windowStart || !windowStart.endsWith(':00') || !technicianId) return null;
  return {
    choice,
    dateET,
    windowStart,
    windowEnd: windowEnd || null,
    technicianId,
    label: formatSlotLabel(dateET, windowStart),
    serviceType: meta.serviceType || 'Waves Assessment',
    serviceId: orNull(meta.serviceId),
    serviceKey: orNull(meta.serviceKey),
    billingType: orNull(meta.billingType),
    isCallback: Boolean(meta.isCallback),
    estimatedPrice: meta.estimatedPrice != null ? meta.estimatedPrice : null,
    createInvoiceOnComplete: Boolean(meta.createInvoiceOnComplete),
    durationMinutes: Number(meta.durationMinutes) || 60,
    address: orNull(meta.address),
  };
}

function pickDistinctTwoSlots(rawSlots, meta) {
  const chosen = [];
  const seenKeys = new Set();
  for (const s of (rawSlots || [])) {
    const slot = normalizeCandidateSlot(s, meta || {}, chosen.length + 1);
    if (!slot) continue;
    const key = `${slot.dateET}:${slot.windowStart}`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    chosen.push(slot);
    if (chosen.length === 2) break;
  }
  return chosen;
}

async function filterCapableSlots(rawSlots, { db, serviceId, serviceKey, serviceType, inactiveCapabilitiesFn }) {
  const slots = Array.isArray(rawSlots) ? rawSlots : [];
  const techIds = [...new Set(slots.map(extractSlotTechId).filter(Boolean))];
  if (!techIds.length || (!db && !inactiveCapabilitiesFn)) return slots;
  const loadInactive = inactiveCapabilitiesFn || inactiveCapabilitiesForServices;
  const inactiveRows = await loadInactive(db, techIds, [{ service_id: serviceId, service_key: serviceKey, service_type: serviceType }]);
  const blockedTechs = new Set((inactiveRows || []).map((r) => String(r.technician_id)));
  if (!blockedTechs.size) return slots;
  return slots.filter((s) => !blockedTechs.has(String(extractSlotTechId(s))));
}

async function findTwoNearbyRouteSlots(args) {
  const { db, lat, lng, serviceKey, serviceType, serviceId, billingType, isCallback, estimatedPrice, createInvoiceOnComplete, durationMinutes, address } = args;
  const now = args.now || new Date();
  const findSlotsFn = args.findSlotsFn || findAvailableSlots;
  if (lat == null || lng == null) return [];
  const res = await findSlotsFn({
    lat,
    lng,
    durationMinutes: Number(durationMinutes) || 60,
    dateFrom: etDateString(now),
    dateTo: etDateString(addETDays(now, 5)),
    includeWeekends: true, // Sundays open (owner ruling)
    customerFacing: true,
    slotStepMinutes: 60,
    everyStepStart: true,
    serviceKey: serviceKey || null,
    topN: 12,
  });
  const capableSlots = await filterCapableSlots(res && res.slots, {
    db, serviceId, serviceKey, serviceType, inactiveCapabilitiesFn: args.inactiveCapabilitiesFn,
  });
  return pickDistinctTwoSlots(capableSlots, {
    serviceType, serviceId, serviceKey, billingType, isCallback, estimatedPrice, createInvoiceOnComplete, durationMinutes, address,
  });
}

async function checkMissedInstantGuards(db, { call, phoneNorm, now, skipAutoTextHold = false }) {
  if (await hasMissedCallLaneClaim(db, phoneNorm.last10, call)) return 'missed_call_lane_claimed';
  if (await hasNewerAnsweredCall(db, phoneNorm.last10, call.created_at)) return 'answered_later';
  if (skipAutoTextHold !== true) {
    const hold = await autoTextHoldReason(phoneNorm.e164, {
      callAt: new Date((call && call.created_at) || now),
      originCallId: call && call.id,
      excludeMessageTypes: ['call_missed_instant'],
      dbi: db,
    });
    if (hold) return `auto_text_hold:${hold}`;
  }
  return null;
}

async function checkSharedSendGuards(db, { call, extraction, offerKind, phoneNorm, now, excludeOfferId = null, customerId = null, skipAutoTextHold = false }) {
  const veto = await checkSmsVetoes(db, phoneNorm.e164, { extraction });
  if (veto) return veto;
  const booked = await callAlreadyHasBookedVisit(db, call.id, {
    customerId: customerId || (call && call.customer_id),
    since: call && call.created_at,
    phone: phoneNorm.e164,
  });
  if (booked) return 'already_booked';
  if (offerKind === 'missed_instant') {
    const missedBlock = await checkMissedInstantGuards(db, { call, phoneNorm, now, skipAutoTextHold });
    if (missedBlock) return missedBlock;
  }
  if (await countRecentOutboundTouches24h(db, phoneNorm.last10, now, { excludeOfferId }) >= MAX_TOUCHES_24H) return 'touch_cap_24h';
  if (await hasCompetingOpenQuestion(db, phoneNorm.last10, now, { excludeOfferId, customerId: customerId || (call && call.customer_id) })) {
    return 'competing_open_question';
  }
  return null;
}

async function expireStaleOffers(db, now) {
  await db(OFFERS_TABLE)
    .whereIn('status', ['reserved', 'sent', 'uncertain'])
    .whereNotNull('expires_at')
    .where('expires_at', '<=', now)
    .update({ status: 'expired', closed_reason: 'expired', updated_at: now });
}

async function reserveOfferRow(db, row) {
  try {
    const [inserted] = await db(OFFERS_TABLE).insert(row).returning('*');
    return inserted || null;
  } catch (err) {
    if (err && err.code === '23505') return null;
    throw err;
  }
}

async function settleOfferOutcome(db, offerId, outcome, now) {
  const certainty = classifyDeliveryCertainty(outcome);
  const settledAt = new Date();
  if (certainty === 'sent') {
    await db(OFFERS_TABLE).where({ id: offerId }).update({
      status: 'sent', sent_at: settledAt, provider_message_id: orNull(outcome && outcome.providerMessageId), updated_at: settledAt,
    });
    return { status: 'sent', certainty };
  }
  if (certainty === 'not_sent') {
    await db(OFFERS_TABLE).where({ id: offerId }).update({
      status: 'failed', closed_reason: (outcome && outcome.code) || 'not_sent', updated_at: settledAt || now,
    });
    return { status: 'failed', certainty };
  }
  await db(OFFERS_TABLE).where({ id: offerId }).update({ status: 'uncertain', updated_at: settledAt || now });
  return { status: 'uncertain', certainty };
}

function buildOfferReservationRow({ call, offerKind, phoneNorm, fromPhoneE164, slotOptions, estimateId, customerAuthorized, now }) {
  return {
    call_log_id: call.id,
    offer_kind: offerKind,
    phone_last10: phoneNorm.last10,
    to_phone_e164: phoneNorm.e164,
    from_phone_e164: orNull(fromPhoneE164),
    customer_id: customerAuthorized ? orNull(call.customer_id) : null,
    lead_id: orNull(call.lead_id),
    estimate_id: orNull(estimateId),
    status: 'reserved',
    slot_options: slotOptions ? JSON.stringify(slotOptions) : null,
    expires_at: new Date(now.getTime() + OFFER_EXPIRY_HOURS * 3600 * 1000),
    created_at: now,
    updated_at: now,
  };
}

function buildSendMessageInput({ call, offerKind, phoneNorm, fromPhoneE164, body, reserved, customerAuthorized, preSendCheck }) {
  const isVerifiedCustomer = Boolean(call.customer_id && customerAuthorized);
  return {
    channel: 'sms',
    audience: isVerifiedCustomer ? 'customer' : 'lead',
    purpose: isVerifiedCustomer ? 'conversational' : 'missed_call_followup',
    identityTrustLevel: isVerifiedCustomer ? 'service_contact_authorized' : 'phone_provided_unverified',
    consentBasis: { status: 'transactional_allowed', source: `call_wide_net_${offerKind}` },
    to: phoneNorm.e164,
    customerId: isVerifiedCustomer ? call.customer_id : undefined,
    entryPoint: `call_wide_net_${offerKind}`,
    providerPreSendCheck: preSendCheck,
    body,
    metadata: {
      original_message_type: `call_${offerKind}`,
      call_log_id: call.id,
      callLogId: call.id,
      wideNetOfferId: reserved.id,
      fromNumber: orNull(fromPhoneE164),
    },
  };
}

function buildWideNetPreSendCheck({ db, call, extraction, offerKind, phoneNorm, customer, estimateId, offerId, now, missedClaim }) {
  return async () => {
    const block = await checkSharedSendGuards(db, { call, extraction, offerKind, phoneNorm, now, excludeOfferId: offerId });
    if (block) return { ok: false, code: `WIDE_NET_${block.toUpperCase()}`, reason: block };
    if (offerKind === 'price_link') {
      const freshCustomer = await loadCandidateCustomer(db, call.customer_id);
      const freshEst = await loadVerifiedPublishedEstimate(db, {
        call, extraction, phoneNorm, customer: freshCustomer, now: new Date(), expectedEstimateId: estimateId,
      });
      if (!freshEst) return { ok: false, code: 'WIDE_NET_ESTIMATE_UNVERIFIED', reason: 'estimate_ownership_changed' };
    }
    if (offerKind === 'missed_instant') {
      const claimRes = await acquireMissedCallAtomicClaim(db, { phoneE164: phoneNorm.e164, last10: phoneNorm.last10, callLogId: call.id });
      if (!claimRes.claimed) return { ok: false, code: 'WIDE_NET_MISSED_CALL_CLAIMED', reason: claimRes.reason };
      missedClaim.claimed = true;
    }
    return { ok: true };
  };
}

async function reserveAndSendWideNetOffer(args) {
  const { db, call, extraction, offerKind, phoneNorm, fromPhoneE164, body, slotOptions, estimateId, customer, customerAuthorized } = args;
  const now = args.now || new Date();
  const deps = args.deps || {};
  const sendMsg = deps.sendCustomerMessage || sendCustomerMessage;
  if (!fromPhoneE164) return { status: 'blocked', reason: 'ineligible_waves_line', offerId: null };

  const rowPayload = buildOfferReservationRow({
    call, offerKind, phoneNorm, fromPhoneE164, slotOptions, estimateId, customerAuthorized, now,
  });
  const reserveUnderLock = async (conn) => {
    if (typeof conn.transaction === 'function' && deps.skipPhoneLock !== true) {
      return conn.transaction(async (trx) => {
        await lockSmsPhone(trx, phoneNorm.e164);
        const block = await checkSharedSendGuards(trx, { call, extraction, offerKind, phoneNorm, now });
        if (block) return { blocked: block };
        const row = await reserveOfferRow(trx, rowPayload);
        return row ? { reserved: row } : { deduped: true };
      });
    }
    const row = await reserveOfferRow(conn, rowPayload);
    return row ? { reserved: row } : { deduped: true };
  };

  const claim = await reserveUnderLock(db);
  if (claim.blocked) return { status: 'blocked', reason: claim.blocked, offerId: null };
  if (claim.deduped || !claim.reserved) return { status: 'deduped', offerId: null };

  const missedClaim = { claimed: false };
  const preSendCheck = buildWideNetPreSendCheck({
    db, call, extraction, offerKind, phoneNorm, customer, estimateId, offerId: claim.reserved.id, now, missedClaim,
  });

  let outcome = null;
  try {
    outcome = await sendMsg(buildSendMessageInput({
      call, offerKind, phoneNorm, fromPhoneE164, body, reserved: claim.reserved, customerAuthorized, preSendCheck,
    }));
  } catch (err) {
    logger.warn(`[call-wide-net-sms] send failed for ${offerKind} (${err?.code || 'error'})`);
    outcome = (err && err.providerOutcome) || { deliveryOutcome: missedClaim.claimed ? 'uncertain' : 'not_sent', code: 'SEND_ERROR' };
  }
  const settled = await settleOfferOutcome(db, claim.reserved.id, outcome, now);
  if (missedClaim.claimed) {
    await settleMissedCallAtomicClaim(db, { phoneE164: phoneNorm.e164, certainty: settled.certainty });
  }
  return { status: settled.status, offerId: claim.reserved.id };
}

function estimatePropertyMatchesCall(est, customer, extraction) {
  const estStreet = normStreetKey(String(est.address || '').split(',')[0]);
  const statedStreet = normStreetKey(statedStreetOf(serviceAddressOf(extraction)));
  const custStreet = normStreetKey(customer && customer.address_line1);
  const expected = statedStreet || custStreet;
  if (!expected) return false;
  return Boolean(estStreet && estStreet === expected);
}

function canonicalPhoneKeyOf(phoneNorm) {
  return phoneNorm.identityKey || phoneIdentityKey(phoneNorm.e164 || phoneNorm.last10);
}

function estimateBelongsToVerifiedRecipient(est, { call, extraction, phoneNorm, customer, expectedEstimateId }) {
  if (expectedEstimateId && String(est.id) !== String(expectedEstimateId)) return false;
  const estData = parseJson(est.estimate_data);
  if (isCommercialEstimateData(estData)) return false;
  const linkedCall = estData?.estimatorEngine?.callLogId;
  if (linkedCall && String(linkedCall) !== String(call.id)) return false;
  const targetKey = canonicalPhoneKeyOf(phoneNorm);
  const estPhoneKey = phoneIdentityKey(String(est.customer_phone || ''));
  const sameCustomer = String(est.customer_id) === String(call.customer_id);
  const recipientOk = estPhoneKey
    ? estPhoneKey === targetKey
    : Boolean(call.customer_id && sameCustomer && isDirectAccountHolderPhone(customer, targetKey));
  if (!recipientOk) return false;
  return linkedCall ? true : estimatePropertyMatchesCall(est, customer, extraction);
}

// Strict published-only residential estimate lookup (NEVER auto-sends drafts or another recipient's quote).
async function loadVerifiedPublishedEstimate(db, { call, extraction = null, phoneNorm, customer, now, expectedEstimateId = null }) {
  if (!call || !phoneNorm) return null;
  const rel = String(extraction?.caller?.relationship_to_property || '').trim().toLowerCase();
  if (rel && UNAUTHORIZED_CALLER_RELATIONSHIPS.has(rel)) return null;
  const targetKey = canonicalPhoneKeyOf(phoneNorm);
  const canQueryByCustomer = Boolean(call.customer_id && isDirectAccountHolderPhone(customer, targetKey));
  const rows = await db('estimates')
    .whereNull('archived_at')
    .whereIn('status', ['sent', 'viewed'])
    .whereNotNull('token')
    .where((q) => q.whereNull('expires_at').orWhere('expires_at', '>', now))
    .where((q) => {
      q.whereRaw("estimate_data->'estimatorEngine'->>'callLogId' = ?", [String(call.id)]);
      if (canQueryByCustomer) q.orWhere({ customer_id: call.customer_id });
    })
    .orderBy('created_at', 'desc')
    .limit(5)
    .select('id', 'token', 'customer_id', 'customer_phone', 'address', 'estimate_data');

  return (rows || []).find((est) => estimateBelongsToVerifiedRecipient(est, {
    call, extraction, phoneNorm, customer, expectedEstimateId,
  })) || null;
}

async function loadStrictBookableServices(db) {
  try {
    const services = await loadBookableCallServices(db, { strict: true });
    return Array.isArray(services) ? services : [];
  } catch (err) {
    logger.warn(`[call-wide-net-sms] catalog lookup failed (${err?.code || 'error'})`);
    return [];
  }
}

async function loadReServiceContext(db, customer, extracted, extraction) {
  if (!customer?.id || customer.active === false || !hasCallReServiceIntent(extracted, extraction)) {
    return { ok: true, reServices: [], reServiceLanes: [] };
  }
  try {
    const reServices = await loadCallReServiceRows(db);
    if (!reServices.length) return { ok: true, reServices: [], reServiceLanes: [] };
    const { reserviceLanesForCustomer } = require('./reservice-scheduler');
    const fullCustomer = await db('customers').where({ id: customer.id }).first();
    if (!fullCustomer || fullCustomer.active === false) return { ok: true, reServices, reServiceLanes: [] };
    const reServiceLanes = await reserviceLanesForCustomer(fullCustomer);
    return { ok: true, reServices, reServiceLanes };
  } catch (err) {
    logger.warn(`[call-wide-net-sms] re-service context failed (${err?.code || 'error'})`);
    return { ok: false, reServices: [], reServiceLanes: [] };
  }
}

async function reServiceCallbackAlreadyOpen(db, chosen, customer) {
  if (!isReServiceCatalogRow(chosen)) return false;
  const lane = reServiceLaneForRow(chosen);
  if (!lane || !customer?.id) return true;
  const { openCallbackExistsForLane } = require('./reservice-scheduler');
  return Boolean(await openCallbackExistsForLane(db, customer.id, lane));
}

async function resolveCatalogServiceForOffer(db, call, extraction, customer) {
  const services = await loadStrictBookableServices(db);
  if (!services.length) return null;
  const sr = extraction?.service_request || {};
  const transcription = call?.transcription || '';
  const { applyRecurringIntentDefault } = require('./call-recording-processor');
  const rawView = {
    specific_service_name: orNull(sr.specific_service_name),
    matched_service: orNull(sr.matched_service),
    requested_service: orNull(sr.requested_service || sr.primary_service_category),
  };
  const extracted = applyRecurringIntentDefault(rawView, transcription, services.map((s) => s.name).filter(Boolean));
  const reCtx = await loadReServiceContext(db, customer, extracted, extraction);
  if (!reCtx.ok) return null;
  const resolved = resolveCallBookingCatalogService({
    extracted, transcription, services,
    reServices: reCtx.reServices, reServiceLanes: reCtx.reServiceLanes, v2Extraction: orNull(extraction),
  });
  const chosen = resolved || services.find((s) => s.service_key === ASSESSMENT_SERVICE_KEY);
  if (!chosen?.id || await reServiceCallbackAlreadyOpen(db, chosen, customer)) return null;
  return chosen;
}

function resolveOfferBillingForCatalog(catalog, call, extraction) {
  if (!catalog || !catalog.id) return null;
  if (isReServiceCatalogRow(catalog)) {
    return { isCallback: true, estimatedPrice: null, createInvoiceOnComplete: false };
  }
  const pricing = (extraction && extraction.pricing) || {};
  const quotedPrice = pricing.quoted_total != null ? pricing.quoted_total : pricing.quoted_price;
  const priced = resolveCallBookingPrice({
    quotedPrice,
    catalogRow: catalog,
    v2Extraction: extraction || null,
    transcript: (call && call.transcription) || '',
  });
  const isOneTimeNonAssessment = catalog.billing_type === 'one_time' && catalog.service_key !== ASSESSMENT_SERVICE_KEY;
  if (isOneTimeNonAssessment && priced.price == null) return null;
  const split = resolveTwoVisitSplitInstallment({
    totalPrice: priced.price, priceSource: priced.source, catalogRow: catalog,
    v2Extraction: extraction || null, hasFollowUpPlan: true,
  });
  if (split) return null;
  return {
    isCallback: false,
    estimatedPrice: priced.price,
    createInvoiceOnComplete: callBookingInvoiceOnComplete({ price: priced.price, catalogRow: catalog }),
  };
}

const ACCEPTED_ADDRESS_VALIDATION_STATUSES = new Set(['validated_accept', 'corrected']);

function hasAcceptedInAreaValidation(av, routingResult, extraction) {
  if (!av || typeof av !== 'object' || av.inServiceArea !== true) return false;
  if (!ACCEPTED_ADDRESS_VALIDATION_STATUSES.has(String(av.status || '').toLowerCase())) return false;
  if (av.missingUnit === true || av.missing_unit === true) return false;
  const flags = [
    ...listOf(extraction && extraction.triage_flags),
    ...listOf(routingResult && routingResult.flags),
    ...listOf(routingResult && routingResult.appointmentBlockingFlags),
  ];
  return !flags.includes('missing_unit_number');
}

function isPropertyEligibleForRouteSlot({ customer, phoneNorm, extraction, routingResult, addressValidation, knownCallerPropertyCount }) {
  if (!isAuthorizedAccountCaller(customer, canonicalPhoneKeyOf(phoneNorm), extraction)) return false;
  if (customer.lat == null || customer.lng == null || !isPositivelyServedTerritory(customer.city, customer.zip)) return false;
  if (!hasAcceptedInAreaValidation(addressValidation, routingResult, extraction)) return false;
  const statedAddr = serviceAddressOf(extraction);
  if (knownCallerPropertyCount > 1 && !statedStreetOf(statedAddr)) return false;
  return propertiesMatchForBooking(statedAddr, customer);
}

async function prepareRouteSlotPayload(db, { call, extraction, phoneNorm, customer, routingResult, addressValidation, knownCallerPropertyCount, firstName, now, deps }) {
  if (!isPropertyEligibleForRouteSlot({ customer, phoneNorm, extraction, routingResult, addressValidation, knownCallerPropertyCount })) {
    return null;
  }
  const catalog = await resolveCatalogServiceForOffer(db, call, extraction, customer);
  const billing = resolveOfferBillingForCatalog(catalog, call, extraction);
  if (!catalog || !billing) return null;
  const address = {
    address_line1: customer.address_line1,
    address_line2: orNull(customer.address_line2),
    city: customer.city,
    zip: customer.zip,
    lat: customer.lat,
    lng: customer.lng,
  };
  const slots = await findTwoNearbyRouteSlots({
    db,
    lat: customer.lat,
    lng: customer.lng,
    serviceKey: catalog.service_key,
    serviceType: catalog.name,
    serviceId: catalog.id,
    billingType: orNull(catalog.billing_type),
    isCallback: billing.isCallback,
    estimatedPrice: billing.estimatedPrice,
    createInvoiceOnComplete: billing.createInvoiceOnComplete,
    durationMinutes: Number(catalog.default_duration_minutes) || 60,
    address,
    now,
    findSlotsFn: deps.findAvailableSlots || findAvailableSlots,
    inactiveCapabilitiesFn: deps.inactiveCapabilitiesForServices,
  });
  if (slots.length < 2) return null;
  return { body: buildWideNetSmsCopy('route_slot_offer', { firstName, serviceLabel: catalog.name, slots }), slotOptions: slots, estimateId: null };
}

async function prepareOfferPayload(db, { call, extraction, offerKind, phoneNorm, customer, routingResult, addressValidation, knownCallerPropertyCount, now, deps }) {
  const firstName = orNull((extraction && extraction.caller && extraction.caller.first_name) || (customer && customer.first_name));
  if (offerKind === 'missed_instant') {
    return { body: buildWideNetSmsCopy('missed_instant', { firstName }), slotOptions: null, estimateId: null };
  }
  if (offerKind === 'address_clarify') {
    const startAt = extraction && extraction.scheduling && extraction.scheduling.confirmed_start_at;
    const wall = startAt ? etWallClockOfConfirmedStart(startAt) : null;
    const whenLabel = wall ? formatSlotLabel(wall.slice(0, 10), wall.slice(11, 16)) : 'your visit';
    return { body: buildWideNetSmsCopy('address_clarify', { firstName, whenLabel }), slotOptions: null, estimateId: null };
  }
  if (offerKind === 'price_link') {
    const est = await loadVerifiedPublishedEstimate(db, { call, extraction, phoneNorm, customer, now });
    if (!est || !est.token) return null;
    const url = `https://portal.wavespestcontrol.com/estimate/${est.token}`;
    return { body: buildWideNetSmsCopy('price_link', { firstName, estimateUrl: url }), slotOptions: null, estimateId: est.id };
  }
  if (offerKind === 'route_slot_offer') {
    return prepareRouteSlotPayload(db, {
      call, extraction, phoneNorm, customer, routingResult, addressValidation, knownCallerPropertyCount, firstName, now, deps,
    });
  }
  return null;
}

async function loadCandidateCustomer(db, customerId) {
  if (!customerId) return null;
  const cols = [...new Set([
    'id', 'first_name', 'active', 'service_preferences', 'service_contacts_consent_at',
    'home_line_location_id', 'nearest_location_id',
    'address_line1', 'address_line2', 'city', 'zip',
    'latitude as lat', 'longitude as lng',
    ...KNOWN_CALLER_PHONE_COLS,
    ...SERVICE_CONTACT_COLUMNS,
  ])];
  return db('customers').where({ id: customerId }).whereNull('deleted_at').first(...cols);
}

async function processCandidateCall(db, call, { now, env, deps }) {
  const extraction = call.v2_extraction_status === 'valid' ? parseJson(call.ai_extraction_enriched) : null;
  const customer = await loadCandidateCustomer(db, call.customer_id);
  const { routingResult, addressValidation, knownCallerPropertyCount } = normalizePersistedRouting(call);
  const phoneNorm = resolveVerifiedCallPhone(call, extraction);
  const hasOpenEstimate = Boolean(phoneNorm && extraction && await loadVerifiedPublishedEstimate(db, {
    call, extraction, phoneNorm, customer, now,
  }));
  const evalRes = evaluateCallWideNetCandidate({
    call, extraction, routingResult, addressValidation, hasOpenEstimate,
    customerCity: customer && customer.city, customerZip: customer && customer.zip,
  }, { now, env });
  if (!evalRes.eligible) return false;
  const fromPhoneE164 = resolveEligibleOutboundWavesLine(call, customer, evalRes.offerKind);
  if (!fromPhoneE164) return false;
  const payload = await prepareOfferPayload(db, {
    call, extraction, offerKind: evalRes.offerKind, phoneNorm: evalRes.phoneNorm,
    customer, routingResult, addressValidation, knownCallerPropertyCount, now, deps,
  });
  if (!payload) return false;
  const res = await reserveAndSendWideNetOffer({
    db, call, extraction, offerKind: evalRes.offerKind, phoneNorm: evalRes.phoneNorm, fromPhoneE164,
    body: payload.body, slotOptions: payload.slotOptions, estimateId: payload.estimateId,
    customer, customerAuthorized: isAuthorizedAccountCaller(customer, evalRes.phoneNorm.identityKey, extraction),
    now, deps,
  });
  return res.status === 'sent';
}

async function runCallWideNetSmsSweep({ db = defaultDb, now = new Date(), env = process.env, deps = {} } = {}) {
  if (!anyWideNetGateLive(env)) return { skipped: true, reason: 'gates_off', sent: 0 };
  return runExclusive('call-wide-net-sms-sweep', async () => {
    await expireStaleOffers(db, now);
    const since = new Date(now.getTime() - SCAN_LOOKBACK_MINUTES * 60 * 1000);
    const calls = await whereNotSandboxCall(db('call_log as cl'), 'cl.source')
      .where('cl.created_at', '>=', since)
      .whereNull('cl.processing_token')
      .whereRaw("cl.direction LIKE 'inbound%'")
      .whereRaw("COALESCE(cl.answered_by, '') <> 'ai_agent'")
      .whereRaw("COALESCE(cl.source, '') NOT ILIKE '%conversation_relay%' AND COALESCE(cl.source, '') NOT ILIKE '%voice_ai%'")
      .orderBy('cl.created_at', 'asc')
      .select(
        'cl.id', 'cl.twilio_call_sid', 'cl.customer_id', 'cl.direction', 'cl.status', 'cl.source',
        'cl.from_phone', 'cl.to_phone', 'cl.duration_seconds', 'cl.answered_by', 'cl.call_outcome',
        'cl.recording_sid', 'cl.recording_url', 'cl.voicemail_callback_alerted_at', 'cl.transcription',
        'cl.created_at', 'cl.updated_at', 'cl.v2_extraction_status', 'cl.ai_extraction_enriched',
        'cl.ai_validation', 'cl.ai_address_validation', 'cl.metadata',
        db.raw(`(SELECT to_jsonb(rd) FROM route_decisions rd WHERE rd.call_log_id = cl.id AND rd.mode = 'enforce' ORDER BY rd.created_at DESC LIMIT 1) AS enforce_decision`),
      );

    let sent = 0;
    for (const call of (calls || [])) {
      if (sent >= MAX_SENDS_PER_TICK) break;
      try {
        if (await processCandidateCall(db, call, { now, env, deps })) sent += 1;
      } catch (err) {
        logger.warn(`[call-wide-net-sms] candidate skipped (${err?.code || err?.name || 'error'})`);
      }
    }
    return { skipped: false, sent };
  });
}

module.exports = {
  OFFERS_TABLE,
  anyWideNetGateLive,
  formatSlotLabel,
  resolveVerifiedCallPhone,
  normalizePersistedRouting,
  hasAcceptedInAreaValidation,
  evaluateCallWideNetCandidate,
  prepareOfferPayload,
  pickDistinctTwoSlots,
  findTwoNearbyRouteSlots,
  resolveOfferBillingForCatalog,
  checkSharedSendGuards,
  loadVerifiedPublishedEstimate,
  reserveAndSendWideNetOffer,
  runCallWideNetSmsSweep,
};
