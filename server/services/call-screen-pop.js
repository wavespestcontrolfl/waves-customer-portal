'use strict';

/**
 * Global Admin Inbound Call Screen-Pop (GATE_CALL_SCREEN_POP, dark by default,
 * owner 2026-12-02 "ok go, put a gate on this, dark to start").
 *
 * $0/mo extra API spend, 0 customer comms, admin-only (Virginia + Adam; never
 * technicians while driving).
 *   Priority 1: Open booked visits for this customer + best 5 free staff slots.
 *   Priority 2: Open questions/promises (unanswered texts, open call_commitments,
 *               lead notes) + previous context (last calls/texts, open quotes,
 *               collectible balance due, last completed visit, redacted notes).
 * Stays visible for 15 min after hang-up so Adam can finish booking between stops.
 */

const defaultDb = require('../models/db');
const logger = require('./logger');
const { callScreenPopLive } = require('../config/feature-gates');
const { findOnlyVoiceKnownCallerCustomer } = require('../utils/known-caller-phone');
const { scrubPans } = require('../utils/pan-scrub');
const { redactAccessCodes } = require('./context-aggregator');
const { etDateString, addETDays } = require('../utils/datetime-et');
const { dateOnlyString } = require('../utils/date-only');
const { excludeHeld } = require('./visit-hold');
const { excludeUnresolvedSendReservations } = require('./messaging/review-ask-reservation');
const { TERMINAL_CALL_STATUSES, callStartedAt, callEndedAt } = require('../utils/call-timeline');
const { QUARANTINE_WHERE_SQL } = require('./live-call-transcription');
const { whereNotSandboxCall } = require('./voice-agent/relay-protocol');
const { isCollectibleOwnInvoice, invoiceAmountDue } = require('./invoice-helpers');
const { OPEN_LEAD_STATUSES } = require('./lead-statuses');
const { partnerLabel, partnerOnCall } = require('./call-referral-partner');
const { listHomePeople } = require('./home-people');
const { staleAiRowSql, listOpenCommitments, quietCallSql, pagerRows } = require('./call-commitments');
const { addressKey } = require('./property-lookup/lookup-cache');
const { homeServiceMinutes } = require('./scheduling/home-minutes');
const { excludeRecruitingSmsLog, isRecruitingPhone } = require('../utils/recruiting-thread-scope');
const TWILIO_NUMBERS = require('../config/twilio-numbers');
const { sourceEvidence } = require('./call-log-analytics');
const { outboundIsAnswer, DRAFT_REPLY_TYPES, NON_ACTIONABLE_INBOUND_TYPES, inboundNeedsResponse } = require('./sms-response-policy');

const ADMIN_ROOM = 'admins:only';
const SCREEN_POP_EVENT = 'dispatch:call_screen_pop';
// Its own event: a tab still on an older client opens a card for anything on SCREEN_POP_EVENT.
const SCREEN_POP_END_EVENT = 'dispatch:call_screen_pop_ended';
// A labeled wrong number or spam call: its card goes at once.
const SCREEN_POP_CLEAR_EVENT = 'dispatch:call_screen_pop_cleared';
const CLEARED_REASONS = Object.freeze(['spam', 'solicitor', 'wrong_number']);
const ACTIVE_WINDOW_MS = 2 * 60 * 60 * 1000;
const POST_HANGUP_GRACE_MS = 15 * 60 * 1000;
const SLOT_LOOKAHEAD_DAYS = 14;
const MAX_SCREEN_POP_SLOTS = 5;
const DEFAULT_JOB_MINUTES = 60;
const LIVE_VISIT_STATUSES = Object.freeze(['pending', 'confirmed', 'en_route', 'on_site']);
const OPEN_ESTIMATE_STATUSES = Object.freeze(['draft', 'sent', 'viewed', 'pending']);
const TERMINAL_SET = new Set(TERMINAL_CALL_STATUSES);

const parseMeta = (raw) => (raw && typeof raw === 'object' ? raw : (() => { try { return JSON.parse(String(raw || '')) || {}; } catch { return {}; } })());
const cleanText = (v, max = 160) => (v == null ? null : redactAccessCodes(scrubPans(String(v))).replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max).trim() || null);
const phoneLast10 = (raw) => { const d = String(raw || '').replace(/\D/g, ''); return d.length === 11 && d.startsWith('1') ? d.slice(1) : (d.length >= 10 ? d.slice(-10) : null); };
const safeRead = (label, fn, fallback) => Promise.resolve().then(fn).catch((err) => { logger.warn(`[call-screen-pop] ${label} unreadable: ${Object(err).code || Object(err).name || 'error'}`); return fallback; });
const formatAddress = (row) => (row ? cleanText([row.address_line1 || row.address, row.address_line2, row.city, row.zip].map((s) => String(s || '').trim()).filter(Boolean).join(', '), 140) : null);

// The calls a card may show. The /:callId read uses it too, so a card still open on a cleared call closes.
const onScreenCalls = (conn) => whereNotSandboxCall(conn('call_log')).where({ direction: 'inbound' })
  .whereRaw(`NOT ${QUARANTINE_WHERE_SQL}`)
  .whereRaw(`COALESCE(invalid_reason, '') NOT IN (${CLEARED_REASONS.map(() => '?').join(', ')})`, [...CLEARED_REASONS]);

