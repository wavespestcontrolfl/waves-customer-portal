'use strict';

/**
 * Daily Morning Untouched-Leads Bell (Mon-Sat >= 8:35 AM ET, $0, zero comms).
 * Bridges the 24h blind spot after lead-speed-sla closes digital leads as "aged
 * past 24h" and catches 1-14 day open leads across every channel with zero human
 * call, staff text, quote handoff/acceptance, or live booked visit (incl. Waves Assessments).
 */

const db = require('../models/db');
const NotificationService = require('./notification-service');
const { etDateString, etParts } = require('../utils/datetime-et');
const { isInternalTestCustomerId, INTERNAL_TEST_CUSTOMERS } = require('./internal-test-customers');
const { excludeInternalTestLeads, waitingPersonKey } = require('./lead-waiting-queue');
const { raiseAdminAlert, composeAdminAlert, cutAtWord, MAX_WHY_CHARS } = require('./admin-alert-compose');
const { tidyName, fitAction, listWords } = require('./admin-alert-names');
const { stripEmoji } = require('../utils/strip-emoji');
const { phoneIdentityKey } = require('../utils/phone');

const KEY_PREFIX = 'untouched-leads-morning';
const CLOSER_BY = 'untouched-leads-morning';
const MIN_AGE_MS = 24 * 60 * 60 * 1000;
const MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
const MORNING_WINDOW_START_MINUTES = 8 * 60 + 35;
const MORNING_WINDOW_END_MINUTES = 10 * 60;
const CANDIDATE_STATUSES = Object.freeze(['new', 'contacted']);
const EXCLUDED_CALL_DISPOSITIONS = new Set(['spam_discarded', 'wrong_number_closed', 'no_action_needed', 'booked']);
const CHANNEL_LABELS = Object.freeze({
  website_quote: 'website quote', form: 'web form', call: 'call', voicemail: 'voicemail', email: 'email', sms: 'text',
});
const LEAD_COLS = Object.freeze([
  'id', 'first_name', 'last_name', 'phone', 'email', 'customer_id', 'estimate_id',
  'twilio_call_sid', 'lead_type', 'first_contact_channel', 'service_interest',
  'status', 'first_contact_at', 'created_at', 'deleted_at', 'converted_at',
]);

const asMs = (val) => { const ms = val ? new Date(val).getTime() : NaN; return Number.isFinite(ms) ? ms : NaN; };
const inboundAtOf = (lead) => lead?.first_contact_at || lead?.created_at || null;
const safeName = (raw, fallback) => stripEmoji(tidyName(raw))
  .replace(/[!?[\]]+/g, ' ').replace(/\b\d{4}-\d{2}-\d{2}\b/g, ' ')
  .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, ' ')
  .replace(/\s+/g, ' ').trim() || fallback;
const displayName = (lead) => safeName([lead?.first_name, lead?.last_name].filter(Boolean).join(' ').trim(), 'Unnamed lead');
const channelLabel = (lead) => (String(lead?.lead_type || '').toLowerCase() === 'voicemail'
  ? 'voicemail' : (CHANNEL_LABELS[String(lead?.first_contact_channel || '').toLowerCase()] || 'lead'));
const formatAgeDays = (inboundAt, now) => {
  const hrs = Math.max(24, Math.round((now.getTime() - asMs(inboundAt)) / 3600000));
  return hrs < 48 ? `${hrs}h` : `${Math.floor(hrs / 24)}d`;
};

function isExcludedCall(callRow) {
  if (!callRow) return false;
  if (String(callRow.source || '').toLowerCase().includes('sandbox')) return true;
  if (EXCLUDED_CALL_DISPOSITIONS.has(String(callRow.disposition || '').toLowerCase())) return true;
  return String(callRow.answered_by || '').toLowerCase() === 'human' && String(callRow.status || '').toLowerCase() === 'completed';
}

