/**
 * Voicemail lead text-back — texts a NEW prospect who left a voicemail a
 * prefilled quote-wizard link, so the speed-to-lead window isn't left to a
 * manual callback (the 2026-07-01 inbound-lead investigation: voicemail
 * prospects got NOTHING proactive).
 *
 * Called from call-recording-processor.js Step 4b, ONLY on the voicemail lead
 * path (new prospect, workable signal, no existing customer). Gates, in order:
 *   1. GATE_VOICEMAIL_LEAD_SMS — a customer-facing auto-send, fails CLOSED in
 *      every environment until the owner enables it.
 *   2. One text per phone number EVER — a DB-atomic claim on
 *      voicemail_sms_claims (phone PRIMARY KEY, INSERT ... ON CONFLICT DO
 *      NOTHING: two concurrently-processed voicemails from the same phone
 *      race to one winner), belt-and-suspenders sms_log history check, plus
 *      an atomic per-lead claim on leads.extracted_data for same-lead
 *      idempotency. The phone claim is released ONLY on outcomes that never
 *      consumed the one-shot (template disabled, missing secret, re-queue
 *      failure, unexpected error).
 *   3. Landline pre-check via the shared phone_line_types cache + one paid
 *      Twilio Lookup per uncached number (a voicemail caller can easily be on
 *      a landline — don't burn the one-shot on an undeliverable send).
 *   4. The sendCustomerMessage policy pipeline: suppression (STOP), consent
 *      (transactional basis — they called us about service).
 *      A transient provider failure re-queues onto the
 *      scheduled-SMS rail (status='scheduled' + scheduled_for) so the
 *      voicemail still gets its text on a later tick instead of never.
 *   5. Template kill switch — voicemail_quote_link is admin-editable and
 *      is_active-toggleable like every automated template.
 *
 * The link carries a lead-prefill HMAC token (utils/lead-prefill-token.js) in
 * the URL FRAGMENT (#vlead=…&vt=…) — fragments never reach the server, so the
 * bearer token stays out of morgan/Railway request logs and Referer headers
 * (the AGENTS.md PII-in-logs rule). The wizard exchanges it via POST for the
 * lead's own contact fields and attaches its submission to the SAME lead
 * row — prefill/attach authority only, never identity or pricing.
 */

const db = require('../models/db');
const logger = require('./logger');
const { isEnabled, voicemailTextCallerOnlyLive } = require('../config/feature-gates');
const TWILIO_NUMBERS = require('../config/twilio-numbers');
const { sendCustomerMessage } = require('./messaging/send-customer-message');
const { isRealProviderSend } = require('./sms-auto-send');
const { renderSmsTemplate } = require('./sms-template-renderer');
const { normalizeGsmPunctuation, gsmSafeName } = require('./messaging/gsm-normalize');
const { countSegments } = require('./messaging/segment-counter');
const { readCachedLineType, cacheLineType, lookupLineType, NON_SMS_LINE_TYPES } = require('./messaging/validators/line-type');
const { mintLeadPrefillToken } = require('../utils/lead-prefill-token');
// createShortCode (NOT shortenOrPassthrough): the prefill link carries a
// bearer token, so a shorten failure must fail closed — never fall back to
// putting the long tokenized URL in an SMS body. See the call site.
const { createShortCode } = require('./short-url');
const { autoTextHoldReason } = require('./messaging/auto-text-holds');
const { lockSmsPhone } = require('../utils/customer-comms-lock');
const { nanpNationalDigits, isValidNanpNumber } = require('../utils/phone');
const { isWdoInspectionRequest } = require('./call-triage-flags');

const MESSAGE_TYPE = 'voicemail_quote_link';
const PORTAL_BASE_URL = 'https://portal.wavespestcontrol.com';

function maskPhone(value) {
  const digits = String(value || '').replace(/\D/g, '');
  return digits ? `***${digits.slice(-4)}` : 'unknown';
}

// Strict NANP E.164 normalization: rejects non-US/international numbers
// (e.g. +6595550100, 00449415550101) before claiming so downstream
// normalizeRecipient can never rewrite a 10-digit international number to +1.
function strictNanpE164(raw) {
  if (!isValidNanpNumber(raw)) return null;
  const ten = nanpNationalDigits(raw);
  return ten ? `+1${ten}` : null;
}

function normalizePhoneE164(raw) {
  return strictNanpE164(raw);
}

function capitalizeName(name) {
  const trimmed = String(name || '').trim();
  if (!trimmed) return '';
  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
}

// ── GATE_VOICEMAIL_TEXT_CALLER_ONLY (security audit run 3, fix C2) ──────────
// The text answers a call, so it goes to the number that called. A callback
// number the caller SAYS on the recording is unverified (anyone can speak
// any number), and the "they called us" consent basis and the any-hour send
// window both rest on the recipient being the caller. The spoken number stays
// on the lead for staff; it is never texted. The name and service words come
// from our own data, never from what the model copied out of the recording.

// The inbound leg's own caller ID (ANI), or null when this call cannot be
// answered by text: an outbound row, a withheld or malformed caller ID, or one
// of our own / a staff forward number (a forwarding artifact, never a prospect).
function callerOnlyRecipient(call = {}) {
  if (String(call.direction || '').toLowerCase().startsWith('outbound')) return null;
  const phone = strictNanpE164(call.from_phone);
  if (!phone || !/^\+1[2-9]\d{2}[2-9]\d{6}$/.test(phone)) return null;
  if (TWILIO_NUMBERS.isInternalNumber(phone)) return null;
  return phone;
}

function sameLast10(a, b) {
  const last10 = (v) => String(v || '').replace(/\D/g, '').slice(-10);
  return !!last10(a) && last10(a) === last10(b);
}

