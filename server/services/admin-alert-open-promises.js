'use strict';

// Three facts the alert sweep (admin-alert-relevance.js) asks before it closes an alert (owner 2026-12-27, "fix alerts"):
//
//   loadOpenTextPromises  our own text after the alert only PROMISED something: a visit, a move or a cancellation the
//                         calendar does not show yet (sms_context.calendar, text-promise-calendar.js), or a quote not
//                         sent. The alert waits until it is done, or until the promise has its own open alert, so the
//                         office always has exactly one. A text the SMS reader has not read yet holds it for a while too.
//   textsWithOwnAlert     everything a customer's text asked for already has its own follow-up alert, so the text's alert repeats it.
//   loadCallsSettled      the call behind a live-call alert: has it ended, and is everything we promised on it done?
//
// Reads only.

const READ_WAIT_MS = 20 * 60000;
// The promise's own alert comes within two hours; two days covers one put off.
const THREAD_MS = 48 * 3600000;
// Words a promise is made with; any other text of ours needs no wait for the reader.
const MAY_PROMISE = String.raw`\m(we|i)\s*('|’)?\s*(ll|will|m gonna|m going to|re going to|re gonna)\M|\mgonna\M|\mwill (be|get|have|send)\M|\mlet me\M`;

// A scheduled text is written long before it goes out: the promise keeps when it was really sent.
const SENT_AT = "COALESCE((cc.sms_context->>'source_at')::timestamptz, s.created_at)";

const earlier = (a, b) => (!a || b < a ? b : a);

/**
 * @param {Array<{id: string, customerId: string, anchor: Date, thread?: boolean}>} items `thread`: a text alert, whose anchor
 *   moves to the customer's newest text, so "See you then!" never hides the promise it answers
 * @returns {Promise<Map<string, { calendarAt, quoteAt, unreadAt }>>} when we made each, the first after the alert (a later one never hides it); an item with none is absent
 */
async function loadOpenTextPromises(conn, items, now = new Date()) {
  const held = new Map();
  if (!items.length) return held;
  const customerIds = [...new Set(items.map((item) => item.customerId))];
  const sinceOf = (item) => (item.thread ? new Date(item.anchor.getTime() - THREAD_MS) : item.anchor);
  const since = new Date(Math.min(...items.map((item) => sinceOf(item).getTime())));
  const { excludeUnresolvedSendReservations } = require('./messaging/review-ask-reservation');
  const promises = await conn('call_commitments as cc').join('sms_log as s', 's.id', 'cc.sms_log_id')
    .whereIn('s.customer_id', customerIds).where({ 's.direction': 'outbound', 'cc.party': 'waves', 'cc.status': 'open' })
    .whereNull('cc.human_state').whereRaw(`${SENT_AT} > ?`, [since])
    .whereRaw("cc.sms_context->>'basis' = 'promise'")
    .whereRaw("(jsonb_typeof(cc.sms_context->'calendar') = 'object' OR cc.kind = 'send_estimate')")
    .whereRaw(`NOT EXISTS (SELECT 1 FROM notifications n WHERE n.recipient_type = 'admin' AND n.done_at IS NULL
      AND n.metadata->>'triggerKey' = 'sms_operational_followup'
      AND (n.metadata->>'commitment_id' = cc.id::text OR COALESCE(n.metadata->'commitment_ids', '[]'::jsonb) @> to_jsonb(cc.id::text)))`)
    .select('s.customer_id', conn.raw(`${SENT_AT} as at`), 'cc.description', conn.raw("jsonb_typeof(cc.sms_context->'calendar') = 'object' as calendar"));
  // A quote promise lets go when a quote was sent, and reached the customer, after THAT text: never one sent earlier and
  // accepted since, and never a pest quote for a promised lawn one (call-estimate-service-match.js; unknown counts).
  const { handedOffWithin, HANDOFF_COLS, latestHandoffAt, whereEstimateCustomerOwnership } = require('./call-commitments');
  const { linesOfServiceName, estimatesCoverAskedLines } = require('./call-estimate-service-match');
  const owed = [];
  for (const row of promises) {
    const quotes = row.calendar ? []
      : await whereEstimateCustomerOwnership(handedOffWithin(conn('estimates'), new Date(row.at)), row.customer_id)
        .select(...HANDOFF_COLS(conn), 'estimate_data', 'service_interest', 'pricing_authority');
    // Accepting an older link is not the quote we promised, and a resend that was held back still stamps sent_at.
    const sent = quotes.filter((quote) => latestHandoffAt({ ...quote, accept_witness_at: null }) > new Date(row.at));
    if (!estimatesCoverAskedLines(linesOfServiceName(row.description), sent)) owed.push(row);
  }
  const { gateEnvValue } = require('../config/feature-gates');
  const unread = gateEnvValue('GATE_SMS_COMMITMENT_FOLLOWUP')
    ? await excludeUnresolvedSendReservations(conn('sms_log as s').where('s.direction', 'outbound'), 's')
      .whereIn('s.customer_id', customerIds).whereNotNull('s.admin_user_id').whereNull('s.operational_analysis')
      .where('s.created_at', '>', new Date(Math.max(since.getTime(), now.getTime() - READ_WAIT_MS)))
      .whereRaw('s.message_body ~* ?', [MAY_PROMISE]).select('s.customer_id', 's.created_at as at')
    : [];
  const rows = [...owed.map((row) => ({ ...row, key: row.calendar ? 'calendarAt' : 'quoteAt' })), ...unread.map((row) => ({ ...row, key: 'unreadAt' }))];
  for (const item of items) {
    const found = {};
    for (const row of rows) {
      const at = new Date(row.at);
      if (String(row.customer_id) === item.customerId && at > sinceOf(item)) found[row.key] = earlier(found[row.key], at);
    }
    if (Object.keys(found).length) held.set(String(item.id), found);
  }
  return held;
}

