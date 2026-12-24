'use strict';

// When the two texting-consent alerts close by themselves (admin-alert-relevance.js classes sms_opt_out and
// sms_wrong_number; owner 2026-12-24):
//   sms-opt-out:<MessageSid>       the customer's own START cleared that number after this opt-out.
//   sms-wrong-number:<MessageSid>  the number the text came from is suppressed now, whoever suppressed it.
// Both read the number from our own records of the message; the alert row never holds a phone number.

const logger = require('./logger');
const { toE164 } = require('../utils/phone');

const OPT_OUT_PREFIX = 'sms-opt-out:';
const WRONG_NUMBER_PREFIX = 'sms-wrong-number:';
// clearSuppression's stamp for a START read by the webhook, never a staff or system clear.
const OWN_START_SOURCE = 'cleared_by:twilio\\_webhook\\_%';

function metaOf(row) {
  if (row.metadata && typeof row.metadata === 'object') return row.metadata;
  try { return JSON.parse(row.metadata) || {}; } catch { return {}; }
}

const sidsFor = (rows, prefix) => [...new Set(rows.map(metaOf)
  .filter((meta) => String(meta.dedupeKey || '').startsWith(prefix) && meta.messageSid)
  .map((meta) => String(meta.messageSid)))];

async function restartedSids(sids, conn) {
  if (!sids.length) return [];
  const rows = await conn('inbound_sms_optout_receipts as r').join('messaging_suppression as s', 's.phone', 'r.phone')
    .whereIn('r.message_sid', sids).where('s.active', false)
    .whereRaw('s.cleared_at > r.applied_at').whereRaw('s.source LIKE ?', [OWN_START_SOURCE])
    .select('r.message_sid');
  return rows.map((row) => row.message_sid);
}

async function suppressedSids(sids, conn) {
  if (!sids.length) return [];
  const texts = await conn('sms_log').where({ direction: 'inbound' }).whereIn('twilio_sid', sids).select('twilio_sid', 'from_phone');
  if (!texts.length) return [];
  const blocked = await conn('messaging_suppression').where({ active: true })
    .whereIn('phone', texts.map((text) => toE164(text.from_phone)).filter(Boolean)).select('phone');
  const phones = new Set(blocked.map((row) => row.phone));
  return texts.filter((text) => phones.has(toE164(text.from_phone))).map((text) => text.twilio_sid);
}

// A failed read judges nothing: the alerts stay open for the next sweep.
async function loadSmsConsentData(rows, data, conn) {
  try {
    data.smsRestarted = new Set(await restartedSids(sidsFor(rows, OPT_OUT_PREFIX), conn));
    data.smsSuppressed = new Set(await suppressedSids(sidsFor(rows, WRONG_NUMBER_PREFIX), conn));
  } catch (err) {
    data.smsRestarted = new Set();
    data.smsSuppressed = new Set();
    logger.warn(`[alert-relevance] texting-consent read failed (${err?.code || err?.name || 'error'})`);
  }
}

const optOutSettled = (s) => (s.smsRestarted?.has(String(s.meta.messageSid)) ? 'They texted START, so texts are back on' : null);
const wrongNumberSettled = (s) => (s.smsSuppressed?.has(String(s.meta.messageSid)) ? 'Texts to this number are off' : null);

module.exports = { OPT_OUT_PREFIX, WRONG_NUMBER_PREFIX, loadSmsConsentData, optOutSettled, wrongNumberSettled };