function isCandidateRow(lead, callLogBySid, now) {
  if (!lead || lead.deleted_at || lead.converted_at) return false;
  if (!CANDIDATE_STATUSES.includes(String(lead.status || '').toLowerCase())) return false;
  if (isInternalTestCustomerId(lead.customer_id)) return false;
  const full = [lead.first_name, lead.last_name].filter(Boolean).join(' ').trim().toLowerCase();
  if (full && INTERNAL_TEST_CUSTOMERS.includes(full)) return false;
  const inboundMs = asMs(inboundAtOf(lead));
  const nowMs = now.getTime();
  if (!Number.isFinite(inboundMs) || inboundMs > nowMs - MIN_AGE_MS || inboundMs < nowMs - MAX_AGE_MS) return false;
  const callRow = lead.twilio_call_sid && callLogBySid instanceof Map ? callLogBySid.get(String(lead.twilio_call_sid)) : null;
  return !isExcludedCall(callRow);
}

const ownerTokens = (lead) => [
  ...(lead?.customer_id ? [`c:${lead.customer_id}`] : []),
  ...(phoneIdentityKey(lead?.phone) ? [`p:${phoneIdentityKey(lead.phone)}`] : []),
];
const indexEvent = (map, keys, event) => { for (const k of keys) map.set(k, [...(map.get(k) || []), event]); };

function indexCallEvents(byOwner, calls) {
  for (const c of calls || []) {
    const atMs = asMs(c.at);
    if (!Number.isFinite(atMs)) continue;
    const peerKey = phoneIdentityKey(c.direction === 'inbound' ? c.from_phone : c.to_phone);
    const keys = [...(c.customer_id ? [`c:${c.customer_id}`] : []), ...(peerKey ? [`p:${peerKey}`] : [])];
    const originOf = [c.origin_lead_id, c.relay_lead_id, c.twilio_call_sid].filter(Boolean).map(String);
    indexEvent(byOwner, keys, { atMs, originOf });
  }
}

function indexTextEvents(byOwner, texts) {
  for (const t of texts || []) {
    const atMs = asMs(t.at);
    if (!Number.isFinite(atMs)) continue;
    const peerKey = phoneIdentityKey(t.to_phone);
    indexEvent(byOwner, [...(t.customer_id ? [`c:${t.customer_id}`] : []), ...(peerKey ? [`p:${peerKey}`] : [])], { atMs, originOf: [] });
  }
}

function indexVisitAndQuoteEvents(byOwner, byEstimateId, visits, quotes, latestHandoffAt) {
  for (const v of visits || []) {
    const atMs = asMs(v.at);
    if (Number.isFinite(atMs) && v.customer_id) indexEvent(byOwner, [`c:${v.customer_id}`], { atMs, originOf: [] });
  }
  for (const q of quotes || []) {
    const at = latestHandoffAt(q);
    if (!at) continue;
    const atMs = at.getTime();
    if (q.id) byEstimateId.set(String(q.id), Math.max(byEstimateId.get(String(q.id)) || 0, atMs));
    const pKey = !q.customer_id ? phoneIdentityKey(q.customer_phone) : null;
    indexEvent(byOwner, [...(q.customer_id ? [`c:${q.customer_id}`] : []), ...(pKey ? [`p:${pKey}`] : [])], { atMs, originOf: [] });
  }
}

function applyOwnerFilter(builder, { customerCol, customerIds, peerExpr, phoneKeys }) {
  if (customerIds.length) builder.whereIn(customerCol, customerIds);
  if (phoneKeys.length) {
    if (customerIds.length) builder.orWhereRaw(`${peerExpr} = ANY(?)`, [phoneKeys]);
    else builder.whereRaw(`${peerExpr} = ANY(?)`, [phoneKeys]);
  }
}