/**
 * Must the alert stay open although a person got in touch? `retiredAt`: the re-arm pass, judging a close already made;
 * only a promise made before that close can put the alert back, and an unread text never does.
 */
function waitsOnPromise(promise, retiredAt = null) {
  if (!promise) return false;
  const counts = (at) => Boolean(at) && (!retiredAt || at <= retiredAt);
  return counts(promise.calendarAt) || counts(promise.quoteAt) || (!retiredAt && Boolean(promise.unreadAt));
}

const SAME_PROBLEM_MS = 60 * 60000;

// The call's "next step" alert is covered by the alert its lead, missed call or voicemail raised after it, by the next step
// of the same customer's next call within the hour, or by the open follow-up list that names a promise of this call. Only
// one that asks for something covers it: never an FYI, nor a row of the activity log. (The call ids are
// live-call-early-summary.js hasExistingCallActionBell's.)
async function coveredCalls(conn, calls) {
  const { rows } = await conn.raw(`SELECT n.metadata->>'callSid' AS sid FROM notifications n
      JOIN call_log cl ON cl.twilio_call_sid = n.metadata->>'callSid'
    WHERE n.recipient_type = 'admin' AND n.category = 'live_call_next_step' AND cl.id = ANY(?::uuid[]) AND EXISTS (
      SELECT 1 FROM notifications o WHERE o.recipient_type = 'admin' AND o.id <> n.id
        AND o.metadata->>'severity' IS DISTINCT FROM 'fyi' AND o.metadata->>'feed' IS DISTINCT FROM 'activity' AND (
        (o.created_at >= n.created_at AND o.category IN ('lead', 'new_lead', 'missed_call', 'voicemail_callback')
          AND (o.metadata->>'callSid' = cl.twilio_call_sid OR cl.id::text IN (o.metadata->'payload'->>'callLogId', o.metadata->>'callLogId', o.metadata->'subject'->>'id')))
        OR (o.category = 'live_call_next_step' AND o.metadata->>'customerId' = n.metadata->>'customerId'
          AND o.created_at > n.created_at AND o.created_at <= n.created_at + ? * interval '1 millisecond')
        OR (o.done_at IS NULL AND starts_with(o.metadata->>'dedupeKey', 'followup-sla-rolling:') AND EXISTS (
          SELECT 1 FROM call_commitments cc WHERE cc.call_log_id = cl.id AND cc.status = 'open'
            AND COALESCE(o.metadata->'missed_commitment_ids', '[]'::jsonb) @> to_jsonb(cc.id::text)))))`,
  [calls.map((call) => call.id), SAME_PROBLEM_MS]);
  return new Set((rows || []).map((row) => row.sid));
}

/**
 * Text alerts that only repeat a follow-up alert: every item still open that we read out of the customer's text has rung
 * its own (sms_operational_followup; a settled item leaves that alert's list), and they sent no other text we have not
 * answered (an "Ok" to a text that asked nothing needs none). Once rung it counts even after someone marks it done, so the
 * text's alert never comes back for a request already handled.
 * @param {Array<{id: string, sid: string, customerId: string}>} items one text each
 * @returns {Promise<Set<string>>} the item ids
 */
