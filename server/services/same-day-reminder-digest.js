'use strict';

/**
 * Combined 72h and 24h same-day appointment reminder list (GATE_SAME_DAY_REMINDER_DIGEST).
 * Combines 2+ eligible SMS reminders for one customer_id on one ET day into one GSM-7 text.
 * Never merges across customer accounts; En Route and On Site are untouched.
 */

const db = require('../models/db');
const logger = require('./logger');
const { formatETDay, formatETDate, etDateString, addETDays, etParts } = require('../utils/datetime-et');
const { nextSendWindowOpenET } = require('./messaging/send-window');
const { withCustomerCommsLock } = require('../utils/customer-comms-lock');
const { getHeldConnection } = require('../utils/cron-lock');
const { classifyDeliveryCertainty } = require('./messaging/send-customer-message');
const { effectiveServiceAddress } = require('./stamped-address');

const MAX_DIGEST_BODY_CHARS = 900;
const GSM7_RE = /^[\n\r\x20-\x5F\x61-\x7E@£$¥èéùìòÇØøÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ¤¡ÄÖÑÜ§¿äöñüà^{}\\[~\]|€]*$/;
const TRANSIENT_HOLDS = new Set(['QUIET_HOURS_HOLD', 'MOVE_HOLD', 'PUSH_IN_FLIGHT', 'REMINDER_PREFERENCES_HOLD']);
const SERVICE_COLS = [
  'id', 'customer_id', 'status', 'visit_id', 'property_id', 'technician_id',
  'service_address_line1', 'service_address_line2', 'service_address_city',
  'service_address_state', 'service_address_zip', 'customer_confirmed',
  'source_action', 'customer_pick_by', 'last_auto_dispatch_at', 'window_start',
];

const isDigestGateLive = () => require('../config/feature-gates').sameDayReminderDigestLive?.() === true;
const normalizeGsmPunctuation = (text) => String(text || '').replace(/[\u2018\u2019]/g, "'").replace(/[\u201C\u201D]/g, '"').replace(/[\u2013\u2014]/g, '-').replace(/\u00A0/g, ' ');
const isPureGsm7 = (text) => typeof text === 'string' && text.length > 0 && GSM7_RE.test(text);
const sortDigestMembers = (members) => [...members].sort((a, b) => (a.apptTime.getTime() - b.apptTime.getTime() || String(a.r.scheduled_service_id).localeCompare(String(b.r.scheduled_service_id))));
const markAllHandled = (sorted, handledSet) => { for (const m of sorted) handledSet.add(m.r.id); };

function formatDigestAddress(svc, customer = {}) {
  const eff = effectiveServiceAddress(svc || {}, customer || {});
  const line1 = String(eff.line1 || '').trim();
  const line2 = String(eff.line2 || '').trim();
  return !line1 ? '' : (line2 ? `${line1}, ${line2}` : line1);
}

function multiPropertyAddressesDistinguishable(members) {
  const seenAddrByProp = new Map();
  const propByAddr = new Map();
  for (const m of members) {
    const addr = String(m.address || '').trim().toLowerCase();
    if (!addr) return false;
    const key = m.propertyKey || addr;
    const prevProp = propByAddr.get(addr);
    if (prevProp && prevProp !== key) return false;
    propByAddr.set(addr, key);
    seenAddrByProp.set(key, addr);
  }
  return seenAddrByProp.size >= 2;
}

function computePropertyKey(svc, customer, address) {
  if (svc?.property_id) return `prop:${svc.property_id}`;
  const zip = String(effectiveServiceAddress(svc || {}, customer || {}).zip || '').trim().slice(0, 5);
  return `addr:${String(address || '').toLowerCase()}|${zip}`;
}

function reminderFloorMs(r) {
  const c = r?.created_at ? new Date(r.created_at).getTime() : 0;
  const u = r?.updated_at ? new Date(r.updated_at).getTime() : 0;
  return Math.max(Number.isFinite(c) ? c : 0, Number.isFinite(u) ? u : 0);
}

function recipientPhonesKey(allowedContacts, lastTenDigits) {
  return [...new Set((allowedContacts || []).map((c) => lastTenDigits(c?.phone)).filter(Boolean))].sort().join(',');
}

function digestExtraSections({ tier, sorted, lawnPrepLine }) {
  const out = [];
  if (tier === '72h' && sorted.some((m) => m.dayOnly)) out.push("We'll text your arrival window the day before.");
  if (tier === '24h' && String(lawnPrepLine || '').trim()) out.push(String(lawnPrepLine).trim());
  out.push(tier === '72h' ? 'Need a change? Reply here or call.' : "We'll text you when your tech is on the way. Need a change? Reply here or call.");
  return out;
}

