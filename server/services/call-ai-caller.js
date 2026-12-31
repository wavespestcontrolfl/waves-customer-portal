'use strict';
// Consumer AI calling-assistant relay detection, homeowner projection, and SMS guards.
// An active referral partner (call-referral-partner.js) calls for somebody else in the same way: the call links to no
// customer, its lead is the client's, and nothing is texted from it. It carries the same stamp, as REFERRAL_PARTNER.
const { toE164, isValidNanpNumber, isNanpTollFreeNumber, phoneIdentityKey } = require('../utils/phone');
const { firstExternalPhone } = require('./external-phone');
const { EMAIL_RE } = require('../utils/workable-lead-signal');
const { canonicalV2Secondary } = require('../utils/extraction-compat');
const { NON_LEAD_CALL_TYPES } = require('../utils/non-lead-call-content');
const { partnerLabel } = require('./call-referral-partner');

const AI_CALLER_DETECTOR_VERSION = 1;
const AI_CALLER_REVIEW_WARNING = 'Relayed by AI assistant — call first to confirm contact before sending';
const PARTNER_REVIEW_WARNING = 'Referral partner called for this client — call first to confirm contact before sending';
const REFERRAL_PARTNER = 'referral_partner';
const TOLL_FREE_SMS_BLOCK = Object.freeze({ ok: false, code: 'TOLL_FREE_SMS_BLOCKED', reason: 'Toll-free numbers cannot receive customer SMS' });
const WAVES_SELF_LINE_RE = /\b(?:(?:automated|ai)\s+assistant\s+for\s+waves|assistant\s+for\s+waves\s+pest\s+control|thank\s+you\s+for\s+calling\s+waves\s+pest\s+control|waves\s+pest\s+control,?\s+(?:this\s+is|how\s+(?:can|may)\s+i\s+help)\b|recording\s+this\s+call\s+for\s+quality|quality\s+and\s+training|monitoring\s+and\s+training)\b/i;
const HOLD_OR_SCREEN_RE = /\b(?:google\s+(?:to\s+)?hold\s+for\s+me|wait(?:ing)?\s+on\s+hold\s+for\s+(?:the\s+caller|them|him|her)|google\s+assistant\s+is\s+screening|screen(?:ing)?\s+this\s+call|state\s+your\s+name\s+and\s+reason)\b/i;
const GOOGLE_GEMINI_RE = /\b(?:this\s+is|i'?m|i\s+am|hi,?\s*i'?m)\s+gemini\b[^.\n]{0,90}\b(?:automated|ai|google|assistant|recorded\s+line|calling\s+(?:with|for|on\s+behalf))\b/i;
const GOOGLE_AUTOMATED_RE = /\b(?:this\s+is\s+)?an?\s+automated\s+(?:service|system|assistant)\s+(?:from|by)\s+google\b/i;
const GOOGLE_DUPLEX_RE = /\bgoogle(?:'s)?\s+(?:automated\s+(?:service|system|assistant)|ai\s+assistant|duplex)\b[^.\n]{0,120}\b(?:calling|on\s+behalf|for\s+a\s+(?:client|customer|user)|checking|looking\s+for|inquir)/i;
const VIRTUAL_OR_AI_ASSISTANT_RE = /\b(?:i'?m|i\s+am|this\s+is|my\s+name\s+is)\s+(?:[a-z]+,?\s+)?(?:[a-z][a-z'\-\s]{0,35}'s\s+|an?\s+)?(?:virtual|ai)\s+assistant\b/i;
const GENERIC_AUTOMATED_CALLER_RE = /\b(?:i'?m|i\s+am|this\s+is)\s+an?\s+(?:ai|automated)\s+(?:caller|system|assistant|service)\b[^.\n]{0,100}\b(?:calling\s+(?:for|on\s+behalf)|for\s+a\s+(?:client|customer|homeowner|user)|assisting)\b/i;
const MUSE_NOTES_DISCLOSURE_RE = /\bi(?:'m|\s+am)\s+recording\s+this\s+call\s+for\s+my\s+notes\b/i;
const RELAY_THIRD_PARTY_CUE_RE = /\b(?:calling\s+on\s+behalf\s+of|for\s+a\s+(?:client|customer|homeowner)|virtual\s+assistant|ai\s+assistant|he'?s\s+a\s+homeowner|she'?s\s+a\s+homeowner|can\s+text\s+(?:any\s+details|him|her|them)|text\s+(?:any\s+details|it|the\s+quote|the\s+estimate)\s+to\s+(?:his|her|their)|prefers?\s+not\s+to\s+give\s+an?\s+email|it'?s\s+just\s+me\s+who\s+can'?t)\b/i;
const BOT_FIRST_NAMES = new Set(['gemini', 'google', 'muse', 'assistant', 'automated']);
const NON_HOMEOWNER_ROLES = new Set(['real_estate_agent', 'realtor', 'lender', 'listing_agent', 'property_manager', 'staff', 'employee']);
const NO_RELAY = Object.freeze({ detected: false, version: AI_CALLER_DETECTOR_VERSION, assistant: null, reason: null, homeowner: null, ambiguousHomeowner: false });

const trimOrNull = (v) => String(v == null ? '' : v).trim() || null;
const normName = (v) => String(v || '').trim().toLowerCase().replace(/[^a-z0-9]/g, '');

function isOutboundDirection(callOrDirection) {
  const dir = typeof callOrDirection === 'string' ? callOrDirection : callOrDirection?.direction;
  return String(dir || '').trim().toLowerCase().startsWith('outbound');
}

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
  if (!e164 || isNanpTollFreeNumber(e164)) return null;
  return firstExternalPhone(e164) ? e164 : null;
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
  if (NON_HOMEOWNER_ROLES.has(String(c.role || '').trim().toLowerCase())) return null;
  const { first, last } = splitNameParts(c.first_name, c.last_name, c.name_full || c.name);
  if (first && !last && BOT_FIRST_NAMES.has(first.toLowerCase())) return null;
  const out = { first_name: first, last_name: last, phone: cleanRelayedPhone(c.phone_e164 || c.phone || c.phone_raw_spoken), email: cleanRelayedEmail(c.email) };
  return Object.values(out).some(Boolean) ? out : null;
}

function listSecondaryEntries(obj) {
  if (!obj || typeof obj !== 'object') return [];
  const arr = Array.isArray(obj.secondary_contacts) ? obj.secondary_contacts : [];
  return obj.secondary_contact ? [...arr, obj.secondary_contact] : arr;
}

function dedupeExactCandidates(list) {
  const seen = new Set();
  return list.filter((c) => {
    const key = [normName(c.first_name), normName(c.last_name), phoneIdentityKey(c.phone) || '', c.email || ''].join('|');
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function collectSourceCandidateGroups(opts = {}) {
  const filterStaff = typeof opts.withoutAnsweringStaffName === 'function'
    ? (list) => opts.withoutAnsweringStaffName(list, opts.call || {}) : (list) => list;
  const sources = [
    listSecondaryEntries(opts.v2Extraction),
    listSecondaryEntries(opts.extracted),
    Array.isArray(opts.secondaryContacts) ? opts.secondaryContacts : [],
  ];
  return sources
    .map((list) => dedupeExactCandidates(filterStaff(list.map(normalizeCandidate).filter(Boolean))))
    .filter((group) => group.length > 0);
}

function collectSecondaryCandidates(opts = {}) {
  const groups = collectSourceCandidateGroups(opts);
  return groups.length ? groups[0] : [];
}

function contactsConflict(a, b) {
  const [ap, bp] = [phoneIdentityKey(a.phone), phoneIdentityKey(b.phone)];
  if (ap && bp && ap !== bp) return true;
  if (a.email && b.email && a.email !== b.email) return true;
  const [af, bf, al, bl] = [normName(a.first_name), normName(b.first_name), normName(a.last_name), normName(b.last_name)];
  return Boolean((af && bf && af !== bf) || (al && bl && al !== bl));
}

function sharesIdentityAnchor(a, b) {
  const [ap, bp] = [phoneIdentityKey(a.phone), phoneIdentityKey(b.phone)];
  if (ap && bp && ap === bp) return true;
  if (a.email && b.email && a.email === b.email) return true;
  const [af, bf, al, bl] = [normName(a.first_name), normName(b.first_name), normName(a.last_name), normName(b.last_name)];
  return Boolean(af && al && af === bf && al === bl);
}

function mergeAnchoredGroup(candidates) {
  let merged = { ...candidates[0] };
  for (let i = 1; i < candidates.length; i += 1) {
    if (contactsConflict(merged, candidates[i]) || !sharesIdentityAnchor(merged, candidates[i])) {
      return null;
    }
    merged = {
      first_name: merged.first_name || candidates[i].first_name || null,
      last_name: merged.last_name || candidates[i].last_name || null,
      phone: merged.phone || candidates[i].phone || null,
      email: merged.email || candidates[i].email || null,
    };
  }
  return merged;
}

const withFullName = (contact) => ({ ...contact, full_name: [contact.first_name, contact.last_name].filter(Boolean).join(' ') || null });

function extractRelayedHomeowner(opts = {}) {
  const groups = collectSourceCandidateGroups(opts);
  if (!groups.length) return { homeowner: null, ambiguous: false };
  const merged = mergeAnchoredGroup(groups[0]);
  if (!merged) return { homeowner: null, ambiguous: true };
  // Cross-check other extractors: quarantine if any candidate conflicts with the primary identity.
  for (let g = 1; g < groups.length; g += 1) {
    for (const alt of groups[g]) {
      if (contactsConflict(merged, alt)) return { homeowner: null, ambiguous: true };
    }
  }
  return { homeowner: withFullName(merged), ambiguous: false };
}

function readPersistedAiCallerRelay(call) {
  const stamp = parseJsonObject(call?.metadata).ai_caller_relay;
  return stamp && typeof stamp === 'object' ? stamp : null;
}

const partnerNameOnCall = (call) => readPersistedAiCallerRelay(call)?.partner_name || '';

function hydratePersistedDetection(p) {
  const hasHw = Boolean(p.homeowner_name || p.homeowner_phone || p.homeowner_email);
  const fallbackHw = hasHw ? {
    first_name: p.homeowner_first_name || null, last_name: p.homeowner_last_name || null,
    full_name: p.homeowner_name || null, phone: p.homeowner_phone || null, email: p.homeowner_email || null,
  } : null;
  return {
    detected: p.detected, version: p.version || AI_CALLER_DETECTOR_VERSION, assistant: p.assistant || null,
    reason: p.reason || null, homeowner: p.homeowner || fallbackHw, ambiguousHomeowner: p.ambiguous_homeowner === true,
  };
}

const isPartnerRelay = (relay) => Boolean(relay?.detected && relay.assistant === REFERRAL_PARTNER);

// Is this contact the partner himself? His number, or his name with no other number to it (a client can share his name).
function isPartnerContact(contact, partner) {
  const key = phoneIdentityKey(contact.phone);
  if (key) return key === phoneIdentityKey(partner.phone_e164);
  const name = normName(`${contact.first_name || ''}${contact.last_name || ''}`);
  const contactName = String(partner.contact_name || '').trim();
  return Boolean(name) && [normName(contactName), normName(contactName.split(/\s+/)[0])].includes(name);
}

// The client written down as the caller: a number other than the calling line, with a name that is not the partner's.
// A caller who gave a business is the partner, however his name was heard.
function clientHeardAsCaller({ call, phone, extracted, v2Extraction }, isClient) {
  if (v2Extraction?.caller?.organization_name || !phone || phoneIdentityKey(phone) === callLegPhoneKey(call)) return null;
  const { first_name, last_name, email } = extracted || {};
  const contact = normalizeCandidate({ first_name, last_name, email, phone });
  if (!contact?.phone || !contact.first_name || !isClient(contact) || !isClient({ ...contact, phone: null })) return null;
  return withFullName(contact);
}

// A first name alone, when any reading has a fuller entry under it, is that same person written down a second time.
function withoutBareNames(list, everyone) {
  const isBare = (contact) => !(contact.last_name || contact.phone || contact.email);
  const fuller = new Set(everyone.filter((contact) => !isBare(contact)).map((contact) => normName(contact.first_name)));
  return list.filter((contact) => !isBare(contact) || !fuller.has(normName(contact.first_name)));
}

function partnerRelay(opts) {
  const { referralPartner: partner, withoutAnsweringStaffName: withoutStaff } = opts;
  // A seller or agent named to let us in is not the client: the same rule that keeps them off a customer's record.
  const { collectRawSecondarySources, isExcludedSellerSideProfileContact } = require('./call-realtor-buyer');
  const rawSources = [...collectRawSecondarySources(opts), ...listSecondaryEntries(opts.extracted), ...(opts.secondaryContacts || [])];
  const isClient = (contact) => !isPartnerContact(contact, partner) && !isExcludedSellerSideProfileContact(contact, { rawSources });
  // The two places one extraction writes the same contact are read as one person first.
  const { v2Extraction: v2 } = opts;
  const clients = {
    ...opts, v2Extraction: v2 && { ...v2, secondary_contact: canonicalV2Secondary(v2) },
    withoutAnsweringStaffName: (list, call) => (typeof withoutStaff === 'function' ? withoutStaff(list, call) : list)
      .filter(isClient),
  };
  const asCaller = clientHeardAsCaller(opts, isClient);
  const everyone = [...collectSourceCandidateGroups(clients).flat(), asCaller].filter(Boolean);
  const named = { ...clients, withoutAnsweringStaffName: (list, call) => withoutBareNames(clients.withoutAnsweringStaffName(list, call), everyone) };
  const { homeowner: heard, ambiguous } = extractRelayedHomeowner(named);
  // One reading can have the client's name and another their number: every reading of the same person counts.
  // Two that disagree about that person (two numbers for one name) settle nothing: staff sort it out. A caller under
  // another name is most likely the partner, misheard, so the client he named stands.
  let homeowner = heard;
  for (const reading of heard ? everyone : []) {
    if (!homeowner || !sharesIdentityAnchor(homeowner, reading)) continue;
    const merged = mergeAnchoredGroup([homeowner, reading]);
    homeowner = merged && withFullName(merged);
  }
  const unsettled = ambiguous || Boolean(heard && !homeowner);
  return {
    detected: true, version: AI_CALLER_DETECTOR_VERSION, assistant: REFERRAL_PARTNER, reason: 'active_referral_partner',
    partnerName: partnerLabel(partner), ambiguousHomeowner: unsettled,
    homeowner: homeowner || (unsettled ? null : asCaller),
  };
}

// A client the partner named, with a way to reach them. The call is about new work for them even when it was read as a
// partner's or a vendor's; one about a visit, a bill or a complaint on file is not.
function partnerNamedClient(relay, extracted) {
  if (!isPartnerRelay(relay) || !relay.homeowner?.full_name) return false;
  const callType = String(extracted?.call_type || '').trim().toLowerCase();
  return Boolean(relay.homeowner.phone || relay.homeowner.email || trimOrNull(extracted?.address_line1)) && !NON_LEAD_CALL_TYPES.has(callType);
}

function matchAiAssistantRule(callerText, allNonWavesText, opts) {
  if (GOOGLE_GEMINI_RE.test(callerText) || GOOGLE_GEMINI_RE.test(allNonWavesText)) return { assistant: 'google_gemini', reason: 'self_identified_google_gemini' };
  if (GOOGLE_AUTOMATED_RE.test(callerText) || GOOGLE_AUTOMATED_RE.test(allNonWavesText)) return { assistant: 'google_automated', reason: 'self_identified_google_automated' };
  if (GOOGLE_DUPLEX_RE.test(callerText) || GOOGLE_DUPLEX_RE.test(allNonWavesText)) return { assistant: 'google_automated', reason: 'self_identified_google_duplex' };
  if (VIRTUAL_OR_AI_ASSISTANT_RE.test(callerText)) return { assistant: MUSE_NOTES_DISCLOSURE_RE.test(callerText) ? 'meta_muse' : 'virtual_assistant', reason: 'self_identified_virtual_assistant' };
  if (GENERIC_AUTOMATED_CALLER_RE.test(callerText)) return { assistant: 'automated_assistant', reason: 'self_identified_automated_caller' };
  if (MUSE_NOTES_DISCLOSURE_RE.test(callerText) && (RELAY_THIRD_PARTY_CUE_RE.test(callerText) || collectSecondaryCandidates(opts).length > 0)) {
    return { assistant: 'meta_muse', reason: 'notes_disclosure_with_third_party_relay' };
  }
  return null;
}

function resolveTranscriptText(opts) {
  return String((opts.transcript != null ? opts.transcript : opts.call?.transcription) || '').trim();
}

function detectAiCallerRelay(opts = {}) {
  const { call, usePersisted, callDirection } = opts;
  if (opts.referralPartner) return partnerRelay(opts);
  const persisted = usePersisted ? readPersistedAiCallerRelay(call) : null;
  if (persisted && typeof persisted.detected === 'boolean') return hydratePersistedDetection(persisted);
  if (isOutboundDirection(callDirection || call)) return { ...NO_RELAY };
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
    detected: true, version: detection.version || AI_CALLER_DETECTOR_VERSION,
    assistant: trimOrNull(detection.assistant), reason: trimOrNull(detection.reason),
    homeowner_first_name: trimOrNull(hw.first_name), homeowner_last_name: trimOrNull(hw.last_name),
    homeowner_name: trimOrNull(hw.full_name), homeowner_phone: trimOrNull(hw.phone),
    homeowner_email: trimOrNull(hw.email), ambiguous_homeowner: detection.ambiguousHomeowner === true,
    ...(detection.partnerName ? { partner_name: detection.partnerName } : {}),
  };
}

function isCallAiCallerRelay(call, opts = {}) {
  const persisted = readPersistedAiCallerRelay(call);
  if (persisted && typeof persisted.detected === 'boolean') return persisted.detected;
  return detectAiCallerRelay({ call, ...opts }).detected;
}

function isCallCallerPhoneTollFree(call) {
  return Boolean(call && isNanpTollFreeNumber(isOutboundDirection(call) ? call.to_phone : call.from_phone));
}

function projectAiCallerLeadContact(detection, extracted = {}) {
  if (!detection?.detected) return { contactExtracted: extracted, contactPhone: null, projected: false };
  const hw = detection.homeowner;
  if (!hw || !Object.values(hw).some(Boolean)) {
    return { projected: true, contactPhone: null, contactExtracted: { ...extracted, first_name: null, last_name: null, email: null } };
  }
  const emailQuarantined = Array.isArray(extracted?.email_candidates) && extracted.email_candidates.length >= 2;
  return {
    projected: true,
    contactPhone: trimOrNull(hw.phone),
    contactExtracted: { ...extracted, first_name: trimOrNull(hw.first_name), last_name: trimOrNull(hw.last_name), email: emailQuarantined ? null : trimOrNull(hw.email) },
  };
}

function callLegPhoneKey(call) {
  if (!call) return null;
  return phoneIdentityKey(isOutboundDirection(call) ? (call.to_phone || call.from_phone) : (call.from_phone || call.to_phone));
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
  return hasDistinctSecondaryContactPhone([v1, v2], callRow) ? 'secondary_contact_phone_differs' : null;
}

function checkTollFreeSms(input) {
  if (!input || input.channel !== 'sms' || ['internal', 'admin', 'tech'].includes(input.audience)) return { ok: true };
  return isNanpTollFreeNumber(input.to) ? TOLL_FREE_SMS_BLOCK : { ok: true };
}

function botRelayAniForHold(call, aiCallerRelay) {
  // A partner answers his own line: it is a number to call back, not one to hold.
  if (!aiCallerRelay?.detected || isPartnerRelay(aiCallerRelay) || isOutboundDirection(call)) return null;
  const ani = trimOrNull(call?.from_phone);
  if (!ani || isNanpTollFreeNumber(ani)) return null;
  const aniKey = phoneIdentityKey(ani);
  return aniKey && aniKey !== phoneIdentityKey(aiCallerRelay.homeowner?.phone) ? ani : null;
}

async function persistAiCallerRelayStamp(db, { call, procToken, stamp, callSid, maskSid, logger }) {
  if (!stamp) return;
  await db('call_log')
    .where({ id: call.id, processing_token: procToken })
    .update({
      metadata: db.raw("jsonb_set(COALESCE(metadata, '{}'::jsonb), '{ai_caller_relay}', ?::jsonb, true)", [JSON.stringify(stamp)]),
      updated_at: new Date(),
    })
    .catch((err) => logger?.warn(`[call-proc] ai_caller_relay metadata stamp failed for ${maskSid ? maskSid(callSid) : callSid}: ${err?.code || err?.name || 'db_error'}`));
  call.metadata = { ...(typeof call.metadata === 'object' && call.metadata ? call.metadata : {}), ai_caller_relay: stamp };
}

function buildFinalCallMetadataExpr(db, timings, aiCallerRelayStamp) {
  if (aiCallerRelayStamp) {
    return db.raw(
      "jsonb_set(jsonb_set(COALESCE(metadata, '{}'::jsonb), '{processing_timings}', ?::jsonb, true), '{ai_caller_relay}', ?::jsonb, true)",
      [JSON.stringify(timings), JSON.stringify(aiCallerRelayStamp)],
    );
  }
  return db.raw("jsonb_set(COALESCE(metadata, '{}'::jsonb) - 'ai_caller_relay', '{processing_timings}', ?::jsonb, true)", [JSON.stringify(timings)]);
}

function isWorkableAiRelayLead(aiCallerRelay, extracted, concreteServiceText) {
  return Boolean(aiCallerRelay?.detected && (concreteServiceText(extracted?.matched_service) || concreteServiceText(extracted?.requested_service)
    || partnerNamedClient(aiCallerRelay, extracted)));
}

function resolveProjectedCallContact(aiCallerRelay, buyerContact, extracted) {
  return aiCallerRelay?.detected ? projectAiCallerLeadContact(aiCallerRelay, extracted) : buyerContact;
}

async function prepareCallAiCallerState(db, { call, procToken, phone, transcription, extracted, v2CanonicalExtraction, callSecondaryContacts, withoutAnsweringStaffName, customerLinkOverride, referralPartner, callSid, maskSid, logger }) {
  const aiCallerRelay = detectAiCallerRelay({ referralPartner, phone, call, transcript: transcription, extracted, v2Extraction: v2CanonicalExtraction, secondaryContacts: callSecondaryContacts, withoutAnsweringStaffName });
  if (partnerNamedClient(aiCallerRelay, extracted)) extracted.is_lead = true;
  const skipCustomerForAiOrTollFree = aiCallerRelay.detected || isNanpTollFreeNumber(phone) || isCallCallerPhoneTollFree(call);
  const aiCallerRelayStamp = buildAiCallerRelayMetadataStamp(aiCallerRelay);
  await persistAiCallerRelayStamp(db, { call, procToken, stamp: aiCallerRelayStamp, callSid, maskSid, logger });
  const clearAutoCustomerLink = Boolean((aiCallerRelay.detected || isCallCallerPhoneTollFree(call)) && !customerLinkOverride);
  if (clearAutoCustomerLink) call.customer_id = null;
  return { aiCallerRelay, skipCustomerForAiOrTollFree, aiCallerRelayStamp, clearAutoCustomerLink, botRelayAni: botRelayAniForHold(call, aiCallerRelay) };
}

module.exports = {
  AI_CALLER_DETECTOR_VERSION, AI_CALLER_REVIEW_WARNING, PARTNER_REVIEW_WARNING, TOLL_FREE_SMS_BLOCK,
  isPartnerRelay, partnerNamedClient, partnerNameOnCall,
  isOutboundDirection, cleanRelayedPhone, checkTollFreeSms, botRelayAniForHold,
  persistAiCallerRelayStamp, prepareCallAiCallerState, buildFinalCallMetadataExpr,
  resolveProjectedCallContact, isWorkableAiRelayLead,
  aiCallerOrThirdPartyAutoSendBlock, detectAiCallerRelay, extractRelayedHomeowner,
  projectAiCallerLeadContact, hasDistinctSecondaryContactPhone,
  readPersistedAiCallerRelay, buildAiCallerRelayMetadataStamp, isCallAiCallerRelay, isCallCallerPhoneTollFree,
};
