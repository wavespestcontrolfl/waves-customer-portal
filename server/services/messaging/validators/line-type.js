/**
 * Proactive line-type guard (validator) — the proactive counterpart to the
 * reactive 30006 suppression in PR #2160.
 *
 * Before the FIRST SMS to a number, look up its line type (Twilio Lookup
 * line_type_intelligence) and block landlines, so we never waste a send + the
 * 30006 bounce that the reactive path would otherwise catch after the fact.
 *
 * Cost control (this adds a paid Lookup, ~$0.008, so it is conservative):
 *   - GATED dark behind GATE_PROACTIVE_LINETYPE_LOOKUP — zero lookups until the
 *     owner enables it.
 *   - Positioned LAST in the send pipeline, so we only pay for a lookup when the
 *     message would otherwise actually send (suppression / consent
 *     blocks short-circuit first).
 *   - Every result is cached in phone_line_types (phone-keyed → works for
 *     customers, leads, and service-contact numbers alike), so each number is
 *     looked up at most once, ever.
 *   - A detected landline also gets a non_mobile suppression row, so subsequent
 *     sends short-circuit at check_suppression — before this validator runs.
 *   - Fails OPEN: any lookup/cache error allows the send (never block on infra).
 *
 * 'landline' and 'fixedVoip' are treated as non-SMS-capable (mirrored by the
 * appointment path's isLandline, which shares NON_SMS_LINE_TYPES). fixedVoip
 * is a home-phone VoIP line (Comcast/Xfinity Voice, Spectrum Voice) — Twilio
 * rejects SMS to these with 30006, proven 2026-08-06 when an estimate link
 * bounced off a Comcast fixedVoip and the lead never saw it. nonFixedVoip
 * (Google Voice-style) IS SMS-capable and stays allowed, as do tollFree /
 * mobile; anything else non-deliverable is still caught reactively by the
 * 30006 path.
 */

const db = require('../../../models/db');
const logger = require('../../logger');
const { isEnabled } = require('../../../config/feature-gates');
const { recordNonMobileSuppression } = require('./suppression');

// The fixedVoip block ships with its own revert: LINETYPE_BLOCK_FIXED_VOIP set
// to false/0/off narrows the set back to landline-only WITHOUT disabling the
// whole proactive validator (GATE_PROACTIVE_LINETYPE_LOOKUP stays the master
// kill switch). Escape hatch for the tail case of an SMS-capable number Twilio
// still labels fixedVoip; recovery for an already-blocked number is the
// phone-edit path, which clears both the cache row and the suppression.
const BLOCK_FIXED_VOIP = !['false', '0', 'off'].includes(String(process.env.LINETYPE_BLOCK_FIXED_VOIP || '').toLowerCase());
const NON_SMS_LINE_TYPES = new Set(BLOCK_FIXED_VOIP ? ['landline', 'fixedVoip'] : ['landline']);

function maskPhone(p) {
  const d = String(p || '').replace(/\D/g, '');
  return d ? `***${d.slice(-4)}` : 'unknown';
}