function buildDigestBody({ tier, firstName, members, multiProperty, lawnPrepLine = '' }) {
  if (!Array.isArray(members) || members.length < 2) return null;
  if (multiProperty && String(lawnPrepLine || '').trim()) return null;
  if (multiProperty && !multiPropertyAddressesDistinguishable(members)) return null;
  const sorted = sortDigestMembers(members);
  const name = String(firstName || 'there').trim() || 'there';
  const header = tier === '72h'
    ? `Hi ${name}, you have ${sorted.length} Waves services on ${formatETDay(sorted[0].apptTime)}, ${formatETDate(sorted[0].apptTime)}:`
    : `Hi ${name}, your ${sorted.length} Waves services are tomorrow:`;
  const bullets = sorted.map((m) => `- ${multiProperty ? `${m.address}: ` : ''}${m.serviceLabel}${m.dayOnly ? '' : `, ${m.windowPhrase}`}`).join('\n');
  const normalized = normalizeGsmPunctuation([`${header}\n${bullets}`, ...digestExtraSections({ tier, sorted, lawnPrepLine })].join('\n\n'));
  return normalized.length <= MAX_DIGEST_BODY_CHARS && isPureGsm7(normalized) ? normalized : null;
}

function buildDigestAuditMeta(tier, members) {
  const digestMembers = members.map((m) => ({
    scheduled_service_id: m.r.scheduled_service_id,
    rendered_slot_ms: m.dayOnly ? null : m.apptTime.getTime(),
    ...(m.dayOnly
      ? { window_unknown: true, promise_level: 'day', promised_date: etDateString(m.apptTime), guard_slot_ms: m.apptTime.getTime() }
      : {}),
  }));
  const first = digestMembers[0];
  const serviceIds = digestMembers.map((m) => m.scheduled_service_id);
  return {
    scheduled_service_id: first.scheduled_service_id,
    linked_scheduled_service_ids: serviceIds,
    ...(first.rendered_slot_ms != null ? { rendered_slot_ms: first.rendered_slot_ms } : {}),
    ...(first.promise_level === 'day'
      ? { window_unknown: true, promise_level: 'day', promised_date: first.promised_date, guard_slot_ms: first.guard_slot_ms }
      : {}),
    digest_service_ids: serviceIds,
    digest_members: digestMembers,
    templateKey: tier === '72h' ? 'reminder_72h_digest' : 'reminder_24h_digest',
  };
}

function isCandidateRowForTier(r, tier, now, tomorrowET, holdFreshCallBookedRow) {
  if (!r || !r.scheduled_service_id || !r.customer_id || r.suppressed_by_sibling) return false;
  if (tier === '72h' ? r.reminder_72h_sent : r.reminder_24h_sent) return false;
  if (r.move_hold_until && new Date(r.move_hold_until) >= now) return false;
  const apptTime = new Date(r.appointment_time);
  const hoursUntil = (apptTime.getTime() - now.getTime()) / 3600000;
  if (!Number.isFinite(hoursUntil)) return false;
  return tier === '72h' ? hoursUntil > 24.25 : (hoursUntil > 0 && etDateString(apptTime) === tomorrowET && !holdFreshCallBookedRow(r, now));
}

