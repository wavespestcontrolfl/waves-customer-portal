'use strict';

/**
 * Focused call-pipeline hygiene guards and operational safety checks (PR A2):
 * - Competitor-caused complaint suppression for `keepComplaintCallAlert`
 * - Active-customer protection against false terminal `spam` classification
 * - Allowlisted `extraction_failed` error classification & 3-in-60m outage alert
 */

const logger = require('./logger');
const { whereNotSandboxCall } = require('./voice-agent/relay-protocol');
const { concreteServiceText } = require('../utils/workable-lead-signal');
const { customerPhoneLookupKey, knownCallerPhoneExists } = require('../utils/known-caller-phone');
const TWILIO_NUMBERS = require('../config/twilio-numbers');

const COMPETITOR_ENTITY = '(?:terminix|orkin|truly\\s*nolen|massey|aptive|home\\s*team|eco\\s*shield|bulwark|previous\\s+(?:pest\\s+)?company|other\\s+(?:pest\\s+)?company|former\\s+(?:pest\\s+)?company|old\\s+(?:pest\\s+)?company)';
const COMPETITOR_ENTITY_RE = new RegExp(`\\b${COMPETITOR_ENTITY}\\b`, 'i');
const COMPETITOR_CAUSED_RE = new RegExp(
  `\\b(?:(?:frustrated|unhappy|upset|mad|angry|dissatisfied|disappointed|issues?|problems?|trouble|complaints?)\\s+(?:with|about|against)\\s+${COMPETITOR_ENTITY}`
  + `|${COMPETITOR_ENTITY}\\s+(?:never\\s+showed|missed|skipped|failed|didn'?t|did\\s+not|overcharged|raised|ignored|damaged|ruined|dropped|cancelled|canceled|was\\s+(?:late|rude|terrible|awful|bad)))\\b`,
  'i',
);
const SWITCHING_TO_COMPETITOR_RE = new RegExp(`\\b(?:switch(?:ing)?|mov(?:e|ing)|go(?:ing)?|call(?:ing)?)\\s+(?:to|with)\\s+${COMPETITOR_ENTITY}\\b`, 'i');
const WAVES_PROSPECT_SWITCH_RE = /\b(?:(?:wants?|wanted|wanting|looking|plans?|planning|called|calling|hopes?|hoping)\s+(?:to\s+)?(?:switch(?:ing)?|move|moving|come|coming|try|use|hire|book)\s+(?:over\s+)?(?:to\s+)?waves|wants?\s+waves\s+instead|switch(?:ing)?\s+(?:over\s+)?to\s+waves)\b/gi;
const WAVES_OR_DIRECT_FAULT_RE = /\b(?:waves|your\s+(?:tech|technician|office|billing|invoice|charge|service|driver|company|team|crew)|billed\s+us|charged\s+us|you\s+guys|refund|credit|reimburse|reimbursement)\b/i;
const GENERIC_COMPLAINT_CUE_RE = /\b(?:cancel(?:ed|led|ing|ling|ation)?|missed|skipped|never\s+showed|no[- ]?show|late|overcharged|damaged|ruined|rude|terrible|awful|unhappy|upset|frustrated|angry|complaint|complained|explanation|problem|issue|wrong|failed|ignored)\b/i;

const OUTAGE_WINDOW_MS = 60 * 60 * 1000;
const OUTAGE_MIN_FAILURES = 3;
const OUTAGE_DEDUPE_KEY = 'call-extraction-outage:60m';

