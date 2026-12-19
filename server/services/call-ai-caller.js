/**
 * Consumer AI calling-assistant relay detection, homeowner projection, and SMS guards.
 * Pure detection (no DB/network I/O); call processor persists `call_log.metadata.ai_caller_relay`
 * once and downstream services read it with pure fallback for unprocessed rows.
 */
'use strict';

const { toE164, isValidNanpNumber, isNanpTollFreeNumber, phoneIdentityKey } = require('../utils/phone');
const { EMAIL_RE } = require('../utils/workable-lead-signal');

const AI_CALLER_DETECTOR_VERSION = 1;
const AI_CALLER_PLACEHOLDER_FIRST_NAME = 'AI assistant call';
const AI_CALLER_PLACEHOLDER_LAST_NAME = '(see transcript)';
const AI_CALLER_REVIEW_WARNING = 'Relayed by AI assistant — call first to confirm contact before sending';
const TOLL_FREE_SMS_BLOCK = Object.freeze({ ok: false, code: 'TOLL_FREE_SMS_BLOCKED', reason: 'Toll-free numbers cannot receive customer SMS' });
const AI_CALLER_RELAY_SMS_BLOCK = Object.freeze({ ok: false, code: 'AI_CALLER_RELAY_BLOCKED', reason: 'Call was placed by an AI assistant relay — automated SMS blocked pending human confirmation' });

