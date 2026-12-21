/**
 * Voicemail callback reminder banner (owner 2026-12-08, "remind me").
 *
 * An OPEN `voicemail_callback` bell row that is one business hour old (8 AM to
 * 8 PM ET) and whose caller nobody has reached since sends ONE admin-only phone
 * banner via the shared reminder sweep (lead-reminder-sweep.js). A row marked
 * Done / Called back, or whose caller has been reached (outbound call back,
 * answered inbound call, outbound text, Gmail reply, booked visit, or visit
 * underway), sends nothing. So does whatever the Communications Voicemail tab
 * counts as done (owner 2026-12-21): Mark done on the voicemail's call, or a
 * later call from the caller that the AI answered. Sends nothing to a lead or customer. Never throws
 * into the sweep.
 */

const db = require('../models/db');
const logger = require('./logger');
const { etParts, etDateString, parseETDateTime } = require('../utils/datetime-et');
const sweep = require('./lead-reminder-sweep');

const { TRIGGER_KEY } = sweep;
const LABEL = 'voicemail-callback-reminder';
const STAMP = 'voicemailCallbackReminderAt';
const REMINDER_PREFIX = 'Reminder: nobody has returned this voicemail yet.';
const WINDOW_MS = 24 * 60 * 60 * 1000;
const SEND_FROM_HOUR = 8;
const SEND_UNTIL_HOUR = 20;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const relevance = () => require('./admin-alert-relevance');
const uuidOrNull = (value) => {
  const text = value == null ? '' : String(value).trim();
  return UUID_RE.test(text) ? text.toLowerCase() : null;
};

function inSendHours(date) {
  const { hour } = etParts(date);
  return hour >= SEND_FROM_HOUR && hour < SEND_UNTIL_HOUR;
}

const sendHoursClose = (date) => parseETDateTime(`${etDateString(date)}T${String(SEND_UNTIL_HOUR).padStart(2, '0')}:00`);

function dueAtFor(askedAt) {
  return require('./followup-sla-watcher').followUpDueAt(askedAt);
}

// Exact mirror of admin-alert-relevance.js contactRefs('voice', row): read only
// metadata.payload so hold-voicemail bells (which deliberately omit callLogId
// from payload) stay anchored to bell time instead of the original call start.
function voiceRefsFromMeta(meta, parseMeta) {
  const payload = parseMeta(meta.payload);
  return {
    callLogId: uuidOrNull(payload.callLogId),
    customerId: uuidOrNull(payload.customerId),
    phone: String(payload.phone || '').trim() || null,
  };
}

const KIND = { stamp: STAMP, match: [{ categories: ['voicemail_callback'] }] };
const candidateQuery = (since, cursor, pageSize) => sweep.__private.candidateQuery(KIND, since, cursor, pageSize);

function dueItems(rows, now) {
  const { bellEventAt, parseMeta } = relevance();
  const floor = now.getTime() - WINDOW_MS;
  const items = [];
  for (const row of rows) {
    const meta = parseMeta(row.metadata);
    const askedAt = bellEventAt(row);
    if (!askedAt || askedAt.getTime() <= floor) continue;
    const dueAt = dueAtFor(askedAt);
    if (!dueAt || dueAt.getTime() > now.getTime()) continue;
    const refs = voiceRefsFromMeta(meta, parseMeta);
    if (!refs.customerId && !refs.phone && !refs.callLogId) continue;
    items.push({ row, meta, askedAt, expiresAt: new Date(askedAt.getTime() + WINDOW_MS), customerId: refs.customerId, refs });
  }
  return items;
}

const reached = (bundle, emailReplyAt = null) => Boolean(bundle.quote) || [
  bundle.backAt,
  bundle.inAt,
  bundle.textAt,
  bundle.replyAt,
  bundle.visitAt,
  bundle.visitRanAt,
  emailReplyAt,
].some((at) => at && new Date(at).getTime() > bundle.anchor.getTime());