const ERROR_CATEGORY_RULES = [
  ['rate_limit', (status, code, _name, msg) => status === 429 || /\b(?:429|rate[_ -]?limit)\b/i.test(`${code} ${msg}`)],
  ['quota_exceeded', (_s, code, _n, msg) => /\b(?:insufficient[_ -]?quota|quota[_ -]?exceeded|billing|spending[_ -]?limit|credit)\b/i.test(`${code} ${msg}`)],
  ['auth_error', (status, code, _n, msg) => status === 401 || status === 403 || /\b(?:unauthorized|invalid[_ -]?api[_ -]?key|authentication)\b/i.test(`${code} ${msg}`)],
  ['timeout', (_s, code, name, msg) => /^(?:ETIMEDOUT|ECONNABORTED|ABORT_ERR)$/i.test(code) || /AbortError/i.test(name) || /\btimed?\s*out\b/i.test(msg)],
  ['provider_overloaded', (status, code, _n, msg) => status === 503 || status === 529 || /\boverloaded\b/i.test(`${code} ${msg}`)],
  ['provider_5xx', (status) => status != null && status >= 500],
  ['provider_4xx', (status) => status != null && status >= 400],
  ['network_error', (_s, code, _n, msg) => /^(?:ECONNRESET|ENOTFOUND|ECONNREFUSED|EAI_AGAIN|UND_ERR_)/i.test(code) || /\b(?:fetch failed|socket hang up|network)\b/i.test(msg)],
  ['invalid_response', (_s, code, name, msg) => /SyntaxError/i.test(name) || /\b(?:json|empty response|invalid schema|malformed)\b/i.test(`${code} ${msg}`)],
];

function sentenceIsSafeCompetitorOnly(sentence) {
  if (SWITCHING_TO_COMPETITOR_RE.test(sentence)) return false;
  const withoutProspectSwitch = sentence.replace(WAVES_PROSPECT_SWITCH_RE, ' ');
  if (WAVES_OR_DIRECT_FAULT_RE.test(withoutProspectSwitch)) return false;
  if (GENERIC_COMPLAINT_CUE_RE.test(withoutProspectSwitch) && !COMPETITOR_ENTITY_RE.test(withoutProspectSwitch)) {
    return false;
  }
  return true;
}

function isCompetitorOrNonWavesComplaint(v2Extraction = null) {
  if (!v2Extraction || typeof v2Extraction !== 'object') return false;
  const objections = (Array.isArray(v2Extraction?.sentiment_and_lead?.objections_raised)
    ? v2Extraction.sentiment_and_lead.objections_raised
    : []).map((o) => String(o || '').trim()).filter(Boolean);
  const summary = String(v2Extraction?.meta?.call_summary || '').trim();
  const sentences = summary.split(/[.!?\n]+/).map((s) => s.trim()).filter(Boolean);
  const allParts = [...objections, ...sentences];
  if (!allParts.length) return false;
  if (!allParts.every(sentenceIsSafeCompetitorOnly)) return false;
  if (objections.length && !objections.every((o) => COMPETITOR_CAUSED_RE.test(o))) return false;
  return allParts.some((part) => COMPETITOR_CAUSED_RE.test(part));
}

function isActiveKnownCustomerCall({ knownCaller = null, knownCallerLookupFailed = false, call = null } = {}) {
  if (knownCallerLookupFailed || !knownCaller?.id || knownCaller.isExistingCustomer !== true) return false;
  return Boolean(call?.customer_id && String(call.customer_id) === String(knownCaller.id));
}

function clearSpamForActiveCustomer({ extracted, knownCaller = null, knownCallerLookupFailed = false, call = null } = {}) {
  if (extracted?.is_spam && isActiveKnownCustomerCall({ knownCaller, knownCallerLookupFailed, call })) {
    extracted.is_spam = false;
  }
}

function extractHttpStatus(err) {
  const raw = err?.status ?? err?.statusCode ?? err?.response?.status ?? null;
  const n = Number(raw);
  if (Number.isInteger(n) && n >= 100 && n <= 599) return n;
  const msg = String(err?.message || (typeof err === 'string' ? err : ''));
  const m = msg.match(/\b(?:HTTP|API|status(?:\s+code)?)\s*[:=]?\s*([45]\d{2})\b/i);
  return m ? Number(m[1]) : null;
}

function classifyErrorCategory(status, code, name, msg) {
  const hit = ERROR_CATEGORY_RULES.find(([, matches]) => matches(status, code, name, msg));
  return hit ? hit[0] : 'unknown_error';
}