function callStateOf(call, nowMs) {
  const meta = parseMeta(call.metadata);
  const status = String(call.status || '').toLowerCase();
  if ((status && TERMINAL_SET.has(status)) || hangupAt(call)) return 'ended';
  if (meta.forward_acceptance?.accepted_at || meta.conference_path?.accepted_leg_sid || meta.live_transcription?.live_at || status === 'in-progress') return 'live';
  const createdMs = Date.parse(call.created_at || '');
  if (Number.isFinite(createdMs) && nowMs - createdMs > POST_HANGUP_GRACE_MS && status !== 'ringing') return 'ended';
  return 'ringing';
}

// Only the hang-up time /call-status stamped. A terminal status alone can be a missed dial whose caller is still
// leaving a voicemail, and the card closes itself on this time.
const hangupAt = (call) => { const meta = parseMeta(call.metadata); return meta.ended_at || meta.hangup_seen_at || null; };

function isWithinScreenPopWindow(call, nowMs) {
  if (callStateOf(call, nowMs) !== 'ended') return true;
  const endedAt = Date.parse(hangupAt(call) || '') || callEndedAt(call)?.getTime();
  return Number.isFinite(endedAt) && nowMs - endedAt <= POST_HANGUP_GRACE_MS;
}

// Some leads carry the whole address in the street field: the city and ZIP come off it, a unit stays.
function leadPlace(lead) {
  const parts = String(lead.address || '').split(',').map((part) => part.trim()).filter(Boolean);
  const city = String(lead.city || '').trim();
  const tail = parts.findIndex((part, i) => i > 0 && (part.toLowerCase() === city.toLowerCase() || /^(FL|Florida)\b|^\d{5}(-\d{4})?$/i.test(part)));
  return { line1: (tail > 0 ? parts.slice(0, tail) : parts).join(', '), city, state: 'FL', zip: String(lead.zip || '').trim() };
}

async function resolveCallerIdentity(call, conn) {
  let customerId = call.customer_id || null;
  const partner = customerId ? null : partnerLabel(await partnerOnCall(call, conn));
  if (partner) return { caller_type: 'partner', partner: cleanText(partner, 80), customer: null, properties: [], lead: null };
  if (!customerId && call.from_phone) {
    const known = await safeRead('known_caller', () => findOnlyVoiceKnownCallerCustomer(conn, call.from_phone, ['id']), null);
    customerId = known?.id || null;
  }
  if (customerId) {
    const customer = await safeRead('customer', () => conn('customers')
      .where({ id: customerId }).whereNull('deleted_at')
      .first('id', 'first_name', 'last_name', 'phone', 'email', 'pipeline_stage', 'waveguard_tier',
        'address_line1', 'city', 'state', 'zip', 'latitude', 'longitude', 'property_sqft', 'lot_sqft'), null);
    if (customer) {
      const properties = await safeRead('properties', () => conn('customer_properties')
        .where({ customer_id: customer.id, active: true })
        .orderBy('is_primary', 'desc')
        .limit(10)
        .select('id', 'label', 'address_line1', 'address_line2', 'city', 'zip', 'latitude', 'longitude', 'address_key'), []);
      const name = [customer.first_name, customer.last_name].filter(Boolean).join(' ').trim() || 'Customer';
      return {
        caller_type: properties.length > 1 ? 'multi_property' : 'existing',
        customer: { ...customer, display_name: cleanText(name, 80), address: formatAddress(customer) },
        properties,
        lead: null,
      };
    }
  }
  const last10 = phoneLast10(call.from_phone);
  if (last10) {
    const lead = await safeRead('lead', () => conn('leads')
      .leftJoin('lead_sources', 'leads.lead_source_id', 'lead_sources.id')
      .whereNull('leads.deleted_at')
      .whereNull('leads.converted_at')
      .whereIn('leads.status', OPEN_LEAD_STATUSES)
      .whereRaw("right(regexp_replace(COALESCE(leads.phone, ''), '[^0-9]', '', 'g'), 10) = ?", [last10])
      .orderBy('leads.created_at', 'desc')
      .first('leads.id', 'leads.first_name', 'leads.last_name', 'leads.phone', 'leads.email',
        'leads.address', 'leads.city', 'leads.zip', 'leads.service_interest', 'leads.status',
        'leads.transcript_summary', 'leads.created_at', 'leads.estimate_id', 'lead_sources.name as source_name'), null);
    if (lead) {
      const name = [lead.first_name, lead.last_name].filter(Boolean).join(' ').trim() || 'Open Lead';
      return {
        caller_type: 'lead',
        customer: null,
        properties: [],
        lead: { ...lead, display_name: cleanText(name, 80), address: formatAddress({ ...lead, address: leadPlace(lead).line1 }) },
      };
    }
  }
  return { caller_type: 'new', customer: null, properties: [], lead: null };
}

