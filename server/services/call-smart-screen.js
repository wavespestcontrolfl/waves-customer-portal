'use strict';

/**
 * Smart Risk Shield pre-connect caller screening (owner 2026-12-08 "smart lookup"):
 *   - GATE_CALL_SCREEN_SMART_SIGNALS ($0/mo; requires GATE_CALL_PRECONNECT_SCREEN):
 *       1. Expands safe bypasses across ALL press-1 screening (including STIR-B):
 *          customers (5 phone slots, checked by webhook), Waves/staff lines,
 *          active technicians, live leads, Google Ask Maps allowlist (+18334101092),
 *          remembered callers (30s+ talk or >10s real voicemail), and staff-replied
 *          inbound SMS threads (never automated auto-reply/missed-call text-back).
 *       2. Screens unknown callers matching $0 behavioral/network risk signals:
 *          - active 7-digit NANP thousand-block (>=2 other silent unknown numbers in 30d)
 *          - repeat silent caller (>=2 prior terminal silent hang-ups in 60d)
 *          - cross-line silent caller (>=1 prior silent hang-up on a different Waves line in 60d)
 *          - prior undelivered/failed non-landline outbound SMS in 90d
 *            (excluding 30006/30007, internal_alert, landline/fixedVoip, active non_mobile)
 *          - toll-free caller (800/833/844/855/866/877/888, excluding Google Ask Maps)
 *          - cached nonFixedVoip in phone_line_types (within 180 days)
 *   - GATE_CALL_SCREEN_VOIP_LOOKUP (~$0.48-$0.80/mo; requires both gates above):
 *       Runs Twilio Lookup v2 line_type_intelligence ONLY on cache miss/expiry for
 *       non-bypassed callers not already flagged by STIR-B or $0 signals, with a hard
 *       800ms fail-open timeout and 180-day caching in phone_line_types. Screens ONLY
 *       'nonFixedVoip' (never 'landline' or 'fixedVoip'). Never spends on a cache error.
 *
 * Every read fails OPEN (no challenge) on timeout or error, and logs codes only (no PII).
 */
const db = require('../models/db');
const logger = require('./logger');
const TWILIO_NUMBERS = require('../config/twilio-numbers');
const { phoneKeySql } = require('../middleware/spam-block');
const { KNOWN_CALLER_PHONE_COLS } = require('../utils/known-caller-phone');
const { whereNotSandboxCall } = require('./voice-agent/relay-protocol');
const {
  callerKey,
  technicianRows,
  liveLeadRows,
  rememberedRows,
  confirmedSpamRows,
  onBoundedConnection,
  ACCEPTED_AT_SQL,
  NO_SPEECH_SQL,
  AI_OUTCOMES,
} = require('./press1-screen-all-unknown');
const lineTypeValidator = require('./messaging/validators/line-type');

const DEFAULT_GOOGLE_ASK_MAPS_NUMBERS = Object.freeze(['+18334101092']);
const TOLL_FREE_NPA = new Set(['800', '833', '844', '855', '866', '877', '888']);
// Regional SWFL / Tampa Bay / Heartland area codes exempt from the out-of-area
// virtual-VoIP + STIR-C voicemail route (owner 2026-12-18 "fix both", Fable 5.2).
const REGIONAL_FL_AREA_CODES = Object.freeze(new Set(['941', '239', '813', '727', '656', '863']));
const LINE_TYPE_CACHE_TTL_DAYS = 180;
const THOUSAND_BLOCK_DAYS = 30;
const THOUSAND_BLOCK_MIN_PEERS = 2;
const SILENT_CALLER_DAYS = 60;
const REPEAT_SILENT_MIN = 2;
const UNDELIVERED_SMS_DAYS = 90;
const STAFF_SMS_REPLY_DAYS = 180;
const VOIP_LOOKUP_TIMEOUT_MS = 800;
// Exclude 'failed' and 'busy' so carrier/routing failures never look like silent robocalls.
const TERMINAL_SILENT_STATUSES = Object.freeze(['completed', 'no-answer', 'canceled']);
const CONFIRMED_SENT_SMS_STATUSES = Object.freeze(['sent', 'delivered']);
const RELAY_SESSION_KEY_SQL = "NOT EXISTS (SELECT 1 FROM jsonb_object_keys(CASE WHEN jsonb_typeof(metadata) = 'object' THEN metadata ELSE '{}'::jsonb END) AS k WHERE k LIKE 'relay\\_%')";
const inFlightVoipLookups = new Set();