function classifyExtractionError(err) {
  const status = extractHttpStatus(err);
  const code = String(err?.code || '').trim();
  const name = String(err?.name || '').trim();
  const msg = String(err?.message || (typeof err === 'string' ? err : '')).trim();
  return { category: classifyErrorCategory(status, code, name, msg), status };
}

function buildSanitizedExtractionErrorPayload(err, now = new Date()) {
  const { category, status } = classifyExtractionError(err);
  return JSON.stringify({ category, status, at: now.toISOString() });
}

async function maybeAlertExtractionOutage({ db: conn, err, now = new Date() } = {}) {
  if (typeof conn !== 'function') return null;
  try {
    const sinceIso = new Date(now.getTime() - OUTAGE_WINDOW_MS).toISOString();
    const countQuery = whereNotSandboxCall(conn('call_log'))
      .whereRaw("(metadata->'last_extraction_error'->>'at') IS NOT NULL")
      .whereRaw("(metadata->'last_extraction_error'->>'at')::timestamptz >= ?", [sinceIso]);
    if (typeof countQuery?.count !== 'function') return null;
    const row = await countQuery.count('* as n').first().catch(() => null);
    const recentFailures = Number(row?.n || 0);
    if (recentFailures < OUTAGE_MIN_FAILURES) return null;

    const { category, status } = classifyExtractionError(err);
    const statusText = status ? `, HTTP ${status}` : '';
    const { raiseAdminAlert } = require('./admin-alert-compose');
    return await raiseAdminAlert('agents', {
      area: 'System',
      action: 'check call extraction failures',
      why: `${recentFailures} calls failed extraction in the last hour.`,
      severity: 'needs-you',
      link: '/admin/agents',
      subject: { type: 'check', id: 'call-extraction-outage-60m' },
      doneWhen: 'extraction_recovers',
      who: 'person',
    }, {
      detail: `${recentFailures} distinct calls failed extraction in the last 60 minutes (latest category: ${category}${statusText}). Check AI provider status and reprocess failed calls.`,
      bell: true,
      dedupeKey: OUTAGE_DEDUPE_KEY,
      dedupeWindowMs: OUTAGE_WINDOW_MS,
      dedupeOpenOnly: true,
      metadata: {
        source: 'call-extraction-outage',
        category,
        status,
        recentFailures,
        lastFailureAt: now.toISOString(),
      },
    });
  } catch (alertErr) {
    logger.warn(`[call-hygiene] outage alert failed: ${alertErr?.code || alertErr?.name || 'error'}`);
    return null;
  }
}

// ── Spoofed-number callback voicemail detection (owner 2026-11-29) ──
// External scammers periodically spoof Waves tracking numbers. When a victim
// calls back and leaves a voicemail ("someone from your office called my cell
// phone and left me a message"), V2 does not know whether Waves ever contacted
// them. Prove zero prior Waves contact in Postgres before classifying the
// voicemail as wrong_number so we never mint a fake lead, text a quote link,
// or count a spoof callback against the press-1 trial stop rule.
const SPOOF_SERVICE_CUE_RE = /\b(?:pest|bug|bugs|ant|ants|roach|roaches|cockroach|termite|termites|wdo|rodent|rat|rats|mouse|mice|mosquito|mosquitoes|wasp|wasps|bee|bees|hornet|hornets|spider|spiders|flea|fleas|tick|ticks|bed\s*bug|lawn|grass|turf|weed|weeds|tree|trees|shrub|shrubs|palm|palms|spray|treat|treatment|exterminat\w*|quote|estimate|price|pricing|inspect|inspection|appointment|schedule|reschedule|invoice|bill|billing|payment|technician|service)\b/i;