const UUID_STR_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function outboundAnswerResult(row, draftById) {
  const isDraft = DRAFT_REPLY_TYPES.includes(row.message_type);
  const draftId = isDraft ? parseMeta(row.metadata).draft_id : null;
  const draft = draftId ? draftById.get(String(draftId)) : null;
  const ok = outboundIsAnswer({
    direction: 'outbound', messageType: row.message_type, status: row.status,
    isClickFollowup: draft?.intent === 'click_followup', replyToMessageId: draft?.sms_log_id || null,
  });
  return { ok, linkedInboundId: ok && isDraft && draft?.sms_log_id ? String(draft.sms_log_id) : null };
}

function deriveUnansweredTexts(smsRows, draftById = new Map()) {
  if (!Array.isArray(smsRows) || !smsRows.length) return [];
  const unanswered = [];
  const answeredIds = new Set();
  for (const row of smsRows) {
    const dir = String(row.direction || '').toLowerCase();
    if (dir === 'outbound') {
      const ans = outboundAnswerResult(row, draftById);
      if (!ans.ok) continue;
      if (ans.linkedInboundId) { answeredIds.add(ans.linkedInboundId); continue; }
      break;
    }
    const skip = dir !== 'inbound' || NON_ACTIONABLE_INBOUND_TYPES.includes(row.message_type)
      || (row.id && answeredIds.has(String(row.id)))
      || !inboundNeedsResponse({ direction: 'inbound', body: row.message_body, metadata: row.metadata });
    if (skip) continue;
    const text = cleanText(row.message_body, 180);
    if (text) unanswered.push({ kind: 'unanswered_text', label: 'Unanswered text', text, at: row.created_at || null });
    if (unanswered.length >= 2) break;
  }
  return unanswered;
}

async function loadSmsDraftMap(smsRows, conn) {
  const ids = [...new Set((smsRows || [])
    .filter((r) => String(r.direction || '').toLowerCase() === 'outbound' && DRAFT_REPLY_TYPES.includes(r.message_type))
    .map((r) => parseMeta(r.metadata).draft_id)
    .filter((id) => typeof id === 'string' && UUID_STR_RE.test(id)))];
  if (!ids.length) return new Map();
  const rows = await safeRead('sms_drafts', () => conn('message_drafts').whereIn('id', ids).select('id', 'intent', 'sms_log_id'), []);
  return new Map((rows || []).map((d) => [String(d.id), d]));
}

function formatPropertyNotes(prefs) {
  if (!prefs) return [];
  const out = [];
  if (prefs.pets_secured_plan) out.push(`Pets: ${cleanText(prefs.pets_secured_plan, 100)}`);
  if (prefs.chemical_sensitivities) {
    const detail = cleanText(prefs.chemical_sensitivity_details, 90);
    out.push(detail ? `Sensitivity: ${detail}` : 'Chemical sensitivity on file');
  }
  if (prefs.special_instructions) out.push(`Notes: ${cleanText(prefs.special_instructions, 100)}`);
  return out.filter(Boolean);
}

function formatEstimateSummary(est) {
  const parts = [];
  if (Number(est.onetime_total) > 0) parts.push(`$${Math.round(Number(est.onetime_total))} one-time`);
  if (Number(est.annual_total) > 0) parts.push(`$${Math.round(Number(est.annual_total))}/yr`);
  else if (Number(est.monthly_total) > 0) parts.push(`$${Math.round(Number(est.monthly_total))}/mo`);
  return { id: est.id, status: String(est.status || 'open').toLowerCase(), service: cleanText(est.service_interest, 70) || 'Estimate', price_summary: parts.length ? parts.join(' + ') : null };
}

function pickFiveBestSlots(rawSlots) {
  const valid = (Array.isArray(rawSlots) ? rawSlots : []).filter((s) => s && s.date && s.start_time);
  if (!valid.length) return [];
  // Capture true chronological earliest slot BEFORE lowest-detour grouping per date+tech.
  const soonest = [...valid].sort(
    (a, b) => a.date.localeCompare(b.date) || a.start_time.localeCompare(b.start_time) || (a.detour_minutes ?? Infinity) - (b.detour_minutes ?? Infinity),
  )[0];
  const bestByKey = new Map();
  for (const s of valid) {
    const key = `${s.date}:${s.technician?.id || 'any'}`;
    const prev = bestByKey.get(key);
    const curDetour = Number.isFinite(s.detour_minutes) ? s.detour_minutes : Infinity;
    const prevDetour = prev && Number.isFinite(prev.detour_minutes) ? prev.detour_minutes : Infinity;
    if (!prev || curDetour < prevDetour) bestByKey.set(key, s);
  }
  const byDrive = [...bestByKey.values()].sort(
    (a, b) => (a.detour_minutes ?? Infinity) - (b.detour_minutes ?? Infinity) || a.date.localeCompare(b.date),
  );
  const sameSlot = (a, b) => a.date === b.date && a.start_time === b.start_time && (a.technician?.id || null) === (b.technician?.id || null);
  let picked = byDrive.slice(0, MAX_SCREEN_POP_SLOTS);
  if (soonest && !picked.some((p) => sameSlot(p, soonest))) {
    picked = [...picked.slice(0, MAX_SCREEN_POP_SLOTS - 1), { ...soonest, soonest_pinned: true }];
  }
  return picked.map((s, idx) => ({
    date: s.date,
    window_start: String(s.start_time).slice(0, 5),
    window_end: s.end_time ? String(s.end_time).slice(0, 5) : null,
    detour_minutes: Number.isFinite(s.detour_minutes) ? Math.max(0, Math.round(s.detour_minutes)) : null,
    drive_source: 'estimate',
    technician_id: s.technician?.id || null,
    technician_name: s.technician?.name || null,
    is_best: idx === 0,
    soonest_pinned: Boolean(s.soonest_pinned),
  }));
}