function googleAskMapsAllowlistKeys(env = process.env) {
  const raw = String(env.GOOGLE_ASK_MAPS_ALLOWLIST_NUMBERS || '').trim();
  const list = raw ? raw.split(',').map((s) => s.trim()).filter(Boolean) : DEFAULT_GOOGLE_ASK_MAPS_NUMBERS;
  const keys = new Set();
  for (const num of list) {
    const k = callerKey(num);
    if (k.length >= 10) keys.add(k);
  }
  return keys;
}

function isGoogleAskMapsAllowlisted(from, env = process.env) {
  const key = callerKey(from);
  return key.length >= 10 && googleAskMapsAllowlistKeys(env).has(key);
}

function isNanpKey(key) {
  return key.length === 11 && key.startsWith('1');
}

function isOutOfAreaNanpKey(key) {
  return isNanpKey(key) && !REGIONAL_FL_AREA_CODES.has(key.slice(1, 4));
}

function isStirAttestationC(stirVerstat) {
  return /-C$/.test(String(stirVerstat || ''));
}

function isTollFreeCaller(from, env = process.env) {
  const key = callerKey(from);
  if (!isNanpKey(key)) return false;
  if (googleAskMapsAllowlistKeys(env).has(key)) return false;
  return TOLL_FREE_NPA.has(key.slice(1, 4));
}

function toCacheE164(from, key) {
  if (isNanpKey(key)) return `+${key}`;
  if (String(from || '').trim().startsWith('+') && key.length >= 10) return `+${key}`;
  return lineTypeValidator._internals.normalizeE164(from);
}

// Inbound text from caller + confirmed sent/delivered staff outbound reply
// on the SAME Waves line after the inbound text (never auto_reply or queued/null).
function staffRepliedSmsRows(key) {
  const l10 = key.slice(-10);
  return db('sms_log as inb')
    .select(db.raw('1'))
    .where('inb.direction', 'inbound')
    .whereRaw('inb.created_at >= NOW() - make_interval(days => ?)', [STAFF_SMS_REPLY_DAYS])
    .whereRaw("right(regexp_replace(inb.from_phone, '\\D', '', 'g'), 10) = ?", [l10])
    .whereRaw(`${phoneKeySql('inb.from_phone')} = ?`, [key])
    .whereExists(function hasManualReply() {
      this.select(db.raw('1'))
        .from('sms_log as outb')
        .where('outb.direction', 'outbound')
        .whereRaw('outb.created_at >= inb.created_at')
        .whereRaw('outb.created_at >= NOW() - make_interval(days => ?)', [STAFF_SMS_REPLY_DAYS])
        .whereRaw(`${phoneKeySql('outb.to_phone')} = ?`, [key])
        .whereRaw(`${phoneKeySql('outb.from_phone')} = ${phoneKeySql('inb.to_phone')}`)
        .whereNotNull('outb.admin_user_id')
        .where('outb.message_type', 'manual')
        .whereIn('outb.status', CONFIRMED_SENT_SMS_STATUSES);
    });
}