const SPOOF_CALLBACK_CUE_RE = [
  /\b(?:(?:someone|somebody)(?:\s+(?:from|at)\s+(?:your\s+)?(?:office|company|place))?|your\s+office|your\s+company|you\s+guys|y'?all|this\s+number)\s+(?:just\s+|earlier\s+|recently\s+)?called\s+(?:me|my\b)/i,
  /\b(?:got|received|had|returning|saw|missed)\s+(?:a\s+)?(?:missed\s+call|phone\s+call|call|message|voicemail)\s+from\s+(?:this\s+number|your\s+(?:office|number|company)|you\b)/i,
  /\b(?:called\s+my\s+(?:cell|phone|number)|called\s+me)\s+and\s+left\s+(?:me\s+)?a\s+(?:message|voicemail)\b/i,
  /\b(?:take\s+me\s+off|remove\s+(?:me|my\s+number)\s+from)\s+(?:your|the)\s+(?:call\s+|calling\s+)?list\b/i,
  /\b(?:stop|quit)\s+calling\s+(?:me|my\s+(?:cell|phone|number))\b/i,
  /\bwho\s+(?:is\s+this|are\s+you)\b[\s\S]{0,80}\bcalled\s+(?:me|my\b)/i,
];

function extractCallerSpeechOnly(transcript) {
  const raw = String(transcript || '').trim();
  if (!raw) return '';
  if (!/^(?:Caller|Agent):/im.test(raw)) return raw;
  const callerLines = [];
  let speaker = null;
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const callerMatch = trimmed.match(/^Caller:\s*(.*)$/i);
    if (callerMatch) {
      speaker = 'caller';
      if (callerMatch[1].trim()) callerLines.push(callerMatch[1].trim());
      continue;
    }
    if (/^Agent:/i.test(trimmed)) {
      speaker = 'agent';
      continue;
    }
    if (speaker === 'caller') callerLines.push(trimmed);
  }
  return callerLines.join(' ').trim();
}

function looksLikeSpoofCallbackTranscript(transcript) {
  const callerText = extractCallerSpeechOnly(transcript);
  if (callerText.length < 12) return false;
  if (SPOOF_SERVICE_CUE_RE.test(callerText)) return false;
  return SPOOF_CALLBACK_CUE_RE.some((re) => re.test(callerText));
}

function collectSpoofCheckPhones({ call = null, extracted = null } = {}) {
  const rawList = [call?.from_phone, extracted?.phone, extracted?.text_phone];
  const seen = new Map();
  for (const raw of rawList) {
    if (!raw || TWILIO_NUMBERS.isInternalNumber(raw)) continue;
    const key = customerPhoneLookupKey(raw);
    if (key.length === 10 && !seen.has(key)) {
      seen.set(key, String(raw).trim());
    }
  }
  return Array.from(seen.entries()).map(([last10, raw]) => ({ last10, raw }));
}

async function phoneHasPriorWavesContact(conn, { raw, last10 }, beforeDate) {
  if (await knownCallerPhoneExists(conn, raw, 3000)) return true;

  const priorCall = await whereNotSandboxCall(conn('call_log'))
    .where('created_at', '<', beforeDate)
    .where((qb) => {
      qb.where((out) => out
        .where('direction', 'outbound')
        .whereRaw("right(regexp_replace(COALESCE(to_phone, ''), '\\D', '', 'g'), 10) = ?", [last10]))
        .orWhere((inb) => inb
          .where('direction', 'inbound')
          .where('answered_by', 'human')
          .whereRaw("right(regexp_replace(COALESCE(from_phone, ''), '\\D', '', 'g'), 10) = ?", [last10]));
    })
    .first('id');
  if (priorCall) return true;

  const priorSms = await conn('sms_log')
    .where('direction', 'outbound')
    .where('created_at', '<', beforeDate)
    .whereRaw("right(regexp_replace(COALESCE(to_phone, ''), '\\D', '', 'g'), 10) = ?", [last10])
    .first('id');
  if (priorSms) return true;

  const priorLead = await conn('leads')
    .whereNull('deleted_at')
    .where('created_at', '<', beforeDate)
    .whereRaw("right(regexp_replace(COALESCE(phone, ''), '\\D', '', 'g'), 10) = ?", [last10])
    .first('id');
  return Boolean(priorLead);
}