async function queryHumanCalls(conn, { customerIds, phoneKeys, earliest }) {
  if (!customerIds.length && !phoneKeys.length) return [];
  const { personCallBackSql } = require('./staff-contact');
  const { whereNotSandboxCall } = require('./voice-agent/relay-protocol');
  const { callEndedAtSql, callStartedAtSql } = require('./sms-pending-conversations');
  const { phoneIdentitySql } = require('./sms-response-policy');
  const started = callStartedAtSql('cl');
  const peerExpr = phoneIdentitySql("(CASE WHEN cl.direction = 'inbound' THEN cl.from_phone ELSE cl.to_phone END)");
  return whereNotSandboxCall(conn('call_log as cl'), 'cl.source')
    .where('cl.status', 'completed').whereIn('cl.direction', ['inbound', 'outbound'])
    .whereRaw(`${started} > ?`, [earliest]).whereRaw(`${callEndedAtSql('cl')} IS NOT NULL`)
    .where((w) => w
      .where((p) => p.where('cl.direction', 'outbound').whereRaw(personCallBackSql('cl')))
      .orWhere((a) => a.where('cl.direction', 'inbound').where('cl.answered_by', 'human')))
    .where((owner) => applyOwnerFilter(owner, { customerCol: 'cl.customer_id', customerIds, peerExpr, phoneKeys }))
    .select('cl.customer_id', 'cl.direction', 'cl.from_phone', 'cl.to_phone', 'cl.twilio_call_sid',
      conn.raw(`${started} as at`), conn.raw("cl.metadata->>'lead_id' as origin_lead_id"), conn.raw("cl.metadata->>'relay_lead_id' as relay_lead_id"));
}

async function queryHumanTexts(conn, { customerIds, phoneKeys, earliest }) {
  if (!customerIds.length && !phoneKeys.length) return [];
  const { operatorReplySql, smsDeliveredSql } = require('./staff-contact');
  const { excludeUnresolvedSendReservations } = require('./messaging/review-ask-reservation');
  const { phoneIdentitySql } = require('./sms-response-policy');
  return excludeUnresolvedSendReservations(conn('sms_log as os').where('os.direction', 'outbound'), 'os')
    .whereRaw(operatorReplySql('os')).whereRaw(smsDeliveredSql('os')).where('os.created_at', '>', earliest)
    .where((owner) => applyOwnerFilter(owner, { customerCol: 'os.customer_id', customerIds, peerExpr: phoneIdentitySql('os.to_phone'), phoneKeys }))
    .select('os.customer_id', 'os.to_phone', 'os.created_at as at');
}

async function queryHandedOffQuotes(conn, { customerIds, estimateIds, phoneKeys, earliest }) {
  if (!customerIds.length && !estimateIds.length && !phoneKeys.length) return [];
  const { handedOffWithin, HANDOFF_COLS } = require('./call-commitments');
  const { phoneIdentitySql } = require('./sms-response-policy');
  return handedOffWithin(conn('estimates').whereNull('estimates.archived_at').where((w) => {
    let added = false;
    if (customerIds.length) { w.whereIn('estimates.customer_id', customerIds); added = true; }
    if (estimateIds.length) { w[added ? 'orWhereIn' : 'whereIn']('estimates.id', estimateIds); added = true; }
    if (phoneKeys.length) {
      const clause = (sub) => sub.whereNull('estimates.customer_id')
        .whereRaw(`${phoneIdentitySql("BTRIM(COALESCE(estimates.customer_phone, ''))")} = ANY(?)`, [phoneKeys]);
      w[added ? 'orWhere' : 'where'](clause);
    }
  }), earliest).select('estimates.id', 'estimates.customer_id', 'estimates.customer_phone', ...HANDOFF_COLS(conn));
}

async function loadHumanTouchEvents(conn, leads, earliest) {
  const customerIds = [...new Set(leads.map((l) => l.customer_id).filter(Boolean).map(String))];
  const phoneKeys = [...new Set(leads.map((l) => phoneIdentityKey(l.phone)).filter(Boolean))];
  const estimateIds = [...new Set(leads.map((l) => l.estimate_id).filter(Boolean).map(String))];
  const { whereLiveBooking } = require('./admin-alert-relevance');
  const { latestHandoffAt } = require('./call-commitments');
  const [calls, texts, visits, quotes] = await Promise.all([
    queryHumanCalls(conn, { customerIds, phoneKeys, earliest }),
    queryHumanTexts(conn, { customerIds, phoneKeys, earliest }),
    customerIds.length ? whereLiveBooking(conn('scheduled_services').whereIn('customer_id', customerIds)).where('created_at', '>', earliest).select('customer_id', 'created_at as at') : [],
    queryHandedOffQuotes(conn, { customerIds, estimateIds, phoneKeys, earliest }),
  ]);
  const byOwner = new Map();
  const byEstimateId = new Map();
  indexCallEvents(byOwner, calls);
  indexTextEvents(byOwner, texts);
  indexVisitAndQuoteEvents(byOwner, byEstimateId, visits, quotes, latestHandoffAt);
  return { byOwner, byEstimateId };
}