// Base query for prior terminal unknown inbound silent hang-ups (no staff answer,
// no Sandy/AI session, no routing failure, never passed press-1, <=3s recording and no words).
function silentInboundCallQuery(days, excludeCallSid = null) {
  const statusPlaceholders = TERMINAL_SILENT_STATUSES.map(() => '?').join(', ');
  const aiPlaceholders = AI_OUTCOMES.map(() => '?').join(', ');
  const q = whereNotSandboxCall(db('call_log'))
    .where('direction', 'inbound')
    .whereNull('customer_id')
    .whereRaw('created_at >= NOW() - make_interval(days => ?)', [days])
    .whereRaw(
      `(COALESCE(status, '') IN (${statusPlaceholders}) OR (metadata->>'ended_at' IS NOT NULL AND COALESCE(status, '') NOT IN ('failed', 'busy')))`,
      TERMINAL_SILENT_STATUSES,
    )
    .whereRaw(`${ACCEPTED_AT_SQL} IS NULL`)
    .whereRaw("COALESCE(answered_by, '') <> 'human'")
    .whereRaw(`COALESCE(call_outcome, '') NOT IN (${aiPlaceholders})`, AI_OUTCOMES)
    .whereRaw(RELAY_SESSION_KEY_SQL)
    .whereRaw("COALESCE(metadata->>'preconnect_screen', '') <> 'passed'")
    .whereRaw('COALESCE(recording_duration_seconds, 0) <= 3')
    .whereRaw("(recording_duration_seconds IS NOT NULL OR COALESCE(duration_seconds, 0) <= 45 OR COALESCE(answered_by, '') = 'voicemail' OR COALESCE(metadata->>'preconnect_screen', '') IN ('failed', 'abandoned'))")
    .whereRaw(
      "(transcription IS NULL OR regexp_replace(COALESCE(transcription, ''), ?, '', 'gi') !~ '[[:alnum:]]')",
      [NO_SPEECH_SQL],
    );
  if (excludeCallSid) q.whereRaw('twilio_call_sid IS DISTINCT FROM ?', [excludeCallSid]);
  return q;
}

// Active 7-digit NANP thousand-block (NPA-NXX-X): count distinct OTHER unknown
// non-lead, non-customer callers in the same 7-digit prefix with a silent hang-up in 30d.
function thousandBlockPeersQuery(key, excludeCallSid) {
  const prefix7 = key.slice(1, 8);
  const keyExpr = phoneKeySql('call_log.from_phone');
  const customerSlotMatch = KNOWN_CALLER_PHONE_COLS.map((c) => `${phoneKeySql(`cu.${c}`)} = ${keyExpr}`).join(' OR ');
  return silentInboundCallQuery(THOUSAND_BLOCK_DAYS, excludeCallSid)
    .select(db.raw(`COUNT(DISTINCT ${keyExpr})::int`))
    .whereRaw(`${keyExpr} LIKE ?`, [`1${prefix7}___`])
    .whereRaw(`${keyExpr} <> ?`, [key])
    .whereNotExists(function notLead() {
      this.select(db.raw('1'))
        .from('leads as ld')
        .whereNull('ld.deleted_at')
        .whereRaw("right(regexp_replace(COALESCE(ld.phone, ''), '\\D', '', 'g'), 10) = right(regexp_replace(COALESCE(call_log.from_phone, ''), '\\D', '', 'g'), 10)")
        .whereRaw(`${phoneKeySql('ld.phone')} = ${keyExpr}`);
    })
    .whereNotExists(function notKnownCustomerSlot() {
      this.select(db.raw('1'))
        .from('customers as cu')
        .whereNull('cu.deleted_at')
        .whereRaw(`(${customerSlotMatch})`);
    });
}

function repeatSilentCountQuery(key, excludeCallSid) {
  return silentInboundCallQuery(SILENT_CALLER_DAYS, excludeCallSid)
    .select(db.raw('COUNT(*)::int'))
    .whereRaw("right(regexp_replace(from_phone, '\\D', '', 'g'), 10) = ?", [key.slice(-10)])
    .whereRaw(`${phoneKeySql('from_phone')} = ?`, [key]);
}