async function latestCalledBackAt(conn, { digits, cid, since, before = null }) {
  if (digits.length !== 10 && !cid) return null;
  const q = conn('notifications')
    .where({ recipient_type: 'admin', category: 'voicemail_callback' })
    .whereNotNull('done_at')
    .whereRaw("COALESCE(resolution, '') = 'Called back'")
    .whereRaw("COALESCE(done_by, '') NOT IN ('', 'relevance', 'quiet-72h', 'system')")
    .where('done_at', '>', since)
    .where((sub) => {
      if (cid) sub.orWhereRaw("metadata->'payload'->>'customerId' = ?", [String(cid)]);
      if (digits.length === 10) {
        sub.orWhere((ph) => {
          ph.whereRaw("RIGHT(regexp_replace(COALESCE(metadata->'payload'->>'phone', ''), '[^0-9]', '', 'g'), 10) = ?", [digits]);
          if (cid) ph.whereRaw("COALESCE(metadata->'payload'->>'customerId', '') = ''");
        });
      }
    });
  if (before) q.where('done_at', '<', before);
  const row = await q.max('done_at as last_at').first();
  return row?.last_at || null;
}

// The Voicemail tab's two ways a voicemail is done that the bundle does not
// read: its call marked done, or the caller's later call the AI answered.
async function doneInVoicemailTab(conn, callLogId, { digits, cid, since }) {
  if (callLogId && await conn('call_log').where('id', callLogId).whereNotNull('voicemail_done_at').first('id')) return true;
  if (digits.length !== 10 && !cid) return false;
  const { whereNotSandboxCall } = require('./voice-agent/relay-protocol');
  const aiAnswered = await conn('call_log')
    .where({ direction: 'inbound', status: 'completed', answered_by: 'ai_agent' })
    .where('created_at', '>', since)
    .modify((q) => whereNotSandboxCall(q, 'source'))
    .modify((q) => applyCallerMatch(q, 'from_phone', digits, cid))
    .first('id');
  return Boolean(aiAnswered);
}

async function stillWaiting(items) {
  if (!items.length) return [];
  const { loadContactBundles } = require('./admin-alert-contact-witnesses');
  const deps = { conn: db, bookedVisits: (ids) => relevance().bookedVisitsByCustomer(db, ids) };
  const bundles = await loadContactBundles(
    items.map(({ row, askedAt, refs }) => ({ id: row.id, kind: 'voice', bellAt: askedAt, refs })),
    deps,
  );
  const unresolved = [];
  for (const item of items) {
    const bundle = bundles.get(String(item.row.id));
    if (!bundle || reached(bundle)) continue;
    unresolved.push({ item, bundle });
  }
  // loadContactBundles only populates replyAt (customer-linked Gmail sends) for
  // kind 'customer'; check that witness for still-waiting items with a customerId.
  const withCustomer = unresolved.filter(({ item }) => item.customerId);
  const emailBundles = withCustomer.length
    ? await loadContactBundles(
      withCustomer.map(({ item, bundle }) => ({ id: item.row.id, kind: 'customer', bellAt: bundle.anchor, refs: { customerId: item.customerId, phone: item.refs.phone } })),
      deps,
    )
    : new Map();
  const afterEmail = unresolved.filter(({ item, bundle }) => !reached(bundle, emailBundles.get(String(item.row.id))?.replyAt || null));
  const waiting = [];
  for (const { item, bundle } of afterEmail) {
    const digits = String(item.refs.phone || '').replace(/\D/g, '').slice(-10);
    const who = { digits, cid: item.customerId, since: bundle.anchor };
    if (await latestCalledBackAt(db, who) || await doneInVoicemailTab(db, item.refs.callLogId, who)) continue;
    waiting.push(item);
  }
  return waiting;
}

async function runVoicemailCallbackReminder({ now = new Date(), pageSize, clock } = {}) {
  if (!inSendHours(now)) return { skipped: true, reason: 'quiet_hours' };
  const out = await sweep.runSweep({
    ...KIND,
    label: LABEL,
    windowMs: WINDOW_MS,
    reminderPrefix: REMINDER_PREFIX,
    dueItems,
    waiting: stillWaiting,
    inHours: inSendHours,
    closesAt: sendHoursClose,
  }, { now, pageSize, clock });
  if (out.sent) logger.info(`[${LABEL}] queued ${out.sent} reminder banner(s): a voicemail is still unreturned after 1 business hour`);
  return { skipped: false, due: out.due, reminded: out.sent, sends: out.sends };
}

const REPEAT_VOICEMAIL_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