// Mirror send_customer_message's normalizeRecipient so a cache key is identical
// whether it's written by this validator (which gets an already-normalized
// input.to) or by the appointment path's isLandline (which passes a raw phone).
// Normalizing here, in the cache layer, keeps both callers' keys in lockstep.
function normalizeE164(phone) {
  if (!phone) return null;
  const trimmed = String(phone).trim();
  if (!trimmed) return null;
  const digits = trimmed.replace(/\D/g, '');
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`;
  if (trimmed.startsWith('+')) return trimmed;
  return trimmed;
}

// Returns a discriminated result: { state: 'hit', lineType } | { state: 'miss' }
// | { state: 'error' }. A read ERROR must NOT be treated as a miss — proceeding
// to a paid Lookup we then can't cache would make EVERY send incur a lookup if
// the table is missing/unreadable (e.g. migration not yet landed, or access
// breaks after the gate is enabled).
async function readCachedLineType(phone) {
  const key = normalizeE164(phone);
  if (!key) return { state: 'miss' };
  try {
    const row = await db('phone_line_types').where({ phone: key }).first('line_type');
    return row ? { state: 'hit', lineType: row.line_type } : { state: 'miss' };
  } catch (err) {
    if (!/relation .* does not exist|phone_line_types/i.test(err.message)) {
      logger.warn(`[line-type] cache read failed: ${err.message}`);
    }
    return { state: 'error' };
  }
}

// Best-effort: never throws (callers treat caching as advisory). Quietly no-ops
// when the table doesn't exist yet (pre-migration deploy window).
async function cacheLineType(phone, lineType) {
  const key = normalizeE164(phone);
  if (!key || !lineType) return;
  try {
    await db('phone_line_types')
      .insert({ phone: key, line_type: lineType, checked_at: db.fn.now() })
      .onConflict('phone')
      .merge({ line_type: lineType, checked_at: db.fn.now() });
  } catch (err) {
    if (!/relation .* does not exist|phone_line_types/i.test(err.message)) {
      logger.warn(`[line-type] cache write failed: ${err.message}`);
    }
  }
}

async function lookupLineType(phone) {
  try {
    const config = require('../../../config');
    if (!config.twilio || !config.twilio.accountSid || !config.twilio.authToken) return null;
    const twilio = require('twilio');
    const client = twilio(config.twilio.accountSid, config.twilio.authToken);
    const lookup = await client.lookups.v2.phoneNumbers(phone).fetch({ fields: 'line_type_intelligence' });
    return (lookup.lineTypeIntelligence && lookup.lineTypeIntelligence.type) || null;
  } catch (err) {
    logger.warn(`[line-type] Twilio Lookup failed for ${maskPhone(phone)} — allowing send`);
    return null;
  }
}

function blockResult(lineType) {
  return {
    ok: false,
    code: 'NON_MOBILE_SMS_RECIPIENT',
    reason: `Recipient is a ${lineType === 'fixedVoip' ? 'fixed-VoIP home phone' : 'landline'} (proactive line-type lookup) — SMS not deliverable`,
  };
}

/**
 * @param {import('../policy').SendCustomerMessageInput} input
 * @returns {Promise<{ ok: boolean, code?: string, reason?: string }>}
 */
async function checkLineType(input, _policy, _contactState) {
  if (!isEnabled('proactiveLineTypeLookup')) return { ok: true };
  if (!input || input.channel !== 'sms') return { ok: true };
  if (!['customer', 'lead', 'applicant'].includes(input.audience)) return { ok: true };
  const phone = input.to;
  if (!phone) return { ok: true };

  // Cache read. An error fails OPEN without a paid lookup — we couldn't cache the
  // result anyway, so looking up would just burn money on every send.
  const cached = await readCachedLineType(phone);
  if (cached.state === 'error') return { ok: true };
  if (cached.state === 'hit') {
    return NON_SMS_LINE_TYPES.has(cached.lineType) ? blockResult(cached.lineType) : { ok: true };
  }
  // Cache-only callers (e.g. post-call SMS wrap-up) still block cached landlines/fixedVoip
  // above without incurring a paid Twilio Lookup on a cache miss.
  if (input.skipPaidLineTypeLookup === true) return { ok: true };

  // Confirmed cache miss — the one-time Twilio Lookup.
  const lineType = await lookupLineType(phone);
  if (!lineType) return { ok: true }; // fail open — never block on a lookup failure

  await cacheLineType(phone, lineType);

  if (NON_SMS_LINE_TYPES.has(lineType)) {
    // Landlines persist a suppression so future sends short-circuit at
    // check_suppression (earlier in the pipeline). fixedVoip deliberately does
    // NOT: check_suppression runs before this validator, so a persisted row
    // would outlive LINETYPE_BLOCK_FIXED_VOIP=false and keep already-seen
    // numbers blocked after a rollback. fixedVoip enforcement lives entirely
    // in the (toggle-aware) NON_SMS_LINE_TYPES check against the cached line
    // type — same one-lookup-ever economics, revert lifts it everywhere.
    if (lineType === 'landline') {
      await recordNonMobileSuppression({ phone, source: 'proactive_lookup_landline' }).catch(() => {});
    }
    logger.info(`[line-type] Skipping SMS to ${maskPhone(phone)} — ${lineType} (proactive lookup)`);
    return blockResult(lineType);
  }
  return { ok: true };
}

// Cache-only verdict for a caller that must know BEFORE enrolling whether
// checkLineType would block this number: true only when the proactive check is
// on and the cached line type is in NON_SMS_LINE_TYPES. Never a paid Lookup; a
// confirmed cache miss is false (checkLineType still runs at send time). A read
// error throws (no phone in the message) so the caller skips rather than guesses.
async function cachedLineTypeBlocks(phone) {
  if (!isEnabled('proactiveLineTypeLookup') || !phone) return false;
  const cached = await readCachedLineType(phone);
  if (cached.state === 'error') throw new Error('line-type cache read failed');
  return cached.state === 'hit' && NON_SMS_LINE_TYPES.has(cached.lineType);
}

module.exports = {
  checkLineType,
  cachedLineTypeBlocks,
  // Shared phone-keyed line-type cache — also consumed by appointment-reminders'
  // isLandline so the two landline checks share one Lookup per number.
  readCachedLineType,
  cacheLineType,
  // Single source of truth for which Lookup line types cannot receive SMS —
  // the appointment path's isLandline consumes this so the proactive validator
  // and the reminder skip-to-email logic can never disagree.
  NON_SMS_LINE_TYPES,
  // Exported for callers that need an explicit pre-send landline check outside
  // the gated validator (voicemail lead text-back) — same cache, same Lookup.
  lookupLineType,
  // The blocked verdict for a known non-SMS type — read-only callers (the Auto
  // Pay setup-link delivery preflight) report the same reason the send would.
  blockResult,
  _internals: { lookupLineType, normalizeE164, NON_SMS_LINE_TYPES },
};