// How long the picked service runs at this home, and never under the one-hour arrival window.
async function serviceMinutes(serviceId, conn = defaultDb, home = {}) {
  const service = serviceId && await conn('services').where({ id: serviceId })
    .first('name', 'service_key', 'default_duration_minutes', 'min_duration_minutes', 'max_duration_minutes', 'scheduling_duration_policy');
  return Math.max(DEFAULT_JOB_MINUTES, ...await homeServiceMinutes(conn, [service], home));
}

// Where a home is on the map, or null.
function pointOf(target) {
  const lat = Number(target?.latitude ?? target?.lat);
  const lng = Number(target?.longitude ?? target?.lng);
  return Number.isFinite(lat) && Number.isFinite(lng) && !(lat === 0 && lng === 0) ? { lat, lng } : null;
}

async function findFreeBestSlots(target, { now, findSlotsFn, guardSlotsFn, durationMinutes }) {
  const point = pointOf(target);
  if (!point) return [];
  const findSlots = findSlotsFn || require('./scheduling/find-time').findAvailableSlots;
  const dateFrom = etDateString(now);
  const dateTo = etDateString(addETDays(now, SLOT_LOOKAHEAD_DAYS));
  const res = await safeRead('best_slots', () => findSlots({
    ...point, durationMinutes, dateFrom, dateTo, topN: 60,
    providerTravel: false, waterCrossingCalibration: true, techStartPoints: true,
    includeWeekends: true, includeBlackoutDates: false, slotStepMinutes: 60,
  }), null);
  let slots = Array.isArray(res?.slots) ? res.slots : [];
  if (slots.length) {
    const guardFn = guardSlotsFn || require('./scheduling/find-time-hints').guardHintStarts;
    const guarded = await safeRead('slot_guard', () => guardFn(slots, {
      today: dateFrom, sameDayFloorMin: null, step: 60, spanMin: durationMinutes, excluded: [], topN: 60, every: true, perTech: true,
    }), null);
    slots = Array.isArray(guarded?.every) ? guarded.every : (Array.isArray(guarded?.ranked) ? guarded.ranked : []);
  }
  return pickFiveBestSlots(slots);
}

/**
 * The best times at an open lead's address. The point comes from the property look-up already saved for that address,
 * so nothing is bought; with none saved, `address` is null and staff pick it on the card.
 */
async function findLeadTimes(leadId, { conn = defaultDb, now = new Date(), findSlotsFn, guardSlotsFn, durationMinutes = DEFAULT_JOB_MINUTES } = {}) {
  const none = { address: null, best_slots: [] };
  const lead = await conn('leads').where({ id: leadId }).whereNull('deleted_at').first('address', 'city', 'zip');
  const place = lead && leadPlace(lead);
  if (!place?.line1) return none;
  const spellings = [`${place.line1}, ${place.city}, FL ${place.zip}`, lead.address];
  const pin = await conn('property_lookups').whereIn('address_hash', spellings.map((text) => addressKey(text).hash))
    .whereNotNull('lat').whereNotNull('lng').orderBy('updated_at', 'desc').first('lat', 'lng');
  if (!pin) return none;
  const address = { ...place, lat: Number(pin.lat), lng: Number(pin.lng) };
  return { address, best_slots: await findFreeBestSlots(address, { now, findSlotsFn, guardSlotsFn, durationMinutes }) };
}

const promiseQuestions = (rows) => rows.map((c) => ({
  kind: 'open_commitment',
  label: c.party === 'customer' ? 'Waiting on customer' : 'Open promise we made',
  text: cleanText(c.description, 180),
  due_at: c.due_at || null,
})).filter((c) => c.text);
const callSummaries = (rows) => rows.map((c) => ({ id: c.id, summary: cleanText(c.call_summary, 200), at: c.created_at || null })).filter((c) => c.summary);
const textPreviews = (rows) => rows.slice(0, 2).map((m) => ({ direction: m.direction, text: cleanText(m.message_body, 160), at: m.created_at || null })).filter((m) => m.text);
const ESTIMATE_COLUMNS = ['id', 'status', 'service_interest', 'onetime_total', 'monthly_total', 'annual_total'];
const SMS_COLUMNS = ['id', 'direction', 'message_body', 'message_type', 'status', 'metadata', 'created_at'];