function crossLineSilentRows(key, toKey, excludeCallSid) {
  return silentInboundCallQuery(SILENT_CALLER_DAYS, excludeCallSid)
    .select(db.raw('1'))
    .whereRaw("right(regexp_replace(from_phone, '\\D', '', 'g'), 10) = ?", [key.slice(-10)])
    .whereRaw(`${phoneKeySql('from_phone')} = ?`, [key])
    .whereNotNull('to_phone')
    .whereRaw(`${phoneKeySql('to_phone')} <> ''`)
    .whereRaw(`${phoneKeySql('to_phone')} <> ?`, [toKey]);
}

// Prior undelivered/failed outbound SMS in 90d, excluding landlines, fixedVoip,
// carrier-filter/landline errors (30006/30007), internal alerts, and non_mobile suppressions.
function undeliveredNonLandlineSmsRows(key, e164) {
  return db('sms_log as s')
    .select(db.raw('1'))
    .where('s.direction', 'outbound')
    .whereRaw('s.created_at >= NOW() - make_interval(days => ?)', [UNDELIVERED_SMS_DAYS])
    .whereRaw(`${phoneKeySql('s.to_phone')} = ?`, [key])
    .whereIn('s.status', ['undelivered', 'failed'])
    .whereRaw("COALESCE(s.message_type, '') <> 'internal_alert'")
    .whereRaw("COALESCE(s.metadata->>'twilio_error_code', '') NOT IN ('30006', '30007', '21610')")
    .whereNotExists(function notLandlineCache() {
      this.select(db.raw('1'))
        .from('phone_line_types as plt')
        .where('plt.phone', e164)
        .whereIn('plt.line_type', ['landline', 'fixedVoip']);
    })
    .whereNotExists(function notNonMobileSuppressed() {
      this.select(db.raw('1'))
        .from('messaging_suppression as ms')
        .where('ms.phone', e164)
        .where('ms.active', true)
        .where('ms.reason', 'non_mobile');
    });
}

function buildSmartEvaluationSelect({ key, e164, toKey, callSid, includeSignals }) {
  const cols = [
    db.raw('EXISTS (?) AS tech', [technicianRows(key)]),
    db.raw('EXISTS (?) AS lead', [liveLeadRows(key)]),
    db.raw('EXISTS (?) AS remembered', [rememberedRows(key)]),
    db.raw('EXISTS (?) AS staff_replied_sms', [staffRepliedSmsRows(key)]),
    db.raw('EXISTS (?) AS prior_spam', [confirmedSpamRows(key)]),
  ];
  if (!includeSignals) return cols;
  cols.push(
    isNanpKey(key)
      ? db.raw('(?) AS thousand_block_peers', [thousandBlockPeersQuery(key, callSid)])
      : db.raw('0::int AS thousand_block_peers'),
    db.raw('(?) AS repeat_silent_count', [repeatSilentCountQuery(key, callSid)]),
    toKey
      ? db.raw('EXISTS (?) AS cross_line_silent', [crossLineSilentRows(key, toKey, callSid)])
      : db.raw('FALSE AS cross_line_silent'),
    e164
      ? db.raw('EXISTS (?) AS undelivered_sms', [undeliveredNonLandlineSmsRows(key, e164)])
      : db.raw('FALSE AS undelivered_sms'),
    e164
      ? db.raw('(SELECT line_type FROM phone_line_types WHERE phone = ? LIMIT 1) AS cached_line_type', [e164])
      : db.raw('NULL::text AS cached_line_type'),
    e164
      ? db.raw('(SELECT COALESCE(checked_at >= NOW() - make_interval(days => ?), FALSE) FROM phone_line_types WHERE phone = ? LIMIT 1) AS cached_line_fresh', [LINE_TYPE_CACHE_TTL_DAYS, e164])
      : db.raw('FALSE AS cached_line_fresh'),
  );
  return cols;
}

