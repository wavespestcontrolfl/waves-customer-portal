/**
 * Inbound spam-block check. Runs at the very top of the Twilio voice
 * and SMS webhooks — before customer resolution, before keyword routing,
 * before AI assistant routing.
 *
 * Reads `blocked_numbers`, logs every blocked attempt to
 * `blocked_call_attempts` for daily-digest pattern detection, and
 * returns the appropriate channel-specific TwiML for the caller to send.
 *
 * Fail-open: if the DB query errors, allow the call through. Better to
 * let a spammer reach Virginia than to block a real customer because
 * Postgres hiccupped.
 *
 * PR 1 ships only `hard_block` enforcement from the inbox UI; the other
 * enum values (silent_voicemail, ai_screen, sms_silent) are accepted
 * here but not yet writable from any UI surface.
 *
 * Voice calls with no manual block also consult the Marchex Clean Call
 * verdict (Twilio Marketplace `AddOns` webhook param). A Marchex BLOCK never
 * rejects a call: it is shadow-logged as a 'marchex_shadow' row, and the
 * after-call spam classifier reads it as vendor risk.
 */

const db = require('../models/db');
const logger = require('../services/logger');
const TWILIO_NUMBERS = require('../config/twilio-numbers');
const { normalizePhone, isValidNanpNumber } = require('../utils/phone');
const { knownCallerPhoneExists, voiceKnownCallerPhoneExists, customerPhoneLookupKey } = require('../utils/known-caller-phone');
const { applyOpenLeadPredicate } = require('../services/lead-statuses');
const { junkOpenLeadRingsLive } = require('../config/feature-gates');

const SILENT_VOICEMAIL_TTL_DAYS = 90;
const SILENT_VOICEMAIL_TTL_MS = SILENT_VOICEMAIL_TTL_DAYS * 86400 * 1000;

function isSilentVoicemailExpired(block, now = Date.now()) {
  if (!block || block.block_type !== 'silent_voicemail') return false;
  if (!block.blocked_at) return false;
  const ts = new Date(block.blocked_at).getTime();
  if (!Number.isFinite(ts)) return false;
  return (now - ts) > SILENT_VOICEMAIL_TTL_MS;
}

// Match the call log's mixed stored phone formats with toE164's full-country
// identity. Recovery queries use this same key for block checks and grouping.
// `column` is a trusted SQL column reference, never caller input.
function phoneKeySql(column) {
  const digits = `regexp_replace(COALESCE(${column}, ''), '[^0-9]', '', 'g')`;
  return `(CASE WHEN LEFT(BTRIM(COALESCE(${column}, '')), 1) = '+' THEN ${digits}`
    + ` WHEN LENGTH(${digits}) >= 10 THEN '1' || RIGHT(${digits}, 10)`
    + ` ELSE ${digits} END)`;
}
const PHONE_KEY_SQL = phoneKeySql('call_log.from_phone');

// A rejected /voice call may still receive a /call-status fallback row.
// Read existing block evidence without recording another blocked attempt.
// silent_voicemail is voice-routed to voicemail (never rejected/dropped), so
// exempt it here: unknown silent_voicemail calls reach missed-call-bell's
// screen_quiet path (keeping Activity-only audit rows with 0 push) and a known
// customer who bypassed silent_voicemail keeps their normal missed-call bell.
function whereNotBlockedCall(query) {
  return query
    .whereRaw(`NOT EXISTS (SELECT 1 FROM blocked_numbers b WHERE b.number = '+' || ${PHONE_KEY_SQL} AND b.block_type IS DISTINCT FROM 'silent_voicemail')`)
    .whereRaw(`NOT EXISTS (SELECT 1 FROM blocked_call_attempts b WHERE b.number = '+' || ${PHONE_KEY_SQL} AND b.twilio_sid = call_log.twilio_call_sid AND b.channel = 'voice' AND b.block_type NOT IN ('marchex_shadow', 'silent_voicemail'))`);
}

const TWIML_HARD_BLOCK_VOICE =
  '<?xml version="1.0" encoding="UTF-8"?><Response><Reject reason="rejected"/></Response>';
const TWIML_HANGUP_VOICE =
  '<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>';
const TWIML_SILENT_SMS = '<Response></Response>';

// Phone numbers are PII and must never reach plain-text logs in full — log
// the masked form; the audit table and Twilio console (via SID) keep the
// full numbers for enforcement and follow-up.
function maskPhone(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  return digits.length >= 4 ? `***${digits.slice(-4)}` : '***';
}