function applyCallerMatch(q, phoneCol, digits, customerId) {
  q.where((sub) => {
    if (customerId) sub.orWhere('customer_id', customerId);
    if (digits.length === 10) {
      sub.orWhere((ph) => {
        ph.whereRaw(`RIGHT(regexp_replace(COALESCE(${phoneCol}, ''), '[^0-9]', '', 'g'), 10) = ?`, [digits]);
        if (customerId) ph.whereNull('customer_id');
      });
    }
  });
}

async function latestOutreachTime(conn, windowStart, endAt, digits, cid) {
  const { excludeUnresolvedSendReservations } = require('./messaging/review-ask-reservation');
  const { personCallBackSql, operatorReplySql, smsDeliveredSql } = require('./staff-contact');
  const [lastCall, lastSms, lastDoneBell] = await Promise.all([
    conn('call_log')
      .where({ direction: 'outbound' })
      .whereRaw(personCallBackSql('call_log'))
      .where('created_at', '>=', windowStart)
      .where('created_at', '<', endAt)
      .modify((q) => applyCallerMatch(q, 'to_phone', digits, cid))
      .max('created_at as last_at')
      .first(),
    conn('sms_log')
      .where({ direction: 'outbound' })
      .whereRaw(operatorReplySql('sms_log'))
      .whereRaw(smsDeliveredSql('sms_log'))
      .modify(excludeUnresolvedSendReservations)
      .where('created_at', '>=', windowStart)
      .where('created_at', '<', endAt)
      .modify((q) => applyCallerMatch(q, 'to_phone', digits, cid))
      .max('created_at as last_at')
      .first(),
    latestCalledBackAt(conn, { digits, cid, since: windowStart, before: endAt }),
  ]);
  const times = [lastCall?.last_at, lastSms?.last_at, lastDoneBell].filter(Boolean).map((v) => new Date(v).getTime());
  return new Date(Math.max(windowStart.getTime(), ...times));
}

// Count how many real alerted/recorded voicemails this caller left within 7 days
// up to `callCreatedAt` since the last outbound callback, text, or human
// Called-back close (owner 2026-12-08). Always counts the current call as 1 so
// JS millisecond truncation never drops it. Fails open to 1 on any error.
async function countRecentUnansweredVoicemails(opts, conn = db) {
  try {
    const input = opts || {};
    const cid = input.customerId || input.customer?.id || null;
    const digits = String(input.phone || '').replace(/\D/g, '').slice(-10);
    const endAt = new Date(input.callCreatedAt || Date.now());
    if ((digits.length !== 10 && !cid) || Number.isNaN(endAt.getTime())) return 1;
    const windowStart = new Date(endAt.getTime() - REPEAT_VOICEMAIL_WINDOW_MS);
    const since = await latestOutreachTime(conn, windowStart, endAt, digits, cid);
    const { whereNotSandboxCall } = require('./voice-agent/relay-protocol');
    const query = conn('call_log')
      .modify((q) => whereNotSandboxCall(q))
      .where({ direction: 'inbound' })
      .where('created_at', '>=', since)
      .where('created_at', '<=', endAt)
      .whereRaw("COALESCE(processing_status, '') <> 'spam'")
      .where((q) => {
        q.whereRaw("(voicemail_callback_alerted_at IS NOT NULL AND metadata->>'relay_failure_callback_filed_at' IS NULL)")
          .orWhereRaw(
            "(recording_sid IS NOT NULL AND (answered_by = 'voicemail' OR call_outcome = 'voicemail' OR processing_status = 'voicemail') AND COALESCE(transcription_status, '') <> 'rejected' AND COALESCE(transcription, '') NOT LIKE '[Recording had no usable speech%' AND length(trim(COALESCE(transcription, ''))) > 20)",
          );
      })
      .modify((q) => applyCallerMatch(q, 'from_phone', digits, cid));
    if (input.callId) query.whereNot('id', input.callId);
    const row = await query.count('id as cnt').first();
    return 1 + Number(row?.cnt || 0);
  } catch (_err) {
    return 1;
  }
}

module.exports = {
  runVoicemailCallbackReminder,
  countRecentUnansweredVoicemails,
  TRIGGER_KEY,
  REMINDER_PREFIX,
  __private: { inSendHours, dueAtFor, dueItems, voiceRefsFromMeta, reached, stillWaiting, candidateQuery, STAMP },
};