function pickZeroDollarSignal(row, from) {
  if (row.prior_spam) return 'prior_spam';
  if (Number(row.thousand_block_peers || 0) >= THOUSAND_BLOCK_MIN_PEERS) return 'thousand_block';
  if (Number(row.repeat_silent_count || 0) >= REPEAT_SILENT_MIN) return 'repeat_silent';
  if (row.cross_line_silent) return 'cross_line_silent';
  if (row.undelivered_sms) return 'undelivered_sms';
  if (isTollFreeCaller(from)) return 'toll_free';
  if (row.cached_line_fresh && row.cached_line_type === 'nonFixedVoip') return 'cached_voip';
  return null;
}

const TIMEOUT_SENTINEL = Symbol('voip_lookup_timeout');

// Hard 800ms fail-open Twilio Lookup v2 check for virtual-VoIP ('nonFixedVoip').
// Even when the call fails open at 800ms, a late resolution still populates the
// 180-day phone_line_types cache so the number is never billed twice.
async function liveNonFixedVoipCheck(e164, { timeoutMs = VOIP_LOOKUP_TIMEOUT_MS } = {}) {
  if (!e164 || inFlightVoipLookups.has(e164)) return false;
  inFlightVoipLookups.add(e164);
  let timer;
  const lookupPromise = Promise.resolve()
    .then(() => lineTypeValidator.lookupLineType(e164))
    .catch((err) => {
      logger.warn(`[preconnect-screen] live VoIP lookup error (failing open): ${err?.code || err?.name || 'error'}`);
      return null;
    });
  // Retain the in-flight claim until cacheLineType settles so overlapping calls
  // cannot slip between lookup completion and cache upsert, without blocking caller.
  lookupPromise
    .then((lineType) => (lineType ? lineTypeValidator.cacheLineType(e164, lineType).catch(() => {}) : null))
    .finally(() => { inFlightVoipLookups.delete(e164); });
  const timeoutPromise = new Promise((resolve) => {
    timer = setTimeout(() => resolve(TIMEOUT_SENTINEL), timeoutMs);
  });
  const result = await Promise.race([lookupPromise, timeoutPromise]).finally(() => clearTimeout(timer));
  if (result === TIMEOUT_SENTINEL) {
    logger.warn('[preconnect-screen] live VoIP lookup exceeded 800ms limit (failing open)');
    return false;
  }
  return result === 'nonFixedVoip';
}

// Replay a stored Smart Risk Shield challenge or voicemail route on a Twilio
// redelivery so one call never gets two answers or incurs a second lookup.
// Fails open on error.
async function storedSmartDecision(callSid) {
  try {
    const row = await onBoundedConnection((connection, left) => db('call_log')
      .connection(connection)
      .where('twilio_call_sid', callSid)
      .timeout(left, { cancel: true })
      .first(
        db.raw("metadata->>'preconnect_screen_smart' AS decision"),
        db.raw("metadata->>'preconnect_screen_reason' AS reason"),
      ));
    if (!row || row === 'timeout') return { gated: false, routeVoicemail: false, reason: null };
    if (row.decision === 'voicemail') {
      return { gated: false, routeVoicemail: true, reason: row.reason || 'voip_stir_c' };
    }
    if (row.decision === 'gated') {
      return { gated: true, routeVoicemail: false, reason: row.reason || null };
    }
    return { gated: false, routeVoicemail: false, reason: null };
  } catch (err) {
    logger.warn(`[preconnect-screen] stored smart decision read failed (failing open): ${err?.code || err?.name || 'error'}`);
    return { gated: false, routeVoicemail: false, reason: null };
  }
}