async function loadCustomerPriorityData(customer, { callId, selectedProp, conn, now, findSlotsFn, guardSlotsFn }) {
  const today = etDateString(now);
  const [openVisits, smsRows, openCommitments, recentCalls, openEstimates, invoiceRows, lastVisit, prefs, bestSlots] = await Promise.all([
    safeRead('open_visits', () => excludeHeld(conn('scheduled_services as ss')
      .leftJoin('technicians as t', 'ss.technician_id', 't.id')
      .where('ss.customer_id', customer.id)
      .whereIn('ss.status', LIVE_VISIT_STATUSES)
      .where('ss.scheduled_date', '>=', today)
      .orderBy('ss.scheduled_date', 'asc')
      .orderBy('ss.window_start', 'asc')
      .limit(10)
      .select('ss.id', 'ss.scheduled_date', 'ss.window_start', 'ss.window_end', 'ss.service_type',
        'ss.status', 'ss.service_address_line1', 'ss.service_address_city', 't.name as technician_name'), 'ss'), []),
    safeRead('sms_rows', () => conn('sms_log')
      .where({ customer_id: customer.id })
      .modify(excludeUnresolvedSendReservations)
      .orderBy('created_at', 'desc')
      .limit(10)
      .select(SMS_COLUMNS), []),
    safeRead('commitments', () => conn('call_commitments as cc')
      .join('call_log as cl', 'cc.call_log_id', 'cl.id')
      .where('cl.customer_id', customer.id)
      .where('cc.status', 'open')
      .whereRaw(`NOT ${staleAiRowSql('cc')} AND NOT ${require('./promise-visit-done').visitBookedSql('cc')}`)
      .orderByRaw('cc.due_at ASC NULLS LAST, cc.created_at DESC')
      .limit(3)
      .select('cc.id', 'cc.party', 'cc.kind', 'cc.description', 'cc.due_at', 'cc.created_at'), []),
    safeRead('recent_calls', () => {
      const q = whereNotSandboxCall(conn('call_log'))
        .where({ customer_id: customer.id })
        .whereRaw(`NOT ${QUARANTINE_WHERE_SQL}`)
        .whereNotNull('call_summary')
        .whereRaw('length(trim(call_summary)) > 0')
        .orderBy('created_at', 'desc')
        .limit(2);
      if (callId) q.whereNot('id', callId);
      return q.select('id', 'call_summary', 'direction', 'created_at');
    }, []),
    safeRead('open_estimates', () => conn('estimates')
      .where({ customer_id: customer.id }).whereNull('archived_at')
      .whereIn('status', OPEN_ESTIMATE_STATUSES)
      .orderBy('created_at', 'desc').limit(2)
      .select(ESTIMATE_COLUMNS), []),
    safeRead('balance', () => conn('invoices')
      .where({ customer_id: customer.id })
      .select('id', 'status', 'total', 'credit_applied', 'amount_paid', 'payer_id', 'scheduled_send_error', 'payer_statement_id'), null),
    safeRead('last_visit', () => conn('scheduled_services')
      .where({ customer_id: customer.id, status: 'completed' })
      .orderBy('scheduled_date', 'desc')
      .first('scheduled_date', 'service_type'), null),
    safeRead('prefs', () => conn('property_preferences')
      .where({ customer_id: customer.id })
      .first('pets_secured_plan', 'chemical_sensitivities', 'chemical_sensitivity_details', 'special_instructions'), null),
    findFreeBestSlots(selectedProp || customer, { now, findSlotsFn, guardSlotsFn, durationMinutes: DEFAULT_JOB_MINUTES }),
  ]);

  const draftById = await loadSmsDraftMap(smsRows, conn);
  const openQuestions = [
    ...deriveUnansweredTexts(smsRows, draftById),
    ...promiseQuestions(openCommitments),
  ];
  const balanceNum = Array.isArray(invoiceRows)
    ? invoiceRows.filter(isCollectibleOwnInvoice).reduce((sum, inv) => sum + invoiceAmountDue(inv), 0)
    : null;
  return {
    open_visits: openVisits.map((v) => ({
      id: v.id,
      date: dateOnlyString(v.scheduled_date) || null,
      window_start: v.window_start ? String(v.window_start).slice(0, 5) : null,
      window_end: v.window_end ? String(v.window_end).slice(0, 5) : null,
      service_type: cleanText(v.service_type, 80),
      status: v.status || 'confirmed',
      technician_name: v.technician_name || null,
      address: cleanText([v.service_address_line1, v.service_address_city].filter(Boolean).join(', '), 100),
    })),
    best_slots: bestSlots,
    open_questions: openQuestions,
    previous_context: {
      recent_calls: callSummaries(recentCalls),
      recent_texts: textPreviews(smsRows),
      open_estimates: openEstimates.map(formatEstimateSummary),
      balance_due: Number.isFinite(balanceNum) ? Math.round(balanceNum * 100) / 100 : null,
      last_visit: lastVisit ? { date: dateOnlyString(lastVisit.scheduled_date), service_type: cleanText(lastVisit.service_type, 80) } : null,
      property_notes: formatPropertyNotes(prefs),
    },
  };
}

// Who else is at the picked home: a name and a role, nothing of theirs. A tie to another of this customer's homes is left off.
async function loadPeopleAtHome(customerId, selectedProp, conn) {
  const people = await safeRead('home_people', () => listHomePeople(customerId, conn), []);
  return people.filter((p) => !selectedProp || !p.addressKey || p.addressKey === selectedProp.address_key)
    .map(({ name, roleLabel, isHome }) => ({ name: cleanText(name, 80), role: roleLabel, is_home: isHome }));
}

const LAST10_SQL = (column) => `right(regexp_replace(${column}, '\\D', '', 'g'), 10)`;

