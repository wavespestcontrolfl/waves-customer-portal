'use strict';

/**
 * Automatic first reply for genuine unknown cold-text service inquiries on
 * non-spoke Waves lines (owner 2026-12-14 "do auto text", Fable 5.2 advised,
 * dark behind GATE_COLD_TEXT_AUTO_REPLY).
 *
 * Invariants: dark by default; non-spoke A2P Waves lines only; fail-closed on
 * sms-solicitation-v5 (`kind='legitimate'`, `solicitation=false`, `method='model'`);
 * reuses classifier blast guards + affirmative quote-ask split (1-seg GSM-7,
 * unsigned "Waves"); never marks inbound read or suppresses bells; atomic
 * claim-first with 5/ET-day cap, prior-contact race recheck, and
 * threadHasLiveAnswer interlock at provider handoff; immediate send or never.
 */

const crypto = require('crypto');
const db = require('../models/db');
const logger = require('./logger');
const TWILIO_NUMBERS = require('../config/twilio-numbers');
const { coldTextAutoReplyLive } = require('../config/feature-gates');
const { isSolicitationPitch } = require('./sms-solicitation-detector');
const {
  CLASSIFIER_VERSION,
  hasConsumerBlastStructure,
  CONSUMER_BLAST_LINK_RE,
  CONSUMER_BLAST_OPT_OUT_FOOTER_RE,
} = require('./sms-solicitation-classifier');
const { etDateString, parseETDateTime } = require('../utils/datetime-et');
const { knownCallerPhoneExists } = require('../utils/known-caller-phone');
const { hasAutoLinkedSmsContact } = require('./sms-household-link');
const { excludeUnresolvedSendReservations } = require('./messaging/review-ask-reservation');

const ENTRY_POINT = 'cold_text_auto_reply';
const CLAIM_TABLE = 'cold_text_auto_reply_sends';
const DAILY_CAP_ET = 5;
const MIN_MODEL_CONFIDENCE = 0.7;
const HUB_DOMAIN = 'wavespestcontrol.com';

// US/NANP 10-digit non-toll-free E.164 sender only (excludes 800/833/844/855/866/877/888).
const ELIGIBLE_NANP_SENDER_RE = /^\+1(?!8(?:00|33|44|55|66|77|88))[2-9]\d{2}[2-9]\d{6}$/;

// Strict 1-segment GSM-7 copy (straight ASCII apostrophe ', unsigned "Waves").
const INFO_REPLY_BODY = "Hi, it's Waves! We got your text. Reply with your name and street address so we can help.\n\nReply STOP to opt out.";
const QUOTE_REPLY_BODY = "Hi, it's Waves! Reply with your name and street address, or request a quote here: wavespestcontrol.com/quote\n\nReply STOP to opt out.";

// Concrete pest/lawn topic terms (excludes ambiguous singular "bug" in software/personal texts).
const SERVICE_INQUIRY_RE = /\b(?:pest(?:s|\s+control)?|lawn(?:\s+care)?|turf|grass|weed(?:s|\s+control)?|fertiliz(?:er|ing|ation)|mosquito(?:es|s)?|termite(?:s)?|wdo|rodent(?:s)?|rat|rats|mice|mouse|ant|ants|fire\s+ants?|ghost\s+ants?|roach(?:es)?|cockroach(?:es)?|palmetto\s+bug(?:s)?|bed\s*bug(?:s)?|chinch\s+bug(?:s)?|bugs|wasp(?:s)?|hornet(?:s)?|yellow\s+jacket(?:s)?|flea(?:s)?|tick|ticks|spider(?:s)?|silverfish|grub(?:s)?|fungus|shrub(?:s)?|ornamental(?:s)?|exterminat(?:or|ion|e|ing)|waves\s+assessment|quarterly\s+(?:service|pest|plan)|monthly\s+(?:service|pest|lawn)|one[\s-]?time\s+(?:service|pest|treatment)|looking\s+for\s+(?:pest|lawn|services?))\b/i;