async function hasNoPriorWavesContact(conn, phones, beforeDate) {
  if (typeof conn !== 'function' || !Array.isArray(phones) || !phones.length) return false;
  if (!(beforeDate instanceof Date) || Number.isNaN(beforeDate.getTime())) return false;
  try {
    for (const phone of phones) {
      if (await phoneHasPriorWavesContact(conn, phone, beforeDate)) return false;
    }
    return true;
  } catch (err) {
    // Log code/name only: a Knex error echoes bound phone digits.
    logger.warn(`[call-hygiene] spoof-callback history check failed (failing open): ${err?.code || err?.name || 'error'}`);
    return false;
  }
}

function hasAnyConcreteServiceSignal(extracted = null) {
  if (!extracted || typeof extracted !== 'object') return false;
  return Boolean(
    concreteServiceText(extracted.matched_service)
    || concreteServiceText(extracted.requested_service)
    || concreteServiceText(extracted.specific_service_name)
    || extracted.quote_requested === true,
  );
}

function isUnknownCallerContext({ call, knownCaller, knownCallerLookupFailed }) {
  if (knownCallerLookupFailed) return false;
  if (call && call.customer_id) return false;
  if (knownCaller && (knownCaller.id || knownCaller.matched || knownCaller.isExistingCustomer)) return false;
  return true;
}

async function detectSpoofCallbackVoicemail({
  db: conn,
  call = null,
  extracted = null,
  transcript = '',
  knownCaller = null,
  knownCallerLookupFailed = false,
} = {}) {
  if (!isUnknownCallerContext({ call, knownCaller, knownCallerLookupFailed })) return false;
  if (hasAnyConcreteServiceSignal(extracted)) return false;
  if (!looksLikeSpoofCallbackTranscript(transcript)) return false;
  const phones = collectSpoofCheckPhones({ call, extracted });
  if (!phones.length) return false;
  const beforeDate = call && call.created_at ? new Date(call.created_at) : null;
  return hasNoPriorWavesContact(conn, phones, beforeDate);
}

async function applySpoofCallbackVoicemailOverride({
  db: conn,
  call = null,
  extracted = null,
  transcript = '',
  knownCaller = null,
  knownCallerLookupFailed = false,
  voicemailChannel = false,
  outbound = false,
  maskedCallSid = '',
} = {}) {
  if (!voicemailChannel || outbound || !extracted || extracted.is_spam) return false;
  const matched = await detectSpoofCallbackVoicemail({
    db: conn, call, extracted, transcript, knownCaller, knownCallerLookupFailed,
  });
  if (!matched) return false;
  extracted.is_spam = true;
  extracted.is_lead = false;
  extracted.call_type = 'wrong_number';
  extracted.requested_service = null;
  extracted.matched_service = null;
  logger.info(`[call-proc] Classified ${maskedCallSid} as spoof-callback voicemail (zero prior Waves contact)`);
  return true;
}

function buildTerminalMetadataUpdate(conn, v1Timings, spoofCallbackVoicemail) {
  if (v1Timings && spoofCallbackVoicemail) {
    return conn.raw(
      "jsonb_set(COALESCE(metadata, '{}'::jsonb), '{processing_timings}', ?::jsonb, true) || '{\"spoof_callback_voicemail\":true}'::jsonb",
      [v1Timings],
    );
  }
  if (v1Timings) {
    return conn.raw("jsonb_set(COALESCE(metadata, '{}'::jsonb), '{processing_timings}', ?::jsonb, true)", [v1Timings]);
  }
  if (spoofCallbackVoicemail) {
    return conn.raw("COALESCE(metadata, '{}'::jsonb) || '{\"spoof_callback_voicemail\":true}'::jsonb");
  }
  return null;
}

module.exports = {
  isCompetitorOrNonWavesComplaint,
  isActiveKnownCustomerCall,
  clearSpamForActiveCustomer,
  classifyExtractionError,
  buildSanitizedExtractionErrorPayload,
  maybeAlertExtractionOutage,
  extractCallerSpeechOnly,
  looksLikeSpoofCallbackTranscript,
  collectSpoofCheckPhones,
  hasNoPriorWavesContact,
  detectSpoofCallbackVoicemail,
  applySpoofCallbackVoicemailOverride,
  buildTerminalMetadataUpdate,
};