// What was said with a caller who has no customer record, by their number. Rows on a customer are left out: that number
// is shared, and the card cannot tell whose they are. A job applicant's texts and calls are the owner's, so a number that
// ever applied, whatever became of it, shows none, and neither does a hiring, vendor or spam call from any number.
async function loadProspectHistory(callRow, lead, conn) {
  const none = { questions: [], calls: [], texts: [], estimates: [] };
  const last10 = phoneLast10(callRow.from_phone);
  if (!last10 || await safeRead('recruiting_phone', async () => await isRecruitingPhone(last10, conn)
    || conn('job_applications').whereRaw(`${LAST10_SQL("contact_snapshot->>'phone'")} = ?`, [last10]).first('id'), true)) return none;
  const theirs = (query) => query.whereNull('customer_id').where((either) => either
    .where((q) => q.where('direction', 'inbound').whereRaw(`${LAST10_SQL('from_phone')} = ?`, [last10]))
    .orWhere((q) => q.whereNot('direction', 'inbound').whereRaw(`${LAST10_SQL('to_phone')} = ?`, [last10])));
  const [smsRows, promises, calls, estimates] = await Promise.all([
    safeRead('prospect_sms', () => theirs(excludeRecruitingSmsLog(excludeUnresolvedSendReservations(conn('sms_log'))))
      .orderBy('created_at', 'desc').limit(10).select(SMS_COLUMNS), []),
    safeRead('prospect_commitments', () => listOpenCommitments(conn, { ...(lead ? { leadId: lead.id } : { phone: last10 }), limit: 10 }), []),
    safeRead('prospect_calls', () => theirs(whereNotSandboxCall(conn('call_log'))).whereNot('id', callRow.id)
      .whereRaw(`NOT ${QUARANTINE_WHERE_SQL}`).whereRaw(`NOT COALESCE(${quietCallSql('call_log')}, false)`)
      .whereRaw("length(trim(COALESCE(call_summary, ''))) > 0")
      .orderBy('created_at', 'desc').limit(2).select('id', 'call_summary', 'created_at'), []),
    // A quote names its lead in one of two places: the lead's own link, or the lead's id inside the quote.
    lead ? safeRead('lead_estimates', () => conn('estimates').whereNull('archived_at').whereIn('status', OPEN_ESTIMATE_STATUSES)
      .where((linked) => linked.where({ id: lead.estimate_id || null })
        .orWhereRaw("COALESCE(estimate_data ->> 'lead_id', estimate_data ->> 'leadId', estimate_data -> 'estimatorEngine' ->> 'leadId') = ?", [String(lead.id)]))
      .orderBy('created_at', 'desc').limit(2).select(ESTIMATE_COLUMNS), []) : [],
  ]);
  const ownPromises = pagerRows(promises).filter((c) => lead || !c.customer_id).slice(0, 3);
  return {
    questions: [...deriveUnansweredTexts(smsRows, await loadSmsDraftMap(smsRows, conn)), ...promiseQuestions(ownPromises)],
    calls: callSummaries(calls),
    texts: textPreviews(smsRows),
    estimates: estimates.map(formatEstimateSummary),
  };
}

function withHistory(data, history) {
  return {
    ...data,
    open_questions: [...history.questions, ...data.open_questions],
    previous_context: { ...data.previous_context, recent_calls: history.calls, recent_texts: history.texts, open_estimates: history.estimates },
  };
}

function buildLeadPriorityData(lead) {
  const openQuestions = [];
  if (lead.transcript_summary) {
    openQuestions.push({ kind: 'lead_note', label: 'Lead inquiry', text: cleanText(lead.transcript_summary, 180), at: lead.created_at || null });
  }
  if (lead.service_interest) {
    openQuestions.push({ kind: 'lead_scope', label: 'Service interest', text: cleanText(lead.service_interest, 120), at: lead.created_at || null });
  }
  return {
    open_visits: [],
    best_slots: [],
    open_questions: openQuestions,
    previous_context: {
      recent_calls: [],
      recent_texts: [],
      open_estimates: [],
      balance_due: null,
      last_visit: null,
      property_notes: lead.source_name ? [`Lead source: ${cleanText(lead.source_name, 60)}`] : [],
    },
  };
}

// The card's address is the picked home's: the people named under it live there.
const callerNameOf = (id, callRow) => id.customer?.display_name || id.lead?.display_name || id.partner || callRow.from_phone || 'New Caller';

function buildCallerSummary(identity, callRow, selectedProp) {
  const customer = identity.customer ? {
    id: identity.customer.id,
    name: identity.customer.display_name,
    stage: identity.customer.pipeline_stage || null,
    tier: identity.customer.waveguard_tier || null,
    address: selectedProp ? formatAddress(selectedProp) : identity.customer.address,
    lawn_sqft: Number(identity.customer.property_sqft) > 0 ? Math.round(Number(identity.customer.property_sqft)) : null,
  } : null;
  const lead = identity.lead ? {
    id: identity.lead.id,
    name: identity.lead.display_name,
    source: identity.lead.source_name || null,
    service_interest: identity.lead.service_interest || null,
    address: identity.lead.address,
  } : null;
  return { customer, lead, callerName: callerNameOf(identity, callRow) };
}