function hasHumanTouchAfter(lead, events) {
  const inboundMs = asMs(inboundAtOf(lead));
  if (!Number.isFinite(inboundMs)) return false;
  if (lead.estimate_id && (events.byEstimateId.get(String(lead.estimate_id)) || 0) > inboundMs) return true;
  const origins = [lead.id, lead.twilio_call_sid].filter(Boolean).map(String);
  return ownerTokens(lead).some((token) => (events.byOwner.get(token) || [])
    .some((h) => h.atMs > inboundMs && !origins.some((o) => h.originOf.includes(o))));
}

function selectUntouchedLeads(rows, { now = new Date(), callLogBySid = null, events = { byOwner: new Map(), byEstimateId: new Map() } } = {}) {
  const seen = new Set();
  return (rows || [])
    .filter((lead) => isCandidateRow(lead, callLogBySid, now) && !hasHumanTouchAfter(lead, events))
    .sort((a, b) => asMs(inboundAtOf(a)) - asMs(inboundAtOf(b)))
    .filter((lead) => { const k = waitingPersonKey(lead); if (seen.has(k)) return false; seen.add(k); return true; });
}

function composeUntouchedLeadsAlert(leads, now = new Date()) {
  const count = leads.length;
  const first = leads[0];
  const firstName = displayName(first);
  const action = count === 1
    ? fitAction('Leads', firstName, [(who) => `Follow up with ${who}`, (who) => `Call ${who}`])
    : `${count} leads waiting over 24h with no reply`;
  const listed = leads.slice(0, 3).map((l) => `${displayName(l)} (${formatAgeDays(inboundAtOf(l), now)})`);
  const rawWhy = count === 1
    ? `${firstName} (${channelLabel(first)}) waited ${formatAgeDays(inboundAtOf(first), now)} with no call, quote, or visit`
    : `No human reply, quote, or visit yet: ${listWords(listed, Math.max(0, count - listed.length))}`;
  const spec = {
    area: 'Leads', action: cutAtWord(action, 48), why: cutAtWord(rawWhy, MAX_WHY_CHARS),
    severity: 'needs-you', who: 'person', subject: { type: 'check', id: KEY_PREFIX }, doneWhen: 'count_zero',
    link: count === 1 ? `/admin/leads?lead=${encodeURIComponent(first.id)}` : '/admin/leads',
  };
  const detail = leads.map((l) => {
    const svc = safeName(String(l.service_interest || '').replace(/_/g, ' '), '').slice(0, 40);
    return `- ${displayName(l)} · ${channelLabel(l)}${svc ? ` · ${svc}` : ''} · waiting ${formatAgeDays(inboundAtOf(l), now)}`;
  }).join('\n');
  return { spec, composed: composeAdminAlert(spec), detail };
}

async function closeOpenMorningBells(conn, { exceptKey = null, resolution, now }) {
  const q = NotificationService._private.openToCloser(conn('notifications').where({ recipient_type: 'admin' }), CLOSER_BY)
    .whereRaw("metadata->>'dedupeKey' LIKE ?", [`${KEY_PREFIX}:%`]);
  if (exceptKey) q.whereRaw("metadata->>'dedupeKey' <> ?", [exceptKey]);
  return q.update(NotificationService._private.doneColumns({ by: CLOSER_BY, resolution, at: now, keepExisting: true, conn }));
}

async function loadCallLogDispositions(conn, leads) {
  const sids = [...new Set((leads || []).map((l) => l?.twilio_call_sid).filter(Boolean).map(String))];
  if (!sids.length) return new Map();
  const rows = await conn('call_log').whereIn('twilio_call_sid', sids).select('twilio_call_sid', 'disposition', 'source', 'answered_by', 'status');
  return new Map((rows || []).map((r) => [String(r.twilio_call_sid), r]));
}