const WAVES_SELF_LINE_RE = /\b(?:waves\s+pest\s+control|assistant\s+for\s+waves|automated\s+assistant\s+for\s+waves|recording\s+this\s+call\s+for\s+quality|quality\s+and\s+training|monitoring\s+and\s+training)\b/i;
const HOLD_OR_SCREEN_RE = /\b(?:hold\s+for\s+me|wait(?:ing)?\s+on\s+hold\s+for|get\s+(?:the\s+caller|them|him|her)\s+on\s+the\s+line|screen(?:ing)?\s+this\s+call|state\s+your\s+name\s+and\s+reason)\b/i;
const GOOGLE_GEMINI_RE = /\b(?:this\s+is|i'?m|i\s+am|hi,?\s*i'?m)\s+gemini\b[^.\n]{0,90}\b(?:automated|ai|google|assistant|recorded\s+line|calling\s+(?:with|for|on\s+behalf))\b/i;
const GOOGLE_AUTOMATED_RE = /\b(?:this\s+is\s+)?an?\s+automated\s+(?:service|system|assistant)\s+(?:from|by)\s+google\b/i;
const GOOGLE_DUPLEX_RE = /\bgoogle(?:'s)?\s+(?:automated\s+(?:service|system|assistant)|ai\s+assistant|duplex)\b[^.\n]{0,120}\b(?:calling|on\s+behalf|for\s+a\s+(?:client|customer|user)|checking|looking\s+for|inquir)/i;
const VIRTUAL_OR_AI_ASSISTANT_RE = /\b(?:i'?m|i\s+am|this\s+is|my\s+name\s+is)\s+(?:[a-z]+,?\s+)?(?:[a-z][a-z'\-\s]{0,35}'s\s+|an?\s+)?(?:virtual|ai)\s+assistant\b/i;
const GENERIC_AUTOMATED_CALLER_RE = /\b(?:i'?m|i\s+am|this\s+is)\s+an?\s+(?:ai|automated)\s+(?:caller|system|assistant|service)\b[^.\n]{0,100}\b(?:calling\s+(?:for|on\s+behalf)|for\s+a\s+(?:client|customer|homeowner|user)|assisting)\b/i;
const MUSE_NOTES_DISCLOSURE_RE = /\bi(?:'m|\s+am)\s+recording\s+this\s+call\s+for\s+my\s+notes\b/i;
const RELAY_THIRD_PARTY_CUE_RE = /\b(?:calling\s+(?:for|on\s+behalf\s+of)|for\s+a\s+(?:client|customer|homeowner)|virtual\s+assistant|ai\s+assistant|he'?s\s+a\s+homeowner|she'?s\s+a\s+homeowner|can\s+text\s+(?:any\s+details|him|her|them)|text\s+(?:any\s+details|it|the\s+quote|the\s+estimate)\s+to\s+(?:his|her|their)|prefers?\s+not\s+to\s+give\s+an?\s+email|it'?s\s+just\s+me\s+who\s+can'?t)\b/i;
const BOT_FIRST_NAMES = new Set(['gemini', 'google', 'muse', 'assistant', 'automated']);
const NO_RELAY = Object.freeze({ detected: false, version: AI_CALLER_DETECTOR_VERSION, assistant: null, reason: null, homeowner: null, ambiguousHomeowner: false });

const trimOrNull = (v) => String(v == null ? '' : v).trim() || null;
const normName = (v) => String(v || '').trim().toLowerCase().replace(/[^a-z0-9]/g, '');

function parseJsonObject(value) {
  if (!value) return {};
  if (typeof value === 'object' && !Array.isArray(value)) return value;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch { return {}; }
}

function splitTranscriptTurns(transcript) {
  const normalized = String(transcript || '').replace(/[\u2018\u2019\u2032]/g, "'").replace(/[\u201C\u201D]/g, '"');
  const callerLines = [];
  const allNonWavesLines = [];
  let hasLabels = false;
  for (const rawLine of normalized.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const labeled = line.match(/^(caller|customer|user|agent|staff|representative|waves)\s*:\s*(.+)$/i);
    if (labeled) {
      hasLabels = true;
      const body = labeled[2].trim();
      if (!body || WAVES_SELF_LINE_RE.test(body)) continue;
      allNonWavesLines.push(body);
      if (['caller', 'customer', 'user'].includes(labeled[1].toLowerCase())) callerLines.push(body);
    } else if (!WAVES_SELF_LINE_RE.test(line)) {
      allNonWavesLines.push(line);
      if (!hasLabels) callerLines.push(line);
    }
  }
  return { callerText: callerLines.join('\n'), allNonWavesText: allNonWavesLines.join('\n') };
}

function cleanRelayedPhone(raw) {
  const text = trimOrNull(raw);
  if (!text || !isValidNanpNumber(text)) return null;
  const e164 = toE164(text);
  return e164 && !isNanpTollFreeNumber(e164) ? e164 : null;
}

function cleanRelayedEmail(raw) {
  const text = trimOrNull(raw);
  const lc = text ? text.toLowerCase() : '';
  return lc && EMAIL_RE.test(lc) ? lc : null;
}

function splitNameParts(firstRaw, lastRaw, fullRaw) {
  const first = trimOrNull(firstRaw);
  const last = trimOrNull(lastRaw);
  if (first || !fullRaw) return { first, last };
  const parts = String(fullRaw).trim().split(/\s+/).filter(Boolean);
  return { first: parts[0] || null, last: last || (parts.length > 1 ? parts.slice(1).join(' ') : null) };
}

function normalizeCandidate(c) {
  if (!c || typeof c !== 'object') return null;
  const { first, last } = splitNameParts(c.first_name, c.last_name, c.name_full || c.name);
  if (first && !last && BOT_FIRST_NAMES.has(first.toLowerCase())) return null;
  const phone = cleanRelayedPhone(c.phone_e164 || c.phone || c.phone_raw_spoken);
  const email = cleanRelayedEmail(c.email);
  return (first || last || phone || email) ? { first_name: first, last_name: last, phone, email } : null;
}

function listSecondaryEntries(obj) {
  if (!obj || typeof obj !== 'object') return [];
  const arr = Array.isArray(obj.secondary_contacts) ? obj.secondary_contacts : [];
  return obj.secondary_contact ? [...arr, obj.secondary_contact] : arr;
}

function collectSecondaryCandidates(opts = {}) {
  const sources = [
    Array.isArray(opts.secondaryContacts) ? opts.secondaryContacts : [],
    listSecondaryEntries(opts.v2Extraction),
    listSecondaryEntries(opts.extracted),
  ];
  for (const list of sources) {
    const mapped = list.map(normalizeCandidate).filter(Boolean);
    if (mapped.length) return mapped;
  }
  return [];
}

function contactsConflict(a, b) {
  const [ap, bp] = [phoneIdentityKey(a.phone), phoneIdentityKey(b.phone)];
  if (ap && bp && ap !== bp) return true;
  if (a.email && b.email && a.email !== b.email) return true;
  const [af, bf, al, bl] = [normName(a.first_name), normName(b.first_name), normName(a.last_name), normName(b.last_name)];
  return Boolean((af && bf && af !== bf) || (al && bl && al !== bl));
}

function extractRelayedHomeowner(opts = {}) {
  const candidates = collectSecondaryCandidates(opts);
  if (!candidates.length) return { homeowner: null, ambiguous: false };
  let merged = { ...candidates[0] };
  for (let i = 1; i < candidates.length; i += 1) {
    if (contactsConflict(merged, candidates[i])) return { homeowner: null, ambiguous: true };
    merged = {
      first_name: merged.first_name || candidates[i].first_name || null,
      last_name: merged.last_name || candidates[i].last_name || null,
      phone: merged.phone || candidates[i].phone || null,
      email: merged.email || candidates[i].email || null,
    };
  }
  const fullName = [merged.first_name, merged.last_name].filter(Boolean).join(' ').trim() || null;
  return { homeowner: { ...merged, full_name: fullName }, ambiguous: false };
}

function readPersistedAiCallerRelay(call) {
  const stamp = parseJsonObject(call?.metadata).ai_caller_relay;
  return stamp && typeof stamp === 'object' ? stamp : null;
}

function hydratePersistedDetection(persisted) {
  const hasHw = Boolean(persisted.homeowner_name || persisted.homeowner_phone || persisted.homeowner_email);
  const fallbackHw = hasHw ? {
    first_name: persisted.homeowner_first_name || null,
    last_name: persisted.homeowner_last_name || null,
    full_name: persisted.homeowner_name || null,
    phone: persisted.homeowner_phone || null,
    email: persisted.homeowner_email || null,
  } : null;
  return {
    detected: persisted.detected,
    version: persisted.version || AI_CALLER_DETECTOR_VERSION,
    assistant: persisted.assistant || null,
    reason: persisted.reason || null,
    homeowner: persisted.homeowner || fallbackHw,
    ambiguousHomeowner: persisted.ambiguous_homeowner === true,
  };
}

function matchAiAssistantRule(callerText, allNonWavesText, opts) {
  if (GOOGLE_GEMINI_RE.test(callerText) || GOOGLE_GEMINI_RE.test(allNonWavesText)) {
    return { assistant: 'google_gemini', reason: 'self_identified_google_gemini' };
  }
  if (GOOGLE_AUTOMATED_RE.test(callerText) || GOOGLE_AUTOMATED_RE.test(allNonWavesText)) {
    return { assistant: 'google_automated', reason: 'self_identified_google_automated' };
  }
  if (GOOGLE_DUPLEX_RE.test(callerText) || GOOGLE_DUPLEX_RE.test(allNonWavesText)) {
    return { assistant: 'google_automated', reason: 'self_identified_google_duplex' };
  }
  if (VIRTUAL_OR_AI_ASSISTANT_RE.test(callerText)) {
    return { assistant: MUSE_NOTES_DISCLOSURE_RE.test(callerText) ? 'meta_muse' : 'virtual_assistant', reason: 'self_identified_virtual_assistant' };
  }
  if (GENERIC_AUTOMATED_CALLER_RE.test(callerText)) {
    return { assistant: 'automated_assistant', reason: 'self_identified_automated_caller' };
  }
  if (MUSE_NOTES_DISCLOSURE_RE.test(callerText)
    && (RELAY_THIRD_PARTY_CUE_RE.test(callerText) || collectSecondaryCandidates(opts).length > 0)) {
    return { assistant: 'meta_muse', reason: 'notes_disclosure_with_third_party_relay' };
  }
  return null;
}

function resolveTranscriptText(opts) {
  const raw = opts.transcript != null ? opts.transcript : opts.call?.transcription;
  return String(raw || '').trim();
}

function detectAiCallerRelay(opts = {}) {
  const { call, usePersisted } = opts;
  const persisted = usePersisted ? readPersistedAiCallerRelay(call) : null;
  if (persisted && typeof persisted.detected === 'boolean') return hydratePersistedDetection(persisted);
  if (String(call?.direction || '').toLowerCase() === 'outbound') return { ...NO_RELAY };
  const rawTranscript = resolveTranscriptText(opts);
  if (!rawTranscript) return { ...NO_RELAY };
  const { callerText, allNonWavesText } = splitTranscriptTurns(rawTranscript);
  const checkText = callerText || allNonWavesText;
  if (!checkText || HOLD_OR_SCREEN_RE.test(checkText)) return { ...NO_RELAY };
  const matched = matchAiAssistantRule(callerText, allNonWavesText, opts);
  if (!matched) return { ...NO_RELAY };
  const { homeowner, ambiguous } = extractRelayedHomeowner(opts);
  return { detected: true, version: AI_CALLER_DETECTOR_VERSION, ...matched, homeowner, ambiguousHomeowner: ambiguous };
}

function buildAiCallerRelayMetadataStamp(detection) {
  if (!detection?.detected) return null;
  const hw = detection.homeowner || {};
  return {
    detected: true,
    version: detection.version || AI_CALLER_DETECTOR_VERSION,
    assistant: trimOrNull(detection.assistant),
    reason: trimOrNull(detection.reason),
    homeowner_first_name: trimOrNull(hw.first_name),
    homeowner_last_name: trimOrNull(hw.last_name),
    homeowner_name: trimOrNull(hw.full_name),
    homeowner_phone: trimOrNull(hw.phone),
    homeowner_email: trimOrNull(hw.email),
    ambiguous_homeowner: detection.ambiguousHomeowner === true,
  };
}

function isCallAiCallerRelay(call, opts = {}) {
  const persisted = readPersistedAiCallerRelay(call);
  if (persisted && typeof persisted.detected === 'boolean') return persisted.detected;
  return detectAiCallerRelay({ call, ...opts }).detected;
}

function isCallCallerPhoneTollFree(call) {
  if (!call) return false;
  const outbound = String(call.direction || '').toLowerCase() === 'outbound';
  return isNanpTollFreeNumber(outbound ? call.to_phone : call.from_phone);
}

function projectAiCallerLeadContact(detection, extracted = {}) {
  if (!detection?.detected) return { contactExtracted: extracted, contactPhone: null, projected: false };
  const hw = detection.homeowner;
  const hasAny = Boolean(hw && Object.values(hw).some(Boolean));
  if (!hasAny) {
    return {
      projected: true,
      contactPhone: null,
      contactExtracted: { ...extracted, first_name: AI_CALLER_PLACEHOLDER_FIRST_NAME, last_name: AI_CALLER_PLACEHOLDER_LAST_NAME, email: null },
    };
  }
  const emailQuarantined = Array.isArray(extracted?.email_candidates) && extracted.email_candidates.length >= 2;
  const firstName = hw.first_name || AI_CALLER_PLACEHOLDER_FIRST_NAME;
  const lastName = hw.last_name || (hw.first_name ? null : AI_CALLER_PLACEHOLDER_LAST_NAME);
  return {
    projected: true,
    contactPhone: trimOrNull(hw.phone),
    contactExtracted: { ...extracted, first_name: firstName, last_name: lastName, email: emailQuarantined ? null : trimOrNull(hw.email) },
  };
}

function callLegPhoneKey(call) {
  if (!call) return null;
  const outbound = String(call.direction || '').toLowerCase() === 'outbound';
  return phoneIdentityKey(outbound ? (call.to_phone || call.from_phone) : (call.from_phone || call.to_phone));
}

function hasDistinctSecondaryContactPhone(extractions, call = null) {
  const callerKey = callLegPhoneKey(call);
  if (!callerKey || !Array.isArray(extractions)) return false;
  for (const x of extractions) {
    for (const s of listSecondaryEntries(x)) {
      const k = phoneIdentityKey(s?.phone_e164 || s?.phone || s?.phone_raw_spoken);
      if (k && k !== callerKey) return true;
    }
  }
  return false;
}

function aiCallerOrThirdPartyAutoSendBlock(callRow, v1, v2, isExplicitlyNonOwner) {
  if (isCallAiCallerRelay(callRow, { extracted: v1, v2Extraction: v2 })) return 'ai_caller_relay_manual_review';
  if (isCallCallerPhoneTollFree(callRow)) return 'toll_free_caller_manual_review';
  const unauthorized = (Array.isArray(v2.triage_flags) && v2.triage_flags.includes('caller_not_authorized'))
    || (v2.caller?.on_site_authorization === false && isExplicitlyNonOwner(v2.caller?.relationship_to_property));
  if (unauthorized) return 'caller_not_authorized_manual_review';
  if (hasDistinctSecondaryContactPhone([v1, v2], callRow)) return 'secondary_contact_phone_differs';
  return null;
}

function checkTollFreeSms(input) {
  if (!input || input.channel !== 'sms' || ['internal', 'admin', 'tech'].includes(input.audience)) return { ok: true };
  return isNanpTollFreeNumber(input.to) ? TOLL_FREE_SMS_BLOCK : { ok: true };
}

function isAutomatedCustomerSms(input) {
  if (!input || input.channel !== 'sms') return false;
  if (['internal', 'admin', 'tech'].includes(input.audience)) return false;
  const m = input.metadata || {};
  return !(m.humanAuthored === true || m.human_authored === true || input.operatorInitiated === true);
}

async function queryAiCallerSmsMatch(conn, originCallId, digits) {
  if (originCallId) {
    const originRow = await conn('call_log').where({ id: originCallId }).whereRaw("metadata->'ai_caller_relay'->>'detected' = 'true'").first('id');
    if (originRow) return true;
  }
  if (digits.length !== 10) return false;
  const botLineRow = await conn('call_log')
    .whereRaw("metadata->'ai_caller_relay'->>'detected' = 'true'")
    .whereRaw("RIGHT(regexp_replace(COALESCE(from_phone, ''), '[^0-9]', '', 'g'), 10) = ?", [digits])
    .whereRaw("(metadata->'ai_caller_relay'->>'homeowner_phone' IS NULL OR RIGHT(regexp_replace(COALESCE(metadata->'ai_caller_relay'->>'homeowner_phone', ''), '[^0-9]', '', 'g'), 10) <> ?)", [digits])
    .first('id');
  return Boolean(botLineRow);
}

function extractOriginCallId(input) {
  const m = input.metadata || {};
  return input.callLogId || m.call_log_id || m.callLogId || null;
}

function isNonFatalCallLogLookupError(err) {
  return err?.code === '42P01' || err instanceof TypeError || /relation .*call_log.* does not exist/i.test(err?.message || '');
}

function resolveCallLogConn(dbi) {
  const conn = dbi || require('../models/db');
  if (typeof conn !== 'function') return null;
  const probe = conn('call_log');
  return probe && typeof probe.whereRaw === 'function' ? conn : null;
}

async function aiCallerRelayBlocksAutomatedSms(input, opts = {}) {
  if (!isAutomatedCustomerSms(input)) return false;
  const originCallId = extractOriginCallId(input);
  const digits = String(input.to || '').replace(/\D/g, '').slice(-10);
  if (!originCallId && digits.length < 10) return false;
  try {
    const conn = resolveCallLogConn(opts.dbi);
    if (!conn) return false;
    return await queryAiCallerSmsMatch(conn, originCallId, digits);
  } catch (err) {
    if (isNonFatalCallLogLookupError(err)) return false;
    opts.logger?.warn(`[send_customer_message] ai-caller relay lookup failed — failing CLOSED: ${err?.code || err?.name || 'db_error'}`);
    return true;
  }
}

async function checkAiCallerAndTollFreeSms(input, opts = {}) {
  const tf = checkTollFreeSms(input);
  if (!tf.ok) return tf;
  return (await aiCallerRelayBlocksAutomatedSms(input, opts)) ? AI_CALLER_RELAY_SMS_BLOCK : { ok: true };
}

async function persistAiCallerRelayStamp(db, { call, procToken, stamp, callSid, maskSid, logger }) {
  if (!stamp) return;
  await db('call_log')
    .where({ id: call.id, processing_token: procToken })
    .update({
      metadata: db.raw("jsonb_set(COALESCE(metadata, '{}'::jsonb), '{ai_caller_relay}', ?::jsonb, true)", [JSON.stringify(stamp)]),
      updated_at: new Date(),
    })
    .catch((err) => logger?.warn(`[call-proc] ai_caller_relay metadata stamp failed for ${maskSid ? maskSid(callSid) : callSid}: ${err.message}`));
  call.metadata = { ...(typeof call.metadata === 'object' && call.metadata ? call.metadata : {}), ai_caller_relay: stamp };
}

function buildFinalCallMetadataExpr(db, timings, aiCallerRelayStamp) {
  if (aiCallerRelayStamp) {
    return db.raw(
      "jsonb_set(jsonb_set(COALESCE(metadata, '{}'::jsonb), '{processing_timings}', ?::jsonb, true), '{ai_caller_relay}', ?::jsonb, true)",
      [JSON.stringify(timings), JSON.stringify(aiCallerRelayStamp)],
    );
  }
  return db.raw(
    "jsonb_set(COALESCE(metadata, '{}'::jsonb) - 'ai_caller_relay', '{processing_timings}', ?::jsonb, true)",
    [JSON.stringify(timings)],
  );
}

async function prepareCallAiCallerState(db, { call, procToken, phone, transcription, extracted, v2CanonicalExtraction, callSecondaryContacts, callSid, maskSid, logger }) {
  const aiCallerRelay = detectAiCallerRelay({ call, transcript: transcription, extracted, v2Extraction: v2CanonicalExtraction, secondaryContacts: callSecondaryContacts });
  const skipCustomerForAiOrTollFree = aiCallerRelay.detected || isNanpTollFreeNumber(phone) || isCallCallerPhoneTollFree(call);
  const aiCallerRelayStamp = buildAiCallerRelayMetadataStamp(aiCallerRelay);
  await persistAiCallerRelayStamp(db, { call, procToken, stamp: aiCallerRelayStamp, callSid, maskSid, logger });
  return { aiCallerRelay, skipCustomerForAiOrTollFree, aiCallerRelayStamp };
}

module.exports = {
  AI_CALLER_DETECTOR_VERSION, AI_CALLER_PLACEHOLDER_FIRST_NAME, AI_CALLER_PLACEHOLDER_LAST_NAME,
  AI_CALLER_REVIEW_WARNING, AI_CALLER_RELAY_SMS_BLOCK, TOLL_FREE_SMS_BLOCK,
  cleanRelayedPhone, checkTollFreeSms, checkAiCallerAndTollFreeSms, aiCallerRelayBlocksAutomatedSms,
  persistAiCallerRelayStamp, prepareCallAiCallerState, buildFinalCallMetadataExpr,
  aiCallerOrThirdPartyAutoSendBlock, detectAiCallerRelay, extractRelayedHomeowner,
  projectAiCallerLeadContact, hasDistinctSecondaryContactPhone,
  readPersistedAiCallerRelay, buildAiCallerRelayMetadataStamp, isCallAiCallerRelay, isCallCallerPhoneTollFree,
};