function buildNewCallerPriorityData() {
  return {
    open_visits: [], best_slots: [],
    open_questions: [{ kind: 'checklist', label: 'First call checklist', text: 'Ask for name, service address, pest or lawn issue, and preferred morning or afternoon window.' }],
    previous_context: { recent_calls: [], recent_texts: [], open_estimates: [], balance_due: null, last_visit: null, property_notes: [] },
  };
}

const SOURCE_NAMES = { google_business: 'Google Business', offline: 'Van' };

// Where a new caller or open lead came from, by the Calls list's own rules. A shared line proves no source, so it
// only says which line rang.
function callerSource(callRow, identity) {
  const line = identity.customer ? null : TWILIO_NUMBERS.findByNumber(callRow.to_phone);
  if (!line) return null;
  const { kind, label } = sourceEvidence(callRow);
  if (kind === 'unknown') {
    const office = Object.keys(TWILIO_NUMBERS.locations).find((id) => TWILIO_NUMBERS.locations[id].number === line.number);
    return { kind, label: office ? `${office[0].toUpperCase()}${office.slice(1)} line` : line.label };
  }
  const town = line.area === 'General' ? null : line.area;
  return { kind, label: [SOURCE_NAMES[kind] || label, town].filter(Boolean).join(', ') };
}

async function loadPriorityData(identity, { callRow, selectedProp, ...opts }) {
  const { customer, lead, partner } = identity;
  if (customer) {
    const [loaded, homePeople] = await Promise.all([
      loadCustomerPriorityData(customer, { callId: callRow.id, selectedProp, ...opts }),
      loadPeopleAtHome(customer.id, selectedProp, opts.conn),
    ]);
    // Where the card's times were searched, so a picked service is searched at the same home.
    return { ...loaded, place: pointOf(selectedProp || customer), home_people: homePeople };
  }
  if (partner) return buildNewCallerPriorityData();
  return withHistory(lead ? buildLeadPriorityData(lead) : buildNewCallerPriorityData(), await loadProspectHistory(callRow, lead, opts.conn));
}

/** Build the full Priority 1 + Priority 2 screen-pop packet for one call_log row. */
async function buildScreenPopForCall(callRow, { propertyId = null, now = new Date(), db = defaultDb, findSlotsFn, guardSlotsFn } = {}) {
  if (!callRow) return null;
  const meta = parseMeta(callRow.metadata);
  const identity = await resolveCallerIdentity(callRow, db);
  const selectedProp = (propertyId && identity.properties.find((p) => String(p.id) === String(propertyId)))
    || identity.properties[0] || null;

  const priorityData = await loadPriorityData(identity, { callRow, selectedProp, conn: db, now, findSlotsFn, guardSlotsFn });
  const { customer, lead, callerName } = buildCallerSummary(identity, callRow, selectedProp);
  return {
    call_id: callRow.id,
    state: callStateOf(callRow, now.getTime()),
    started_at: callStartedAt(callRow),
    ended_at: hangupAt(callRow),
    caller_phone: callRow.from_phone || null,
    office_line: cleanText(meta.location || meta.dialed_label, 60),
    caller_type: identity.caller_type,
    caller_name: callerName,
    source: callerSource(callRow, identity),
    customer,
    lead,
    properties: identity.properties.map((p) => ({ id: p.id, label: cleanText(p.label, 40), address: formatAddress(p) })),
    selected_property_id: selectedProp?.id || null,
    ...priorityData,
  };
}

function buildScreenPopEvent(callRow, id, stage) {
  return {
    call_id: callRow.id, stage, state: stage === 'answered' ? 'live' : 'ringing',
    started_at: callStartedAt(callRow) || new Date(), ended_at: hangupAt(callRow), caller_phone: callRow.from_phone || null,
    caller_type: id.caller_type, caller_name: callerNameOf(id, callRow),
    source: callerSource(callRow, id),
    customer_id: id.customer?.id || null, lead_id: id.lead?.id || null, address: id.customer?.address || id.lead?.address || null,
  };
}

function buildAdminPushPayload(callRow, id) {
  if (id.customer) return { title: `Incoming call: ${id.customer.display_name}`, body: `${id.customer.address || 'Active customer'}. Tap to see open visits and 5 slots.` };
  if (id.lead) return { title: `Incoming lead: ${id.lead.display_name}`, body: `${id.lead.service_interest || 'Open lead'}. Tap for context and open slots.` };
  if (id.partner) return { title: `Incoming call: ${id.partner}`, body: 'Referral partner. Tap to see the call.' };
  return { title: `Answered call: ${callRow.from_phone || 'New caller'}`, body: 'New caller. Tap to enter address and see 5 best open slots.' };
}

// Shown while it rings; anyone else waits until staff pick up.
const isKnownCaller = (id) => Boolean(id.customer || id.lead || id.partner);