async function resolveDayCalendar(conn, today, calendar) {
  if (calendar) return calendar;
  const { dates } = await require('./scheduling/blackout-dates').getBlackoutLayers(today, today, conn);
  return { closed: dates };
}

async function loadCandidateLeadRows(conn, now) {
  const query = conn('leads').whereIn('status', CANDIDATE_STATUSES).whereNull('deleted_at').whereNull('converted_at')
    .whereRaw('COALESCE(first_contact_at, created_at) >= ?', [new Date(now.getTime() - MAX_AGE_MS)])
    .whereRaw('COALESCE(first_contact_at, created_at) <= ?', [new Date(now.getTime() - MIN_AGE_MS)])
    .orderByRaw('COALESCE(first_contact_at, created_at) asc').limit(200);
  return excludeInternalTestLeads(query, conn).select(LEAD_COLS);
}

async function runUntouchedLeadsMorningBell({ now = new Date(), conn = db, calendar = null } = {}) {
  const today = etDateString(now);
  const cal = await resolveDayCalendar(conn, today, calendar);
  if (cal?.closed instanceof Set && cal.closed.has(today)) return { skipped: true, reason: 'closed_day', count: 0, alerted: false };
  const rows = await loadCandidateLeadRows(conn, now);
  if (!rows.length) {
    await closeOpenMorningBells(conn, { resolution: 'All waiting leads were contacted or booked', now });
    return { skipped: false, scanned: 0, count: 0, alerted: false };
  }
  const earliestMs = Math.min(...rows.map((l) => asMs(inboundAtOf(l))).filter(Number.isFinite));
  const [callLogBySid, events] = await Promise.all([
    loadCallLogDispositions(conn, rows),
    Number.isFinite(earliestMs) ? loadHumanTouchEvents(conn, rows, new Date(earliestMs)) : { byOwner: new Map(), byEstimateId: new Map() },
  ]);
  const untouched = selectUntouchedLeads(rows, { now, callLogBySid, events });
  if (!untouched.length) {
    await closeOpenMorningBells(conn, { resolution: 'All waiting leads were contacted or booked', now });
    return { skipped: false, scanned: rows.length, count: 0, alerted: false };
  }
  const alert = composeUntouchedLeadsAlert(untouched, now);
  const dedupeKey = `${KEY_PREFIX}:${today}`;
  const notif = await raiseAdminAlert('alert', alert.spec, {
    dedupeKey, bell: true, refreshOnDedupe: true, ringOnRefresh: false,
    detail: alert.detail, metadata: { untouched_lead_ids: untouched.map((l) => String(l.id)) },
  });
  const alerted = Boolean(notif?.id && !notif.suppressed);
  if (alerted) await closeOpenMorningBells(conn, { exceptKey: dedupeKey, resolution: 'Replaced by a newer morning untouched-leads list', now });
  return { skipped: false, scanned: rows.length, count: untouched.length, alerted };
}

function isInMorningRunWindowET(now = new Date()) {
  const { hour, minute, dayOfWeek } = etParts(now);
  if (dayOfWeek === 0) return false;
  const mins = hour * 60 + minute;
  return mins >= MORNING_WINDOW_START_MINUTES && mins < MORNING_WINDOW_END_MINUTES;
}

async function runUntouchedLeadsMorningBellIfDue({ now = new Date(), conn = db, calendar = null } = {}) {
  if (!isInMorningRunWindowET(now)) return { skipped: true, reason: 'outside_morning_window', count: 0, alerted: false };
  const today = etDateString(now);
  const existing = await conn('notifications').where({ recipient_type: 'admin' })
    .whereRaw("metadata->>'dedupeKey' = ?", [`${KEY_PREFIX}:${today}`]).first('id');
  if (existing) return { skipped: true, reason: 'already_ran_today', count: 0, alerted: false };
  return runUntouchedLeadsMorningBell({ now, conn, calendar });
}

module.exports = {
  runUntouchedLeadsMorningBell, runUntouchedLeadsMorningBellIfDue, isInMorningRunWindowET,
  selectUntouchedLeads, composeUntouchedLeadsAlert, hasHumanTouchAfter,
  KEY_PREFIX, CLOSER_BY, MIN_AGE_MS, MAX_AGE_MS,
};