async function readSmartSignalsRow(params) {
  try {
    const row = await onBoundedConnection((connection, left) => db
      .select(buildSmartEvaluationSelect(params))
      .connection(connection)
      .timeout(left, { cancel: true })
      .first());
    if (row === 'timeout') {
      logger.warn('[preconnect-screen] smart screen read ran past its limit (failing open, no challenge)');
      return null;
    }
    return row || null;
  } catch (err) {
    // Code only: Knex error text echoes bound phone values.
    logger.warn(`[preconnect-screen] smart screen read failed (failing open, no challenge): ${err?.code || err?.name || 'error'}`);
    return null;
  }
}

function isBypassedRow(row) {
  return Boolean(row.tech || row.lead || row.remembered || row.staff_replied_sms);
}

async function resolveSmartSignalHit(row, { from, e164, voipLookupOn, voipCVoicemailEligible = false }) {
  const cachedVoip = Boolean(row.cached_line_fresh && row.cached_line_type === 'nonFixedVoip');
  if (voipCVoicemailEligible && cachedVoip) {
    return { bypassed: false, hit: true, reason: 'voip_stir_c', routeVoicemail: true };
  }
  const freeReason = pickZeroDollarSignal(row, from);
  if (freeReason) return { bypassed: false, hit: true, reason: freeReason };
  const freshCache = Boolean(row.cached_line_type && row.cached_line_fresh);
  if (!voipLookupOn || !e164 || freshCache) return { bypassed: false, hit: false, reason: null };
  const isVoip = await liveNonFixedVoipCheck(e164);
  if (isVoip && voipCVoicemailEligible) {
    return { bypassed: false, hit: true, reason: 'voip_stir_c', routeVoicemail: true };
  }
  return { bypassed: false, hit: isVoip, reason: isVoip ? 'live_voip' : null };
}

/**
 * Evaluate expanded safe bypasses + $0 Smart Risk Shield signals + optional live
 * Lookup v2 for a caller with no customer match.
 * @returns {Promise<{ bypassed: boolean, hit: boolean, reason: string|null, routeVoicemail?: boolean }>}
 */
async function evaluateSmartScreen(opts) {
  const {
    from, to, callSid, attestationB, stirVerstat,
    voipLookupOn, voipCVoicemailOn = false, bypassOnly,
  } = opts || {};
  const key = callerKey(from);
  if (key.length < 10) return { bypassed: false, hit: false, reason: null };
  if (TWILIO_NUMBERS.isInternalNumber(from) || isGoogleAskMapsAllowlisted(from)) {
    return { bypassed: true, hit: false, reason: null };
  }
  const e164 = toCacheE164(from, key);
  const includeSignals = !attestationB && !bypassOnly;
  const row = await readSmartSignalsRow({ key, e164, toKey: to ? callerKey(to) : '', callSid, includeSignals });
  if (!row || isBypassedRow(row)) return { bypassed: true, hit: false, reason: null };
  if (!includeSignals) {
    return { bypassed: false, hit: false, reason: row.prior_spam ? 'prior_spam' : null };
  }
  const voipCVoicemailEligible = Boolean(
    voipCVoicemailOn && isStirAttestationC(stirVerstat) && isOutOfAreaNanpKey(key),
  );
  return resolveSmartSignalHit(row, { from, e164, voipLookupOn, voipCVoicemailEligible });
}

module.exports = {
  evaluateSmartScreen,
  storedSmartDecision,
  isGoogleAskMapsAllowlisted,
  isTollFreeCaller,
  isOutOfAreaNanpKey,
  isStirAttestationC,
  liveNonFixedVoipCheck,
  DEFAULT_GOOGLE_ASK_MAPS_NUMBERS,
  REGIONAL_FL_AREA_CODES,
  LINE_TYPE_CACHE_TTL_DAYS,
  THOUSAND_BLOCK_DAYS,
  THOUSAND_BLOCK_MIN_PEERS,
  SILENT_CALLER_DAYS,
  REPEAT_SILENT_MIN,
  UNDELIVERED_SMS_DAYS,
  STAFF_SMS_REPLY_DAYS,
  VOIP_LOOKUP_TIMEOUT_MS,
};