function groupCandidatesByCustomerDay(reminders, tier, now, tomorrowET, holdFreshCallBookedRow) {
  const groups = new Map();
  for (const r of reminders) {
    if (!isCandidateRowForTier(r, tier, now, tomorrowET, holdFreshCallBookedRow)) continue;
    const apptTime = new Date(r.appointment_time);
    const key = `${r.customer_id}|${etDateString(apptTime)}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ r, apptTime });
  }
  if (tier === '72h') {
    for (const [key, entries] of groups.entries()) {
      if (entries.every((e) => (e.apptTime.getTime() - now.getTime()) / 3600000 > 72.25)) groups.delete(key);
    }
  }
  return groups;
}

async function loadLiveServiceForDigest(scheduledServiceId, customerId, tier, helpers, conn = db) {
  const svc = await conn('scheduled_services')
    .where({ id: scheduledServiceId, customer_id: customerId })
    .first(...SERVICE_COLS, ...helpers.heldColumn());
  if (!svc || svc.visit_id != null || helpers.rowIsHeld(svc)) return null;
  if (helpers.REMINDER_BLOCKING_STATUSES.has(String(svc.status || '').toLowerCase())) return null;
  if (svc.customer_confirmed === false && svc.source_action === 'voice_agent' && await helpers.isStreetLevelHoldVisit(scheduledServiceId)) return null;
  return tier === '72h' && helpers.isBookedAfterNoPick(svc) ? null : svc;
}

async function isReminderTemplateActive(tier, conn = db) {
  const baseKey = tier === '72h' ? 'reminder_72h' : 'reminder_24h';
  try {
    if (process.env.GATE_APPOINTMENT_PAGE === 'true') {
      const v2Row = await conn('sms_templates').where({ template_key: `${baseKey}_v2` }).first('id', 'is_active');
      if (v2Row) return v2Row.is_active !== false;
    }
    const baseRow = await conn('sms_templates').where({ template_key: baseKey }).first('id', 'is_active');
    return !baseRow || baseRow.is_active !== false;
  } catch (err) {
    logger.warn(`[appt-remind] ${baseKey} digest template kill-switch lookup failed (${err.message}) - falling back per-row`);
    return false;
  }
}

async function resolveSmsEligibility(r, tier, helpers) {
  const prefs = await helpers.getReminderPrefs(r.customer_id, { scheduledServiceId: r.scheduled_service_id });
  if (prefs.unavailable || !prefs.smsEnabled) return null;
  const channel = tier === '72h'
    ? await helpers.resolve72hChannel(prefs.reminder72hChannel, r.scheduled_service_id, { prefsUnavailable: false, explicitChoice: prefs.reminder72hChannelExplicit, emailEnabled: prefs.emailEnabled })
    : (helpers.resolve24hChannelForPrefs ? helpers.resolve24hChannelForPrefs(prefs) : prefs.reminder24hChannel);
  const enabled = tier === '72h' ? prefs.serviceReminder72h : helpers.reminder24hWillSend(prefs);
  if (!enabled || channel !== 'sms') return null;
  if (await helpers.callbackNumberHoldActiveForVisit({ scheduledServiceId: r.scheduled_service_id })) return null;
  // Direct fail-closed hold check (throws on DB error instead of assuming no hold).
  const hold = await helpers.heldCardForScheduledService(r.scheduled_service_id);
  return hold ? null : prefs;
}

async function evaluateMemberEligibility({ entry, customer, tier, now, helpers }) {
  const { r, apptTime } = entry;
  const hoursFromBookingToAppt = (apptTime.getTime() - new Date(r.created_at).getTime()) / 3600000;
  if (tier === '72h' && hoursFromBookingToAppt < 72) return null;
  const svc = await loadLiveServiceForDigest(r.scheduled_service_id, customer.id, tier, helpers);
  const prefs = svc ? await resolveSmsEligibility(r, tier, helpers) : null;
  if (!prefs) return null;
  const { allowedContacts } = await helpers.resolveNoticeContacts(
    customer, prefs.raw, tier === '72h' ? 'reminder_72h' : 'appointment_reminder',
    tier === '72h' ? 'appointment_reminder_72h' : 'appointment_reminder_24h',
  );
  const recipientKey = recipientPhonesKey(allowedContacts, helpers.lastTenDigits);
  if (!recipientKey) return null;
  const address = formatDigestAddress(svc, customer);
  return {
    r, svc, prefs, apptTime, recipientKey, address,
    hoursUntil: (apptTime.getTime() - now.getTime()) / 3600000,
    propertyKey: computePropertyKey(svc, customer, address),
  };
}

function triggerVerdict(tier, sorted, now, apptDateET, reminderSendWindowHold) {
  if (tier === '72h') {
    return sorted[0].hoursUntil > 72.25 || reminderSendWindowHold('sms', { smsEnabled: true }) ? 'defer' : 'send';
  }
  const latest = sorted[sorted.length - 1];
  if (latest.hoursUntil > 24.25) {
    const latestDueAt = new Date(latest.apptTime.getTime() - 24.25 * 3600000);
    const fitsTonight = etDateString(latestDueAt) === etDateString(now) && etParts(latestDueAt).hour < 20;
    return fitsTonight ? 'defer' : 'per_row';
  }
  if (reminderSendWindowHold('sms', { smsEnabled: true })) return etDateString(nextSendWindowOpenET(now)) < apptDateET ? 'defer' : 'per_row';
  return 'send';
}

async function enrichBucketCopy(tier, sorted, helpers) {
  let lawnPrepLine = '';
  for (const m of sorted) {
    m.serviceLabel = await helpers.liveReminderServiceLabel(m.r);
    m.windowPhrase = helpers.formatArrivalWindow(m.apptTime);
    m.dayOnly = tier === '72h' ? await helpers.dayOnlyForSend({ id: m.r.scheduled_service_id, startAt: m.apptTime, reminder24hEnabled: helpers.reminder24hWillSend(m.prefs) }) : false;
    if (tier === '24h' && !lawnPrepLine) lawnPrepLine = (await helpers.lawnPrevisitLineForVisit({ scheduledServiceId: m.r.scheduled_service_id, customerId: m.r.customer_id, apptTime: m.apptTime })) || '';
  }
  return { multiProperty: new Set(sorted.map((m) => m.propertyKey)).size >= 2, lawnPrepLine };
}

async function verifyOwnedMembersUnderLock(trx, customer, sorted, tier, now, helpers) {
  const sentCol = tier === '72h' ? 'reminder_72h_sent' : 'reminder_24h_sent';
  const rows = await trx('appointment_reminders as ar')
    .join('scheduled_services as ss', 'ss.id', 'ar.scheduled_service_id')
    .whereIn('ar.id', sorted.map((m) => m.r.id))
    .where({
      'ar.customer_id': customer.id,
      'ss.customer_id': customer.id,
      'ar.cancelled': false,
      'ar.confirmation_sent': true,
      'ar.windows_preclosed': false,
      'ar.suppressed_by_sibling': false,
      [`ar.${sentCol}`]: false,
    })
    .where(function notMoveHeld() { this.whereNull('ar.move_hold_until').orWhere('ar.move_hold_until', '<', now); })
    .select(
      'ar.id', 'ar.appointment_time', 'ss.status', 'ss.visit_id', 'ss.property_id',
      'ss.service_address_line1', 'ss.service_address_line2', 'ss.service_address_city',
      'ss.service_address_state', 'ss.service_address_zip',
      ...helpers.heldColumn().map((c) => `ss.${c}`),
    );
  const byId = new Map(rows.map((row) => [String(row.id), row]));
  for (const m of sorted) {
    const fresh = byId.get(String(m.r.id));
    if (!fresh || fresh.visit_id != null || helpers.rowIsHeld(fresh)) return false;
    if (helpers.REMINDER_BLOCKING_STATUSES.has(String(fresh.status || '').toLowerCase())) return false;
    if (new Date(fresh.appointment_time).getTime() !== m.apptTime.getTime()) return false;
    const freshAddr = formatDigestAddress(fresh, customer);
    if (freshAddr !== m.address || computePropertyKey(fresh, customer, freshAddr) !== m.propertyKey) return false;
  }
  return true;
}

async function findAlreadyDeliveredDigestIds(trx, customerId, sorted, tier) {
  const purpose = tier === '72h' ? 'appointment_reminder_72h' : 'appointment_reminder_24h';
  const rows = await trx('messaging_audit_log')
    .where({ customer_id: customerId, purpose })
    .whereNotNull('sent_at')
    .whereRaw("provider_message_id ~ '^(SM|MM)'")
    .whereRaw("jsonb_exists(metadata, 'digest_members')")
    .orderBy('sent_at', 'desc')
    .limit(10)
    .select('sent_at', 'metadata');
  const delivered = new Set();
  for (const row of rows || []) {
    const sentAtMs = row?.sent_at ? new Date(row.sent_at).getTime() : 0;
    const list = row?.metadata?.digest_members;
    if (!Array.isArray(list)) continue;
    for (const m of sorted) {
      if (sentAtMs && sentAtMs < reminderFloorMs(m.r)) continue;
      if (list.some((e) => String(e?.scheduled_service_id) === String(m.r.scheduled_service_id) && Number(e?.rendered_slot_ms ?? e?.guard_slot_ms) === m.apptTime.getTime())) {
        delivered.add(m.r.id);
      }
    }
  }
  return delivered;
}

async function recheckOneMemberAtHandoff({ m, freshCustomer, tier, expectedKey, helpers }) {
  if (await helpers.appointmentSendHeld(m.r.scheduled_service_id, m.apptTime.getTime())) {
    return { ok: false, code: 'MOVE_HOLD', reason: 'Digest member slot changed or held before handoff' };
  }
  const prefs = await resolveSmsEligibility(m.r, tier, helpers);
  if (!prefs) return { ok: false, code: 'REMINDER_PREFERENCES_HOLD', reason: 'Digest member eligibility changed before handoff' };
  if (tier === '72h' && m.dayOnly && !helpers.reminder24hWillSend(prefs)) {
    return { ok: false, code: 'REMINDER_PREFERENCES_HOLD', reason: '24h reminder disabled for day-only digest member before handoff' };
  }
  const { allowedContacts } = await helpers.resolveNoticeContacts(
    freshCustomer, prefs.raw, tier === '72h' ? 'reminder_72h' : 'appointment_reminder',
    tier === '72h' ? 'appointment_reminder_72h' : 'appointment_reminder_24h',
  );
  if (recipientPhonesKey(allowedContacts, helpers.lastTenDigits) !== expectedKey) {
    return { ok: false, code: 'REMINDER_PREFERENCES_HOLD', reason: 'Digest recipients changed before handoff' };
  }
  return { ok: true };
}

async function recheckDigestAtHandoff({ trx, customer, sorted, tier, helpers }) {
  try {
    if (!(await isReminderTemplateActive(tier, trx))) {
      return { ok: false, code: 'TEMPLATE_DISABLED', reason: 'Reminder template disabled before handoff' };
    }
    const { customer: freshCustomer } = await helpers.getCustomerAndTech(customer.id, null);
    if (!freshCustomer || String(freshCustomer.line_type || '').toLowerCase() === 'landline') {
      return { ok: false, code: 'REMINDER_PREFERENCES_HOLD', reason: 'Customer unavailable or landline before handoff' };
    }
    if (!(await verifyOwnedMembersUnderLock(trx, freshCustomer, sorted, tier, new Date(), helpers))) {
      return { ok: false, code: 'MOVE_HOLD', reason: 'Digest member changed before provider handoff' };
    }
    const expectedKey = sorted[0].recipientKey;
    for (const m of sorted) {
      const check = await recheckOneMemberAtHandoff({ m, freshCustomer, tier, expectedKey, helpers });
      if (!check.ok) return check;
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, code: 'PRE_DISPATCH_CHECK_FAILED', reason: err.message };
  }
}

async function markBucketSentUnderLock(trx, customerId, sorted, tier) {
  const sentCol = tier === '72h' ? 'reminder_72h_sent' : 'reminder_24h_sent';
  const sentAtCol = tier === '72h' ? 'reminder_72h_sent_at' : 'reminder_24h_sent_at';
  const sentAt = new Date();
  for (const m of sorted) {
    await trx('appointment_reminders')
      .where({ id: m.r.id, customer_id: customerId, [sentCol]: false })
      .where('appointment_time', m.r.appointment_time)
      .update({ [sentCol]: true, [sentAtCol]: sentAt });
  }
}

function classifyDigestThrow(err, sendOutcome, handoffStarted) {
  if (sendOutcome.providerAccepted === true) return 'sent';
  if (sendOutcome.dispatchUncertain === true) return 'unknown';
  if (err?.providerOutcome) return classifyDeliveryCertainty(err.providerOutcome);
  return handoffStarted ? 'unknown' : 'not_sent';
}

async function recordDigestSent({ tier, customer, sorted, sendOutcome, apptDateET, results, handledSet, helpers }) {
  markAllHandled(sorted, handledSet);
  if (tier === '72h') results.sent72h++; else results.sent24h++;
  const baseServed = Array.isArray(sendOutcome.servedPhones) ? sendOutcome.servedPhones : [];
  for (const m of sorted) {
    await helpers.dispatchVisitOnlyLeg({ kind: tier, customerId: customer.id, scheduledServiceId: m.r.scheduled_service_id, dayOnly: m.dayOnly, servedPhones: [...baseServed] });
  }
  const unreached = Array.isArray(sendOutcome.failedRecipients) ? sendOutcome.failedRecipients.length : 0;
  const servedKey = recipientPhonesKey(baseServed.map((phone) => ({ phone })), helpers.lastTenDigits);
  const missingRecipients = Boolean(sorted[0]?.recipientKey && servedKey && servedKey !== sorted[0].recipientKey);
  if (unreached > 0 || sendOutcome.windowHeldAny === true || missingRecipients) {
    await helpers.handOffToOffice(
      `Combined ${tier} reminder partially delivered`,
      `A combined ${tier} reminder text for customer ${customer.id} on ${apptDateET} reached one contact but not all contacts (${unreached} failed, windowHeld=${sendOutcome.windowHeldAny === true}, incomplete=${missingRecipients}) - check Messages before resending.`,
    );
  }
}

async function finalizeDigestOutcome({ outcome, reconciledIds, tier, customer, sorted, sendOutcome, caughtErr, apptDateET, results, handledSet, helpers }) {
  if (outcome === 'fenced') { markAllHandled(sorted, handledSet); return; }
  if (outcome === 'reconciled') { for (const id of reconciledIds || []) handledSet.add(id); return; }
  if (outcome === 'sent') { await recordDigestSent({ tier, customer, sorted, sendOutcome, apptDateET, results, handledSet, helpers }); return; }
  if (outcome === 'uncertain') {
    results.errors++;
    markAllHandled(sorted, handledSet);
    logger.error(`[appt-remind] ${tier} digest delivery uncertain for customer ${customer.id}: ${caughtErr?.message || sendOutcome.blockedCode || 'uncertain'}`);
    await helpers.handOffToOffice(`Combined ${tier} reminder send uncertain`, `A combined ${tier} reminder text for customer ${customer.id} on ${apptDateET} had an uncertain delivery or bookkeeping failure - check Messages before resending.`);
    return;
  }
  if (outcome === 'unsent_throw') { results.errors++; markAllHandled(sorted, handledSet); return; }
  if (TRANSIENT_HOLDS.has(sendOutcome.blockedCode)) markAllHandled(sorted, handledSet);
}

async function runLockedDigestAttempt({ trx, tier, customer, sorted, copy, sampleBody, sendOutcome, state, helpers }) {
  if (!(await verifyOwnedMembersUnderLock(trx, customer, sorted, tier, new Date(), helpers))) { state.outcome = 'fenced'; return; }
  const alreadyDelivered = await findAlreadyDeliveredDigestIds(trx, customer.id, sorted, tier);
  if (alreadyDelivered.size > 0) {
    await markBucketSentUnderLock(trx, customer.id, sorted.filter((m) => alreadyDelivered.has(m.r.id)), tier);
    state.reconciledIds = alreadyDelivered;
    state.outcome = 'reconciled';
    return;
  }
  try {
    const sent = await helpers.safeSendAppointment(
      customer, sorted[0].prefs.raw,
      async (contact) => {
        state.handoffStarted = true;
        return buildDigestBody({ tier, firstName: helpers.firstNameFrom(contact?.name) || customer.first_name || 'there', members: sorted, ...copy }) || sampleBody;
      },
      tier === '72h' ? 'reminder_72h' : 'appointment_reminder',
      tier === '72h' ? 'appointment_reminder_72h' : 'appointment_reminder_24h',
      buildDigestAuditMeta(tier, sorted),
      { sendOutcome, expectedChannel: 'sms', noDeferredQueue: true, preDispatchCheck: () => recheckDigestAtHandoff({ trx, customer, sorted, tier, helpers }) },
    );
    if (sent || sendOutcome.providerAccepted) {
      state.providerReached = true;
      await markBucketSentUnderLock(trx, customer.id, sorted, tier);
      state.outcome = 'sent';
      return;
    }
    if (sendOutcome.dispatchUncertain) {
      state.providerReached = true;
      await markBucketSentUnderLock(trx, customer.id, sorted, tier);
      state.outcome = 'uncertain';
      return;
    }
    state.outcome = 'unsent';
  } catch (err) {
    state.caughtErr = err;
    const certainty = classifyDigestThrow(err, sendOutcome, state.handoffStarted);
    if (certainty === 'not_sent') { state.outcome = 'unsent_throw'; return; }
    state.providerReached = true;
    await markBucketSentUnderLock(trx, customer.id, sorted, tier);
    state.outcome = certainty === 'sent' ? 'sent' : 'uncertain';
  }
}

async function sendBucketDigest({ tier, customer, sorted, now, results, handledSet, helpers }) {
  if (!(await isReminderTemplateActive(tier, db))) return;
  const apptDateET = etDateString(sorted[0].apptTime);
  const verdict = triggerVerdict(tier, sorted, now, apptDateET, helpers.reminderSendWindowHold);
  if (verdict !== 'send') { if (verdict === 'defer') markAllHandled(sorted, handledSet); return; }

  const copy = await enrichBucketCopy(tier, sorted, helpers);
  const sampleBody = buildDigestBody({ tier, firstName: customer.first_name || 'there', members: sorted, ...copy });
  if (!sampleBody) return;

  const sendOutcome = {};
  const state = { outcome: null, reconciledIds: null, caughtErr: null, providerReached: false, handoffStarted: false };
  try {
    await withCustomerCommsLock(db, customer.id, (trx) => runLockedDigestAttempt({
      trx, tier, customer, sorted, copy, sampleBody, sendOutcome, state, helpers,
    }), { connection: getHeldConnection() });
  } catch (lockErr) {
    if (!state.providerReached) throw lockErr;
    state.caughtErr = lockErr;
    state.outcome = 'uncertain';
  }
  await finalizeDigestOutcome({
    outcome: state.outcome, reconciledIds: state.reconciledIds, tier, customer, sorted, sendOutcome, caughtErr: state.caughtErr, apptDateET, results, handledSet, helpers,
  });
}

async function processCustomerDayGroup({ entries, tier, now, results, handledSet, helpers }) {
  const { customer } = await helpers.getCustomerAndTech(entries[0].r.customer_id, null);
  if (!customer || String(customer.line_type || '').toLowerCase() === 'landline') return;
  const byRecipient = new Map();
  for (const entry of entries) {
    const evaluated = await evaluateMemberEligibility({ entry, customer, tier, now, helpers });
    if (!evaluated) continue;
    if (!byRecipient.has(evaluated.recipientKey)) byRecipient.set(evaluated.recipientKey, []);
    byRecipient.get(evaluated.recipientKey).push(evaluated);
  }
  for (const members of byRecipient.values()) {
    if (members.length >= 2) await sendBucketDigest({ tier, customer, sorted: sortDigestMembers(members), now, results, handledSet, helpers });
  }
}

function recordDigestAuditRow(latestByKey, row) {
  const sentAtMs = row?.sent_at ? new Date(row.sent_at).getTime() : Number.MAX_SAFE_INTEGER;
  for (const m of row?.metadata?.digest_members || []) {
    const slot = Number(m?.rendered_slot_ms ?? m?.guard_slot_ms);
    if (!m?.scheduled_service_id || !Number.isFinite(slot)) continue;
    const key = `${row.customer_id}|${m.scheduled_service_id}|${slot}`;
    if ((latestByKey.get(key) || 0) < sentAtMs) latestByKey.set(key, sentAtMs);
  }
}

function deliveredDigestLatestSentMap(rows) {
  const latestByKey = new Map();
  for (const row of rows || []) recordDigestAuditRow(latestByKey, row);
  return latestByKey;
}

async function reconcilePriorDeliveredDigests({ groups, tier, now, handledSet }) {
  const customerIds = [...new Set([...groups.values()].flat().map((e) => e.r.customer_id))];
  if (!customerIds.length) return;
  const purpose = tier === '72h' ? 'appointment_reminder_72h' : 'appointment_reminder_24h';
  const rows = await db('messaging_audit_log')
    .whereIn('customer_id', customerIds)
    .where({ purpose })
    .whereNotNull('sent_at')
    .where('sent_at', '>=', new Date(now.getTime() - 5 * 86400000))
    .whereRaw("provider_message_id ~ '^(SM|MM)'")
    .whereRaw("jsonb_exists(metadata, 'digest_members')")
    .select('customer_id', 'sent_at', 'metadata');
  const latestSent = deliveredDigestLatestSentMap(rows);
  if (!latestSent.size) return;
  for (const [key, entries] of groups.entries()) {
    const matched = entries.filter((e) => {
      const sentAtMs = latestSent.get(`${e.r.customer_id}|${e.r.scheduled_service_id}|${e.apptTime.getTime()}`);
      return sentAtMs != null && sentAtMs >= reminderFloorMs(e.r);
    });
    if (!matched.length) continue;
    await markBucketSentUnderLock(db, matched[0].r.customer_id, matched, tier);
    markAllHandled(matched, handledSet);
    groups.set(key, entries.filter((e) => !handledSet.has(e.r.id)));
  }
}

async function runSameDayReminderDigests({ reminders, now, results, helpers }) {
  const handled72 = new Set();
  const handled24 = new Set();
  if (!isDigestGateLive() || !Array.isArray(reminders) || reminders.length === 0) return { handled72, handled24 };
  const tomorrowET = etDateString(addETDays(now, 1));
  for (const [tier, handledSet] of [['72h', handled72], ['24h', handled24]]) {
    const groups = groupCandidatesByCustomerDay(reminders, tier, now, tomorrowET, helpers.holdFreshCallBookedRow);
    await reconcilePriorDeliveredDigests({ groups, tier, now, handledSet }).catch((err) => {
      logger.warn(`[appt-remind] ${tier} digest pre-reconcile skipped: ${err.message}`);
    });
    for (const entries of groups.values()) {
      if (entries.length < 2) continue;
      try { await processCustomerDayGroup({ entries, tier, now, results, handledSet, helpers }); } catch (err) {
        results.errors++;
        logger.error(`[appt-remind] ${tier} digest group failed for customer ${entries[0].r.customer_id}: ${err.message}`);
      }
    }
  }
  return { handled72, handled24 };
}

async function applySameDayDigestPass({ reminders, now, results, helpers }) {
  const { handled72, handled24 } = await runSameDayReminderDigests({ reminders, now, results, helpers });
  if (!handled72.size && !handled24.size) return reminders;
  return reminders.map((r) => (!handled72.has(r.id) && !handled24.has(r.id)
    ? r
    : { ...r, ...(handled72.has(r.id) ? { reminder_72h_sent: true } : {}), ...(handled24.has(r.id) ? { reminder_24h_sent: true } : {}) }));
}

function bouncedMemberMatchesAppt(member, apptTime, bouncedOccurrenceDate) {
  const renderedSlot = Number(member?.rendered_slot_ms);
  if (member?.rendered_slot_ms != null && Number.isFinite(renderedSlot)) return apptTime.getTime() === renderedSlot;
  const textedDate = bouncedOccurrenceDate(member);
  return !textedDate || etDateString(apptTime) === textedDate;
}

async function recoverOneBouncedDigestMember({ member, baseMeta, audit, kind, customerId, helpers }) {
  const sid = member?.scheduled_service_id;
  if (!sid) return;
  try {
    const row = await db('appointment_reminders').where({ scheduled_service_id: sid, customer_id: customerId }).first();
    if (!row || row.cancelled) return;
    const svc = await db('scheduled_services').where({ id: sid, customer_id: customerId }).first('id', 'status', ...helpers.heldColumn());
    if (!svc || helpers.rowIsHeld(svc) || helpers.REMINDER_BLOCKING_STATUSES.has(String(svc.status || '').toLowerCase())) return;
    const apptTime = new Date(row.appointment_time);
    if (!bouncedMemberMatchesAppt(member, apptTime, helpers.bouncedOccurrenceDate)) return;
    await helpers.recoverBouncedNotice({
      audit: { ...audit, metadata: { ...baseMeta, ...member, scheduled_service_id: sid } },
      kind, customerId, scheduledServiceId: sid, apptTime,
      serviceLabel: helpers.smsServiceLabelStored(row.service_type), cardHoldNote: null, emailIdempotencyKey: null,
    });
  } catch (err) {
    logger.error(`[appt-remind] bounced ${kind} digest recovery lookup failed for customer ${customerId} visit ${sid}: ${err.message}`);
    await helpers.handOffToOffice?.(`Bounced ${kind} reminder recovery failed`, `Could not verify visit ${sid} for customer ${customerId} after a bounced combined ${kind} reminder SMS - check Messages.`);
  }
}

async function recoverBouncedDigestSms({ audit, kind, customerId, helpers }) {
  const members = audit?.metadata?.digest_members;
  if ((kind !== '72h' && kind !== '24h') || !Array.isArray(members) || members.length < 2) return false;
  const baseMeta = { ...(audit.metadata || {}) };
  delete baseMeta.promise_level; delete baseMeta.promised_date; delete baseMeta.guard_slot_ms; delete baseMeta.rendered_slot_ms;
  for (const member of members) await recoverOneBouncedDigestMember({ member, baseMeta, audit, kind, customerId, helpers });
  return true;
}

async function hasDeliveredDigestReminder(conn, { customerId = null, serviceIds = [] } = {}) {
  const ids = (serviceIds || []).filter(Boolean).map(String);
  if (!ids.length) return false;
  const q = conn('messaging_audit_log')
    // appointment_confirmation: one text that moved several linked jobs told each of them.
    .whereIn('purpose', ['appointment_reminder_72h', 'appointment_reminder_24h', 'appointment_confirmation'])
    .whereNotNull('sent_at')
    .whereRaw("provider_message_id ~ '^(SM|MM)'")
    .whereRaw("jsonb_exists_any(metadata->'digest_service_ids', ?::text[])", [ids]);
  if (customerId) q.where({ customer_id: customerId });
  else if (ids.length === 1) q.whereRaw('customer_id = (SELECT customer_id FROM scheduled_services WHERE id = ?::uuid)', [ids[0]]);
  return Boolean(await q.first('id'));
}

module.exports = {
  MAX_DIGEST_BODY_CHARS, isDigestGateLive, normalizeGsmPunctuation, isPureGsm7,
  formatDigestAddress, buildDigestBody, buildDigestAuditMeta, runSameDayReminderDigests,
  applySameDayDigestPass, recoverBouncedDigestSms, hasDeliveredDigestReminder,
  // Shared with the one-reminder-per-day plan (reminder-day.js).
  groupCandidatesByCustomerDay, loadLiveServiceForDigest, reminderFloorMs,
};