// A plain first name: letters, spaces, apostrophes or hyphens, 30 characters at
// most. Anything else (digits, URLs, punctuation, a sentence) gets the
// template's no-name greeting.
function plainFirstName(raw) {
  const value = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!value || value.length > 30) return '';
  if (!/^[\p{L}][\p{L}\p{M} '\u2019-]*$/u.test(value)) return '';
  return capitalizeName(value);
}

// Waves service names for the text, chosen by keyword so the caller's own words
// never reach the body. Same names as the booking-abandon text
// (booking-abandon-recovery.js SERVICE_LABELS).
const VOICEMAIL_SERVICE_LABELS = [
  [/\btermites?\b|\bwdo\b|wood destroying|\bbora[-\s]?care\b|\bborate\b|\bwood treatment\b/i, 'Termite Inspection'],
  [/\brodents?\b|\brats?\b|\bmouse\b|\bmice\b/i, 'Rodent Control'],
  [/\bmosquito/i, 'Mosquito Control'],
  [/\btrees?\b|\bshrubs?\b|\bornamentals?\b|\bpalms?\b/i, 'Tree & Shrub'],
  [/\blawns?\b|\bturf\b|\bgrass\b|\bweeds?\b|\bfertili[sz]/i, 'Lawn Care'],
  [/\bpest|\bbugs?\b|\binsects?\b|\broach|\bants?\b|\bspiders?\b|\bwasps?\b|\bhornets?\b|\bfleas?\b|\bticks?\b|\bbed\s*bugs?\b/i, 'Pest Control'],
];

function allowListedServiceLabel(extracted = {}) {
  for (const field of [extracted.matched_service, extracted.requested_service]) {
    const text = String(field || '');
    if (!text) continue;
    const hit = VOICEMAIL_SERVICE_LABELS.find(([re]) => re.test(text));
    if (hit) return hit[1];
  }
  return null;
}

// The number this text goes to. Gate off: the resolved contact number (the
// spoken callback number wins over the caller ID). Gate on: the caller ID only;
// a different number spoken on the recording stays on the lead for staff, with
// a timeline note, and is never texted.
async function resolveRecipient({ leadId, call, rawPhone, callerOnly }) {
  if (!callerOnly) return normalizePhoneE164(rawPhone);
  const phone = normalizePhoneE164(callerOnlyRecipient(call));
  if (leadId && phone && rawPhone && !sameLast10(rawPhone, phone)) {
    await logActivity(leadId, 'note', `Quote-link text goes only to the number that called (${maskPhone(phone)}); the callback number said on the recording (${maskPhone(rawPhone)}) was not texted`, {
      message_type: MESSAGE_TYPE,
      reason: 'spoken_number_not_caller',
    });
  }
  return phone;
}

// The name and service words for the text. Gate on: our own data only.
function quoteTextWords(extracted, callerOnly) {
  if (!callerOnly) {
    return {
      firstName: capitalizeName(extracted.first_name),
      serviceLabel: String(extracted.matched_service || extracted.requested_service || '').trim() || 'pest control',
    };
  }
  return {
    firstName: plainFirstName(extracted.first_name),
    serviceLabel: allowListedServiceLabel(extracted) || 'pest control',
  };
}

const MAX_VOICEMAIL_SMS_CHARS = 155;
const REAL_ESTATE_ROLES = new Set(['real_estate_agent', 'lender']);
const V2_SERVICE_LABELS = Object.freeze({
  pest_general: 'pest control',
  termite: 'termite',
  rodent: 'rodent control',
  mosquito: 'mosquito control',
  stinging_insect: 'pest control',
  lawn_care: 'lawn care',
  palm_injection: 'tree & shrub',
  bed_bug: 'pest control',
  wdo: 'inspection',
  exclusion: 'pest control',
  inspection_only: 'inspection',
  bundled_waveguard: 'pest and lawn',
  other: 'pest control',
});
// Strict US street-line grammar: house number + optional directional + 1-3 pure
// alphabetic street words + standard USPS suffix. Rejects domains/URLs of any
// TLD (no dots allowed) and rejects trailing access instructions ("Gate 1234").
const STRICT_STREET_RE = /^\d{1,5}\s+(?:[NSEW]\s+)?(?:[A-Za-z][A-Za-z-]{1,18}\s+){1,3}(?:St|Street|Rd|Road|Ave|Avenue|Blvd|Boulevard|Dr|Drive|Ln|Lane|Ct|Court|Cir|Circle|Way|Pl|Place|Pkwy|Parkway|Trl|Trail|Ter|Terrace|Loop|Pass|Run|Path|Cove|Cv|Hwy|Highway|Pike|Sq|Square)$/i;
const FIXED_ADDRESS_FALLBACK = "Hi there, it's Waves. Got your message. Our office will follow up soon. Reply STOP to opt out.";

function pickValidatedV2Extraction(opts) {
  if (Object.prototype.hasOwnProperty.call(opts, 'v2Extraction')) return opts.v2Extraction || null;
  const res = opts.v2Result;
  return res && res.status === 'valid' ? res.extraction : null;
}

function isCallerIdDisclaimed(opts, validExt) {
  const rawExt = (opts.v2Result && opts.v2Result.extraction) || validExt;
  const caller = (rawExt && rawExt.caller) || {};
  return Boolean(opts.callerIdDisclaimed === true
    || (opts.extracted && opts.extracted.caller_id_disclaimed === true)
    || caller.caller_id_disclaimed === true);
}

function validatedV2Signals(opts = {}) {
  const validExt = pickValidatedV2Extraction(opts);
  const callerIdDisclaimed = isCallerIdDisclaimed(opts, validExt);
  if (!validExt) return { hasValidV2: false, callerRelationship: null, v2ServiceCategory: null, v2Street: null, serviceRequest: null, callerIdDisclaimed };
  const caller = validExt.caller || {};
  const sr = validExt.service_request || {};
  const prop = validExt.property || {};
  const statedAddr = (Object.prototype.hasOwnProperty.call(opts, 'statedAddress') ? opts.statedAddress : prop.service_address) || {};
  return {
    hasValidV2: true,
    callerRelationship: caller.relationship_to_property || null,
    v2ServiceCategory: sr.primary_service_category || null,
    v2Street: statedAddr.street_line_1 || null,
    serviceRequest: sr,
    callerIdDisclaimed,
  };
}

function isOneTimeInspectionVoicemail(v2Signals = {}) {
  if (!v2Signals.hasValidV2 || !v2Signals.serviceRequest) return false;
  if (isWdoInspectionRequest(v2Signals.serviceRequest)) return true;
  const role = String(v2Signals.callerRelationship || '').trim().toLowerCase();
  return REAL_ESTATE_ROLES.has(role) && v2Signals.serviceRequest.service_intent === 'inspection_only';
}

function sanitizeSpokenStreet(raw) {
  const head = String(raw || '').split(',')[0];
  const clean = normalizeGsmPunctuation(head).replace(/\s+/g, ' ').trim();
  if (!clean || clean.length > 48 || !STRICT_STREET_RE.test(clean)) return '';
  return countSegments(clean).encoding === 'GSM_7' ? clean : '';
}

function recipientMatchesCallerId(rawPhone, call) {
  const caller = callerOnlyRecipient(call);
  const normPhone = strictNanpE164(rawPhone);
  return Boolean(caller && normPhone && normPhone === caller);
}

function fitOneSegmentSms(candidates, guaranteedFallback) {
  for (const raw of candidates) {
    const body = normalizeGsmPunctuation(raw).replace(/\s+/g, ' ').trim();
    if (body.length <= MAX_VOICEMAIL_SMS_CHARS && countSegments(body).segmentCount <= 1) return body;
  }
  return guaranteedFallback;
}

function v2ServiceLabel(v2ServiceCategory) {
  const key = String(v2ServiceCategory || '').trim().toLowerCase();
  return V2_SERVICE_LABELS[key] || 'pest control';
}

function variantTimelineCopy(variant) {
  if (variant === 'wdo_inspection') return { sent: 'inspection follow-up text', title: 'Inspection follow-up text-back' };
  if (variant === 'address_heard') return { sent: 'address confirmation text', title: 'Address confirmation text-back' };
  if (variant === 'office_followup_unverified') return { sent: 'office follow-up text', title: 'Office follow-up text-back' };
  return { sent: 'quote link', title: 'Quote-link text-back' };
}

function buildInspectionVoicemailSms({ firstName, street }) {
  const name = gsmSafeName(firstName, 'there');
  if (street) {
    const fallback = "Hi there, it's Waves. Got your inspection message. Reply with your preferred day, and our office will confirm a time. Reply STOP to opt out.";
    return fitOneSegmentSms([
      `Hi ${name}, it's Waves. Got your inspection message for ${street}. Reply with your preferred day, and our office will confirm a time. Reply STOP to opt out.`,
      `Hi there, it's Waves. Got your inspection message for ${street}. Reply with your preferred day, and our office will confirm a time. Reply STOP to opt out.`,
      `Hi ${name}, it's Waves. Got your inspection message. Reply with your preferred day, and our office will confirm a time. Reply STOP to opt out.`,
    ], fallback);
  }
  const fallback = "Hi there, it's Waves. Got your inspection message. Reply with the address and preferred day, and our office will confirm a time. Reply STOP to opt out.";
  return fitOneSegmentSms([
    `Hi ${name}, it's Waves. Got your inspection message. Reply with the address and preferred day, and our office will confirm a time. Reply STOP to opt out.`,
  ], fallback);
}

function buildAddressHeardVoicemailSms({ firstName, v2ServiceCategory, street }) {
  const name = gsmSafeName(firstName, 'there');
  const svc = v2ServiceLabel(v2ServiceCategory);
  const withStreet = [
    `Hi ${name}, it's Waves. Got your ${svc} message for ${street} (reply if wrong). Our office will follow up soon. Reply STOP to opt out.`,
    `Hi there, it's Waves. Got your ${svc} message for ${street} (reply if wrong). Our office will follow up soon. Reply STOP to opt out.`,
    `Hi, it's Waves. Got your message for ${street} (reply if wrong). Our office will follow up soon. Reply STOP to opt out.`,
  ];
  const matched = fitOneSegmentSms(withStreet, '');
  if (matched) return { body: matched, variant: 'address_heard' };
  return {
    body: buildGenericOfficeFollowupSms({ firstName, v2ServiceCategory }),
    variant: 'office_followup_unverified',
  };
}

function buildGenericOfficeFollowupSms({ firstName, v2ServiceCategory }) {
  const name = gsmSafeName(firstName, 'there');
  const svc = v2ServiceLabel(v2ServiceCategory);
  return fitOneSegmentSms([
    `Hi ${name}, it's Waves. Got your ${svc} message. Our office will follow up soon. Reply STOP to opt out.`,
    `Hi there, it's Waves. Got your ${svc} message. Our office will follow up soon. Reply STOP to opt out.`,
  ], FIXED_ADDRESS_FALLBACK);
}

async function leadPhoneMatchesRecipient(leadId, phone) {
  try {
    const row = await db('leads').where({ id: leadId }).first('phone');
    return Boolean(row && strictNanpE164(row.phone) === phone);
  } catch {
    return false;
  }
}

async function renderDirectVoicemailVariant({ leadId, firstName, serviceLabel, v2ServiceCategory, wdoInspection, street }) {
  const templateActive = await renderSmsTemplate(MESSAGE_TYPE, {
    first_name: firstName || 'there',
    service_label: serviceLabel,
    quote_url: PORTAL_BASE_URL,
  }, { workflow: MESSAGE_TYPE, entity_type: 'lead', entity_id: leadId });
  if (!templateActive) return { skipped: 'template_disabled' };
  if (wdoInspection) return { body: buildInspectionVoicemailSms({ firstName, street }), quoteUrl: null, variant: 'wdo_inspection' };
  if (street) {
    const addr = buildAddressHeardVoicemailSms({ firstName, v2ServiceCategory, street });
    return { body: addr.body, quoteUrl: null, variant: addr.variant };
  }
  return { body: buildGenericOfficeFollowupSms({ firstName, v2ServiceCategory }), quoteUrl: null, variant: 'office_followup_unverified' };
}

async function renderQuoteLinkVariant({ leadId, firstName, serviceLabel, quoteUrl, variant }) {
  const body = await renderSmsTemplate(MESSAGE_TYPE, {
    first_name: firstName || 'there',
    service_label: serviceLabel,
    quote_url: quoteUrl,
  }, { workflow: MESSAGE_TYPE, entity_type: 'lead', entity_id: leadId });
  if (!body) {
    logger.info(`[voicemail-sms] Template ${MESSAGE_TYPE} missing/disabled — text-back skipped for lead ${leadId}`);
    return { skipped: 'template_disabled' };
  }
  return { body, quoteUrl, variant };
}

async function resolveVoicemailSmsCopy({ leadId, extracted, call, phone, callerOnly, v2Signals = {} }) {
  const { firstName, serviceLabel } = quoteTextWords(extracted, callerOnly);
  const wdoInspection = isOneTimeInspectionVoicemail(v2Signals);
  // Require non-disclaimed valid NANP caller ID AND stored leads.phone match
  // before disclosing a spoken street or minting a bearer prefill token.
  const canPersonalize = v2Signals.callerIdDisclaimed !== true
    && recipientMatchesCallerId(phone, call)
    && await leadPhoneMatchesRecipient(leadId, phone);
  const v2RawStreet = v2Signals.hasValidV2 ? String(v2Signals.v2Street || '').trim() : '';
  const street = canPersonalize && v2RawStreet ? sanitizeSpokenStreet(v2RawStreet) : '';
  if (wdoInspection || street || (v2RawStreet && !canPersonalize)) {
    return renderDirectVoicemailVariant({
      leadId, firstName, serviceLabel, v2ServiceCategory: v2Signals.v2ServiceCategory, wdoInspection, street,
    });
  }

  if (!canPersonalize) {
    return renderQuoteLinkVariant({
      leadId, firstName, serviceLabel, quoteUrl: `${PORTAL_BASE_URL}/quote`, variant: 'quote_link_unprefilled',
    });
  }

  // Prefill link. No secret configured → no token → no link worth sending.
  const token = mintLeadPrefillToken(leadId);
  if (!token) {
    logger.warn('[voicemail-sms] No prefill token secret configured — skipping (fail closed)');
    return { skipped: 'no_token_secret' };
  }
  const longUrl = `${PORTAL_BASE_URL}/quote#vlead=${encodeURIComponent(leadId)}&vt=${encodeURIComponent(token)}`;
  let quoteUrl;
  try {
    ({ shortUrl: quoteUrl } = await createShortCode(longUrl, {
      kind: 'quote_prefill',
      entityType: 'leads',
      entityId: leadId,
      leadId,
      channel: 'sms',
      purpose: 'voicemail_quote',
    }));
  } catch (shortErr) {
    logger.error(`[voicemail-sms] Short-code creation failed — text-back skipped for lead ${leadId} (bearer URL never falls back into an SMS): ${shortErr.message}`);
    return { skipped: 'short_link_failed' };
  }

  return renderQuoteLinkVariant({ leadId, firstName, serviceLabel, quoteUrl, variant: 'quote_link' });
}

// Stamp the one-shot status onto the lead's extracted_data jsonb. Best-effort
// for the inline send path (the durable dedupe is the sms_log row, this is
// the visible breadcrumb, and the atomic claim below is what prevents a
// concurrent double-send) — but returns success so the deferred-replay
// finalize can ride the durable retry rail instead of swallowing a
// transient DB failure as settled.
async function stampStatus(leadId, status, variant = null) {
  try {
    const sql = variant
      ? "jsonb_set(jsonb_set(COALESCE(extracted_data, '{}'::jsonb), '{quote_link_sms_status}', to_jsonb(?::text)), '{quote_link_sms_variant}', to_jsonb(?::text))"
      : "jsonb_set(COALESCE(extracted_data, '{}'::jsonb), '{quote_link_sms_status}', to_jsonb(?::text))";
    const bindings = variant ? [status, variant] : [status];
    await db('leads').where({ id: leadId }).update({
      extracted_data: db.raw(sql, bindings),
      updated_at: new Date(),
    });
    return true;
  } catch (e) {
    logger.warn(`[voicemail-sms] status stamp failed for lead ${leadId}: ${e.message}`);
    return false;
  }
}

// Timeline breadcrumb on the lead Virginia works. Best-effort.
async function logActivity(leadId, activityType, description, metadata = {}) {
  try {
    await db('lead_activities').insert({
      lead_id: leadId,
      activity_type: activityType,
      description,
      performed_by: 'AI Call Processor',
      metadata: JSON.stringify(metadata),
    });
  } catch (e) {
    logger.warn(`[voicemail-sms] lead activity insert failed for lead ${leadId}: ${e.message}`);
  }
}

// Release the per-phone claim for outcomes that never consumed the one-shot
// (template disabled, missing secret, re-queue failure, unexpected error) so
// a LATER voicemail from the same prospect can be texted once the config
// issue is fixed. Best-effort; a leaked claim fails safe (no text, no dup).
async function releasePhoneClaim(phone) {
  try {
    await db('voicemail_sms_claims').where({ phone }).del();
    return true;
  } catch (e) {
    logger.warn(`[voicemail-sms] phone claim release failed for ${maskPhone(phone)}: ${e.message}`);
    return false;
  }
}

// Stamp the final outcome on the kept claim row (the row's existence is the
// dedupe; the outcome column drives the bounce handler's claimed-lead
// correlation and the admin breadcrumb). Returns success for the same
// durable-finalize reason as stampStatus above.
async function stampPhoneClaim(phone, outcome) {
  try {
    await db('voicemail_sms_claims').where({ phone }).update({ outcome });
    return true;
  } catch (e) {
    logger.warn(`[voicemail-sms] phone claim stamp failed for ${maskPhone(phone)}: ${e.message}`);
    return false;
  }
}

// Reset the per-lead one-shot marker alongside a phone-claim release. The
// call pipeline reuses the same open lead row for a repeat caller, so leaving
// a 'blocked'/'failed' stamp here would make the retry lose the per-lead
// claim ('already_claimed') right after re-taking the phone claim — wedging
// the phone as consumed with no text ever sent. Release always clears BOTH.
async function clearLeadClaim(leadId) {
  try {
    await db('leads').where({ id: leadId }).update({
      extracted_data: db.raw("COALESCE(extracted_data, '{}'::jsonb) - 'quote_link_sms_status' - 'quote_link_sms_variant'"),
      updated_at: new Date(),
    });
    return true;
  } catch (e) {
    logger.warn(`[voicemail-sms] lead claim clear failed for lead ${leadId}: ${e.message}`);
    return false;
  }
}

// The shared hold check's options for this voicemail (the early check and
// the recheck at the provider boundary): its own call opens the
// recent-conversation window and is read by id (the text may go to a spoken
// callback number that call's row does not carry), and the lane's own texts
// are its one-shot's business, not a conversation.
function holdOptions(call) {
  return {
    callAt: call.created_at ? new Date(call.created_at) : new Date(),
    originCallId: call.id || null,
    excludeMessageTypes: [MESSAGE_TYPE],
  };
}

function terminalClaimOutcome(result) {
  const deterministicNotSent = result.blocked === true || result.deliveryOutcome === 'not_sent' || result.terminal === true;
  return deterministicNotSent ? (result.code || 'blocked') : 'uncertain';
}

function shouldRequeueResult(result) {
  return Boolean(result.retryable && result.nextAllowedAt && result.deliveryOutcome !== 'uncertain');
}

// The provider-boundary hold refusal's code, read back off the send result.
const HELD_AT_BOUNDARY = 'VOICEMAIL_TEXT_HELD';

const LEAD_REPLY_COORDINATION_MS = 24 * 60 * 60 * 1000;

// Acquire the per-phone voicemail claim while coordinating on the shared
// per-phone SMS advisory lock (`lockSmsPhone`, phone-only so it never inverts
// customer-comms -> phone order) with lead_auto_reply_sends / Lead Response
// Agent sends. Commits before releasing the phone lock so any concurrent
// lead-auto-reply or agent handoff sees voicemail_sms_claims immediately.
async function acquireCoordinatedVoicemailClaim(phone, leadId) {
  return db.transaction(async (trx) => {
    await lockSmsPhone(trx, phone);
    const digits = String(phone || '').replace(/\D/g, '').slice(-10);
    if (digits.length === 10) {
      const since = new Date(Date.now() - LEAD_REPLY_COORDINATION_MS);
      const recentLeadClaim = await trx('lead_auto_reply_sends')
        .where({ phone_digits: digits })
        .where('sent_at', '>=', since)
        .first('phone_digits');
      if (recentLeadClaim) return { claimed: false, skipped: 'already_greeted_by_lead_reply' };
    }
    const inserted = await trx('voicemail_sms_claims')
      .insert({ phone, lead_id: leadId, outcome: 'claimed' })
      .onConflict('phone')
      .ignore()
      .returning('phone');
    const ok = Array.isArray(inserted) ? inserted.length > 0 : !!inserted;
    return ok ? { claimed: true } : { claimed: false, skipped: 'already_sent_to_phone' };
  });
}

async function sendVoicemailQuoteLink(opts = {}) {
  const { leadId, extracted = {}, call = {}, phone: rawPhone, doNotContactRequested = false } = opts;
  if (!isEnabled('voicemailLeadSms')) {
    logger.info(`[voicemail-sms] Gate off — text-back skipped for lead ${leadId || 'unknown'}`);
    return { sent: false, skipped: 'gate_off' };
  }
  const callerOnly = voicemailTextCallerOnlyLive();
  const phone = await resolveRecipient({ leadId, call, rawPhone, callerOnly });
  if (!leadId || !phone) {
    return { sent: false, skipped: callerOnly && leadId ? 'no_caller_number' : 'missing_input' };
  }

  // Belt-and-suspenders history check: pre-claim-table sends (or hand-sent
  // rows tagged with the message_type) also consume the one-shot. Advisory
  // only for ordering — the ATOMIC gate is the claim insert below. Every
  // quote-link row counts, whatever its status: a queued replay that ended
  // 'blocked' cannot be proven never sent from the row (a retry-exhausted
  // provider timeout ends 'blocked' too), so a replay held or refused at
  // 8 AM uses up the number's one automated quote link just like a sent
  // one. A hold on the immediate path writes no row and consumes nothing.
  try {
    const prior = await db('sms_log')
      .where({ to_phone: phone, message_type: MESSAGE_TYPE })
      .first('id');
    if (prior) {
      return { sent: false, skipped: 'already_sent_to_phone' };
    }
  } catch (e) {
    // A failed dedupe read must not fire a possibly-duplicate automated text.
    logger.warn(`[voicemail-sms] sms_log dedupe read failed — skipping (fail closed): ${e.message}`);
    return { sent: false, skipped: 'dedupe_read_failed' };
  }

  // Who never gets this automated text (owner rulings 2026-09-27): someone
  // who asked in this voicemail not to be contacted, or — per the shared
  // messaging/auto-text-holds.js — who already has a quote or estimate, has
  // an open lead a staff member is working, asked on an earlier call not to
  // be contacted, showed on an earlier call to be a salesperson / vendor /
  // robocall / wrong number / job applicant, or texted with us in the last 7
  // days. Checked BEFORE the claim, so a hold never consumes the one-shot;
  // an unreadable check fails closed. A deferred send re-runs the same check
  // at replay (deferred-replay-registry.js voicemail_lead_sms_deferred).
  if (doNotContactRequested) return { sent: false, skipped: 'asked_not_to_be_contacted' };
  try {
    const hold = await autoTextHoldReason(phone, holdOptions(call));
    if (hold) {
      logger.info(`[voicemail-sms] Text-back held for lead ${leadId}: ${hold}`);
      return { sent: false, skipped: hold };
    }
  } catch (e) {
    logger.warn(`[voicemail-sms] hold check failed — skipping (fail closed): ${e.message}`);
    return { sent: false, skipped: 'hold_check_failed' };
  }

  // One text per phone number, EVER — DB-atomic and serialized per phone via
  // lockSmsPhone so voicemail_sms_claims and lead first-touch sends cannot race.
  let claimOutcome;
  try {
    claimOutcome = await acquireCoordinatedVoicemailClaim(phone, leadId);
  } catch (e) {
    logger.warn(`[voicemail-sms] phone claim insert failed — skipping (fail closed): ${e.message}`);
    return { sent: false, skipped: 'claim_insert_failed' };
  }
  if (!claimOutcome.claimed) {
    return { sent: false, skipped: claimOutcome.skipped };
  }

  try {
    return await sendClaimedVoicemailQuoteLink({ leadId, extracted, call, phone, callerOnly, v2Signals: validatedV2Signals(opts) });
  } catch (err) {
    // An unexpected throw never consumed the one-shot — release BOTH claims
    // so a later voicemail can retry — then rethrow into the caller's
    // non-blocking catch. (Clearing an un-taken lead claim is a no-op.)
    await clearLeadClaim(leadId);
    await releasePhoneClaim(phone);
    throw err;
  }
}

// Runs with the per-phone claim held. Every return path must either keep the
// claim (one-shot consumed) or release it (config/transient failure).
async function sendClaimedVoicemailQuoteLink({ leadId, extracted, call, phone, callerOnly = false, v2Signals = {} }) {
  // Atomic per-lead claim: same-lead idempotency (re-processing, admin
  // Reprocess). Losing it means THIS lead already ran; keep the phone claim.
  const claimed = await db('leads')
    .where({ id: leadId })
    .whereRaw("COALESCE(extracted_data->>'quote_link_sms_status', '') = ''")
    .update({
      extracted_data: db.raw(
        "jsonb_set(COALESCE(extracted_data, '{}'::jsonb), '{quote_link_sms_status}', to_jsonb('claimed'::text))"
      ),
      updated_at: new Date(),
    });
  if (!claimed) {
    return { sent: false, skipped: 'already_claimed' };
  }

  // Landline pre-check (shared phone_line_types cache; at most one paid Lookup
  // per number, ever). Fails open on lookup errors — the pipeline's reactive
  // 30006 suppression is the backstop.
  try {
    let lineType = null;
    const cached = await readCachedLineType(phone);
    if (cached.state === 'hit') {
      lineType = cached.lineType;
    } else if (cached.state === 'miss') {
      lineType = await lookupLineType(phone);
      if (lineType) await cacheLineType(phone, lineType);
    }
    if (NON_SMS_LINE_TYPES.has(lineType)) {
      if (lineType === 'landline') {
        await stampStatus(leadId, 'blocked');
        await stampPhoneClaim(phone, 'landline'); // keep — a landline stays a landline
      } else {
        // fixedVoip is a REVERSIBLE block (LINETYPE_BLOCK_FIXED_VOIP): no text
        // was sent, so releasing BOTH claims keeps the one-text-per-phone
        // invariant while letting a future voicemail re-evaluate under the
        // then-current set. A 'blocked' lead stamp would wedge the reused open
        // lead row at the claim predicate; the activity note is the audit
        // trail instead.
        await clearLeadClaim(leadId);
        await releasePhoneClaim(phone);
      }
      await logActivity(leadId, 'note', `Quote-link text-back skipped — caller number is a ${lineType}`, {
        message_type: MESSAGE_TYPE,
        reason: lineType,
      });
      logger.info(`[voicemail-sms] Skipping ${maskPhone(phone)} — ${lineType}`);
      return { sent: false, skipped: lineType };
    }
  } catch (e) {
    logger.warn(`[voicemail-sms] line-type pre-check failed (continuing): ${e.message}`);
  }

  const copy = await resolveVoicemailSmsCopy({ leadId, extracted, call, phone, callerOnly, v2Signals });
  if (copy.skipped) {
    await clearLeadClaim(leadId);
    await releasePhoneClaim(phone);
    return { sent: false, skipped: copy.skipped };
  }
  const { body, quoteUrl, variant } = copy;
  const variantCopy = variantTimelineCopy(variant);

  // Recheck the holds at the provider boundary — Twilio runs this after
  // every other await, immediately before its request: the claims, the
  // landline lookup, the short link, the render and the pipeline's own
  // checks all awaited since the first check, and a text exchanged, a lead
  // assigned or an estimate sent meanwhile still stops it. Which hold fired
  // is kept here; an unreadable check fails closed.
  const boundary = { hold: null };
  const providerPreSendCheck = async ({ dbi } = {}) => {
    try {
      boundary.hold = await autoTextHoldReason(phone, { ...holdOptions(call), ...(dbi ? { dbi } : {}) });
    } catch (e) {
      logger.warn(`[voicemail-sms] boundary hold recheck failed — holding the text (fail closed): ${e.message}`);
      boundary.hold = 'hold_check_failed';
    }
    return boundary.hold ? { ok: false, code: HELD_AT_BOUNDARY, reason: boundary.hold } : { ok: true };
  };

  const result = await sendCustomerMessage({
    to: phone,
    body,
    channel: 'sms',
    audience: 'lead',
    purpose: 'missed_call_followup',
    leadId,
    identityTrustLevel: 'phone_provided_unverified',
    consentBasis: { status: 'transactional_allowed', source: 'voicemail_text_back' },
    entryPoint: 'voicemail_lead_sms',
    providerPreSendCheck,
    metadata: {
      original_message_type: MESSAGE_TYPE,
      call_sid: call.twilio_call_sid || null,
      voicemail_sms_variant: variant,
    },
  });

  // A hold at the boundary never consumed the one-shot — release both claims.
  if (!result.sent && result.code === HELD_AT_BOUNDARY) {
    await clearLeadClaim(leadId);
    await releasePhoneClaim(phone);
    logger.info(`[voicemail-sms] Text-back held at the provider boundary for lead ${leadId}: ${boundary.hold}`);
    return { sent: false, skipped: boundary.hold || 'held' };
  }

  if (result.sent && !isRealProviderSend(result)) {
    // Upstream suppression sentinel (SMS gate off, template disabled, owner
    // kill switch) — sent:true but no text left. Same handling as the
    // dropped-call lane: never consume the one-shot; release BOTH claims so
    // the lead is not stamped "texted" forever while the gate is off.
    await clearLeadClaim(leadId);
    await releasePhoneClaim(phone);
    logger.info(`[voicemail-sms] Suppression sentinel for ${maskPhone(phone)} (${result.providerMessageId || 'no-id'}) — released, not sent`);
    return { sent: false, skipped: 'send_suppressed', code: result.providerMessageId || null };
  }
  if (result.sent) {
    await stampStatus(leadId, 'sent', variant);
    await stampPhoneClaim(phone, 'sent');
    await logActivity(leadId, 'sms_sent', `Auto-texted ${variantCopy.sent} after voicemail to ${maskPhone(phone)}`, {
      message_type: MESSAGE_TYPE,
      variant,
      quote_url: quoteUrl,
      call_sid: call.twilio_call_sid || null,
    });
    logger.info(`[voicemail-sms] ${variantCopy.title} sent to ${maskPhone(phone)} for lead ${leadId}`);
    return { sent: true };
  }

  // Transient provably-unsent failure → re-queue onto the scheduled-SMS rail.
  // Uncertain outcomes never re-queue (Twilio may have already accepted the SMS).
  if (shouldRequeueResult(result)) {
    try {
      await db('sms_log').insert({
        customer_id: null,
        direction: 'outbound',
        from_phone: TWILIO_NUMBERS.getOutboundNumber(),
        to_phone: phone,
        message_body: body,
        status: 'scheduled',
        scheduled_for: new Date(result.nextAllowedAt),
        message_type: MESSAGE_TYPE,
        metadata: JSON.stringify({
          entry_point: 'voicemail_lead_sms_deferred',
          lead_id: leadId,
          // Replay lifecycle keys (deferred-replay registry): finalize
          // stamps both claims 'sent'; onTerminal releases them so a
          // repeat caller can re-arm. The phone already lives in the
          // row's to_phone column — this copy just reaches the hooks.
          voicemail_phone: phone,
          voicemail_sms_variant: variant,
          // Queued by the caller-only sender (GATE_VOICEMAIL_TEXT_CALLER_ONLY):
          // the replay refuses rows queued while the gate was off.
          caller_only: callerOnly === true,
          call_sid: call.twilio_call_sid || null,
          // The originating call, for the replay's hold recheck: read by id
          // (the text may go to a spoken callback number its row does not
          // carry), and its time opens the recent-conversation window.
          call_log_id: call.id || null,
          call_created_at: call.created_at || null,
          original_block_code: result.code || null,
          // The scheduled-SMS cron replays this row through sendCustomerMessage,
          // and an anonymous-lead transactional send only clears the consent
          // validator when the consentBasis rides along — persist it so the
          // deferred send carries the same basis as the immediate one.
          consent_basis: { status: 'transactional_allowed', source: 'voicemail_text_back' },
        }),
      });
      await stampStatus(leadId, 'scheduled', variant);
      await stampPhoneClaim(phone, 'scheduled');
      await logActivity(leadId, 'note',
        `${variantCopy.title} queued for ${new Date(result.nextAllowedAt).toISOString()} (${result.code || 'hold'})`,
        { message_type: MESSAGE_TYPE, variant, code: result.code || null });
      logger.info(`[voicemail-sms] ${variantCopy.title} for lead ${leadId} deferred to ${result.nextAllowedAt} (${result.code || 'hold'})`);
      return { sent: false, scheduled: true, nextAllowedAt: result.nextAllowedAt };
    } catch (queueErr) {
      logger.error(`[voicemail-sms] Re-queue failed for lead ${leadId}: ${queueErr.message}`);
      // Transient failure — one-shot not consumed; release BOTH claims.
      await clearLeadClaim(leadId);
      await releasePhoneClaim(phone);
      return { sent: false, skipped: 'requeue_failed' };
    }
  }

  // Terminal block or uncertain provider outcome: keep both claims.
  // Uncertain outcomes stay 'uncertain' so 24h lead auto-reply dedup treats
  // the voicemail text as possibly delivered until resolved or expired.
  await stampStatus(leadId, 'blocked');
  await stampPhoneClaim(phone, terminalClaimOutcome(result));
  await logActivity(leadId, 'note', `${variantCopy.title} blocked: ${result.code || 'unknown'}`, {
    message_type: MESSAGE_TYPE,
    variant,
    code: result.code || null,
    reason: result.reason || null,
  });
  logger.info(`[voicemail-sms] Text-back blocked for lead ${leadId}: ${result.code || 'unknown'}`);
  return { sent: false, skipped: result.code || 'blocked' };
}

/**
 * Delivery-status bounce handler (wired into the Twilio /status callback).
 * A bounced quote-link text (30006 = landline is the common case) means the
 * lead has had NO successful first contact — the send looked fine at send
 * time, so nothing else surfaces it and the lead sits silently cold
 * (observed 2026-07-17: undelivered text-back, lead untouched). Pull the
 * lead's follow-up to NOW and leave a call-instead breadcrumb on the
 * timeline. Best-effort by contract: never throws, touches only a still-new
 * lead, and only pulls next_follow_up_at EARLIER (never pushes one out).
 */
function bounceVariantInfo(metadata, leadExtractedData = null) {
  let parsed = {};
  if (metadata && typeof metadata === 'object') parsed = metadata;
  else { try { parsed = JSON.parse(metadata || '{}') || {}; } catch { parsed = {}; } }
  const leadMeta = leadExtractedData && typeof leadExtractedData === 'object' ? leadExtractedData : {};
  const variant = parsed.voicemail_sms_variant || leadMeta.quote_link_sms_variant || null;
  const copy = variant ? variantTimelineCopy(variant) : { title: 'Voicemail text-back' };
  return { variant: variant || 'quote_link', title: copy.title };
}

async function handleUndeliveredQuoteLink({ sid, status, errorCode, to } = {}) {
  try {
    if (!sid) return { handled: false, reason: 'no_sid' };
    const row = await db('sms_log')
      .where({ twilio_sid: sid, message_type: MESSAGE_TYPE, direction: 'outbound' })
      .first('id', 'to_phone', 'metadata');
    if (!row) return { handled: false, reason: 'not_quote_link' };
    const phone = normalizePhoneE164(to || row.to_phone);
    if (!phone) return { handled: false, reason: 'no_phone' };

    // ONE transaction for the idempotency claim + every remediation write:
    // a transient failure mid-remediation rolls the claim back too, so the
    // Twilio callback retry re-processes instead of short-circuiting on a
    // burned claim with the lead never touched. Deterministic no-op outcomes
    // (no open lead to stamp) COMMIT the claim — a retry can't change them.
    return await db.transaction(async (trx) => {
      // Idempotency claim: Twilio retries status callbacks, and a second
      // pass would re-pull a follow-up an operator may have deliberately
      // moved later, plus duplicate the timeline note. One atomic
      // conditional UPDATE stamping the sms_log row is the claim — zero
      // rows = already handled. jsonb_exists(), not the ? operator (knex
      // reads ? as a binding).
      const claimed = await trx('sms_log')
        .where({ id: row.id })
        .whereRaw("NOT jsonb_exists(COALESCE(metadata, '{}'::jsonb), 'quote_link_bounce_handled_at')")
        .update({
          metadata: trx.raw("COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('quote_link_bounce_handled_at', to_jsonb(now()::text))"),
          updated_at: new Date(),
        });
      if (!claimed) return { handled: false, reason: 'already_handled' };

      // Correlate through the one-shot claim row (phone PK → the exact lead
      // this text went to), not phone+recency — duplicate/reopened leads can
      // share a number and the newest 'new' lead may not be the originator
      // (Codex pre-push P1). The claim row persists on consumed outcomes
      // (sent/scheduled), which are the only ones that can bounce.
      const claim = await trx('voicemail_sms_claims').where({ phone }).first('lead_id');
      let lead = null;
      if (claim) {
        // The claim names the exact lead this text went to. If that lead is
        // no longer open (contacted/converted/deleted before a delayed
        // bounce arrived), STOP — falling back to phone+recency here could
        // stamp an unrelated newer lead sharing the number.
        if (!claim.lead_id) return { handled: false, reason: 'claim_without_lead' };
        lead = await trx('leads')
          .where('id', claim.lead_id)
          .where('status', 'new')
          .whereNull('deleted_at')
          .first('id', 'next_follow_up_at', 'extracted_data');
        if (!lead) return { handled: false, reason: 'claimed_lead_not_open' };
      } else {
        // No claim row at all (pre-claims-table sends) — newest still-new
        // recent lead on this phone as the fallback.
        lead = await trx('leads')
          .where('phone', phone)
          .where('status', 'new')
          .whereNull('deleted_at')
          .where('created_at', '>=', new Date(Date.now() - 14 * 24 * 60 * 60 * 1000))
          .orderBy('created_at', 'desc')
          .first('id', 'next_follow_up_at', 'extracted_data');
        if (!lead) return { handled: false, reason: 'no_open_lead' };
      }
      const bounce = bounceVariantInfo(row.metadata, lead.extracted_data);

      const now = new Date();
      // Single guarded UPDATE, not read-then-write: only pull the follow-up
      // in when none exists or the existing one is LATER — a concurrent
      // operator edit to an earlier date must never be pushed back to now.
      // Zero updated rows just means it's already earlier.
      await trx('leads')
        .where({ id: lead.id })
        .where(function followUpMissingOrLater() {
          this.whereNull('next_follow_up_at').orWhere('next_follow_up_at', '>', now);
        })
        .update({ next_follow_up_at: now, updated_at: now });
      // Inline (trx-bound) versions of stampStatus/logActivity — the shared
      // helpers write through the global db and would escape the rollback.
      await trx('leads').where({ id: lead.id }).update({
        extracted_data: trx.raw(
          "jsonb_set(COALESCE(extracted_data, '{}'::jsonb), '{quote_link_sms_status}', to_jsonb(?::text))",
          ['undelivered']
        ),
        updated_at: now,
      });
      await trx('voicemail_sms_claims').where({ phone }).update({ outcome: 'undelivered' });
      const codeText = String(errorCode || '') === '30006'
        ? 'error 30006 — landline, this number cannot receive SMS'
        : `status ${status}${errorCode ? `, error ${errorCode}` : ''}`;
      await trx('lead_activities').insert({
        lead_id: lead.id,
        activity_type: 'note',
        description: `${bounce.title} never arrived (${codeText}). Call the lead instead.`,
        performed_by: 'AI Call Processor',
        metadata: JSON.stringify({
          message_type: MESSAGE_TYPE,
          variant: bounce.variant,
          delivery_status: status || null,
          error_code: errorCode || null,
        }),
      });
      logger.info(`[voicemail-sms] Undelivered quote link for lead ${lead.id} (${maskPhone(phone)}) — follow-up pulled to now`);
      return { handled: true, leadId: lead.id };
    });
  } catch (e) {
    logger.warn(`[voicemail-sms] undelivered quote-link handling failed: ${e.message}`);
    return { handled: false, reason: 'error' };
  }
}

module.exports = { sendVoicemailQuoteLink, handleUndeliveredQuoteLink, MESSAGE_TYPE };
// Deferred-replay registry hooks — settle the lead/phone claims when the
// scheduled executor delivers or terminally fails the queued text-back.
module.exports._deferredClaims = { stampStatus, stampPhoneClaim, clearLeadClaim, releasePhoneClaim };