/**
 * Extract the Marchex Clean Call verdict from Twilio's Marketplace `AddOns`
 * webhook param. Returns `{ recommendation, reason }` or null when the
 * add-on didn't run or the payload is malformed (fail-open, like the rest
 * of this module).
 */
function parseMarchexVerdict(addOnsRaw) {
  if (!addOnsRaw) return null;
  try {
    const addOns = typeof addOnsRaw === 'string' ? JSON.parse(addOnsRaw) : addOnsRaw;
    const marchex = addOns?.results?.marchex_cleancall;
    if (!marchex || marchex.status !== 'successful') return null;
    // Marchex nests its payload one level deeper than the add-on envelope.
    const verdict = marchex.result?.result || marchex.result;
    if (!verdict || typeof verdict.recommendation !== 'string') return null;
    return {
      recommendation: verdict.recommendation.toUpperCase(),
      reason: verdict.reason || null,
    };
  } catch (err) {
    logger.warn(`[spam-block] Unparseable AddOns payload (ignoring): ${err.message}`);
    return null;
  }
}

/**
 * @param {object} args
 * @param {string} args.from        — caller E.164 (Twilio `From`)
 * @param {string} [args.to]        — our endpoint E.164 (Twilio `To`)
 * @param {'voice'|'sms'} args.channel
 * @param {string} [args.twilioSid] — MessageSid for SMS, CallSid for voice
 * @param {string|object} [args.addOns] — Twilio Marketplace `AddOns` webhook
 *                                        param (voice only); carries the
 *                                        Marchex Clean Call spam verdict
 * @param {boolean} [args.recordAttempt=true] — whether to write the
 *        blocked_call_attempts audit row. Callers pass false for a Twilio
 *        REDELIVERY of an already-seen SID so the same blocked attempt isn't
 *        logged twice (the block decision/TwiML is still returned normally).
 * @returns {Promise<{blocked: boolean, twiml?: string, blockType?: string}>}
 */
async function recordBlockedAttempt({ from, to, channel, blockType, twilioSid, signalsJson, label = 'Audit' }) {
  try {
    await db('blocked_call_attempts').insert({
      number: from,
      our_endpoint_id: to || null,
      channel,
      block_type: blockType,
      twilio_sid: twilioSid || null,
      signals: signalsJson,
    });
  } catch (err) {
    logger.error(`[spam-block] ${label} insert failed: ${err?.code || err?.name || 'error'}`);
  }
}

async function handleSilentVoicemailBlock({ from, to, channel, twilioSid, signalsJson, recordAttempt }) {
  if (channel !== 'voice') return { blocked: false };
  try {
    if (await voiceKnownCallerPhoneExists(db, from)) {
      logger.info(`[spam-block] Bypassed silent_voicemail for known customer ${maskPhone(from)} (sid=${twilioSid || 'n/a'})`);
      return { blocked: false };
    }
    // The number was marked junk before this person became a lead: a number with an open lead cannot be marked junk.
    if (junkOpenLeadRingsLive() && (await hasActiveStaffOrOpenLead(db, from)).lead) {
      logger.info(`[spam-block] Bypassed silent_voicemail for an open lead ${maskPhone(from)} (sid=${twilioSid || 'n/a'})`);
      return { blocked: false };
    }
  } catch (err) {
    logger.warn(`[spam-block] Known-caller check failed for silent_voicemail (failing open): ${err?.code || err?.name || 'error'}`);
    return { blocked: false };
  }
  if (recordAttempt) await recordBlockedAttempt({ from, to, channel, blockType: 'silent_voicemail', twilioSid, signalsJson });
  logger.info(`[spam-block] Routing voice from ${maskPhone(from)} → ${maskPhone(to)} to silent_voicemail (sid=${twilioSid || 'n/a'})`);
  return { blocked: false, silentVoicemail: true, blockType: 'silent_voicemail' };
}