async function textsWithOwnAlert(conn, items) {
  if (!items.length) return new Set();
  const { leavesNothingToAnswer } = require('./sms-closed-thread');
  const { operatorReplySql, smsDeliveredSql } = require('./staff-contact');
  const { withoutProactiveDraft } = require('./call-commitments');
  const { excludeUnresolvedSendReservations } = require('./messaging/review-ask-reservation');
  const { phoneIdentitySql } = require('./sms-response-policy');
  // Ours and theirs on the same two numbers: a text on another of our lines neither answers this one nor asked its question.
  const sameLine = (ours) => `${phoneIdentitySql(`${ours}.from_phone`)} = ${phoneIdentitySql('e.to_phone')} AND ${phoneIdentitySql(`${ours}.to_phone`)} = ${phoneIdentitySql('e.from_phone')}`;
  // The witnesses' own rule for a person's answer (admin-alert-contact-witnesses.js personWitnesses): it reached them.
  const answerBetween = excludeUnresolvedSendReservations(conn('sms_log as os').where('os.direction', 'outbound'), 'os')
    .whereRaw(operatorReplySql('os')).whereRaw(smsDeliveredSql('os')).modify(withoutProactiveDraft)
    .whereRaw(`os.customer_id = s.customer_id AND os.created_at > e.created_at AND os.created_at < s.created_at AND ${sameLine('os')}`).select(conn.raw('1'));
  const { rows } = await conn.raw(`SELECT s.twilio_sid AS sid, s.customer_id, (
      SELECT COALESCE(jsonb_agg(jsonb_build_object('message_body', e.message_body, 'metadata', COALESCE(e.metadata::jsonb, '{}'::jsonb), 'prior_outbound_body', (
        SELECT p.message_body FROM sms_log p WHERE p.customer_id = s.customer_id AND p.direction = 'outbound' AND ${sameLine('p')}
          AND p.status IN ('queued', 'sent', 'delivered') AND COALESCE(p.message_type, '') <> 'internal_alert'
          AND p.created_at < e.created_at AND p.created_at > e.created_at - interval '24 hours' ORDER BY p.created_at DESC LIMIT 1))), '[]'::jsonb)
      FROM sms_log e WHERE e.customer_id = s.customer_id AND e.direction = 'inbound' AND e.id <> s.id
        AND e.created_at > s.created_at - ? * interval '1 millisecond' AND NOT EXISTS (?)) AS others FROM sms_log s
    WHERE s.twilio_sid = ANY(?::text[]) AND s.direction = 'inbound'
      AND (SELECT bool_or(asked.rung) AND bool_and(asked.rung OR asked.status <> 'open') FROM (
        SELECT cc.status, EXISTS (
          SELECT 1 FROM notifications n WHERE n.recipient_type = 'admin' AND n.metadata->>'triggerKey' = 'sms_operational_followup'
            AND n.metadata->>'feed' IS DISTINCT FROM 'activity'
            AND (n.metadata->>'commitment_id' = cc.id::text OR COALESCE(n.metadata->'commitment_ids', '[]'::jsonb) @> to_jsonb(cc.id::text))) AS rung
        FROM call_commitments cc WHERE cc.sms_log_id = s.id AND cc.party = 'waves') asked)`,
  [THREAD_MS, answerBetween, items.map((item) => item.sid)]);
  const own = new Set((rows || []).filter((row) => row.others.every(leavesNothingToAnswer)).map((row) => `${row.sid}|${row.customer_id}`));
  return new Set(items.filter((item) => own.has(`${item.sid}|${item.customerId}`)).map((item) => String(item.id)));
}

/** @returns {Promise<Map<string, { ended: boolean, promisesKept: boolean, covered: boolean }>>} by Twilio call sid */
async function loadCallsSettled(conn, callSids) {
  const settled = new Map();
  if (!callSids.length) return settled;
  const { callEnded } = require('./live-call-upset-alert');
  const calls = await conn('call_log').whereIn('twilio_call_sid', callSids).select('id', 'twilio_call_sid', 'status', 'metadata');
  const promises = calls.length
    ? await conn('call_commitments').whereIn('call_log_id', calls.map((call) => call.id)).where({ party: 'waves' })
      .whereRaw(`NOT COALESCE(${require('./call-commitments').staleAiRowSql('call_commitments')}, false)`)
      .select('call_log_id', 'status', conn.raw(`${require('./promise-visit-done').visitBookedSql('call_commitments')} as booked`))
    : [];
  const covered = calls.length ? await coveredCalls(conn, calls) : new Set();
  for (const call of calls) {
    const own = promises.filter((row) => String(row.call_log_id) === String(call.id));
    settled.set(call.twilio_call_sid, { ended: callEnded(call), covered: covered.has(call.twilio_call_sid),
      promisesKept: own.length > 0 && own.every((row) => row.status === 'fulfilled' || row.booked) });
  }
  return settled;
}

module.exports = { loadOpenTextPromises, textsWithOwnAlert, waitsOnPromise, loadCallsSettled };