async function toActiveScreenPopItem(row, nowMs, db) {
  if (!isWithinScreenPopWindow(row, nowMs)) return null;
  const id = await resolveCallerIdentity(row, db);
  const state = callStateOf(row, nowMs);
  const meta = parseMeta(row.metadata);
  const staffAccepted = Boolean(meta.forward_acceptance?.accepted_at || meta.conference_path?.accepted_leg_sid || meta.live_transcription?.live_at);
  if (!isKnownCaller(id) && !staffAccepted) return null;
  return { ...buildScreenPopEvent(row, id, state === 'live' ? 'answered' : 'ring'), state, office_line: cleanText(meta.location || meta.dialed_label, 60) };
}

/** List active & recently ended inbound calls (within post-hang-up grace window). */
async function listActiveScreenPopCalls({ now = new Date(), db = defaultDb } = {}) {
  if (!callScreenPopLive()) return { enabled: false, calls: [] };
  const since = new Date(now.getTime() - ACTIVE_WINDOW_MS);
  const calls = [];
  for (let offset = 0; offset < 200 && calls.length < 3; offset += 25) {
    const batch = await onScreenCalls(db).where('created_at', '>=', since)
      .orderBy('created_at', 'desc').limit(25).offset(offset)
      .select('id', 'twilio_call_sid', 'customer_id', 'from_phone', 'to_phone', 'direction', 'status', 'duration_seconds', 'metadata', 'created_at', 'google_ads_call_resource_name');
    for (const row of batch) {
      const item = await toActiveScreenPopItem(row, now.getTime(), db);
      if (item) calls.push(item);
      if (calls.length >= 3) break;
    }
    if (batch.length < 25) break;
  }
  return { enabled: true, calls };
}

const loadNotifyCall = (callSid, db) => safeRead('notify_call', () => onScreenCalls(db)
  .where({ twilio_call_sid: callSid })
  .first('id', 'twilio_call_sid', 'customer_id', 'from_phone', 'to_phone', 'direction', 'status', 'metadata', 'created_at', 'updated_at'), null);

/** Tell open cards the caller hung up. It names the call and nothing else, and never pushes. */
async function notifyInboundCallEnded({ callSid, db = defaultDb, io = null } = {}) {
  if (!callScreenPopLive() || !callSid) return { skipped: 'gate_off' };
  const callRow = await loadNotifyCall(callSid, db);
  if (!callRow) return { skipped: 'not_found' };
  const socketIo = io || require('../sockets').getIo?.();
  if (socketIo) socketIo.to(ADMIN_ROOM).emit(SCREEN_POP_END_EVENT, { call_id: callRow.id, ended_at: hangupAt(callRow) || new Date().toISOString() });
  return { ok: true, emitted: Boolean(socketIo) };
}

/** Take a call off every screen once it is labeled spam or a wrong number. It never opens anything and never pushes. */
async function clearLabeledCall({ callId, invalidReason, io = null }) {
  if (!callScreenPopLive() || !CLEARED_REASONS.includes(invalidReason)) return;
  await safeRead('clear_labeled', () => (io || require('../sockets').getIo?.())?.to(ADMIN_ROOM).emit(SCREEN_POP_CLEAR_EVENT, { call_id: callId }), null);
}

/**
 * Emit real-time admin-only Socket.IO event (`admins:only`) and admin-only
 * APNs push banner (Virginia + Adam; never Tech #2).
 * Spam guard: unknown callers stay silent on 'ring' and surface only on 'answered' (Press 1).
 */
async function notifyInboundCallScreenPop({ callSid, stage = 'ring', db = defaultDb, io = null, push = null } = {}) {
  if (!callScreenPopLive() || !callSid) return { skipped: 'gate_off' };
  const callRow = await loadNotifyCall(callSid, db);
  if (!callRow) return { skipped: 'not_found' };

  const id = await resolveCallerIdentity(callRow, db);
  const isKnown = isKnownCaller(id);
  const shouldSurface = isKnown || stage === 'answered';
  const socketIo = shouldSurface ? (io || require('../sockets').getIo?.()) : null;
  if (socketIo) socketIo.to(ADMIN_ROOM).emit(SCREEN_POP_EVENT, buildScreenPopEvent(callRow, id, stage));

  const shouldPush = (stage === 'ring' && isKnown) || (stage === 'answered' && !isKnown);
  if (shouldPush) {
    const pushService = push || require('./push-notifications');
    const copy = buildAdminPushPayload(callRow, id);
    await safeRead('admin_push', () => pushService.sendToAdmins({
      ...copy,
      url: `/admin/schedule?callPop=${encodeURIComponent(callRow.id)}`,
      tag: `call-screen-pop-${callRow.id}`,
      priority: 'high',
      ephemeral: true,
    }, { adminOnly: true }), null);
  }
  return { ok: true, emitted: Boolean(socketIo), pushed: shouldPush, caller_type: id.caller_type };
}

module.exports = {
  ADMIN_ROOM,
  SCREEN_POP_EVENT,
  SCREEN_POP_END_EVENT,
  SCREEN_POP_CLEAR_EVENT,
  onScreenCalls,
  buildScreenPopForCall,
  findFreeBestSlots,
  findLeadTimes,
  serviceMinutes,
  listActiveScreenPopCalls,
  notifyInboundCallScreenPop,
  notifyInboundCallEnded,
  clearLabeledCall,
  _test: { leadPlace, deriveUnansweredTexts, pickFiveBestSlots, callStateOf, phoneLast10 },
};