async function checkInboundBlock({ from, to, channel, twilioSid, addOns, signals = null, recordAttempt = true }) {
  // `signals` (optional, voice only): the caller's pre-parsed spam evidence
  // ({ stir_verstat, addons }) — persisted on the audit row because a blocked
  // call never reaches the call_log insert that captures these for allowed
  // calls, and a false-positive review needs the evidence that drove the block.
  const signalsJson = signals ? JSON.stringify(signals) : null;
  if (!from) return { blocked: false };

  let block;
  try {
    block = await db('blocked_numbers').where({ number: from }).first();
  } catch (err) {
    logger.error(`[spam-block] DB query failed (failing open): ${err.message}`);
    return { blocked: false };
  }
  if (isSilentVoicemailExpired(block)) block = null;
  if (!block) {
    // No manual block — consult the Marchex Clean Call verdict that the
    // Marketplace add-on attaches to inbound voice webhooks.
    if (channel === 'voice') {
      const marchex = parseMarchexVerdict(addOns);
      // Confirm the Marchex Clean Call add-on is attached + producing verdicts:
      // if these lines never appear in the logs, the Marketplace add-on isn't
      // installed/enabled on the voice number (or isn't returning a result), so
      // the shadow-block above can never fire. Low volume (voice only).
      if (marchex) {
        logger.info(`[spam-block] Marchex verdict for voice from ${maskPhone(from)}: ${marchex.recommendation || 'n/a'} (sid=${twilioSid || 'n/a'})`);
      }
      if (marchex && marchex.recommendation === 'BLOCK') {
        // Shadow only — surface the verdict AND persist it as a
        // 'marchex_shadow' row so accuracy can be judged from the DB (not just
        // ephemeral logs). A later report cross-references these would-block
        // numbers against leads/customers for a true false-positive rate. The
        // call itself is always allowed through. Best-effort; a write failure
        // never blocks.
        logger.info(`[spam-block] Marchex would block voice from ${maskPhone(from)} → ${maskPhone(to)} (shadow; sid=${twilioSid || 'n/a'}; reason=${marchex.reason || 'n/a'})`);
        if (recordAttempt) {
          try {
            await db('blocked_call_attempts').insert({
              number: from,
              our_endpoint_id: to || null,
              channel,
              block_type: 'marchex_shadow',
              twilio_sid: twilioSid || null,
              signals: signalsJson,
            });
          } catch (err) {
            logger.error(`[spam-block] Shadow audit insert failed: ${err.message}`);
          }
        }
        return { blocked: false };
      }
    }
    return { blocked: false };
  }
  if (block.block_type === 'silent_voicemail') {
    return handleSilentVoicemailBlock({ from, to, channel, twilioSid, signalsJson, recordAttempt });
  }

  // Silent audit — never notify, never create a conversation row. Skipped on
  // a redelivery (recordAttempt=false) so a retried block isn't logged twice.
  if (recordAttempt) {
    await recordBlockedAttempt({ from, to, channel, blockType: block.block_type, twilioSid, signalsJson });
  }

  let twiml;
  if (channel === 'voice') {
    if (block.block_type === 'hard_block') {
      twiml = TWIML_HARD_BLOCK_VOICE;
    } else {
      // silent_voicemail and ai_screen both hang up in PR 1 — the silent-
      // voicemail recorder and AI screener flows land in later PRs.
      twiml = TWIML_HANGUP_VOICE;
    }
  } else {
    // sms_silent (and any future SMS block_type) returns an empty Response
    // so Twilio sends nothing back to the caller and no row hits sms_log.
    twiml = TWIML_SILENT_SMS;
  }

  logger.info(`[spam-block] Blocked ${channel} from ${maskPhone(from)} → ${maskPhone(to)} (sid=${twilioSid || 'n/a'}; type=${block.block_type})`);
  return { blocked: true, twiml, blockType: block.block_type };
}

async function hasActiveStaffOrOpenLead(dbLike, phone) {
  const key = customerPhoneLookupKey(phone);
  if (!key) return { staff: false, lead: false };
  const keys = key.length === 10 ? [key, `1${key}`] : [key];
  const phoneDigitsExpr = dbLike.raw("regexp_replace(COALESCE(phone, ''), '[^0-9]', '', 'g')");
  const [tech, openLead] = await Promise.all([
    dbLike('technicians').where({ employment_status: 'active' }).whereNotNull('phone').whereIn(phoneDigitsExpr, keys).first('id'),
    applyOpenLeadPredicate(dbLike('leads')).whereNull('deleted_at').whereIn(phoneDigitsExpr, keys).first('id'),
  ]);
  return { staff: Boolean(tech), lead: Boolean(openLead) };
}

async function validateSilentVoicemailTarget(phone, dbLike) {
  if (!isValidNanpNumber(phone)) return { ok: false, code: 'invalid_number', message: 'Not a valid US or Canada phone number.' };
  const number = normalizePhone(phone);
  if (!number || TWILIO_NUMBERS.isInternalNumber(number)) return { ok: false, code: 'internal_number', message: 'Waves and staff numbers cannot be marked junk.' };
  if (await knownCallerPhoneExists(dbLike, number)) return { ok: false, code: 'customer_number', message: 'This number belongs to a customer and cannot be marked junk.' };
  const { staff, lead } = await hasActiveStaffOrOpenLead(dbLike, number);
  if (staff) return { ok: false, code: 'staff_number', message: 'Staff numbers cannot be marked junk.' };
  if (lead) return { ok: false, code: 'lead_number', message: 'This number belongs to an open lead and cannot be marked junk.' };
  return { ok: true, number };
}