// Service-request or homeowner-problem context so unrelated texts (e.g. software bugs) never trigger a reply.
const REQUEST_CONTEXT_RE = /\b(?:need|looking\s+for|want|question\s+about|do\s+you|can\s+you|could\s+you|are\s+you|hi\s+waves|hello\s+waves|interested\s+in|help|services?|treat(?:ment|ing|s)?|spray(?:ing)?|quote(?:s)?|estimate(?:s)?|pric(?:e|es|ing)|cost(?:s)?|how\s+much|schedule|book|inspect(?:ion)?|assessment|come\s+out|take\s+care\s+of|get\s+rid\s+of|everywhere|home|house|yard|property|place|kitchen|garage|attic|lanai|porch|patio|problem|issue|infest(?:ation|ed)?|nest|hive)\b/i;

// Affirmative pricing/quote intent only (normalizes smart apostrophes; rejects negated or existing-quote statements).
const AFFIRMATIVE_QUOTE_RE = /\b(?:(?:need|want|get|give|send|request|looking\s+for|asking\s+for|can\s+i\s+get|could\s+i\s+get|like)\s+(?:a\s+|an\s+|some\s+)?(?:quote|quotes|estimate|estimates|pric(?:e|es|ing)|rates?)|how\s+much\s+(?:is|are|for|do|would|does|to)|what(?:'s|\s+is|\s+are)\s+(?:your|the)\s+(?:pric(?:e|es|ing)|cost|costs|rate|rates)|(?:pest|lawn|quarterly|monthly|one[\s-]?time|rodent|termite|mosquito)\s+(?:quote|estimate|pric(?:e|ing)|rates?))\b/i;
const NEGATED_OR_EXISTING_QUOTE_RE = /\b(?:(?:no|not|don't|do\s+not|without|skip|never)\s+(?:\w+\s+){0,3}(?:quote|quotes|estimate|estimates|pric(?:e|es|ing)|cost|costs|rate|rates)|(?:already\s+have|already\s+got|received|my|the)\s+(?:a\s+|an\s+)?(?:quote|estimate))\b/i;

// Additional cold-reply partner/vendor exclusions on top of classifier blast guards.
const EXTRA_FOOTER_RE = /\b(?:reply|text|send)\s+["']?(?:stop|end|quit|unsubscribe|no)["']?\b|\bto\s+(?:unsubscribe|opt[\s-]?out|be\s+removed)\b/i;
const VENDOR_PARTNER_RE = /\b(?:this\s+is\s+\w+\s+(?:with|from)|we\s+(?:built|redesigned|designed)\s+your\s+website|payroll\s+software|advertising\s+opportunit|local\s+business\s+america|fencing\s+leads|referral\s+partner|networking\s+group|fibi)\b/i;

const errCode = (err) => String((err && (err.code || err.name)) || 'error').slice(0, 32);
const sha256 = (value) => crypto.createHash('sha256').update(String(value || ''), 'utf8').digest('hex');
const collectNumbers = (entries) => (entries || []).map((e) => e?.number).filter(Boolean).map(String);

function excludedInternalLines(registry) {
  return [
    registry.tollFree?.number,
    ...collectNumbers(registry.fieldTech),
    ...collectNumbers(registry.unassigned),
    typeof registry.techVoiceNumber === 'function' ? registry.techVoiceNumber() : null,
    typeof registry.internalAlertLine === 'function' ? registry.internalAlertLine()?.number : null,
  ].filter(Boolean).map(String);
}

function eligibleNonSpokeLineSet(registry = TWILIO_NUMBERS) {
  const hubTracking = (registry.domainTracking || []).filter(
    (d) => String(d?.domain || '').toLowerCase() === HUB_DOMAIN,
  );
  const allowed = new Set([
    ...collectNumbers(Object.values(registry.locations || {})),
    ...(registry.mainLine?.number ? [String(registry.mainLine.number)] : []),
    ...collectNumbers(hubTracking),
    ...collectNumbers(Object.values(registry.gbpTracking || {})),
    ...collectNumbers(Object.values(registry.paidTracking || {})),
    ...(registry.tracking?.vanWrap?.number ? [String(registry.tracking.vanWrap.number)] : []),
  ]);
  for (const num of excludedInternalLines(registry)) allowed.delete(num);
  return allowed;
}

function isEligibleColdTextLine(toPhone, registry = TWILIO_NUMBERS) {
  return Boolean(toPhone && typeof toPhone === 'string' && eligibleNonSpokeLineSet(registry).has(toPhone.trim()));
}

function isColdReplyBlast(body) {
  const text = String(body || '').trim();
  if (!text) return true;
  return hasConsumerBlastStructure(text)
    || CONSUMER_BLAST_LINK_RE.test(text)
    || CONSUMER_BLAST_OPT_OUT_FOOTER_RE.test(text)
    || EXTRA_FOOTER_RE.test(text)
    || VENDOR_PARTNER_RE.test(text);
}

function isVerifiedCleanSpamVerdict(solicitation) {
  return Boolean(
    solicitation
    && solicitation.version === CLASSIFIER_VERSION
    && solicitation.solicitation === false
    && solicitation.kind === 'legitimate'
    && solicitation.method === 'model'
    && Number(solicitation.confidence) >= MIN_MODEL_CONFIDENCE,
  );
}

const normalizeQuotes = (text) => String(text || '').replace(/[\u2018\u2019]/g, "'");

function selectReplyVariant(body) {
  const norm = normalizeQuotes(body);
  if (AFFIRMATIVE_QUOTE_RE.test(norm) && !NEGATED_OR_EXISTING_QUOTE_RE.test(norm)) {
    return { variant: 'quote_link', body: QUOTE_REPLY_BODY };
  }
  return { variant: 'info_ask', body: INFO_REPLY_BODY };
}

function hasKnownRelationship(input) {
  return Boolean(input.customer || input.knownCallerRecord || input.knownCallerLookupFailed || input.complianceEligible);
}

function hasExcludedSignal(input) {
  return Boolean(
    input.staffSender || input.smsReaction || input.courtesyOnly || input.complianceCommand
    || input.recruitingReply || input.recruitingLedgerEvidence || input.recruitingLedgerLookupFailed,
  );
}

function senderAndLineSkipReason(input, registry) {
  const data = input || {};
  if (!isEligibleColdTextLine(data.to, registry)) return 'ineligible_line';
  if (!ELIGIBLE_NANP_SENDER_RE.test(String(data.from || ''))) return 'ineligible_sender';
  if (typeof registry.isInternalNumber === 'function' && registry.isInternalNumber(data.from)) return 'internal_sender';
  if (hasKnownRelationship(data)) return 'known_or_prior_contact';
  if (hasExcludedSignal(data)) return 'excluded_signal';
  return Number(data.mediaCount || 0) > 0 ? 'has_media' : null;
}

function precheckColdTextInput(input, { registry = TWILIO_NUMBERS } = {}) {
  const senderReason = senderAndLineSkipReason(input, registry);
  if (senderReason) return { ok: false, reason: senderReason };
  const text = String(input?.body || '').trim();
  if (!text) return { ok: false, reason: 'empty_body' };
  if (input?.solicitationEnforced || !isVerifiedCleanSpamVerdict(input?.solicitation)) return { ok: false, reason: 'spam_unverified' };
  if (isSolicitationPitch(text)) return { ok: false, reason: 'solicitation_pitch' };
  if (isColdReplyBlast(text)) return { ok: false, reason: 'consumer_blast' };
  const norm = normalizeQuotes(text);
  if (!SERVICE_INQUIRY_RE.test(norm) || !REQUEST_CONTEXT_RE.test(norm)) return { ok: false, reason: 'no_service_inquiry' };
  return { ok: true, ...selectReplyVariant(norm) };
}

const startOfTodayET = (now = new Date()) => parseETDateTime(`${etDateString(now)}T00:00:00`);

async function claimColdTextSlot(conn, { phoneDigits, toLine, variant, now = new Date() }) {
  const dayStart = startOfTodayET(now);
  return conn.transaction(async (trx) => {
    await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [CLAIM_TABLE]);
    const [{ n }] = await trx(CLAIM_TABLE).where('created_at', '>=', dayStart).count({ n: '*' });
    if (Number(n) >= DAILY_CAP_ET) return { claimed: false, reason: 'daily_cap' };
    const inserted = await trx(CLAIM_TABLE)
      .insert({ phone_digits: phoneDigits, to_line: toLine, variant, outcome: 'claimed' })
      .onConflict('phone_digits')
      .ignore()
      .returning('phone_digits');
    return Array.isArray(inserted) && inserted.length ? { claimed: true } : { claimed: false, reason: 'already_claimed' };
  });
}

async function releaseClaim(conn, phoneDigits) {
  try { await conn(CLAIM_TABLE).where({ phone_digits: phoneDigits }).del(); }
  catch (err) { logger.warn(`[cold-text-auto-reply] claim_release_failed code=${errCode(err)}`); }
}

async function stampClaimOutcome(conn, phoneDigits, patch) {
  try { await conn(CLAIM_TABLE).where({ phone_digits: phoneDigits }).update(patch); }
  catch (err) { logger.warn(`[cold-text-auto-reply] claim_update_failed code=${errCode(err)}`); }
}

async function checkThreadFreshness(conn, { phoneDigits, inboundSmsLogId, inboundAt, excludeOwnReservation = false, threadCheckFn = null }) {
  if (!inboundSmsLogId && !inboundAt) return 'missing_inbound_anchor';
  const check = threadCheckFn || require('./sms-suggest-mode').threadHasLiveAnswer;
  const stale = await check(conn, {
    threadLast10: phoneDigits,
    customerId: null,
    inboundCreatedAt: inboundAt || null,
    inboundSmsLogId: inboundSmsLogId || null,
    excludeReservationMessageType: excludeOwnReservation ? ENTRY_POINT : null,
  });
  return stale ? `thread_${stale}` : null;
}

function earlierInboundQuery(conn, { phoneDigits, inboundSmsLogId, inboundAt }) {
  const q = excludeUnresolvedSendReservations(conn('sms_log').where({ direction: 'inbound' }))
    .whereRaw("RIGHT(REGEXP_REPLACE(COALESCE(from_phone, ''), '[^0-9]', '', 'g'), 10) = ?", [phoneDigits])
    .whereRaw("COALESCE(message_type, '') NOT LIKE 'job\\_%'")
    .whereRaw("COALESCE(metadata->'spam_verdict'->>'enforced', 'false') <> 'true'");
  if (inboundSmsLogId) q.whereNot('id', inboundSmsLogId);
  else if (inboundAt) q.where('created_at', '<', inboundAt);
  return q.first('id');
}

async function findPriorContactRace(conn, args) {
  const { from, phoneDigits, inboundSmsLogId, inboundAt, excludeOwnReservation = false, isRecruitingPhoneFn = null, threadCheckFn = null } = args;
  const recruitingCheck = isRecruitingPhoneFn || require('../utils/recruiting-thread-scope').isRecruitingPhone;
  const last10Expr = (col) => `RIGHT(REGEXP_REPLACE(COALESCE(${col}, ''), '[^0-9]', '', 'g'), 10) = ?`;
  const [hasCust, hasLead, hasRecruit, hasVmClaim, hasLeadAuto, hasOutSms, hasOutAudit, hasPrevIn, staleThread] = await Promise.all([
    knownCallerPhoneExists(conn, from).then((hit) => hit || hasAutoLinkedSmsContact(conn, from)),
    conn('leads').whereNull('deleted_at').whereRaw(last10Expr('phone'), [phoneDigits]).first('id'),
    recruitingCheck(from),
    conn('voicemail_sms_claims').where((w) => w.where({ phone: from }).orWhereRaw(last10Expr('phone'), [phoneDigits])).first('phone'),
    conn('lead_auto_reply_sends').where({ phone_digits: phoneDigits }).first('phone_digits'),
    excludeUnresolvedSendReservations(conn('sms_log').where({ direction: 'outbound' }))
      .whereRaw(last10Expr('to_phone'), [phoneDigits]).first('id'),
    conn('messaging_audit_log').where({ channel: 'sms', to_hash: sha256(from) }).whereNotNull('sent_at').first('id'),
    earlierInboundQuery(conn, { phoneDigits, inboundSmsLogId, inboundAt }),
    checkThreadFreshness(conn, { phoneDigits, inboundSmsLogId, inboundAt, excludeOwnReservation, threadCheckFn }),
  ]);
  const hit = [
    [hasCust, 'race_customer_exists'],
    [hasLead, 'race_lead_exists'],
    [hasRecruit, 'race_recruiting_phone'],
    [hasVmClaim, 'race_voicemail_claim'],
    [hasLeadAuto, 'race_lead_auto_reply'],
    [hasOutSms, 'race_prior_outbound_sms'],
    [hasOutAudit, 'race_prior_audit_sms'],
    [hasPrevIn, 'race_prior_inbound_sms'],
    [staleThread, staleThread],
  ].find(([flag]) => Boolean(flag));
  return hit ? hit[1] : null;
}

function isKeepClaimSuppression(result) {
  const code = String(result?.code || '').toUpperCase();
  const providerCode = String(result?.providerErrorCode || result?.raw?.code || '');
  return providerCode === '21610' || /^SUPPRESSED(?:_|$)/.test(code) || code === 'OPTED_OUT' || code === 'TWILIO_21610';
}

function logDecision(decision, fields) {
  const parts = Object.entries(fields).filter(([, v]) => v != null && v !== '').map(([k, v]) => `${k}=${v}`);
  logger.info(`[cold-text-auto-reply] decision=${decision}${parts.length ? ` ${parts.join(' ')}` : ''}`);
}

async function dispatchColdText(ctx) {
  const { conn, from, to, body, sendFn } = ctx;
  const send = sendFn || require('./messaging/send-customer-message').sendCustomerMessage;
  const preSendCheck = async ({ database } = {}) => {
    const race = await findPriorContactRace(database || conn, { ...ctx, excludeOwnReservation: true });
    return race ? { ok: false, code: 'THREAD_STALE', reason: race } : { ok: true };
  };
  try {
    return await send({
      to: from,
      body,
      channel: 'sms',
      audience: 'lead',
      purpose: 'conversational',
      customerId: null,
      identityTrustLevel: 'phone_provided_unverified',
      consentBasis: { status: 'transactional_allowed', source: ENTRY_POINT },
      entryPoint: 'cold_text_auto_reply', // literal: staff-reply-surfaces-interlock.test.js reads it
      preSendCheck,
      metadata: { original_message_type: ENTRY_POINT, templateKey: ENTRY_POINT, fromNumber: to },
    });
  } catch (err) {
    logger.warn(`[cold-text-auto-reply] send_threw code=${errCode(err)}`);
    return err.providerOutcome || { deliveryOutcome: 'uncertain', providerErrorCode: err.code };
  }
}

async function settleSendOutcome(conn, { phoneDigits, variant, result }) {
  const { isRealProviderSend, isAmbiguousProviderOutcome } = require('./sms-auto-send');
  if (isRealProviderSend(result)) {
    const sid = result.providerMessageId || result.sid || null;
    await stampClaimOutcome(conn, phoneDigits, { outcome: 'sent', twilio_sid: sid });
    logDecision('sent', { variant });
    return { sent: true, variant, sid };
  }
  if (isKeepClaimSuppression(result)) {
    await stampClaimOutcome(conn, phoneDigits, { outcome: 'suppressed' });
    const reason = String(result?.code || 'suppressed_21610').slice(0, 40);
    logDecision('skipped', { reason, variant });
    return { sent: false, reason, claimKept: true };
  }
  if (isAmbiguousProviderOutcome(result)) {
    await stampClaimOutcome(conn, phoneDigits, { outcome: 'uncertain' });
    logDecision('uncertain', { variant });
    return { sent: false, reason: 'uncertain', claimKept: true };
  }
  await releaseClaim(conn, phoneDigits);
  const reason = String(result?.code || 'provider_refused').slice(0, 40);
  logDecision('skipped', { reason, variant });
  return { sent: false, reason, claimKept: false };
}

async function verifyCleanAfterClaim(conn, args) {
  try {
    const raceReason = await findPriorContactRace(conn, args);
    if (!raceReason) return null;
    await releaseClaim(conn, args.phoneDigits);
    logDecision('skipped', { reason: raceReason, variant: args.variant });
    return { sent: false, reason: raceReason };
  } catch (err) {
    await releaseClaim(conn, args.phoneDigits);
    logDecision('skipped', { reason: 'recheck_failed', code: errCode(err) });
    return { sent: false, reason: 'recheck_failed' };
  }
}

function buildDispatchContext(conn, input, check, phoneDigits, d) {
  const entry = input.smsLogEntry || {};
  return {
    conn, from: input.from, to: input.to, body: check.body, phoneDigits, variant: check.variant,
    inboundSmsLogId: input.inboundSmsLogId || entry.id || null,
    inboundAt: input.inboundAt || entry.created_at || null,
    sendFn: d.sendFn || null, isRecruitingPhoneFn: d.isRecruitingPhoneFn || null, threadCheckFn: d.threadCheckFn || null,
  };
}

async function maybeSendColdTextAutoReply(input, deps) {
  const d = deps || {};
  const conn = d.conn || db;
  try {
    if (!coldTextAutoReplyLive(d.env || process.env)) return { sent: false, reason: 'gate_off' };
    const check = precheckColdTextInput(input, { registry: d.registry || TWILIO_NUMBERS });
    if (!check.ok) { logDecision('skipped', { reason: check.reason }); return { sent: false, reason: check.reason }; }
    const phoneDigits = String(input.from).slice(2);
    const claim = await claimColdTextSlot(conn, { phoneDigits, toLine: input.to, variant: check.variant, now: d.now || new Date() });
    if (!claim.claimed) { logDecision('skipped', { reason: claim.reason, variant: check.variant }); return { sent: false, reason: claim.reason }; }
    const ctx = buildDispatchContext(conn, input, check, phoneDigits, d);
    const blocked = await verifyCleanAfterClaim(conn, ctx);
    if (blocked) return blocked;
    const result = await dispatchColdText(ctx);
    return await settleSendOutcome(conn, { phoneDigits, variant: check.variant, result });
  } catch (err) {
    logDecision('skipped', { reason: 'unexpected_error', code: errCode(err) });
    return { sent: false, reason: 'unexpected_error' };
  }
}

module.exports = {
  maybeSendColdTextAutoReply, precheckColdTextInput, isEligibleColdTextLine, eligibleNonSpokeLineSet,
  isColdReplyBlast, isVerifiedCleanSpamVerdict, selectReplyVariant, startOfTodayET,
  ENTRY_POINT, CLAIM_TABLE, DAILY_CAP_ET, INFO_REPLY_BODY, QUOTE_REPLY_BODY, SERVICE_INQUIRY_RE, AFFIRMATIVE_QUOTE_RE,
};
