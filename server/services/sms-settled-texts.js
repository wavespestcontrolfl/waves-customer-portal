'use strict';

/**
 * People send one thought as several texts ("My kitchen" / "has ants again" / "can you come Friday?"). The suggested reply
 * waits until a customer has been quiet for 90 seconds, then answers everything they sent in that time as one message
 * (docs/design/decisions/2027-01-01-suggested-replies-wait-for-the-last-text.md).
 *
 * Every text waits on its own and looks at the record when its time is up: a newer one means that text's own wait answers for
 * both. The wait lives in memory, so a restart loses that suggestion; the text and its alert do not depend on it.
 */
const db = require('../models/db');
const logger = require('./logger');
const { isSmsReaction, hasSchedulingIntent } = require('./sms-intent');
const { excludeUnresolvedSendReservations } = require('./messaging/review-ask-reservation');
const { excludeRecruitingSmsLog } = require('../utils/recruiting-thread-scope');

const QUIET_MS = 90 * 1000;
const LOOKBACK_MS = 30 * 60 * 1000;
// The cards estimate-conversion-agent.js writes, and the house-voice card (sms-suggest-mode.js SUGGEST_WORKFLOW).
const CARD_WORKFLOWS = ['estimate_conversion_sms', 'service_scheduling_sms', 'customer_sms_triage', 'sms_house_voice_suggest'];

const last10 = (phone) => String(phone || '').replace(/\D/g, '').slice(-10);
const samePhone = (column) => `RIGHT(REGEXP_REPLACE(COALESCE(${column}, ''), '[^0-9]', '', 'g'), 10) = ?`;
const quiet = () => new Promise((resolve) => { setTimeout(resolve, QUIET_MS).unref?.(); });
// A heart or a thumbs-up starts no draft of its own, and a photo sent alone has no words.
const hasWords = (row) => Boolean(String(row.message_body || '').trim()) && !isSmsReaction(row.message_body);

/** A newer text makes an older suggestion on the conversation wrong. The send check refuses it already; this takes it off the screen. */
async function retireOlderCards({ from, smsLogId }) {
  const cards = await db('agent_decisions as ad').join('sms_log as s', 'ad.sms_log_id', 's.id')
    .whereIn('ad.workflow', CARD_WORKFLOWS).where({ 'ad.status': 'pending_review' }).whereNotNull('ad.suggested_message')
    .whereRaw(samePhone('s.from_phone'), [last10(from)])
    .whereRaw('s.created_at < (SELECT created_at FROM sms_log WHERE id = ?)', [smsLogId])
    .select('ad.id');
  const { supersedeStaleDecision } = require('./sms-suggest-mode');
  for (const card of cards) await supersedeStaleDecision({ decisionId: card.id });
}

/** The customer's texts up to this one, each within 90 seconds of the next, back to the last thing we sent. Oldest first. */
function textsTogether(rows, at) {
  const together = [rows[at]];
  for (let i = at - 1; i >= 0 && rows[i].direction === 'inbound'; i -= 1) {
    if (together[0].created_at - rows[i].created_at > QUIET_MS) break;
    together.unshift(rows[i]);
  }
  return together.filter((row) => row === rows[at] || hasWords(row));
}

/** The turn that ends with the text at `at`, read as one message, or null when the customer wrote again after it. */
function settledTurn(rows, at) {
  if (at < 0 || rows.slice(at + 1).some((row) => row.direction === 'inbound' && hasWords(row))) return null;
  const { mediaCountFromMetadata } = require('./sms-gratitude-context');
  const together = textsTogether(rows, at);
  return {
    body: together.map((row) => String(row.message_body).trim()).join(' '),
    joinedIds: together.slice(0, -1).map((row) => row.id),
    hasMedia: together.some((row) => mediaCountFromMetadata(row.metadata) !== 0), // unreadable counts as a photo
  };
}

/** What the customer said once they stopped, or null when a newer text or a person's reply has taken over. */
async function settledText({ from, smsLogId }) {
  const phone = last10(from);
  const rows = await excludeRecruitingSmsLog(excludeUnresolvedSendReservations(db('sms_log')))
    .where((q) => q.whereRaw(samePhone('from_phone'), [phone]).orWhereRaw(samePhone('to_phone'), [phone]))
    .whereRaw('created_at >= (SELECT created_at FROM sms_log WHERE id = ?) - (? * interval \'1 millisecond\')', [smsLogId, LOOKBACK_MS])
    .orderBy('created_at').orderBy('id').select('id', 'direction', 'message_body', 'metadata', 'created_at');
  const turn = settledTurn(rows, rows.findIndex((row) => row.id === smsLogId));
  if (!turn) return null;
  const answer = await require('./sms-suggest-mode').threadHasLiveAnswer(db, { threadLast10: phone, inboundSmsLogId: smsLogId });
  return answer && answer !== 'newer_inbound' ? null : turn; // a newer inbound here can only be a reaction or a photo
}

/** The webhook's way in to the suggested reply. An unknown sender's template costs nothing and does not wait. */
async function suggestWhenSettled(args) {
  const { processInboundSms } = require('./estimate-conversion-agent');
  if (!args.customer?.id || !args.smsLogId || last10(args.from).length !== 10) return processInboundSms(args);
  await retireOlderCards(args).catch((err) => logger.warn(`[sms-settled-texts] older suggestions were not retired (${err.message})`));
  await quiet();
  const settled = await settledText(args);
  return settled ? processInboundSms({ ...args, body: settled.body, joinedIds: settled.joinedIds }) : null;
}

/** The webhook's way in to the practice drafter, which can also show staff a card or send (sms-suggest-mode.js, sms-auto-send.js). */
async function practiceWhenSettled({ customer, from, body, smsLogId, hasMedia }) {
  let settled = { body, hasMedia: false };
  if (smsLogId) {
    await quiet();
    settled = await settledText({ from, smsLogId });
  }
  if (!settled) return null;
  return require('./sms-shadow-drafter').draftShadowReply({
    inboundMessage: settled.body,
    fromPhone: from,
    customer,
    smsLogId,
    joinedIds: settled.joinedIds,
    // A "no reply needed" text is drafted too: knowing when not to reply is judged as well.
    intent: require('./estimate-conversion-agent').classifyCustomerSmsTriageIntent(settled.body, { customer }),
    schedulingIntent: hasSchedulingIntent(settled.body),
    source: 'live_webhook',
    hasMedia: hasMedia || settled.hasMedia,
  });
}

module.exports = { suggestWhenSettled, practiceWhenSettled, settledTurn, QUIET_MS };