function silentVoicemailUpsertSql(autoBlocked) {
  // Never overwrite hard_block, sms_silent, or ai_screen (all are stronger
  // restrictions, and overwriting sms_silent would silently un-block SMS).
  const pred = autoBlocked
    ? `blocked_numbers.block_type = 'silent_voicemail' AND (blocked_numbers.auto_blocked = true OR blocked_numbers.blocked_at < NOW() - INTERVAL '${SILENT_VOICEMAIL_TTL_DAYS} days')`
    : `blocked_numbers.block_type = 'silent_voicemail'`;
  return `INSERT INTO blocked_numbers (number, block_type, blocked_by, reason, auto_blocked, blocked_at)
    VALUES (?, 'silent_voicemail', ?, ?, ?, ?)
    ON CONFLICT (number) DO UPDATE
      SET blocked_by = EXCLUDED.blocked_by, reason = EXCLUDED.reason,
          auto_blocked = EXCLUDED.auto_blocked, blocked_at = EXCLUDED.blocked_at, updated_at = EXCLUDED.blocked_at
      WHERE ${pred}
    RETURNING block_type, auto_blocked`;
}

// Atomic manual/hard-block upsert shared by Messages inbox and Calls tab.
async function upsertHardBlockNumber({ number, blockType = 'hard_block', blockedBy = null, reason = null, dbLike = db }) {
  const now = new Date();
  if (blockType === 'hard_block') {
    const res = await dbLike.raw(
      `INSERT INTO blocked_numbers (number, block_type, blocked_by, reason, auto_blocked, blocked_at)
       VALUES (?, 'hard_block', ?, ?, false, ?)
       ON CONFLICT (number) DO UPDATE
         SET block_type = 'hard_block', blocked_by = EXCLUDED.blocked_by,
             reason = COALESCE(EXCLUDED.reason, blocked_numbers.reason),
             auto_blocked = false, blocked_at = EXCLUDED.blocked_at, updated_at = EXCLUDED.blocked_at
         WHERE blocked_numbers.block_type <> 'hard_block'
       RETURNING (xmax = 0) AS created`,
      [number, blockedBy || null, reason || null, now],
    );
    const row = res?.rows?.[0];
    return row ? { created: Boolean(row.created), upgraded: !row.created } : { alreadyBlocked: true };
  }
  const inserted = await dbLike('blocked_numbers').insert({
    number, block_type: blockType, blocked_by: blockedBy || null, reason: reason || null, auto_blocked: false, blocked_at: now,
  }).onConflict('number').ignore();
  return { alreadyBlocked: !inserted };
}

// Shared safety-checked 90d silent-voicemail writer (1-tap Junk + verbatim bot auto-flag).
// Fail-closed on safety checks; preserves hard_block / sms_silent / ai_screen atomically in SQL.
async function upsertSilentVoicemailNumber({ phone, blockedBy = null, reason = null, autoBlocked = false, dbLike = db }) {
  const checked = await validateSilentVoicemailTarget(phone, dbLike);
  if (!checked.ok) return checked;
  const { number } = checked;
  const res = await dbLike.raw(silentVoicemailUpsertSql(Boolean(autoBlocked)), [
    number, autoBlocked ? null : (blockedBy || null), reason || null, Boolean(autoBlocked), new Date(),
  ]);
  if (res?.rows?.length) return { ok: true, number, blockType: 'silent_voicemail', written: true };
  const current = await dbLike('blocked_numbers').where({ number }).first('block_type');
  const blockType = current?.block_type || 'hard_block';
  return { ok: true, number, blockType, preservedHardBlock: blockType === 'hard_block', preservedStronger: blockType !== 'silent_voicemail', preservedManual: blockType === 'silent_voicemail' };
}

module.exports = {
  checkInboundBlock,
  whereNotBlockedCall,
  upsertSilentVoicemailNumber,
  upsertHardBlockNumber,
  isSilentVoicemailExpired,
  SILENT_VOICEMAIL_TTL_DAYS,
  PHONE_KEY_SQL,
  phoneKeySql,
};
