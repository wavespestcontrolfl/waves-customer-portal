/**
 * Call commitments — what Waves promised the caller and what the caller
 * agreed to do, each as its own reviewable row with transcript evidence.
 *
 * Sources, in order:
 *   1. Deterministic seeds from the V2 extraction the pipeline already
 *      produced (quote_promised → send_estimate, a confirmed slot →
 *      send_appointment_confirmation, a callback disposition/window →
 *      callback, follow_up_mentioned → technician_follow_up). No model call,
 *      no new prompt hash, and the evidence the V2 prompt already pins.
 *   2. One bounded model pass over the labeled transcript for the promises
 *      V2 has no field for (send the report, send the WDO paperwork, the
 *      caller will text photos / confirm a date / call back). Every quote
 *      the model returns is re-grounded against the transcript text; a
 *      commitment with no verbatim evidence is DROPPED, never stored.
 *
 * Identity: `commitment_key` is party:kind for the singular kinds and
 * party:kind:<description slug> for the kinds a call can carry more than
 * once (send_report, send_paperwork, provide_info, other), so a reprocess
 * upserts instead of duplicating and two distinct promises of a repeatable
 * kind keep their own rows. Human-touched rows (human_state set, or source='human') are
 * never rewritten by the AI upsert; they are re-marked as still detected.
 *
 * Fulfillment: a promise is not fulfilled because the summary says so. Only
 * a later record LINKED to this call (a visit booked from it, the estimate
 * on the lead it minted, the invoice for that visit) marks it kept. A record
 * that merely belongs to the same customer or phone inside a bounded window
 * is stored as a hint with the status left open — the office confirms it —
 * so nobody mistakes an association for proof.
 *
 * Dark behind GATE_CALL_COMMITMENTS (checked by the processor). Reads
 * happen regardless of the gate so already-recorded rows stay visible.
 * SMS actions share this ledger through sms_log_id and sms_context. The
 * call readers below require a linked call record: SMS work surfaces in its
 * customer profile Comms tab and conversation-linked admin bells.
 */

const crypto = require('crypto');
const logger = require('./logger');
const { contactKeepingCallback, lapsedContactCloses, CONTACT_BASES } = require('./callback-contact-proof');
const { untilVisitDone, visitBookedSql, VISIT_DONE_BASIS } = require('./promise-visit-done');
const { ownerOnlySql } = require('./promise-owner-only');
const MODELS = require('../config/models');
const { anthropicMaxTokens } = require('./llm/anthropic-wire');
const { levenshtein } = require('./intelligence-bar/name-match');
const { extractEmailAddresses, CUSTOMER_EMAIL_COLS, customerContactEmails } = require('./email/email-customer-link');
const { parseETDateTime, etDateString, etParts, addETDays, etWallClockOccurrences } = require('../utils/datetime-et');
const { promiseEvidenceCloseLive } = require('../config/feature-gates');
const { askedRequiredLinesForPromise, estimatesCoverAskedLines, findCoveringEstimate, linesOfServiceName, ASK_CALL_COLUMNS } = require('./call-estimate-service-match');
const { STAFF_CALL_SOURCES, STAFF_APPROVED_SMS_TYPES, operatorReply, personCallBack, smsDelivered, operatorSentSql, smsContactSelects, callContactSelects, operatorReplySql, withoutProactiveDraftSql, smsDeliveredSql, personCallBackSql, connectedOutboundCallSql } = require('./staff-contact');

// A due time typed by the office arrives either as an ISO instant (the
// panel converts its datetime-local value with the ET helper) or, from any
// other client, as a naive 'YYYY-MM-DDTHH:mm'. Railway runs in UTC, so a
// naive string handed to new Date() lands 4–5 hours off the Eastern
// deadline that was meant — parseETDateTime pins naive strings to ET.
function parseDueAt(value) {
  if (value == null || value === '') return null;
  const d = parseETDateTime(value);
  return d instanceof Date && !Number.isNaN(d.getTime()) ? d : NaN;
}

const WAVES_KINDS = Object.freeze([
  'send_estimate', 'send_appointment_confirmation', 'callback', 'send_report',
  'send_paperwork', 'technician_follow_up', 'schedule_visit', 'send_reschedule_link',
]);
const CUSTOMER_KINDS = Object.freeze([
  'send_photos', 'confirm_date', 'call_back', 'provide_info', 'make_payment',
]);
const COMMITMENT_KINDS = Object.freeze([...WAVES_KINDS, ...CUSTOMER_KINDS, 'other']);

// A kind belongs to one party (plus 'other' for both). A caller promise
// must never be recorded as a Waves promise, or the reverse — by a
// malformed request or by model output.
function kindBelongsToParty(party, kind) {
  if (kind === 'other') return party === 'waves' || party === 'customer';
  if (party === 'waves') return WAVES_KINDS.includes(kind);
  if (party === 'customer') return CUSTOMER_KINDS.includes(kind);
  return false;
}
const CHANNELS = Object.freeze(['sms', 'email', 'call', 'in_person', 'unknown']);
// Model output vocabulary is coerced BEFORE schema validation. The 2026-09-23
// audit reproduced `channel: "phone"` on 27 of 62 calls in one week: the enum
// rejected it, ajv failed the whole response, and every promise on the call
// was discarded (the post-validation coercion never ran). A word outside the
// vocabulary is a normalization problem, not a schema failure.
const CHANNEL_ALIASES = Object.freeze({
  phone: 'call', telephone: 'call', voice: 'call', phone_call: 'call', callback: 'call',
  text: 'sms', texting: 'sms', text_message: 'sms', message: 'sms',
  mail: 'email', e_mail: 'email',
  in_person: 'in_person', inperson: 'in_person', on_site: 'in_person', onsite: 'in_person', visit: 'in_person',
});
// Only STRING values are vocabulary; a number, boolean, array or object is a
// structural problem and is left for the validator to reject (codex #4681
// r1 P2: stringifying `false` to 'unknown' would let malformed output through,
// and 'unknown' is a sendable channel for send_reschedule_link).
function normalizeChannel(value) {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') return value;
  const key = value.trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (!key) return null;
  if (CHANNELS.includes(key)) return key;
  return CHANNEL_ALIASES[key] || 'unknown';
}
// "call back" / "call-back" normalize to call_back, which is the CUSTOMER
// kind; the Waves kind is spelled callback. Resolve the collision by party
// so a Waves callback promise is not silently dropped later as a
// party/kind mismatch (codex #4681 r1 P2).
function normalizeKind(value, party = null) {
  if (typeof value !== 'string') return value;
  let key = value.trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (key === 'call_back' && party === 'waves') key = 'callback';
  if (key === 'callback' && party === 'customer') key = 'call_back';
  return COMMITMENT_KINDS.includes(key) ? key : 'other';
}
// Coerce the enum-typed STRING fields of each model item in place so a
// vocabulary slip fails soft (to 'unknown' / 'other') instead of failing the
// response. Structural problems (missing evidence, wrong types) still reach
// the schema.
// The ONE definition of "this quote grounds this commitment": verbatim in
// the transcript (in the committing party's own turns when the transcript
// is speaker-labelled) AND action-bearing. Shared by the pre-schema
// evidence cap and by groundModelCommitments so the two can never rank
// or accept quotes differently (Codex #4704 r2/r3).
function evidenceGrounder(transcript) {
  const flat = normalizeForMatch(transcript);
  const turns = speakerTurns(transcript);
  return (e, item) => {
    const q = normalizeForMatch(e?.quote);
    if (q.length < 3) return false;
    if (!quoteExpressesAction(q, item)) return false;
    const speaker = PARTY_SPEAKER[item.party] || null;
    if (!turns || !speaker) return flat.includes(q);
    return turns[speaker].some((turn) => turn.includes(q));
  };
}

// Schema length caps for a promise's description and each evidence quote.
const DESCRIPTION_MAX = 240;
const EVIDENCE_QUOTE_MAX = 300;
// Cut an over-long string at the last word break before `max` (or at `max`
// when the break sits in the first half). A cut quote stays a verbatim
// prefix of what was said, so evidenceGrounder still finds it.
function clampAtWord(text, max) {
  if (typeof text !== 'string' || text.length <= max) return text;
  const cut = text.slice(0, max);
  const space = cut.lastIndexOf(' ');
  return (space >= max / 2 ? cut.slice(0, space) : cut).trimEnd();
}
function normalizeModelOutput(parsed, transcript = '') {
  if (!parsed || !Array.isArray(parsed.commitments)) return parsed;
  const grounded = evidenceGrounder(transcript);
  for (const item of parsed.commitments) {
    if (!item || typeof item !== 'object') continue;
    if (typeof item.channel === 'string') item.channel = normalizeChannel(item.channel);
    if (typeof item.kind === 'string') item.kind = normalizeKind(item.kind, item.party);
    // A promise worded past the length caps is still a promise: clamp the
    // description and each quote rather than fail the whole response. On
    // 11-16 and 11-17 one long field each (a description, a third quote)
    // cost two calls every promise.
    if (typeof item.description === 'string' && item.description.length > DESCRIPTION_MAX) {
      item.description = `${clampAtWord(item.description, DESCRIPTION_MAX - 1)}…`;
    }
    if (Array.isArray(item.evidence)) {
      for (const e of item.evidence) if (e && typeof e.quote === 'string') e.quote = clampAtWord(e.quote, EVIDENCE_QUOTE_MAX);
    }
    // A fourth quote for the same promise is surplus evidence, not a bad
    // promise: keep three (schema maxItems) rather than fail the whole
    // response — the 2026-09-23 replay found one call lost this way. Keep
    // the quotes groundModelCommitments will accept (verbatim in the
    // transcript AND action-bearing) ahead of the rest, so a promise whose
    // only usable quote came fourth is not lost to the trim (Codex r2 P2).
    if (Array.isArray(item.evidence) && item.evidence.length > 3) {
      const preferred = item.evidence.filter((e) => grounded(e, item));
      const rest = item.evidence.filter((e) => !preferred.includes(e));
      item.evidence = preferred.concat(rest).slice(0, 3);
    }
  }
  // Over-long lists are trimmed to the schema ceiling here only so the
  // response validates; the twelve-commitment cap is applied to the
  // accepted results in extractCommitmentsWithModel.
  if (parsed.commitments.length > 40) parsed.commitments = parsed.commitments.slice(0, 40);
  return parsed;
}

// Bumped when the derivation rules or the model prompt change, so a row can
// say which extractor produced it.
const EXTRACTOR_VERSION = 'commitments-v11';
// The prompt asks for at most twelve, most consequential first; the cap is
// enforced on the grounded, confidence-filtered results so that ordering
// is what decides which twelve survive.
const MAX_COMMITMENTS = 12;
const IDENTITY_UNRESOLVED_INCOMPLETE = 'incomplete_extraction';
const IDENTITY_UNRESOLVED_AMBIGUOUS = 'reconciliation_ambiguity';

// Mirrors CALL_PROC_EXTRACT_TIMEOUT_MS in call-recording-processor.js; the
// claim ceiling counts this leg at the same budget.
const MODEL_TIMEOUT_MS = Number(process.env.CALL_PROC_EXTRACT_TIMEOUT_MS) || 180000;

// Ungrounded output is dropped; grounded-but-hedged output is stored with
// its confidence so the office can weigh it. Below this the model is
// guessing and the row would be noise.
const MIN_MODEL_CONFIDENCE = 0.5;

// ── Identity ───────────────────────────────────────────────────────────────
function slug(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w && !['the', 'a', 'an', 'to', 'will', 'we', 'i', 'you', 'and', 'of', 'for', 'our', 'your', 'them', 'it'].includes(w))
    .slice(0, 6)
    .join('-');
}

// Kinds a single call can legitimately carry MORE THAN ONCE (send the WDO
// report AND the treatment paperwork; provide the gate code AND the HOA
// contact). These key on a description slug as well, like `other`; the
// singular kinds (one estimate, one confirmation, one callback…) key on
// party:kind alone so a reworded description on reprocess upserts the same
// row instead of duplicating it.
// send_reschedule_link is repeatable for a different reason: one call can
// promise a link for TWO existing appointments, and a party:kind key would
// upsert the second over the first, silently dropping one obligation (codex
// #4293 r2 P2). The quote and current-visit subject give each promise its
// own row, even when the agent used one sentence for two visits.
const REPEATABLE_KINDS = new Set(['send_report', 'send_paperwork', 'provide_info', 'send_reschedule_link', 'other']);

function currentVisitDate(subject) {
  if (!subject || typeof subject !== 'object') return '';
  const provedIdentity = subject.identity_unresolved === true && Array.isArray(subject.identity_claims);
  const appointmentClaims = (Array.isArray(provedIdentity ? subject.identity_claims : subject.date_claims)
    ? (provedIdentity ? subject.identity_claims : subject.date_claims) : [])
    .filter((claim) => claim?.binding === 'appointment');
  const fullDates = [...new Set(appointmentClaims
    .filter((claim) => claim.year && claim.month && claim.day)
    .map((claim) => `${claim.year}-${String(claim.month).padStart(2, '0')}-${String(claim.day).padStart(2, '0')}`))];
  const statedDate = String(subject.visit_date || '').trim();
  return !provedIdentity && /^\d{4}-\d{2}-\d{2}$/.test(statedDate) ? statedDate : (fullDates.length === 1 ? fullDates[0] : '');
}

function rescheduleSubjectFingerprint(subject) {
  if (!subject || typeof subject !== 'object') return null;
  if (subject.identity_unresolved === true && Array.isArray(subject.identity_claims)) {
    // An incomplete coverage list cannot certify visit_date, service, or
    // address for automatic selection. The helper independently proved only
    // these appointment claims; they may separate office ledger identities
    // while date_claims:null continues to park every automatic delivery.
    const proved = [...new Set((Array.isArray(subject.identity_claims) ? subject.identity_claims : [])
      .filter((claim) => claim?.binding === 'appointment')
      .map((claim) => [claim.year ?? '', claim.month ?? '', claim.day ?? '', claim.weekday ?? ''].join('-')))].sort();
    return proved.length ? JSON.stringify(['', '', '', ...proved]) : null;
  }
  const visitDate = currentVisitDate(subject);
  // Once the current visit has a full date, a partial/full claim about that
  // same visit adds evidence, not identity. Likewise one full appointment
  // claim without visit_date identifies the same absolute date.
  const appointmentClaims = (Array.isArray(subject.date_claims) ? subject.date_claims : [])
    .filter((claim) => claim?.binding === 'appointment');
  const claims = visitDate ? [] : [...new Set(appointmentClaims
    .map((claim) => [claim.year ?? '', claim.month ?? '', claim.day ?? '', claim.weekday ?? ''].join('-')))]
    .sort();
  const parts = [visitDate, normalizeForMatch(subject.service), normalizeForMatch(subject.address), ...claims];
  return parts.some(Boolean) ? JSON.stringify(parts) : null;
}

function commitmentKey(item) {
  const party = item.party === 'customer' ? 'customer' : 'waves';
  const kind = COMMITMENT_KINDS.includes(item.kind) ? item.kind : 'other';
  if (!REPEATABLE_KINDS.has(kind)) return `${party}:${kind}`;
  // A repeatable promise is identified by the VERBATIM words that carry it
  // — the first evidence quote, normalized — not by the model's wording of
  // the description, which a reprocess paraphrases ("send the inspection
  // report" → "email the inspection findings") and would mint a second
  // row (Codex #3738 r15 P2). The description slug is the fallback for a
  // row with no quote.
  const anchor = normalizeForMatch(item.evidence?.[0]?.quote);
  const s = anchor
    ? `q${crypto.createHash('sha1').update(anchor).digest('hex').slice(0, 12)}`
    : (slug(item.description) || crypto.createHash('sha1').update(String(item.description || '')).digest('hex').slice(0, 10));
  const base = `${party}:${kind}:${s}`.slice(0, 160);
  if (kind !== 'send_reschedule_link') return base;
  const subject = rescheduleSubjectFingerprint(item.subject);
  return subject ? `${base}:s${crypto.createHash('sha1').update(subject).digest('hex').slice(0, 12)}` : base;
}

// ── Evidence ───────────────────────────────────────────────────────────────
function normalizeForMatch(text) {
  return String(text || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

// Pin a quote to the diarized segment it came from (segment index +
// timestamps, for the "jump to this moment" affordance), or to a character
// offset in the flat transcript when there are no segments (Gemini
// fallback), or mark it unmatched. Never invents a location.
function anchorEvidence(evidence, { segments = null, transcript = '' } = {}) {
  const out = [];
  const flatNorm = normalizeForMatch(transcript);
  for (const item of Array.isArray(evidence) ? evidence : []) {
    const quote = String(item?.quote || '').trim();
    if (!quote) continue;
    const anchored = {
      quote,
      speaker: item.speaker === 'agent' || item.speaker === 'caller' ? item.speaker : null,
      matched: false,
    };
    if (item.field_path) anchored.field_path = item.field_path;
    const q = normalizeForMatch(quote);
    if (q && Array.isArray(segments) && segments.length) {
      const hit = segments.find((s) => normalizeForMatch(s?.text).includes(q));
      if (hit) {
        anchored.matched = true;
        anchored.segment_index = Number.isFinite(Number(hit.index)) ? Number(hit.index) : segments.indexOf(hit);
        if (hit.start_ms != null) anchored.start_ms = Number(hit.start_ms);
        if (hit.end_ms != null) anchored.end_ms = Number(hit.end_ms);
      }
    }
    if (!anchored.matched && q && flatNorm.includes(q)) {
      anchored.matched = true;
      // Approximate character offset in the ORIGINAL text via a case- and
      // punctuation-insensitive search on the raw string.
      const idx = String(transcript || '').toLowerCase().indexOf(quote.toLowerCase());
      if (idx >= 0) anchored.char_offset = idx;
    }
    out.push(anchored);
  }
  return out;
}

function evidenceFor(v2, paths) {
  const list = Array.isArray(v2?.evidence) ? v2.evidence : [];
  return list.filter((e) => e?.quote && paths.some((p) => String(e.field_path || '').startsWith(p)));
}

// ── Deterministic seeds from the V2 extraction ─────────────────────────────
// Every timestamp that reaches a commitment — a V2 scheduling field or a
// model-written due_at — goes through the Eastern parser: a naive
// "2026-09-02T09:00:00" is an ET wall clock, never Railway's UTC.
//
// An AI-written time with an Eastern offset of EITHER season is the wall
// clock it spells: the model is told to write the ET offset, and when it
// slips the season ("15:00-05:00" in July) the spoken number is still right
// — the booking path's rule (v2IsoToEtWallClock, confirmedWallClockET).
// Read as an instant it would land an hour off: a 3 PM callback due at
// 4 PM, a "3 PM" appointment promise never matching the 3 PM booking
// (#5081 follow-up). Any other offset is a real instant. Office-typed
// times go through parseDueAt directly and are not affected.
// Fractional seconds are dropped: the ET parser reads only naive
// 'YYYY-MM-DDTHH:MM[:SS]' (anything else would fall through to UTC).
const ET_OFFSET_TIME_RE = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?)(?:\.\d+)?(?:-04:?00|-05:?00)$/;
// The written instant stands whenever its offset is valid for that ET wall
// clock — it reads back as the same clock, e.g. either occurrence of 1:30
// on the fall-back night — and the wall clock is used only when the offset
// is from the wrong season (codex #5139 r2 P1).
function isoOrNull(value) {
  const et = ET_OFFSET_TIME_RE.exec(String(value ?? '').trim());
  if (et) {
    const written = new Date(String(value).trim());
    const p = !Number.isNaN(written.getTime()) ? etParts(written) : null;
    const pad = (n) => String(n).padStart(2, '0');
    if (p && `${p.year}-${pad(p.month)}-${pad(p.day)}T${pad(p.hour)}:${pad(p.minute)}` === et[1].slice(0, 16)) return written.toISOString();
  }
  const d = parseDueAt(et ? et[1] : value);
  return d instanceof Date ? d.toISOString() : null;
}

// The persisted V2 schema types scheduling.callback_window_start as a TIME
// ("14:00" — the caller said "call me back at two"), not a datetime. A
// bare time is pinned to the ET date of the call, or to the next ET day
// when that instant was already past when the call started ("call me at
// nine" said at three in the afternoon). Without the call's start there is
// no date to pin to, and the promise keeps the implicit deadline. A full
// datetime is taken as is.
// Rows written before schema 1.27.0 hold the old offset form
// ("14:00:00-04:00"): an Eastern offset of either season is the wall clock
// it spells (the isoOrNull rule above), so it reads as the bare time. Any
// other offset is not a bare ET time and falls through.
const TIME_ONLY_RE = /^(\d{1,2}):(\d{2})(?::\d{2}(?:\.\d+)?)?(?:-0[45](?::?00)?)?$/;
// The schema checks a dated callback time as digits only. A date that does
// not exist ("2026-02-30T14:00") would be rolled forward by the ET parser's
// Date.UTC into a real-looking deadline on another day: no due time instead
// (codex #6215 r2 P2). A value with no leading date is left to isoOrNull.
function realWallDate(text) {
  const m = /^(\d{4})-(\d{2})-(\d{2})T/.exec(text);
  if (!m) return true;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const probe = new Date(Date.UTC(y, mo - 1, d));
  return probe.getUTCFullYear() === y && probe.getUTCMonth() === mo - 1 && probe.getUTCDate() === d;
}
const DATED_WALL_RE = /^(\d{4}-\d{2}-\d{2}T(\d{2}:\d{2})(?::\d{2})?)(?:\.\d+)?(-0[45]:?00)?$/;
// The instant must read back as the wall clock that was written, and that
// clock must occur once that day: 2:30 on the spring-forward night does not
// exist and 1:30 on the fall-back night happens twice. No guessed deadline
// (codex #6215 r3 P2; the rule admin-leads applies to an office-typed callback).
function readsBackAs(iso, hhmm) {
  const p = etParts(new Date(iso));
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(p.hour)}:${pad(p.minute)}` === hhmm;
}
function oneETWallClock(iso, hhmm) {
  return readsBackAs(iso, hhmm) && etWallClockOccurrences(new Date(iso)) === 1;
}
function callbackDueAt(value, callStartedAt) {
  if (value == null || value === '') return null;
  const text = String(value).trim();
  const time = TIME_ONLY_RE.exec(text);
  if (!time) {
    // A dated callback time is an Eastern WALL CLOCK: no offset, or an Eastern
    // offset of either season (isoOrNull's wall-clock rule). A "Z" or any other
    // offset would be read as an instant and land hours off the spoken time, so
    // it gets no due time (codex #6215 r3 P1). Fractional seconds are dropped:
    // the ET parser reads only 'YYYY-MM-DDTHH:MM[:SS]'.
    const dated = DATED_WALL_RE.exec(text);
    if (!dated || !realWallDate(text)) return null;
    const due = isoOrNull(`${dated[1]}${dated[3] || ''}`);
    if (!due) return null;
    // A written Eastern offset already says WHICH 1:30 on the fall-back night:
    // the instant stands (isoOrNull keeps a valid offset as written). Only an
    // offset-free clock can be missing or repeated (codex #6215 r5 P2).
    // A clock that does not exist stays invalid with any offset (r6 P2).
    return (dated[3] ? readsBackAs(due, dated[2]) : oneETWallClock(due, dated[2])) ? due : null;
  }
  const start = callStartedAt ? new Date(callStartedAt) : null;
  if (!start || Number.isNaN(start.getTime())) return null;
  const hhmm = `${time[1].padStart(2, '0')}:${time[2]}`;
  let due = parseETDateTime(`${etDateString(start)}T${hhmm}`);
  if (Number.isNaN(due.getTime())) return null;
  if (due.getTime() < start.getTime()) due = parseETDateTime(`${etDateString(addETDays(start, 1))}T${hhmm}`);
  if (Number.isNaN(due.getTime()) || !oneETWallClock(due.toISOString(), hhmm)) return null;
  return due.toISOString();
}

// The callback DEADLINE is the latest bound the caller gave (codex #6215 r1
// P1). "Between nine and eleven" is due at eleven, not nine; "before four"
// has no start at all and is due at four. One time ("at two") is the start
// and the deadline. An end written as a bare time beside a DATED start
// ("tomorrow between nine and eleven" -> start 2026-09-03T09:00, end 11:00)
// is on the start's day. An end that cannot be read falls back to the start.
const WALL_DATE_RE = /^(\d{4}-\d{2}-\d{2})T/;
function callbackDeadline(sched = {}, callStartedAt) {
  const text = (v) => (v == null ? '' : String(v).trim());
  const start = text(sched.callback_window_start);
  const end = text(sched.callback_window_end);
  if (!start && !end) return { asked: false, dueAt: null, basis: null, field: null, words: null };
  const words = start && end ? `asked for ${start} to ${end}` : (start ? `asked for ${start}` : `asked by ${end}`);
  const field = start ? 'callback_window_start' : 'callback_window_end';
  const basisOf = (value) => (TIME_ONLY_RE.test(value) ? 'suggested' : 'stated');
  if (end) {
    const endTime = TIME_ONLY_RE.exec(end);
    const startDate = WALL_DATE_RE.exec(start);
    // Through callbackDueAt, so the built end gets the same real-date and
    // one-wall-clock checks as a dated end the model wrote (codex #6215 r4 P2).
    const endDue = endTime && startDate
      ? callbackDueAt(`${startDate[1]}T${endTime[1].padStart(2, '0')}:${endTime[2]}`, callStartedAt)
      : callbackDueAt(end, callStartedAt);
    if (endDue) return { asked: true, dueAt: endDue, basis: endTime && startDate ? 'stated' : basisOf(end), field, words };
  }
  const startDue = start ? callbackDueAt(start, callStartedAt) : null;
  return { asked: true, dueAt: startDue, basis: startDue ? basisOf(start) : null, field, words };
}

// A V2 quote is admitted only when the transcript literally carries it in
// the turn of the speaker V2 claims for it (flat match when the transcript
// has no speaker labels); a schema-valid payload can still hallucinate a
// quote or hand a caller line to an agent-owned field, and a seed on such
// evidence would be an obligation nobody can check against the words
// (Codex #3738 r15 P1). `owner` names the speaker whose words must be
// among the grounded ones for the field to mean a promise at all.
function groundSeedEvidence(evidence, transcript, { owner = null } = {}) {
  const turns = speakerTurns(transcript);
  const flat = normalizeForMatch(transcript);
  const grounded = [];
  for (const e of Array.isArray(evidence) ? evidence : []) {
    const q = normalizeForMatch(e?.quote);
    if (q.length < 3) continue;
    const speaker = e.speaker === 'agent' || e.speaker === 'caller' ? e.speaker : null;
    const ok = turns ? Boolean(speaker) && turns[speaker].some((turn) => turn.includes(q)) : flat.includes(q);
    if (ok) grounded.push(e);
  }
  if (owner && !grounded.some((e) => e.speaker === owner)) return [];
  return grounded;
}

// Seeds come from the V2 extraction ONLY, and only where V2 pinned a
// transcript quote for the field that the transcript itself confirms:
// downstream composers never read V1 (AGENTS.md), and a commitment with no
// checkable evidence would be an obligation nobody can hold anyone to. A
// flag without a grounded quote is left to the model pass, which grounds
// every item verbatim the same way.
function deriveCommitmentsFromExtraction({ v2 = null, transcript = '', callStartedAt = null } = {}) {
  const items = [];
  const sr = v2?.service_request || {};
  const sched = v2?.scheduling || {};
  const conf = v2?.confidence || {};
  const withEvidence = (item, owner = null) => {
    const evidence = groundSeedEvidence(item.evidence, transcript, { owner });
    if (evidence.length) items.push({ ...item, evidence });
  };

  // The PROMISE needs its own pinned quote: a price spoken on the call is
  // not a promised quote (the extraction contract says so), so evidence on
  // quoted_price_usd alone cannot seed an obligation Waves owes — that case
  // is left to the grounded model pass (Codex #3738 r7 P1). The price quote
  // rides along as supporting evidence once the promise is pinned.
  if (sr.quote_promised === true && evidenceFor(v2, ['/service_request/quote_promised']).length) {
    withEvidence({
      party: 'waves',
      kind: 'send_estimate',
      description: 'Send the caller an estimate',
      channel: v2?.caller?.preferred_contact_method === 'sms' ? 'sms'
        : v2?.caller?.preferred_contact_method === 'email' ? 'email' : 'unknown',
      due_at: null,
      due_basis: null,
      confidence: typeof conf.overall === 'number' ? conf.overall : null,
      evidence: evidenceFor(v2, ['/service_request/quote_promised', '/service_request/quoted_price_usd']),
      origin: 'v2:service_request.quote_promised',
    }, 'agent');
  }

  // A confirmed slot is NOT seeded as a "send the confirmation" promise: the
  // status proves the booking, not that anyone promised a later text, and
  // the pipeline sends its own confirmation when it books. An explicit
  // "we will text you the details" is left to the model pass, which needs
  // verbatim evidence to record it.

  // A window the caller named is a callback promise only once the AGENT
  // accepted it: the seed needs a grounded agent quote among its evidence
  // (owner 'agent', like every other Waves seed) — a caller's request
  // alone is not an obligation Waves took on (Codex #3738 r17 P1); an
  // agent line V2 did not pin is left to the model pass, which grounds it
  // the same way. The promise is recorded even when it cannot be pinned
  // to an instant (no call start to date a bare time) — it then carries
  // the implicit deadline instead of a stated one.
  const callback = callbackDeadline(sched, callStartedAt);
  const callbackAsked = callback.asked;
  const callbackWindow = callback.dueAt;
  if (callbackAsked || v2?.recommended_disposition === 'callback_task_created') {
    withEvidence({
      party: 'waves',
      kind: 'callback',
      description: callbackAsked ? `Call the customer back (${callback.words})` : 'Call the customer back',
      channel: 'call',
      due_at: callbackWindow,
      // A bare time was STATED; the date it was pinned to (the call's ET
      // day, or the next) is derived — "tomorrow at nine" said at eight in
      // the morning carries no date in the persisted schema — so the basis
      // is 'suggested', the schema's word for a derived deadline (Codex
      // #3738 r15 P2). A full datetime is a stated deadline.
      due_basis: callbackWindow ? callback.basis : null,
      confidence: typeof conf.scheduling_window === 'number' ? conf.scheduling_window : null,
      evidence: evidenceFor(v2, ['/scheduling/callback_window_start', '/scheduling/callback_window_end']),
      origin: callbackAsked ? `v2:scheduling.${callback.field}` : 'v2:recommended_disposition',
    }, 'agent');
  }

  if (sched.follow_up_mentioned === true) {
    const followUpAt = isoOrNull(sched.follow_up_start_at);
    withEvidence({
      party: 'waves',
      kind: 'technician_follow_up',
      description: followUpAt ? `Follow-up visit or contact around ${sched.follow_up_start_at}` : 'Follow-up visit or contact was discussed',
      channel: 'unknown',
      due_at: followUpAt,
      due_basis: followUpAt ? 'stated' : null,
      confidence: typeof conf.scheduling_window === 'number' ? conf.scheduling_window : null,
      evidence: evidenceFor(v2, ['/scheduling/follow_up_start_at', '/scheduling/follow_up_mentioned']),
      origin: 'v2:scheduling.follow_up_mentioned',
    }, 'agent');
  }

  return items;
}

// ── Model pass ─────────────────────────────────────────────────────────────
const MODEL_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['commitments'],
  properties: {
    commitments: {
      type: 'array',
      // Sanity ceiling only. The twelve-commitment cap (MAX_COMMITMENTS) is
      // applied to the ACCEPTED results after grounding, so a long list
      // never fails validation and no grounded promise is crowded out by
      // items grounding would drop anyway (Codex #4704 r5/r6).
      maxItems: 40,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['party', 'kind', 'description', 'evidence', 'confidence'],
        properties: {
          party: { type: 'string', enum: ['waves', 'customer'] },
          kind: { type: 'string', enum: COMMITMENT_KINDS },
          description: { type: 'string', minLength: 3, maxLength: DESCRIPTION_MAX },
          channel: { type: ['string', 'null'], enum: [...CHANNELS, null] },
          due_text: { type: ['string', 'null'], maxLength: 80 },
          due_at: { type: ['string', 'null'] },
          due_type: { type: ['string', 'null'], enum: ['floor', 'deadline', null] },
          confidence: { type: 'number', minimum: 0, maximum: 1 },
          // Rule 1c: the caller has to act before the agent can. Such a Waves promise is not recorded.
          waits_on_caller: { type: ['boolean', 'null'] },
          subject: {
            type: ['object', 'null'], additionalProperties: false,
            properties: {
              visit_date: { type: ['string', 'null'], pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
              service: { type: ['string', 'null'], maxLength: 120 },
              address: { type: ['string', 'null'], maxLength: 240 },
              quote: { type: ['string', 'null'], maxLength: 500 },
              date_claims: {
                type: 'array', maxItems: 12,
                items: {
                  type: 'object', additionalProperties: false,
                  required: ['binding', 'quote'],
                  properties: {
                    binding: { type: 'string', enum: ['appointment', 'requested', 'delivery', 'unresolved'] },
                    quote: { type: 'string', minLength: 3, maxLength: 500 },
                    year: { type: 'integer', minimum: 1900, maximum: 2100 },
                    month: { type: 'integer', minimum: 1, maximum: 12 },
                    day: { type: 'integer', minimum: 1, maximum: 31 },
                    weekday: { type: 'integer', minimum: 0, maximum: 6 },
                  },
                },
              },
            },
          },
          evidence: {
            type: 'array',
            minItems: 1,
            maxItems: 3,
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['quote', 'speaker'],
              properties: {
                quote: { type: 'string', minLength: 3, maxLength: EVIDENCE_QUOTE_MAX },
                speaker: { type: 'string', enum: ['agent', 'caller'] },
              },
            },
          },
        },
      },
    },
  },
};

let validateModelOutput = null;
let validateDateClaims = null;
function getValidator() {
  if (validateModelOutput) return validateModelOutput;
  const Ajv = require('ajv/dist/2020');
  const ajv = new Ajv({ allErrors: true, strict: false });
  validateModelOutput = ajv.compile(MODEL_OUTPUT_SCHEMA);
  validateDateClaims = ajv.compile(MODEL_OUTPUT_SCHEMA.properties.commitments.items.properties.subject.properties.date_claims);
  return validateModelOutput;
}

function buildCommitmentsPrompt({ transcript, callStartedAt }) {
  const when = callStartedAt ? new Date(callStartedAt).toLocaleString('en-US', { timeZone: 'America/New_York' }) : 'unknown';
  return `You read a phone call transcript between a Waves Pest Control agent ("Agent:") and a caller ("Caller:") and list the COMMITMENTS made on the call.

A commitment is something one party explicitly said they would do after the call. Two parties:
- "waves": the agent promised to do something (send an estimate, send an appointment confirmation text, call back, email a report, send WDO/termite paperwork, have the technician follow up, schedule a visit).
- "customer": the caller agreed to do something (send photos, confirm a date, call back, provide information such as an address or gate code, make a payment).

Rules — these are strict:
1. Only list what was actually SAID. Do not infer a promise from context, tone, or what a good agent would normally do. If nobody committed to anything, return {"commitments": []}. List at most twelve commitments, the most consequential first.
1b. List only what still stood when the call ended. A promise is gone ONLY when the same call later withdrew, replaced or already completed THAT SAME action: the caller declined or put off the very thing the agent had promised to do ("we'll call the resident to schedule the inspection", then the caller declines the inspection: "let me call you back if we want to move forward"), the agent took the promise back, a later plan for the same action replaced it (then list the later plan only), or the agent did the promised thing before the call ended and the call itself shows it was done ("I'll email the report now" ... "okay, I got it"). The caller's "I'll call you back" that replaced it is the commitment. A caller who puts off or declines ONE thing does not cancel a DIFFERENT promise the agent still owes: an estimate, a report, paperwork or a callback the agent promised stays listed even when the caller says they will think about the service. When it is unclear whether a later statement cancels a promise, keep the promise.
1c. "waits_on_caller" is true ONLY on a "waves" commitment that cannot start until the CALLER does something first, and both sides left it there when the call ended: the caller will check with their tenant, spouse or landlord and call back before a visit is set, or will send photos, an address or a document before the agent prepares the quote. List what the caller will do as its own "customer" commitment when they said it. It is false when the agent will act either way (a stated time to call, "I'll check in with you Friday"), when only part of the promise waits, when the agent is waiting on anyone at Waves or on a visit, and whenever it is unclear.
2. Every commitment needs at least one VERBATIM quote copied exactly from the transcript (same words, same spelling), with the speaker who said it — at most three quotes per commitment. Do not paraphrase the quote.
3. "due_text" is the timing of THIS promised action as spoken ("by tomorrow morning", "later today", "after the inspection") or null. "due_at" is an ISO 8601 timestamp with the -04:00/-05:00 Eastern offset ONLY when that timing names a specific day/time relative to the call date (${when} Eastern); otherwise null. Never use the existing or requested appointment date as the delivery time. "due_type" is "deadline" ONLY when the agent explicitly promises this action BY, BEFORE, or NO LATER THAN due_at; it is "floor" when the agent says to send it AT or AFTER due_at, and null when due_at is null or timing is unclear. A deadline on another action (such as a callback) does not make the link delivery a deadline.
4. "confidence" is how sure you are that the quoted words constitute a real commitment (0 to 1).
5. Use kind "other" only when none of the listed kinds fits.
5b. "channel" is exactly one of "sms", "email", "call", "in_person", "unknown", or null. A phone call or callback is "call"; a text message is "sms".
   Use send_reschedule_link ONLY when the AGENT promises to send a link for changing an existing appointment. A caller asking for one, a generic website link, a booking link for new service, or a link already sent is not this promise. For EVERY such row supply a subject object with date_claims, even if it has no visit identity. subject.visit_date is ONLY the CURRENT appointment's date (YYYY-MM-DD), never the requested NEW date. Include service, street address, and a verbatim subject.quote only when actually discussed; omit unknown values and never guess the soonest visit.
   date_claims is a COMPLETE list of every spoken calendar claim relevant to this link and its appointment, including the agent's and caller's words. Use [] ONLY when no such calendar claim was spoken. For each claim copy a verbatim quote from the transcript and classify binding: "appointment" when the date names the EXISTING appointment, "requested" when it clearly names the desired NEW appointment date, "delivery" when it times sending the LINK, or "unresolved" when it could be current or new or its attachment is unclear. A sentence mentioning both dates needs two claims. Include ONLY calendar components the words establish: year (four digits), month (1-12), day (1-31), weekday (0=Sunday through 6=Saturday). Resolve an unambiguous relative date such as "tomorrow" using the call date; a bare weekday with no clear week gets weekday only. "September 20" gets month and day, not an invented year. A date for another action such as a callback is unresolved unless clearly irrelevant to this link. Never omit an ambiguous claim just because subject.visit_date is present.
6. Output ONLY a JSON object, no prose:
{"commitments":[{"party":"waves","kind":"send_estimate","description":"...","channel":"email","due_text":"...","due_at":null,"due_type":null,"confidence":0.9,"waits_on_caller":false,"evidence":[{"quote":"...","speaker":"agent"}]}]}

Transcript:
${transcript}`;
}

function parseLooseJsonObject(text) {
  const raw = String(text || '').trim();
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('no JSON object in model output');
  return JSON.parse(raw.slice(start, end + 1));
}

// The transcript's labelled turns, normalized, by speaker — plus the same
// turns in spoken order under `ordered` ({ speaker, text }) for a reader
// that needs to know what came BEFORE what across speakers (the promised-
// link worker's caller-refusal ordering). Null when the transcript carries
// no Agent:/Caller: labels at all (a flat fallback transcript), in which
// case only flat grounding is possible.
const PARTY_SPEAKER = { waves: 'agent', customer: 'caller' };
function speakerTurns(transcript) {
  const turns = { agent: [], caller: [], ordered: [] };
  let labelled = false;
  for (const line of String(transcript || '').split('\n')) {
    const m = line.match(/^\s*(agent|caller|customer)\s*:\s*(.*)$/i);
    if (!m) continue;
    labelled = true;
    const speaker = m[1].toLowerCase() === 'agent' ? 'agent' : 'caller';
    const text = normalizeForMatch(m[2]);
    turns[speaker].push(text);
    turns.ordered.push({ speaker, text });
  }
  return labelled ? turns : null;
}

// Drop anything the transcript does not literally support. A quote proves
// a PARTY's commitment only when it sits in a turn of that party's speaker
// (waves → Agent, customer → Caller): matched anywhere in the flat text, a
// caller's own promise could be filed as an open Waves obligation on a
// swapped label or a model speaker error. Returns the surviving items plus
// counts for the processing log.
// What a grounded quote must SAY, per kind: a verbatim "yes" from the right
// speaker proves the speaker said yes, not that they promised anything
// (Codex #3738 r11 P1). The quote has to carry the action — one of the
// kind's action words, or a content word of the model's own description —
// and be more than a bare affirmation.
const KIND_ACTION_WORDS = Object.freeze({
  send_estimate: ['estimate', 'quote', 'pricing', 'price', 'proposal'],
  send_appointment_confirmation: ['confirm', 'confirmation', 'text', 'email', 'details'],
  send_reschedule_link: ['link', 'reschedule', 'rescheduling'],
  callback: ['call', 'ring', 'phone', 'reach'],
  send_report: ['report', 'summary', 'send'],
  send_paperwork: ['paperwork', 'form', 'agreement', 'contract', 'document', 'send'],
  schedule_visit: ['schedule', 'appointment', 'visit', 'come', 'book', 'out'],
  technician_follow_up: ['follow', 'back', 'recheck', 'return', 'visit'],
  send_photos: ['photo', 'photos', 'picture', 'pictures', 'pic', 'pics', 'send', 'text'],
  confirm_date: ['confirm', 'date', 'day', 'time', 'let'],
  call_back: ['call', 'ring', 'phone', 'reach'],
  provide_info: ['send', 'give', 'get', 'address', 'email', 'number', 'info'],
  make_payment: ['pay', 'payment', 'card', 'invoice', 'check', 'money'],
});
const ACTION_STOPWORDS = new Set(['the', 'and', 'that', 'this', 'with', 'will', 'would', 'have', 'them', 'they', 'your', 'you', 'our', 'for', 'from', 'customer', 'caller', 'waves', 'later', 'today', 'tomorrow']);
function quoteExpressesAction(normalizedQuote, item) {
  const words = normalizedQuote.split(' ').filter(Boolean);
  if (words.length < 3) return false;
  const wanted = new Set([
    ...(KIND_ACTION_WORDS[item.kind] || []),
    ...normalizeForMatch(item.description).split(' ').filter((w) => w.length >= 4 && !ACTION_STOPWORDS.has(w)),
  ]);
  return words.some((w) => wanted.has(w) || [...wanted].some((k) => k.length >= 4 && w.startsWith(k)));
}

// An omitted claim list is NOT an assertion that the transcript contained no
// date. Preserve that distinction for old rows and malformed model output:
// the link worker parks them instead of choosing an appointment by default.
// All claims in an explicit list must be usable; dropping just one would
// falsely make the remaining list look complete.
function groundedDateClaims(subject, transcript, reference, timing) {
  getValidator();
  if (!subject || !validateDateClaims(subject.date_claims)
    || !require('./reschedule-date-evidence').verifyRescheduleDateClaims(subject.date_claims, transcript, reference,
      { ...timing, due_type: timing?.due_type || 'floor' })) return null;
  return subject.date_claims.map(claim => ({ ...claim, quote: claim.quote.trim() }));
}

function normalizedRescheduleSubject(item, transcript, reference) {
  const input = item.subject && typeof item.subject === 'object' ? item.subject : {};
  const dateClaims = groundedDateClaims(input, transcript, reference, item);
  // The model cannot write these internal identity fields (its schema
  // rejects them). Only independently proved appointment claims may
  // distinguish incomplete obligations in the office ledger.
  const identityClaims = dateClaims === null && Array.isArray(input.date_claims) && validateDateClaims(input.date_claims)
    ? require('./reschedule-date-evidence').verifiedAppointmentIdentityClaims(input.date_claims, transcript, reference)
    : [];
  return { visit_date: input.visit_date, service: input.service, address: input.address, quote: input.quote,
    date_claims: dateClaims, ...(dateClaims === null ? { identity_unresolved: true,
      identity_unresolved_reason: IDENTITY_UNRESOLVED_INCOMPLETE, identity_claims: identityClaims } : {}) };
}

function groundModelCommitments(items, transcript, reference = null) {
  const turns = speakerTurns(transcript);
  const isGrounded = evidenceGrounder(transcript);
  const kept = [];
  let droppedUngrounded = 0;
  let droppedLowConfidence = 0;
  let droppedMismatched = 0;
  let malformedDueAt = 0;
  for (const item of Array.isArray(items) ? items : []) {
    // The schema already restricts party and kind individually; the pairing
    // is a cross-field rule the schema cannot express.
    if (!kindBelongsToParty(item.party, item.kind)) { droppedMismatched += 1; continue; }
    const speaker = PARTY_SPEAKER[item.party] || null;
    const grounded = (item.evidence || []).filter((e) => isGrounded(e, item));
    if (!grounded.length) { droppedUngrounded += 1; continue; }
    if (typeof item.confidence !== 'number' || item.confidence < MIN_MODEL_CONFIDENCE) { droppedLowConfidence += 1; continue; }
    const malformedDue = Number.isNaN(parseDueAt(item.due_at));
    if (malformedDue) malformedDueAt += 1;
    // The model may omit a subject despite the prompt, or produce one bad
    // claim. Keep its visit fields but mark the claim list incomplete so the
    // consumer can fail closed. An explicit [] alone means "none spoken".
    const subject = item.kind === 'send_reschedule_link' ? normalizedRescheduleSubject(item, transcript, reference) : null;
    kept.push({
      party: item.party,
      kind: COMMITMENT_KINDS.includes(item.kind) ? item.kind : 'other',
      description: String(item.description).trim(),
      channel: CHANNELS.includes(item.channel) ? item.channel : 'unknown',
      // The schema cannot type-check due_at as a timestamp: a nonempty
      // value the Eastern parser rejects is NOT a stated deadline. The
      // promise is kept, the deadline is dropped in the open (counted, and
      // the raw wording rides in due_text so the row still says WHEN)
      // rather than persisted as "stated" with no instant (Codex r12 P2).
      due_at: malformedDue ? null : isoOrNull(item.due_at),
      due_basis: !malformedDue && item.due_at ? 'stated' : null,
      due_type: !malformedDue && item.due_at && ['floor', 'deadline'].includes(item.due_type) ? item.due_type : null,
      due_text: item.due_text || (malformedDue ? String(item.due_at).slice(0, 80) : null),
      confidence: item.confidence,
      // With labelled turns the speaker is the one whose turn carried the
      // words, not the model's claim.
      evidence: grounded.map((e) => ({ quote: String(e.quote).trim(), speaker: turns && speaker ? speaker : e.speaker })),
      origin: 'model',
      subject,
      waitsOnCaller: item.waits_on_caller,
    });
  }
  return { kept, droppedUngrounded, droppedLowConfidence, droppedMismatched, malformedDueAt };
}

// The model pass rides the shared cross-provider chain (TEXT_POLICIES.highStakes:
// Anthropic FLAGSHIP first, OpenAI Sol backup — both resolved through the
// models registry). 2026-10-19 call audit: the Anthropic monthly limit was hit
// on 10-15 and every request returned 400 for four days, so 18 of 20 calls with
// a spoken staff promise got no row. A provider outage, a missing key or an
// unusable (unparseable / schema-failing) answer now moves to the backup leg.
// The adapters write the call ledger themselves (one row per leg, the rejected
// leg flipped by the chain's validate hook), so nothing here wraps a second
// ledger entry around a leg.
const COMMITMENTS_POLICY = () => MODELS.TEXT_POLICIES.highStakes;
// Each leg gets its own MODEL_TIMEOUT_MS; the chain budget is two legs' worth.
// The pass runs after finalization (no claim held), so the longer worst case
// does not stretch a claim (see utils/claim-ceiling.js).
// The reply cap is the exact wire cap the Anthropic-only pass sent (2000,
// raised to the model's thinking floor), so the OpenAI leg gets the same
// headroom for reasoning plus the JSON instead of a tight 2000.
const commitmentsReplyTokens = () => anthropicMaxTokens(MODELS.FLAGSHIP, 2000);

async function extractCommitmentsWithModel(transcript, { callStartedAt = null, client = null } = {}) {
  if (!transcript || String(transcript).length < 40) return { items: [], skipped: 'transcript_too_short' };
  const { dispatchWithFallback } = require('./llm/call');
  const startedAt = Date.now();
  // No sampling controls on the request (current Anthropic models 400 on
  // them). The adapter sets maxRetries 0 whenever a budget is supplied — the
  // pipeline has its own retry lanes, and a pass must not sit through the
  // SDK's per-attempt timeouts.
  let accepted = null;
  let lastRejection = null;
  const result = await dispatchWithFallback(COMMITMENTS_POLICY(), {
    text: buildCommitmentsPrompt({ transcript, callStartedAt }),
    jsonMode: false,
    maxTokens: commitmentsReplyTokens(),
    timeoutMs: MODEL_TIMEOUT_MS * 2,
    laneId: 'call_commitments',
    ...(client ? { anthropicClient: client } : {}),
  }, {
    reserveFallbackBudget: true,
    maxAttemptMs: MODEL_TIMEOUT_MS,
    hardDeadline: true,
    // An answer that is not usable JSON for this schema fails ITS leg (the
    // chain flips that leg's ledger row) and the backup gets a turn.
    validate: (leg, route) => {
      let parsed;
      try {
        parsed = parseLooseJsonObject(leg.text);
      } catch (err) {
        lastRejection = { code: 'parse_failed', model: route.model, error: err.message };
        return 'invalid_json';
      }
      normalizeModelOutput(parsed, transcript);
      const validate = getValidator();
      if (!validate(parsed)) {
        // Paths and keywords only — never the model text (it quotes the caller).
        const why = (validate.errors || []).slice(0, 3).map((e) => `${e.instancePath || '/'} ${e.message}`).join('; ');
        logger.warn(`[call-commitments] model output failed schema (${(validate.errors || []).length} error(s)): ${why}`);
        lastRejection = { code: 'schema_failed', model: route.model, errors: validate.errors };
        return 'schema_invalid';
      }
      // Claims returned but every one discarded (ungrounded, below the
      // confidence floor, wrong party) is an answer that produced nothing
      // usable: it fails this leg so the backup gets a turn (Codex #6346 r3).
      // An empty commitments array stays a successful "nothing promised"
      // (Codex r7 on #4884).
      const grounded = groundModelCommitments(parsed.commitments, transcript, callStartedAt ? new Date(callStartedAt) : null);
      if (parsed.commitments.length && !grounded.kept.length) {
        lastRejection = { code: 'all_dropped', model: route.model, grounded };
        return 'all_dropped';
      }
      accepted = grounded;
      return null;
    },
  });
  if (!result.ok) {
    // Unusable answers from every leg that answered: the same skipped
    // outcomes the single-provider pass reported.
    // Every leg dropped all its claims: an answer with nothing usable, as before.
    // Only when EVERY leg answered and dropped everything; a provider, parse
    // or schema failure on any leg keeps the failure (Codex #6346 r4).
    const everyLegAnswered = (result.failures || []).every((f) => f.reason === 'all_dropped' || f.reason === 'invalid_output');
    if (lastRejection?.code === 'all_dropped' && everyLegAnswered) return commitmentsResult(lastRejection.grounded, lastRejection.model, startedAt);
    if (lastRejection && lastRejection.code !== 'all_dropped') {
      const { code, ...detail } = lastRejection;
      return { items: [], skipped: code, ...detail, ms: Date.now() - startedAt };
    }
    const reasons = (result.failures || []).map((f) => `${f.provider}:${f.reason}`);
    if (reasons.length && (result.failures || []).every((f) => f.reason === 'no_key')) return { items: [], skipped: 'no_provider' };
    // Reason codes only, never provider text. The caller reports a throw as
    // skipped 'model_failed' and keeps the deterministic seeds.
    throw new Error(`all_providers_failed${reasons.length ? ` (${reasons.join(', ')})` : ''}`);
  }
  return commitmentsResult(accepted, result.model, startedAt);
}

function commitmentsResult(grounded, model, startedAt) {
  // A promise that waits on the caller is not ours to keep yet (owner 2026-12-27: "the customer has to act first. We
  // should definitely stop counting it"). Its kind is reported so the same promise read from the V2 extraction goes
  // too, unless another promise of that kind still stands.
  const waits = (item) => item.party === 'waves' && item.waitsOnCaller === true;
  const items = grounded.kept.filter((item) => !waits(item));
  const waitingKinds = [...new Set(grounded.kept.filter(waits).map((item) => item.kind))]
    .filter((kind) => !items.some((item) => item.party === 'waves' && item.kind === kind));
  return { items: items.slice(0, MAX_COMMITMENTS), waitingKinds, droppedUngrounded: grounded.droppedUngrounded, droppedLowConfidence: grounded.droppedLowConfidence, droppedMismatched: grounded.droppedMismatched, malformedDueAt: grounded.malformedDueAt, model, ms: Date.now() - startedAt };
}

// ── Persistence ────────────────────────────────────────────────────────────
function toRow(callLogId, item, { generation, extractorVersion, recordingSid = null }) {
  return {
    call_log_id: callLogId,
    commitment_key: commitmentKey(item),
    party: item.party === 'customer' ? 'customer' : 'waves',
    kind: COMMITMENT_KINDS.includes(item.kind) ? item.kind : 'other',
    // The model's relative timing ("later today", "after the inspection")
    // has no column and no instant; it rides in the description so the row
    // still says WHEN once persisted (Codex r9 P2). A stated instant makes
    // it redundant.
    description: String(item.due_text && !item.due_at ? `${item.description || ''} (${item.due_text})` : (item.description || '')).slice(0, 2000),
    channel: CHANNELS.includes(item.channel) ? item.channel : 'unknown',
    due_at: item.due_at ? new Date(item.due_at) : null,
    due_basis: item.due_basis || null,
    due_type: item.due_type || null,
    confidence: typeof item.confidence === 'number' ? Math.max(0, Math.min(1, item.confidence)) : null,
    evidence: JSON.stringify(item.evidence || []),
    subject: JSON.stringify(item.subject || null),
    source: 'ai',
    processing_generation: generation ?? null,
    last_seen_generation: generation ?? null,
    extractor_version: extractorVersion || EXTRACTOR_VERSION,
    recording_sid: recordingSid || null,
    status: 'open',
    updated_at: new Date(),
  };
}

function parseRescheduleSubject(value) {
  try { return typeof value === 'string' ? JSON.parse(value) : value; } catch { return null; }
}

function appointmentConstraints(subject) {
  const parts = { year: new Set(), month: new Set(), day: new Set(), weekday: new Set() };
  const date = currentVisitDate(subject);
  if (date) {
    const [year, month, day] = date.split('-').map(Number);
    parts.year.add(year);
    parts.month.add(month);
    parts.day.add(day);
    parts.weekday.add(new Date(Date.UTC(year, month - 1, day)).getUTCDay());
  }
  const claims = subject?.identity_unresolved === true && Array.isArray(subject.identity_claims)
    ? subject.identity_claims : subject?.date_claims;
  for (const claim of Array.isArray(claims) ? claims : []) {
    if (claim?.binding !== 'appointment') continue;
    for (const part of Object.keys(parts)) if (Number.isInteger(claim[part])) parts[part].add(claim[part]);
  }
  return parts;
}

// A prior quote-family key may hold delivery/office history. Compare the
// known CURRENT-visit fields rather than requiring byte-identical JSON:
// a reprocess may add a service/address or a richer date claim.
function legacyRescheduleMatches(oldSubject, newSubject) {
  const old = parseRescheduleSubject(oldSubject);
  if (!old || !newSubject) return false;
  const oldDates = appointmentConstraints(old);
  const newDates = appointmentConstraints(newSubject);
  for (const part of Object.keys(oldDates)) {
    if (oldDates[part].size > 1 || newDates[part].size > 1) return false;
    if (oldDates[part].size && !newDates[part].has([...oldDates[part]][0])) return false;
  }
  const oldFields = [normalizeForMatch(old.service), normalizeForMatch(old.address)];
  const newFields = [normalizeForMatch(newSubject.service), normalizeForMatch(newSubject.address)];
  const covered = oldFields.every((value, index) => !value || value === newFields[index]);
  return covered && (oldFields.some(Boolean) || Object.values(oldDates).some((values) => values.size));
}

// Disjoint spoken/current appointment components prove different visits,
// even when neither side has a full year. Missing components, or the same
// date with changed service/address, prove neither identity and park below.
function distinctCurrentVisit(oldSubject, newSubject) {
  const oldDates = appointmentConstraints(parseRescheduleSubject(oldSubject));
  const newDates = appointmentConstraints(newSubject);
  return Object.keys(oldDates).some((part) => oldDates[part].size && newDates[part].size
    && ![...oldDates[part]].some((value) => newDates[part].has(value)));
}

// These markers are backend-only; the model schema rejects them. A row parked
// because key reconciliation could not prove one identity remains sticky. A
// normalized extraction that merely omitted or failed date_claims is marked
// separately and may recover when a later pass supplies a complete, grounded
// list. Historical unresolved rows have no reason, so they remain sticky:
// their origin cannot be proved after the fact.
function stickyUnresolvedIdentity(value) {
  const subject = parseRescheduleSubject(value);
  return subject?.identity_unresolved === true
    && subject.identity_unresolved_reason !== IDENTITY_UNRESOLVED_INCOMPLETE;
}

function parkUnresolvedIdentity(row, oldSubject = null) {
  const subject = parseRescheduleSubject(row.subject);
  const old = parseRescheduleSubject(oldSubject);
  row.subject = JSON.stringify({ ...subject, date_claims: null, identity_unresolved: true,
    identity_unresolved_reason: IDENTITY_UNRESOLVED_AMBIGUOUS,
    ...(Array.isArray(old?.identity_claims) ? { identity_claims: old.identity_claims } : {}) });
}

async function reconcileRescheduleKeys(trx, callLogId, rows) {
  const families = new Map();
  for (const row of rows.filter((candidate) => candidate.kind === 'send_reschedule_link')) {
    const base = row.commitment_key.replace(/:s[0-9a-f]{12}$/, '');
    if (!families.has(base)) families.set(base, []);
    families.get(base).push(row);
  }
  for (const [base, siblings] of families) {
    const existing = await trx('call_commitments')
      .where({ call_log_id: callLogId, party: 'waves', kind: 'send_reschedule_link', source: 'ai' })
      .whereRaw('left(commitment_key, ?) = ?', [base.length, base])
      .orderBy('commitment_key')
      .forUpdate()
      .select('commitment_key', 'subject');
    if (!existing.length) continue;
    const exactKeys = new Set(siblings.map((row) => row.commitment_key));
    for (const row of siblings) {
      const exact = existing.find((old) => old.commitment_key === row.commitment_key);
      if (stickyUnresolvedIdentity(exact?.subject)) parkUnresolvedIdentity(row, exact.subject);
    }
    const unmatched = siblings.filter((row) => !existing.some((old) => old.commitment_key === row.commitment_key));
    for (const row of unmatched) {
      const subject = parseRescheduleSubject(row.subject);
      const matches = existing.filter((old) => legacyRescheduleMatches(old.subject, subject));
      const old = matches.length === 1 && !exactKeys.has(matches[0].commitment_key) ? matches[0] : null;
      if (old && siblings.filter((candidate) => legacyRescheduleMatches(old.subject, parseRescheduleSubject(candidate.subject))).length === 1) {
        row.commitment_key = old.commitment_key;
        if (stickyUnresolvedIdentity(old.subject)) parkUnresolvedIdentity(row, old.subject);
      } else if (!subject || existing.some((prior) => !distinctCurrentVisit(prior.subject, subject))) {
        parkUnresolvedIdentity(row);
      }
    }
  }
}

// Upsert the AI's view of this pass. The whole write runs in one
// transaction that first takes a SHARE lock on the call_log row WITH the
// pass's fence: while the pass holds its claim that is the
// processing_token; after finalization (token cleared) it is the pass's
// processing_generation with no live token — the same post-finalization
// identity the detached estimator lanes use. A peer's claim UPDATE has to
// wait for this commit, so a superseded pass cannot write and a claim
// cannot move between the check and the write.
async function upsertCommitments(conn, callLogId, items, { generation = null, extractorVersion = EXTRACTOR_VERSION, procToken = null, procGeneration = null, recordingSid = null } = {}) {
  const dedupedByKey = new Map();
  for (const item of items) {
    const key = commitmentKey(item);
    // First detection wins for the same key; the seeds run before the model.
    if (!dedupedByKey.has(key)) dedupedByKey.set(key, item);
  }
  const rows = [...dedupedByKey.values()].map((item) => toRow(callLogId, item, { generation, extractorVersion, recordingSid }));

  return conn.transaction(async (trx) => {
    // CANONICAL LOCK ORDER (see reschedule-link-promises.js's module doc
    // comment for the full rebuilt table): the per-call advisory lock FIRST,
    // before touching call_log OR call_commitments — this function locks
    // both (the ownership fence below takes call_log FOR SHARE, then the
    // upsert loop locks the call_commitments row via INSERT ... ON CONFLICT
    // DO UPDATE) and used to take neither's serializing lock. A concurrent
    // ledger dismiss/fulfill (call-commitments.applyHumanUpdate) takes this
    // SAME advisory lock, then locks call_commitments, then — via
    // retireAttemptsOnLedgerVerdict's clearPromiseException — call_log: the
    // exact reverse of this function's own call_log-then-call_commitments
    // order. Two writers on the same call taking locks in opposite orders
    // with neither serialized behind the advisory lock is a lock-order-
    // inversion deadlock waiting to happen, and until now this was the one
    // caller that skipped the lock entirely (codex #4293 P1, this round).
    // pg_advisory_xact_lock is per-session reentrant, so this is a no-op
    // when a caller (recordRelayCommitments) already holds it.
    await require('../utils/triage-locks').lockTriageCall(trx, callLogId);
    // Fixes the promised-link worker's live-activation boundary, in this
    // SAME transaction, before anything else writes — a send_reschedule_link
    // row this pass inserts is judged later against that instant, and a
    // transient failure recording it must take the whole write down with it
    // rather than leave the row committed with no boundary on record (codex
    // #4293 P2 r4; see reschedule-link-promises.recordLiveActivation). A
    // no-op for every other commitment kind and whenever that gate isn't
    // live.
    await require('./reschedule-link-promises').recordLiveActivation(trx);
    // The fence also names the AUDIO this pass heard: an adopted or
    // replaced recording swaps recording_sid without moving the generation,
    // and a pass still enriching the superseded audio must not persist its
    // promises against the new one (Codex r16 P2).
    const sameRecording = recordingSid ? { recording_sid: recordingSid } : {};
    if (procToken) {
      const owned = await trx('call_log').where({ id: callLogId, processing_token: procToken, ...sameRecording }).forShare().first('id');
      if (!owned) return { written: 0, ownershipLost: true };
    } else if (procGeneration != null) {
      const current = await trx('call_log')
        .where({ id: callLogId, processing_generation: procGeneration, ...sameRecording })
        .whereNull('processing_token')
        .forShare()
        .first('id');
      if (!current) return { written: 0, ownershipLost: true };
    }
    // A replaced or adopted recording is different audio: the fulfillment
    // an earlier pass proved against the OLD audio's promise is not proof
    // for whatever this audio says under the same key. Untouched AI rows
    // written from another SID go back to open before their keys are
    // reused (Codex r12 P2); the ones this pass no longer detects still
    // read "not seen on the latest pass" via last_seen_generation. Rows
    // with no SID on record (no recording when written) are left alone.
    if (recordingSid) {
      await trx.raw(
        `UPDATE call_commitments
            SET status = 'open', fulfillment = NULL, fulfilled_at = NULL, updated_at = NOW()
          WHERE call_log_id = ? AND source = 'ai' AND human_state IS NULL
            AND recording_sid IS NOT NULL AND recording_sid <> ?`,
        [callLogId, recordingSid],
      );
    }
    // Reuse quote-family identities before the insert so a re-extraction
    // that adds an optional subject field cannot bypass a prior dismissal,
    // fulfillment, or uncertain delivery tied to an older suffixed key.
    await reconcileRescheduleKeys(trx, callLogId, rows);
    // Recompute unreviewed callback fallbacks after extraction, including
    // source-call timing corrections. Gate-off never references the new column.
    const callbackDeadlineUpdate = require('./callback-cards').enabled()
      ? "callback_due_at = CASE WHEN call_commitments.human_state IS NULL AND call_commitments.source = 'ai' AND call_commitments.kind = 'callback' AND call_commitments.party = 'waves' THEN NULL ELSE call_commitments.callback_due_at END,"
      : '';
    let written = 0;
    for (const row of rows) {
      // ON CONFLICT … DO UPDATE only when the row is still the AI's to
      // change: a human confirmation/edit/dismissal or a human-created row
      // is never rewritten. Every seen row is re-marked as detected on this
      // generation so the UI can say "still detected" vs "not seen lately".
      const result = await trx.raw(
        `INSERT INTO call_commitments
           (call_log_id, commitment_key, party, kind, description, channel, due_at, due_basis, due_type, confidence,
            evidence, source, processing_generation, last_seen_generation, extractor_version, recording_sid, status, updated_at, subject)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?::jsonb, ?, ?, ?, ?, ?, ?, ?, ?::jsonb)
         ON CONFLICT (call_log_id, commitment_key) DO UPDATE SET
           ${callbackDeadlineUpdate}
           description = CASE WHEN call_commitments.human_state IS NULL AND call_commitments.source = 'ai' THEN EXCLUDED.description ELSE call_commitments.description END,
           channel = CASE WHEN call_commitments.human_state IS NULL AND call_commitments.source = 'ai' THEN EXCLUDED.channel ELSE call_commitments.channel END,
           due_at = CASE WHEN call_commitments.human_state IS NULL AND call_commitments.source = 'ai' THEN EXCLUDED.due_at ELSE call_commitments.due_at END,
           due_basis = CASE WHEN call_commitments.human_state IS NULL AND call_commitments.source = 'ai' THEN EXCLUDED.due_basis ELSE call_commitments.due_basis END,
           due_type = CASE WHEN call_commitments.human_state IS NULL AND call_commitments.source = 'ai' THEN EXCLUDED.due_type ELSE call_commitments.due_type END,
           confidence = CASE WHEN call_commitments.human_state IS NULL AND call_commitments.source = 'ai' THEN EXCLUDED.confidence ELSE call_commitments.confidence END,
           evidence = CASE WHEN call_commitments.human_state IS NULL AND call_commitments.source = 'ai' THEN EXCLUDED.evidence ELSE call_commitments.evidence END,
           subject = CASE WHEN call_commitments.human_state IS NULL AND call_commitments.source = 'ai' THEN EXCLUDED.subject ELSE call_commitments.subject END,
           processing_generation = CASE WHEN call_commitments.human_state IS NULL AND call_commitments.source = 'ai' THEN EXCLUDED.processing_generation ELSE call_commitments.processing_generation END,
           extractor_version = CASE WHEN call_commitments.human_state IS NULL AND call_commitments.source = 'ai' THEN EXCLUDED.extractor_version ELSE call_commitments.extractor_version END,
           recording_sid = CASE WHEN call_commitments.human_state IS NULL AND call_commitments.source = 'ai' THEN EXCLUDED.recording_sid ELSE call_commitments.recording_sid END,
           last_seen_generation = EXCLUDED.last_seen_generation,
           updated_at = CASE WHEN call_commitments.human_state IS NULL AND call_commitments.source = 'ai' THEN EXCLUDED.updated_at ELSE call_commitments.updated_at END
         RETURNING id, (xmax = 0) AS inserted`,
        [
          row.call_log_id, row.commitment_key, row.party, row.kind, row.description, row.channel, row.due_at, row.due_basis, row.due_type, row.confidence,
          row.evidence, row.source, row.processing_generation, row.last_seen_generation, row.extractor_version, row.recording_sid, row.status, row.updated_at, row.subject,
        ],
      );
      written += (result?.rows || []).length;
    }
    return { written, ownershipLost: false, keys: rows.map((r) => r.commitment_key) };
  });
}

function parseSegments(transcriptStructured) {
  try {
    const parsed = typeof transcriptStructured === 'string' ? JSON.parse(transcriptStructured) : transcriptStructured;
    return Array.isArray(parsed?.segments) ? parsed.segments : null;
  } catch { return null; }
}

// Kinds whose open Waves row a live worker acts on by messaging the caller. Today only
// send_reschedule_link (reschedule-link-promises.js stages it into the outbox and texts the caller).
// A call held from automation stores these through asThirdPartyPromise: kind 'other', no due_at.
const AUTOMATION_HOLD_KINDS = Object.freeze(new Set(['send_reschedule_link']));

async function recordCommitmentCompletion(conn, { callId, procGeneration, result, summary, historicalReplay }) {
  if (result.ownershipLost || summary.modelError || historicalReplay) return;
  const stampQ = conn('call_log').where({ id: callId }).whereNull('processing_token');
  if (procGeneration != null) stampQ.where({ processing_generation: procGeneration });
  const payload = {
    commitments_recorded_at: new Date().toISOString(),
    ...(procGeneration != null ? { commitments_recorded_generation: procGeneration } : {}),
  };
  await stampQ.update({
    metadata: conn.raw("COALESCE(metadata, '{}'::jsonb) || ?::jsonb", [JSON.stringify(payload)]),
  }).catch((err) => {
    logger.warn(`[call-commitments] completion stamp failed for call ${callId}: ${err.code || err.name || 'error'}`);
  });
  await require('./estimate-draft-send-button').refreshOpenCallDraftAlert(conn, callId).catch((err) => {
    logger.warn(`[call-commitments] draft alert button refresh failed for call ${callId}: ${err.code || err.name || 'error'}`);
  });
}

/**
 * The processor's one entry point: derive seeds, run the model pass, anchor
 * evidence, upsert under the claim fence. Never throws — a failure here
 * must not fail the call; it is logged and reported in the return value.
 */
async function recordCallCommitments({
  conn,
  call,
  transcript,
  v2 = null,
  procToken = null,
  procGeneration = null,
  modelClient = null,
  runModel = true,
  historicalReplay,
  thirdPartyCall = false,
  automationHold = false,
} = {}) {
  const summary = { seeds: 0, model: 0, written: 0, dropped: 0, ownershipLost: false, skipped: null };
  try {
    const segments = parseSegments(call?.transcript_structured);
    let seeds = deriveCommitmentsFromExtraction({ v2, transcript, callStartedAt: call?.created_at });
    summary.seeds = seeds.length;
    let modelItems = [];
    if (runModel) {
      // The model leg is OPTIONAL enrichment: a provider rejection or
      // timeout must not discard the evidence-backed seeds derived above
      // (Codex r8 P1) — they need no model output. Reported, not thrown.
      let model;
      try {
        model = await extractCommitmentsWithModel(transcript, { callStartedAt: call?.created_at, client: modelClient });
      } catch (modelErr) {
        logger.warn(`[call-commitments] model pass failed for call ${call?.id}; keeping ${seeds.length} deterministic seed(s): ${modelErr.message}`);
        model = { items: [], skipped: 'model_failed', error: modelErr.message };
      }
      summary.skipped = model.skipped || null;
      if (model.error) summary.modelError = model.error;
      summary.dropped = (model.droppedUngrounded || 0) + (model.droppedLowConfidence || 0) + (model.droppedMismatched || 0);
      summary.modelMs = model.ms || null;
      if (model.malformedDueAt) summary.malformedDueAt = model.malformedDueAt;
      modelItems = model.items || [];
      summary.waitingOnCaller = model.waitingKinds;
      seeds = seeds.filter((seed) => !(model.waitingKinds || []).includes(seed.kind));
      summary.model = modelItems.length;
    }
    // A historical replay (the commitments backfill) never records a promise
    // whose open row a live worker would act on: a send_reschedule_link row
    // created days after its call reads as post-activation and would text the
    // customer a stale link (Codex #6346 r4 P1). The caller lists those calls.
    const replayOmits = (item) => historicalReplay && item.kind === 'send_reschedule_link';
    const omitted = [...seeds, ...modelItems].filter(replayOmits);
    summary.omittedLinkPromises = omitted.length;
    // A call the pipeline holds from every automation (the out-of-area hold) stores the kinds a live
    // worker would act on as office-only promises (AUTOMATION_HOLD_KINDS); every other kind is unchanged.
    const holdsKind = (item) => automationHold === true && AUTOMATION_HOLD_KINDS.has(item.kind);
    const items = [...seeds, ...modelItems].filter((item) => !replayOmits(item))
      .map((item) => (thirdPartyCall === true || holdsKind(item) ? asThirdPartyPromise(item) : item)).map((item) => ({
      ...item,
      evidence: anchorEvidence(item.evidence, { segments, transcript }),
    }));
    // upsertCommitments fixes the promised-link activation boundary inside
    // its own write transaction (see there) — atomic with the commitment
    // row a live send_reschedule_link promise needs it recorded against.
    const result = await upsertCommitments(conn, call.id, items, { generation: procGeneration, procToken, procGeneration, recordingSid: call?.recording_sid || null });
    summary.written = result.written;
    summary.ownershipLost = result.ownershipLost;
    if (!result.ownershipLost && require('./callback-cards').enabled()) {
      await require('./callback-cards').prepareCallbackCards(conn, { callId: call.id });
    }
    // A reprocess rewrites an untouched row the portal closed on its own
    // (its stated time, and so where an association starts to count): judge
    // it again now, not at the next sweep. Best-effort, like the refresh
    // after a reschedule apply; the lapse scan finds one this misses
    // (listLapsedEvidenceClosedCallIds).
    if (!result.ownershipLost && promiseEvidenceCloseLive()) {
      await refreshFulfillment(conn, call.id).catch((err) => {
        logger.warn(`[call-commitments] fulfillment refresh after recording failed for call ${call.id}: ${err.message}`);
      });
    }
    await recordCommitmentCompletion(conn, { callId: call.id, procGeneration, result, summary, historicalReplay });
    return summary;
  } catch (err) {
    logger.warn(`[call-commitments] recording failed for call ${call?.id}: ${err.message}`);
    return { ...summary, error: err.message };
  }
}

// On a call from a job applicant or a vendor, what
// the office promised (an interview, a call back, "come by Monday") is not a
// customer promise. Stored as kind 'other', which is not in SLA_KINDS (the
// pager), and with no stated due_at. It still falls due on the Owed tab like any
// 'other' promise, and quietCallSql keeps it out of the pagers. The stated time moves into the description, so staff still read it.
// Customer-party rows and every other nature are returned untouched.
function asThirdPartyPromise(item) {
  if (!item || item.party === 'customer') return item;
  const out = { ...item, party: 'waves', kind: 'other' };
  if (item.due_at) {
    const at = new Date(item.due_at);
    const when = item.due_text
      || (Number.isNaN(at.getTime()) ? null : `${at.toLocaleString('en-US', { timeZone: 'America/New_York' })} ET`);
    out.due_text = when;
    out.due_at = null;
    out.due_basis = null;
    out.due_type = null;
  }
  return out;
}

// ── Reads ──────────────────────────────────────────────────────────────────
async function listForCall(conn, callLogId) {
  const rows = await conn('call_commitments').where({ call_log_id: callLogId }).orderBy([{ column: 'party' }, { column: 'created_at' }])
    .select('*', conn.raw(`${ownerOnlySql('call_commitments')} as owner_only`));
  return rows.map(normalizeRow);
}

function effectiveDueAt(row, cardsEnabled) {
  const isCard = row.kind === 'callback' && row.party === 'waves' && cardsEnabled;
  // An undated card projects the legacy implicit deadline it is judged by.
  const base = row.due_at || (isCard ? (row.callback_due_at || implicitDueAt(row)) : null) || null;
  if (!base || !isCard || !row.snoozed_until) return base;
  return new Date(row.snoozed_until).getTime() > new Date(base).getTime() ? row.snoozed_until : base;
}

function normalizeRow(row) {
  const parse = (v) => {
    if (v == null) return null;
    if (typeof v === 'string') { try { return JSON.parse(v); } catch { return null; } }
    return v;
  };
  const cardsEnabled = require('./callback-cards').enabled();
  const fulfillment = parse(row.fulfillment);
  return {
    ...row,
    // Display the deadline the queue judges — the staffed one, pushed out
    // to the end of an active snooze — without turning it into an editable
    // stated promise (due_at and callback_due_at keep the original times).
    // A booked visit's day comes first, as in overdueAt.
    effective_due_at: fulfillment?.visit_due_at || effectiveDueAt(row, cardsEnabled),
    // A snooze is card policy: with the gate off the server ignores it, so
    // no reader sees a snooze the queue no longer honours.
    ...(row.snoozed_until !== undefined ? { snoozed_until: cardsEnabled ? row.snoozed_until : null } : {}),
    evidence: parse(row.evidence) || [],
    subject: parse(row.subject),
    fulfillment,
    confidence: row.confidence == null ? null : Number(row.confidence),
  };
}

// ── Fulfillment ────────────────────────────────────────────────────────────
// Two strengths of proof:
//   direct      — the later record is LINKED to this call (a visit whose
//                 source_call_log_id is this call, an estimate on the lead
//                 this call minted, an invoice for that visit). Marks the
//                 commitment fulfilled.
//   association — the later record merely belongs to the same customer or
//                 phone, inside ASSOCIATION_WINDOW_DAYS of the call. Stored
//                 on the row (fulfillment.strength = "association"). With
//                 PROMISE_EVIDENCE_CLOSE on (the default) it closes a Waves
//                 promise like a direct proof, and the Owed tab lists it
//                 with the proof and a one-click Reopen; with the switch off
//                 it stays a HINT and the status is left open, so the office
//                 confirms it with "Mark done".
const ASSOCIATION_WINDOW_DAYS = 14;
// send_estimate association candidates vetted for a service-line match (audit 2026-10-19): bounded, handoff order.
const ASSOCIATION_CANDIDATE_LIMIT = 25;

function contactPhoneOf(call) {
  return String(call?.direction || "").startsWith("outbound") ? call?.to_phone : call?.from_phone;
}

function phoneDigits(value) {
  const digits = String(value || "").replace(/\D/g, "");
  return digits.length === 11 && digits.startsWith("1") ? digits.slice(1) : digits;
}

function phoneWhere(builder, column, phone) {
  const key = phoneDigits(phone);
  if (!key) { builder.whereRaw("false"); return; }
  builder.whereRaw(`regexp_replace(COALESCE(${column}, ''), '[^0-9]', '', 'g') IN (?, ?)`, [key, `1${key}`]);
}

// phoneWhere for many numbers at once (the follow-up pager's batched
// evidence read): the same digits rule, one IN list.
function phoneWhereAny(builder, column, phones, { or = false } = {}) {
  const keys = [...new Set((phones || []).map(phoneDigits).filter(Boolean))];
  const method = or ? 'orWhereRaw' : 'whereRaw';
  if (!keys.length) { builder[method]('false'); return builder; }
  const values = keys.flatMap((k) => [k, `1${k}`]);
  builder[method](`regexp_replace(COALESCE(${column}, ''), '[^0-9]', '', 'g') IN (${values.map(() => '?').join(', ')})`, values);
  return builder;
}

function windowEnd(after) {
  return new Date(after.getTime() + ASSOCIATION_WINDOW_DAYS * 24 * 60 * 60 * 1000);
}

// The lead this call minted (metadata.lead_id) or, for a relay call that
// REUSED an existing prospect, the lead it was stamped with (relay_lead_id
// — the lead keeps its original twilio_call_sid, so the SID hop would find
// the earlier call instead).
function leadIdsOf(call) {
  try {
    const meta = typeof call?.metadata === "string" ? JSON.parse(call.metadata) : (call?.metadata || {});
    return [...new Set([meta?.lead_id, meta?.relay_lead_id].filter(Boolean).map(String))];
  } catch { return []; }
}

// The END of the call — the boundary the promised-estimate watcher already
// uses (its `sent_at > CASE …` clause): a record stamped while the caller
// was still on the line (an estimate sent mid-call) cannot have kept a
// promise made later in the same call. Normal inbound rows are inserted at
// ring time, so their end is created_at + duration; bridged rows end at
// bridge + duration; other rows (recovered outbound, inserted near the end
// by status callbacks) end at created_at.
function callEndedAt(call) {
  const created = call?.created_at ? new Date(call.created_at) : null;
  if (!created || Number.isNaN(created.getTime())) return null;
  const durationMs = Math.max(0, Number(call?.duration_seconds) || 0) * 1000;
  if (call?.bridged_at) {
    const bridged = new Date(call.bridged_at);
    if (!Number.isNaN(bridged.getTime())) return new Date(bridged.getTime() + durationMs);
  }
  if (String(call?.direction || "") === "inbound") return new Date(created.getTime() + durationMs);
  return created;
}

// Where each kind looks for its proof. Every match happened AFTER THE CALL
// ENDED (`after`); the strength says whether the record is linked to this
// call or merely to the same customer/phone inside the window. An
// estimate's creation time is deliberately NOT a condition (r14): "I'll
// resend that estimate" to an existing customer is kept by a send of an
// estimate created long before the call — the promised-estimate watcher
// this lane stands in for accepts exactly that send.

// The ONE handoff witness every send_estimate proof applies — the single-
// call path, the batch path, direct and association alike. sent_at alone
// is not delivery (#3725 r13 P1 class): sendEstimateNow advances it on a
// suppression-only attempt (SMS gate or template off — sent:true,
// real:false) and report/plan-restart mints stamp it at publish, so the
// witness is deliveryState.lastDeliveredAt — advanced only on a real
// handoff — after the boundary, OR acceptance after the boundary (a
// manual accept stamps sent_at with no delivery record, and an accepted
// estimate was certainly handed off). A group-send sibling never carries
// its own deliveryState (only the anchor does) — and a sibling that was
// sent on its own BEFORE joining the group keeps its stale stamp — so BOTH
// the sibling's own handoff and its anchor's are witnesses, each tested
// against the window on its own (the later one may fall past `until`
// while the earlier one qualifies).
// A handoff stamp is JSON text the one writer (admin-estimates' delivery
// state) sets to an ISO instant. Only text Postgres itself accepts as a
// timestamptz is cast (pg_input_is_valid — a non-throwing check, PG16+;
// prod is 18): a hand-edited or legacy value — free text OR an ISO-shaped
// impossible date — reads NULL instead of aborting the whole witness query
// and hiding every other estimate's proof in the batch (pre-push hook P1
// on bafc4c4ae, codex r20 P2).
const isoInstantSql = (text) => `(CASE WHEN pg_input_is_valid(${text}, 'timestamptz') THEN (${text})::timestamptz END)`;
const OWN_HANDOFF_SQL = isoInstantSql("estimates.estimate_data #>> '{deliveryState,lastDeliveredAt}'");
// The FIRST real handoff is retained across resends (admin-estimates
// carries deliveryState.firstDeliveredAt forward while lastDeliveredAt
// advances): a delivery inside the window followed by a resend after it
// must keep counting as the kept promise, or refreshFulfillment would
// clear an association hint the facts still support (codex r29 P2).
const FIRST_HANDOFF_SQL = isoInstantSql("estimates.estimate_data #>> '{deliveryState,firstDeliveredAt}'");
// The durable send history (deliveryState.deliveredAt, every real handoff
// oldest first — admin-estimates) carries the INTERMEDIATE handoffs first
// and last cannot: delivered before the call, resent inside the window,
// resent again after it (codex r30 P2). Read as a set of instants; a
// malformed element is skipped, never fatal (same rule as isoInstantSql).
const DELIVERIES_SQL = "(CASE WHEN jsonb_typeof(estimates.estimate_data #> '{deliveryState,deliveredAt}') = 'array' THEN estimates.estimate_data #> '{deliveryState,deliveredAt}' ELSE '[]'::jsonb END)";
// Each element is cast ONLY under its own validity CASE (the scalar
// witnesses' rule): a WHERE-term guard does not order evaluation in
// PostgreSQL, so a bare cast beside it could still abort the batch on one
// corrupt element (codex r31 P2).
const historyInstants = (where) => `(SELECT MIN(h.t) FROM (SELECT ${isoInstantSql('d')} AS t FROM jsonb_array_elements_text(${DELIVERIES_SQL}) AS d) AS h WHERE h.t IS NOT NULL${where})`;
// Acceptance is a witness only when the CUSTOMER accepted: a manual accept
// (mark-accepted — an admin recording a verbal yes) stamps accepted_at and
// locks the price as 'manual_accept' with no document delivered, so it
// proves nothing about the promised estimate going out (codex r18 P1).
const ACCEPT_WITNESS_SQL = `CASE WHEN estimates.price_locked_by IS DISTINCT FROM 'manual_accept' THEN estimates.accepted_at END`;
// A sibling inherits its anchor's handoff only while it is one the anchor's
// send carries: admin-estimates' live-sibling group reconciliation re-stamps
// groupPublishedByEstimateId and extends expiry for the siblings that are
// sent / viewed, unarchived and unlocked — an archived, expired, declined or
// price-locked sibling keeps its old pointer but was not in the public group
// the resend delivered, so the anchor's new lastDeliveredAt is no witness
// for it (codex r24 P1). Its own handoff and accept witnesses still stand.
// Read at sweep time: a sibling retired since the resend loses the
// inheritance — fail closed.
const ANCHOR_HANDOFF_SQL = `(SELECT ${isoInstantSql("a.estimate_data #>> '{deliveryState,lastDeliveredAt}'")} FROM estimates a
     WHERE a.id::text = estimates.estimate_data ->> 'groupPublishedByEstimateId'
       AND estimates.archived_at IS NULL AND estimates.status IN ('sent', 'viewed') AND estimates.price_locked_at IS NULL)`;

// Rows with a witness in (after, until]: the SQL form for a single query,
// the row form for a batch fetched with the witness columns below. The
// witness time — not sent_at — is when the promise was kept: an estimate
// sent BEFORE the call and accepted after it kept the promise at
// acceptance (pre-push hook P1 on 3b5b2cb27).
// The row's own columns the witnesses read, under the table's name, so the same expressions run on them. Each read of a
// part unpacks the whole of estimate_data and a row is read about nine times: it is unpacked once here (the concatenation
// leaves an unpacked copy, and OFFSET 0 keeps the planner from folding the reads back onto the column).
const WITNESS_ROW_SQL = `(SELECT estimates.archived_at, estimates.status, estimates.price_locked_at, jsonb_build_object(
    'deliveryState', whole.data -> 'deliveryState', 'groupPublishedByEstimateId', whole.data -> 'groupPublishedByEstimateId') AS estimate_data
  FROM (SELECT estimates.estimate_data || '{}'::jsonb AS data OFFSET 0) AS whole OFFSET 0) AS estimates`;
const handedOffWithin = (qb, after, until = null) => qb.where(function handoffWitness() {
  const within = (expr) => `(${expr} > ?${until ? ` AND ${expr} <= ?` : ''})`;
  const bind = until ? [after, until] : [after];
  const history = `${historyInstants(` AND h.t > ?${until ? ' AND h.t <= ?' : ''}`)} IS NOT NULL`;
  this.whereRaw(within(ACCEPT_WITNESS_SQL), bind)
    .orWhereRaw(`(SELECT ${[within(OWN_HANDOFF_SQL), within(FIRST_HANDOFF_SQL), history, within(ANCHOR_HANDOFF_SQL)].join(' OR ')} FROM ${WITNESS_ROW_SQL})`,
      [...bind, ...bind, ...bind, ...bind]);
});
// Ordering by the QUALIFYING witness, not the earliest one on the row: a
// row admitted for a post-call handoff may also carry a pre-call handoff
// or acceptance, and sorting by that stale stamp would put it ahead of an
// estimate actually handed off earlier after the call (codex r15 P2).
// LEAST ignores NULLs, and every row here passed handedOffWithin on the
// same window, so at least one CASE is non-null.
const handoffOrder = (conn, after, until = null) => {
  const inWindow = (expr) => `CASE WHEN ${expr} > ?${until ? ` AND ${expr} <= ?` : ''} THEN ${expr} END`;
  const bind = until ? [after, until] : [after];
  const history = historyInstants(` AND h.t > ?${until ? ' AND h.t <= ?' : ''}`);
  return conn.raw(`LEAST(${inWindow(OWN_HANDOFF_SQL)}, ${inWindow(FIRST_HANDOFF_SQL)}, ${history}, ${inWindow(ANCHOR_HANDOFF_SQL)}, ${inWindow(ACCEPT_WITNESS_SQL)}) asc`, [...bind, ...bind, ...bind, ...bind, ...bind]);
};
const HANDOFF_COLS = (conn) => ["id", "sent_at", "status", "accepted_at", conn.raw(`${OWN_HANDOFF_SQL} as handed_off_at`), conn.raw(`${FIRST_HANDOFF_SQL} as first_handed_off_at`), conn.raw(`${DELIVERIES_SQL} as delivered_at_history`), conn.raw(`${ANCHOR_HANDOFF_SQL} as anchor_handed_off_at`), conn.raw(`${ACCEPT_WITNESS_SQL} as accept_witness_at`)];
// The LATEST real-handoff witness on an estimate row, as SQL (GREATEST
// ignores NULLs): its last real delivery, its first one, its group anchor's,
// or the customer's own acceptance. Null when nothing ever reached the
// customer — a suppressed send (SMS gate or template off) stamps sent_at but
// no delivery. lastDeliveredAt is the newest entry of the delivery history,
// so the history needs no separate term. Expects the table as `estimates`.
const LATEST_HANDOFF_SQL = `GREATEST(${OWN_HANDOFF_SQL}, ${FIRST_HANDOFF_SQL}, ${ANCHOR_HANDOFF_SQL}, ${ACCEPT_WITNESS_SQL})`;
// The same, on a row fetched with HANDOFF_COLS.
const latestHandoffAt = (row) => {
  const history = Array.isArray(row.delivered_at_history) ? row.delivered_at_history : [];
  const times = [row.handed_off_at, row.first_handed_off_at, ...history, row.anchor_handed_off_at, row.accept_witness_at]
    .map((t) => (t ? new Date(t).getTime() : NaN))
    .filter(Number.isFinite);
  return times.length ? new Date(Math.max(...times)) : null;
};
// The EARLIEST post-boundary witness time on a fetched row, or null.
const witnessAt = (row, after) => {
  const history = Array.isArray(row.delivered_at_history) ? row.delivered_at_history : [];
  const times = [row.handed_off_at, row.first_handed_off_at, ...history, row.anchor_handed_off_at, row.accept_witness_at]
    .map((t) => (t ? new Date(t) : null))
    .filter((d) => d && !Number.isNaN(d.getTime()) && d > after);
  return times.length ? new Date(Math.min(...times.map((d) => d.getTime()))) : null;
};

// The send_estimate DIRECT routes — the estimator's own callLogId stamp,
// and an estimate on a lead THIS call minted (carrying its SID) by the
// lead FK or the estimate_data.lead_id mirror — for MANY calls in three
// queries. resolveFulfillment's direct branch and the triage evidence
// sweep both consume this; there is no second implementation. Never
// association-strength matches.
//
// A lead "minted by this call" is one carrying the call's SID AND created
// at or after the call started: lead-attribution re-stamps a REUSED lead's
// twilio_call_sid with each newer call, so the SID alone is not filing-
// time provenance — a lead older than the call is a reused one, and its
// estimate is association-strength at most. A probe without callStartedAt
// mints nothing (fails closed).
const mintedByCall = (lead, probe) => {
  const started = probe.callStartedAt ? new Date(probe.callStartedAt) : null;
  const created = lead.created_at ? new Date(lead.created_at) : null;
  return Boolean(started && created && !Number.isNaN(started.getTime()) && !Number.isNaN(created.getTime()) && created >= started);
};

// An estimate's owner must agree with the call it is proof for: a relink
// (admin-call-recordings) moves the call and its call-created lead to the
// new customer but leaves the estimates behind, so a stamp alone would let
// customer A's estimate keep a promise made to customer B. An owned
// estimate must be owned by the call's customer; an unowned one (commercial
// proposals carry only customer_phone) must carry the caller's number when
// the call is linked, and contradicts nothing when the call is unlinked too.
const ownerAgrees = (row, probe) => {
  if (row.customer_id) return Boolean(probe.customerId) && String(row.customer_id) === String(probe.customerId);
  if (!probe.customerId) return true;
  const caller = phoneDigits(probe.phone);
  return Boolean(caller) && phoneDigits(row.customer_phone) === caller;
};

// probes: [{ key, callId, twilioCallSid, callStartedAt, customerId, phone,
// after, covers? }] — one per card, with its own boundary and the call's
// CURRENT customer / caller number. covers(row, siblings) — optional — is
// the probe's own scope test (the triage sweep binds a delivered estimate
// to the card's quote_scope); siblings are the other rows of the
// estimate's group, so a multi-property proposal is judged as a whole.
// Returns Map key → the EARLIEST qualifying direct proof.
async function directEstimatesSentAfter(conn, probes) {
  const out = new Map();
  if (!probes.length) return out;
  const probesByCall = new Map();
  for (const p of probes) {
    const list = probesByCall.get(String(p.callId)) || [];
    list.push(p);
    probesByCall.set(String(p.callId), list);
  }
  const minAfter = new Date(Math.min(...probes.map((p) => new Date(p.after).getTime())));
  // The columns a scope test reads: what the estimate prices (service
  // words + recurring / one-time totals) and where (address column or the
  // property row) — on the candidate AND on every group sibling.
  const SCOPE_COLS = ["service_interest", "estimate_data", "estimate_group_id", "monthly_total", "annual_total", "onetime_total", "address", "created_at"];
  const PROPERTY_COLS = [
    conn.raw("(SELECT cp.address_line1 FROM customer_properties cp WHERE cp.id = estimates.property_id) as property_address_line1"),
    conn.raw("(SELECT cp.address_line2 FROM customer_properties cp WHERE cp.id = estimates.property_id) as property_address_line2"),
    conn.raw("(SELECT cp.city FROM customer_properties cp WHERE cp.id = estimates.property_id) as property_city"),
    conn.raw("(SELECT cp.zip FROM customer_properties cp WHERE cp.id = estimates.property_id) as property_zip"),
  ];
  const cols = [
    ...HANDOFF_COLS(conn), "source", "customer_id", "customer_phone", ...SCOPE_COLS, ...PROPERTY_COLS,
    conn.raw("estimate_data #>> '{estimatorEngine,callLogId}' as stamped_call_id"),
    conn.raw("estimate_data ->> 'lead_id' as mirror_lead_id"),
  ];
  // Candidates are judged after BOTH routes ran: a scope test needs the
  // group siblings, fetched once for every candidate that has any.
  const candidates = [];
  const scoped = probes.some((p) => typeof p.covers === "function");
  const consider = (callId, row, basis) => candidates.push({ callId, row, basis });
  const judge = async () => {
    const groupIds = scoped ? [...new Set(candidates.map((c) => c.row.estimate_group_id).filter(Boolean))] : [];
    const siblingsByGroup = new Map();
    if (groupIds.length) {
      const rows = await conn("estimates").whereIn("estimate_group_id", groupIds).select(...HANDOFF_COLS(conn), ...SCOPE_COLS, ...PROPERTY_COLS);
      for (const r of rows) siblingsByGroup.set(String(r.estimate_group_id), [...(siblingsByGroup.get(String(r.estimate_group_id)) || []), r]);
    }
    for (const { callId, row, basis } of candidates) {
      const siblings = row.estimate_group_id ? (siblingsByGroup.get(String(row.estimate_group_id)) || []).filter((s) => String(s.id) !== String(row.id)) : [];
      for (const p of probesByCall.get(String(callId)) || []) {
        if (!ownerAgrees(row, p)) continue;
        if (typeof p.covers === "function") {
          // Only siblings that were IN a qualifying handoff count toward the
          // scope: one with no post-boundary witness of its own, or created
          // after the handoff it would inherit (a service added to the group
          // after the anchor went out), was never delivered (codex r18 P1).
          const after = new Date(p.after);
          const delivered = siblings.filter((s) => {
            const w = witnessAt(s, after);
            return Boolean(w) && Boolean(s.created_at) && new Date(s.created_at) <= w;
          });
          if (!p.covers(row, delivered)) continue;
        }
        const at = witnessAt(row, new Date(p.after));
        if (!at) continue;
        const cur = out.get(p.key);
        if (!cur || at < new Date(cur.matched_at)) {
          out.set(p.key, { kind: "estimate_sent", record_type: "estimate", record_id: row.id, matched_at: at, strength: "direct", basis });
        }
      }
    }
    return out;
  };
  const callIds = [...probesByCall.keys()];
  // No sent_at prefilter anywhere below: the handoff witness is the whole
  // contract, and an estimate accepted during its first send keeps
  // accepted_at + lastDeliveredAt with sent_at still null (admin-estimates
  // finalization) — it is delivered proof all the same.
  const stamped = await handedOffWithin(conn("estimates")
    .whereRaw(`estimate_data #>> '{estimatorEngine,callLogId}' IN (${callIds.map(() => "?").join(", ")})`, callIds), minAfter)
    .select(cols);
  for (const r of stamped) consider(r.stamped_call_id, r, "estimate_stamped_with_this_call");

  // customerWide probes (the triage staff-work rule): ANY estimate of the
  // probe's customer handed off after its boundary, linked to the call or
  // not. Same witness, owner fence and scope test as the routes above —
  // only the call link is waived, and the proof says so in its basis.
  const wide = probes.filter((p) => p.customerWide && p.customerId);
  if (wide.length) {
    const wideRows = await handedOffWithin(conn("estimates").whereIn("customer_id", [...new Set(wide.map((p) => p.customerId))]), minAfter).select(cols);
    for (const r of wideRows) {
      for (const p of wide) if (String(r.customer_id) === String(p.customerId)) consider(p.callId, r, "estimate_sent_to_call_customer");
    }
  }

  const probeBySid = new Map(probes.filter((p) => p.twilioCallSid).map((p) => [p.twilioCallSid, p]));
  if (!probeBySid.size) return judge();
  const leads = (await conn("leads")
    .whereIn("twilio_call_sid", [...probeBySid.keys()])
    .select("id", "estimate_id", "twilio_call_sid", "created_at"))
    .filter((l) => mintedByCall(l, probeBySid.get(l.twilio_call_sid)));
  if (!leads.length) return judge();
  const callBySid = new Map([...probeBySid].map(([sid, p]) => [sid, String(p.callId)]));
  const estimateIds = leads.map((l) => l.estimate_id).filter(Boolean);
  const leadIds = leads.map((l) => String(l.id));
  const linked = await handedOffWithin(conn("estimates")
    .where(function linkedToLeads() {
      if (estimateIds.length) this.orWhereIn("id", estimateIds);
      this.orWhereRaw(`estimate_data ->> 'lead_id' IN (${leadIds.map(() => "?").join(", ")})`, leadIds);
    }), minAfter)
    .select(cols);
  // Several leads can share one estimate_id — every call behind them is a
  // match, not an arbitrary one of them.
  const leadsByEstimateId = new Map();
  for (const l of leads) {
    if (!l.estimate_id) continue;
    const k = String(l.estimate_id);
    leadsByEstimateId.set(k, [...(leadsByEstimateId.get(k) || []), l]);
  }
  const leadById = new Map(leads.map((l) => [String(l.id), l]));
  for (const r of linked) {
    const matched = [...(leadsByEstimateId.get(String(r.id)) || [])];
    const mirror = leadById.get(String(r.mirror_lead_id || ""));
    if (mirror) matched.push(mirror);
    const callIds = new Set(matched.map((l) => callBySid.get(l.twilio_call_sid)).filter(Boolean));
    for (const callId of callIds) consider(callId, r, "estimate_linked_to_this_call_sent");
  }
  return judge();
}

// Shared ownership fence for delivered estimates, including commercial
// proposals whose estimate is unowned but whose live lead has a customer.
// Uses = ANY(ARRAY(...)) on positive lead arms so Postgres BitmapOrs existing
// indexes (estimates_customer_id_index, estimates_pkey, estimates_lead_id_idx)
// instead of scanning and detoasting every unowned estimate_data blob, and
// NOT EXISTS + pg_input_is_valid on conflict arms for leads_pkey probes.
function estimateOwnershipSql(customer) {
  return `(estimates.customer_id = ${customer} OR (
          estimates.customer_id IS NULL
          AND (estimates.id = ANY(ARRAY(
            SELECT l.estimate_id FROM leads l
            WHERE l.deleted_at IS NULL AND l.customer_id = ${customer} AND l.estimate_id IS NOT NULL
          )) OR (estimates.estimate_data ->> 'lead_id') = ANY(ARRAY(
            SELECT l.id::text FROM leads l
            WHERE l.deleted_at IS NULL AND l.customer_id = ${customer}
          )))
          AND NOT EXISTS (
            SELECT 1 FROM leads l
            WHERE l.deleted_at IS NULL AND l.customer_id IS DISTINCT FROM ${customer} AND l.estimate_id = estimates.id
          )
          AND NOT EXISTS (
            SELECT 1 FROM leads l
            WHERE l.id = CASE WHEN pg_input_is_valid(estimates.estimate_data ->> 'lead_id', 'uuid')
                              THEN (estimates.estimate_data ->> 'lead_id')::uuid END
              AND l.id::text = estimates.estimate_data ->> 'lead_id'
              AND l.deleted_at IS NULL
              AND l.customer_id IS DISTINCT FROM ${customer}
          )
        ))`;
}

function whereEstimateCustomerOwnership(query, customerId) {
  return query.whereRaw(estimateOwnershipSql("?"), [customerId, customerId, customerId, customerId, customerId]);
}

// whereEstimateCustomerOwnership for MANY customers in ONE query: each
// customer's own fence (same lead-ownership, conflict and deleted-lead arms,
// unchanged) OR'd together, so a batch caller never loops a query per
// customer. Pair it with ESTIMATE_OWNER_SQL to learn which customer a row
// matched: the fence admits an unowned estimate only when every live lead
// claiming it belongs to that one customer, so the owner is unambiguous.
function whereEstimateOwnedByAny(query, customerIds) {
  const ids = [...new Set((customerIds || []).map(String))];
  if (!ids.length) return query.whereRaw("false");
  return query.where(function anyOwner() {
    for (const id of ids) this.orWhere(function owner() { whereEstimateCustomerOwnership(this, id); });
  });
}
const ESTIMATE_OWNER_SQL = `COALESCE(estimates.customer_id, (SELECT l.customer_id FROM leads l
  WHERE l.deleted_at IS NULL AND l.customer_id IS NOT NULL
    AND (l.estimate_id = estimates.id OR l.id::text = estimates.estimate_data ->> 'lead_id') LIMIT 1))`;

// The estimates a customer's own record lists (owner 2026-10-03): the ones the
// customer owns (whereEstimateCustomerOwnership), plus an estimate NOBODY
// owns — no customer_id and no live lead that belongs to a customer — whose
// typed phone is this customer's phone. The builder links a customer only
// when one is picked in Customer Lookup, so an estimate typed with the
// customer's own phone stayed off their record. This is a READ rule only: it
// never writes customer_id (pricing, grouping and acceptance all key on that
// column and keep their own rules), so two customers who share a phone both
// see the unowned estimate. Phone identity is the canonical one
// (utils/phone.js phoneIdentityKey and its SQL twin): a number from another
// country never matches a US customer that only shares its last ten digits,
// and a carrier placeholder or an incomplete phone ties nothing.
function whereEstimateOnCustomerRecord(query, customer = {}) {
  const { phoneMatchDigits, phoneIdentityKey } = require("../utils/phone");
  const phone = typeof customer.phone === "string" ? customer.phone : "";
  const phoneKey = phoneMatchDigits(phone).length && !require("./external-phone").isSentinelPhone(phone) ? phoneIdentityKey(phone) : null;
  return query.where(function onRecord() {
    this.where(function owned() { whereEstimateCustomerOwnership(this, customer.id); });
    if (phoneKey) {
      // CASE fixes the order. The phone test is cheap; the owner lookup scans
      // leads and unpacks estimate_data, so it runs only for an estimate whose
      // phone already matches. Owner first made every record take 5-7 s.
      this.orWhereRaw(
        `(CASE WHEN ${require("./sms-response-policy").phoneIdentitySql("BTRIM(COALESCE(estimates.customer_phone, ''))")} = ? THEN ${ESTIMATE_OWNER_SQL} IS NULL ELSE FALSE END)`,
        [phoneKey],
      );
    }
  });
}

// The basis of a scheduling promise kept by a booking for its promised slot
// (resolveFulfillment). The visit is found through the call's CUSTOMER and
// the slot through inputs a reprocess rewrites, so every refresh judges it
// again (refreshFulfillment; listSlotKeptCallIds feeds the sweep).
const SLOT_BOOKING_BASIS = "visit_booked_at_the_promised_time";
// A visit in one of these is off the books and proves no slot: cancelled,
// the legacy reschedule's original row, or skipped by the office
// (scheduled-service-statuses.js; codex #5081 r3 P1, r7 P2).
const SLOT_OFF_BOOKS_STATUSES = ["cancelled", "canceled", "rescheduled", "skipped"];

// A promise's stated time as a bookable slot — its ET day and minute of the
// day — or null: no stated time, one labeled a deadline (the latest moment
// for the action, not an appointment), or one no later than the evidence
// boundary (nothing left to book).
function statedSlot(commitment, after) {
  const at = commitment?.due_at && commitment.due_type !== "deadline" ? new Date(commitment.due_at) : null;
  if (!at || Number.isNaN(at.getTime()) || at.getTime() <= after.getTime()) return null;
  const { hour, minute } = etParts(at);
  return { at, day: etDateString(at), minutes: hour * 60 + minute, time: `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}` };
}

// A scheduling promise's stated time is usually the appointment itself
// ("I'll put you on the schedule for around 3"): a visit booked for this
// customer after the call, and before that time came, FOR exactly that slot
// — the stated ET day, its arrival window starting at the stated minute — is
// the promise kept, not a same-customer hint (owner ruling 2026-09-27). The
// stated time alone is the promised ACTION's timing ("schedule the
// follow-up after the 3 PM inspection" is a 3 PM floor), so the slot counts
// only when the call's own V2 extraction CONFIRMED an appointment at that
// same ET wall clock — extractConfirmedSlot, the booking-miss watchdog's
// reader: scheduling.status 'confirmed' (a reschedule's proposed time is not
// one), confirmed_start_at by the booking path's wall-clock rule. A promise
// whose own time disagrees stays a hint. schedule_visit only; the follow-up
// pager applies the same slot test to its own evidence (appointmentSlot).
// The stated slot of a schedule_visit promise the call's own extraction
// confirmed (the rule above), or null.
async function confirmedPromisedSlot(conn, commitment, call, after) {
  const slot = commitment.kind === "schedule_visit" ? statedSlot(commitment, after) : null;
  if (!slot) return null;
  const v2 = await conn("call_log").where({ id: call.id, v2_extraction_status: "valid" }).first("ai_extraction_enriched");
  const confirmed = v2 && require("./call-booking-miss-watchdog").extractConfirmedSlot(v2.ai_extraction_enriched);
  return confirmed && confirmed.dateET === slot.day && confirmed.minutes === slot.minutes ? slot : null;
}

async function slotBookingProof(conn, slot, { customerId, propertyId }, after) {
  const booked = await conn("scheduled_services")
    .modify(require("./schedule-visit-proof").atProperty(propertyId))
    .where("customer_id", customerId)
    .where("created_at", ">", after)
    // A row entered once the slot had come is a record of it, not the
    // booking that kept the promise (codex #5081 r6 P2).
    .where("created_at", "<", slot.at)
    .where("scheduled_date", slot.day)
    .whereRaw("to_char(window_start, 'HH24:MI') = ?", [slot.time])
    .whereNotIn("status", SLOT_OFF_BOOKS_STATUSES)
    .whereNull("recurring_parent_id")
    .whereNull("parent_service_id")
    .orderBy("created_at", "asc")
    .first("id", "created_at");
  return booked
    ? { kind: "appointment_booked", record_type: "scheduled_service", record_id: booked.id, matched_at: booked.created_at, strength: "direct", basis: SLOT_BOOKING_BASIS }
    : null;
}

// ── Evidence that closes a Waves promise on its own (PROMISE_EVIDENCE_CLOSE) ─
// While the switch is on, an association proof closes an open Waves promise
// exactly like a direct one (refreshFulfillment), so each kind below also
// looks for the later follow-up the portal can see. The evidence must match
// the KIND of the promise (owner audit 2026-10-05): an estimate promise is
// kept by an estimate sent, a text promise by a text sent to the caller, a
// callback by a call placed TO the caller, a service report by the report.
// A visit booked says nothing about any of those: it keeps only a
// schedule_visit promise. And the customer reaching us is never Waves
// keeping its word on anything it promised to send or do. The one exception is
// a callback, also kept by the customer calling in and talking with a person,
// or by a person's email (owner 2026-12-26, callback-contact-proof.js). A
// callback's own direct proof, a staff call back or a person's text, reads
// the texting lane's provenance and delivery rules (staff-contact.js). Every
// lookup takes the same context — the call, the
// caller's phone and customer, the evidence boundary (`after`, the end of the
// call or the latest renewal) and the window's end — and answers { id, at }.
const WITHIN = `within_${ASSOCIATION_WINDOW_DAYS}_days`;
// A report counts once the provider accepted it — never a row still queued
// for quiet hours (scheduled / sending), blocked, or failed.
const PROVIDER_ACCEPTED = ["sent", "delivered"];
const sameCustomerWhere = (b, column, customerId) => { if (customerId) b.where(column, customerId); };

// The callback promise's own direct completion rules, on the texting lane's
// reviewed provenance (staff-contact.js, owner ruling 2026-09-29): a call a
// PERSON placed through the staff bridge that reached the customer
// (personCallBack: the staff-bridge source allowlist, a valid extraction that
// heard a live conversation, not voicemail, and the customer leg completed
// >= 60 s when one was recorded; the stored duration is the parent leg, so
// a pickup-and-abandon is short) that no card policy judged, and a text a
// PERSON wrote that went out (operatorReply + smsDelivered: the composer's
// stamp, the sending admin or the staff draft queue — never the assistant's
// automatic reply, never a bare 'manual' type an automation reuses — and not
// a proactive draft with no inbound anchor). Before this, any >= 60 s
// outbound call (an automated collections call included: that duration is
// the staff leg) and any queued 'manual' text counted.
// `until` is the window's end for evidence that has one; a callback returned
// late was still returned, so the callback case passes none. The SQL narrows
// to candidates; the shared predicates judge them, earliest first, page by
// page (firstContactMatch), so a long run of candidates the predicate
// refuses never hides the valid one behind it.
const CONTACT_PAGE = 200;
// Keyset pages over (created_at, id), earliest first: `page(cursor, size)`
// answers the rows after the cursor, each carrying `cursor_at` (the exact
// created_at as text — a JS Date would drop the microseconds and re-read the
// row it stopped on) and `id`.
async function firstContactMatch(page, accept) {
  let cursor = null;
  for (;;) {
    const rows = await page(cursor, CONTACT_PAGE);
    const hit = rows.find(accept);
    if (hit) return hit;
    if (rows.length < CONTACT_PAGE) return null;
    const last = rows[rows.length - 1];
    cursor = { at: last.cursor_at, id: last.id };
  }
}
const afterCursor = (b, table, cursor) => { if (cursor) b.whereRaw(`(${table}.created_at, ${table}.id) > (?::timestamptz, ?::uuid)`, [cursor.at, cursor.id]); };

async function returnedOutboundCall(conn, { after, until = null, phone, customerId }) {
  const row = await firstContactMatch((cursor, size) => conn("call_log")
    .modify((b) => require('./voice-agent/relay-protocol').whereNotSandboxCall(b))
    .where("direction", "outbound")
    .whereIn("source", STAFF_CALL_SOURCES)
    .where("created_at", ">", after)
    .modify((b) => { if (until) b.where("created_at", "<=", until); })
    .whereRaw("metadata->>'relatedCommitmentId' IS NULL AND COALESCE(metadata->>'callback_policy', '') <> 'card'")
    .whereRaw(connectedOutboundCallSql())
    // A callback proves a kept promise only once SETTLED and not spam: a pass
    // still holding the row's token may yet write the spam verdict, and a
    // refresh that ran meanwhile would have recorded a solicitor call as the
    // office keeping its word.
    .modify(settledNonSpamCallback)
    .modify((b) => { phoneWhere(b, "to_phone", phone); sameCustomerWhere(b, "customer_id", customerId); afterCursor(b, "call_log", cursor); })
    .orderBy([{ column: "created_at", order: "asc" }, { column: "id", order: "asc" }])
    .limit(size)
    .select("call_log.id", "call_log.created_at", conn.raw("call_log.created_at::text as cursor_at"), ...callContactSelects(conn)), personCallBack);
  return row ? { id: row.id, at: row.created_at } : null;
}

// Not a proactive draft: a text sent from a draft with no inbound anchor
// (message_drafts.sms_log_id unset, sent within two minutes of this row) is
// not a reply. Over the sms_log alias `os`; the callback proof's fence
// (humanTextTo) and the contact check's witness loader share it.
function withoutProactiveDraft(builder) {
  builder.whereRaw(withoutProactiveDraftSql("os"));
}

async function humanTextTo(conn, { after, until = null, phone, customerId }) {
  const row = await firstContactMatch((cursor, size) => conn("sms_log as os")
    .where("os.direction", "outbound")
    .whereIn("os.status", ["sent", "delivered"])
    .where(function personSent() {
      this.whereRaw(operatorSentSql("os")).orWhereIn("os.message_type", STAFF_APPROVED_SMS_TYPES);
    })
    .where("os.created_at", ">", after)
    .modify((b) => { if (until) b.where("os.created_at", "<=", until); })
    .modify(withoutProactiveDraft)
    .modify((b) => { phoneWhere(b, "os.to_phone", phone); sameCustomerWhere(b, "os.customer_id", customerId); afterCursor(b, "os", cursor); })
    .orderBy([{ column: "os.created_at", order: "asc" }, { column: "os.id", order: "asc" }])
    .limit(size)
    .select("os.id", "os.created_at", conn.raw("os.created_at::text as cursor_at"), "os.status", "os.message_type", "os.from_phone", ...smsContactSelects(conn, "os")),
  (r) => operatorReply(r) && smsDelivered(r));
  return row ? { id: row.id, at: row.created_at } : null;
}

// A booking someone made — never a child the system generated on its own
// (the nightly series top-up, a booking's seeded follow-ups) — that is
// still on the books.
async function bookedVisit(conn, { after, until, customerId, propertyId }) {
  if (!customerId) return null;
  const row = await conn("scheduled_services")
    .modify(require("./schedule-visit-proof").atProperty(propertyId))
    .where("customer_id", customerId)
    .where("created_at", ">", after)
    .where("created_at", "<=", until)
    // Off the books (cancelled, rescheduled away, skipped) is no appointment.
    .whereNotIn("status", SLOT_OFF_BOOKS_STATUSES)
    .whereNull("recurring_parent_id")
    .whereNull("parent_service_id")
    .orderBy("created_at", "asc")
    .first("id", "created_at");
  return row ? { id: row.id, at: row.created_at } : null;
}

// A finished visit keeps a promise to schedule one only when it was created, or moved, after the promise
// (`promisedFrom`): the next visit of a running plan was coming anyway.
async function completedVisit(conn, { after, until, customerId, promisedFrom, propertyId }) {
  if (!customerId) return null;
  const { whereMadeSince, atProperty } = require("./schedule-visit-proof");
  const row = await whereMadeSince(conn("scheduled_services"), conn, promisedFrom)
    .modify(atProperty(propertyId))
    .where({ customer_id: customerId, status: "completed" })
    .where("completed_at", ">", after)
    .where("completed_at", "<=", until)
    .orderBy("completed_at", "asc")
    .first("id", "completed_at");
  return row ? { id: row.id, at: row.completed_at } : null;
}

// "We'll come back Tuesday" is kept by the visit the technician arrived at that very day, once it is done, whenever it was
// made (owner 2026-12-27: a promise with proof on record is not overdue). Until then it counts as booked (promise-visit-done.js). The day must be the promise's own: its due day, or
// the timing the call quoted at the end of the description ("... (Tuesday)"). Any other day proves nothing.
const ARRIVED_BASIS = "technician_arrived_on_the_promised_day";
const CAME_THAT_DAY = new Set([ARRIVED_BASIS, VISIT_DONE_BASIS]);
async function arrivedOnPromisedDay(conn, commitment, call, { customerId, after }) {
  const day = promisedVisitDay(commitment, call);
  if (!day) return null;
  // With several homes the visit must be at the one the call named; one it did not name settles nothing.
  const proof = require("./schedule-visit-proof");
  const home = await proof.promisedPropertyId(conn, { kind: "schedule_visit", call_log_id: call.id, customer_id: customerId });
  if (!home && (await conn("customer_properties").where({ customer_id: customerId, active: true }).select("id")).length > 1) return null;
  // "After 3 PM": a morning arrival is not it. Nor for a follow-up agreed for 3 PM, where up to an hour early still is.
  const early = commitment.due_type === "floor" ? 0 : 3600000;
  const stated = commitment.due_basis === "default_kind" ? after : associationFrom(commitment, after);
  const arrivals = await conn("scheduled_services").where({ customer_id: customerId }).modify(proof.atProperty(home))
    .where("arrived_at", ">", new Date(Math.max(after.getTime(), stated.getTime() - early))).whereNotIn("status", SLOT_OFF_BOOKS_STATUSES)
    .whereRaw("(arrived_at AT TIME ZONE 'America/New_York')::date = ?::date", [day])
    .orderBy("arrived_at", "asc").select("id", "arrived_at", "service_type", "status");
  const visit = await visitOfPromisedLine(conn, commitment, arrivals.filter((row) => row.arrived_at), { customerId, day });
  if (!visit) return null;
  const done = visit.status === "completed";
  return { kind: done ? "visit_completed" : "appointment_booked", record_type: "scheduled_service", record_id: visit.id, matched_at: visit.arrived_at,
    strength: "association", basis: done ? VISIT_DONE_BASIS : ARRIVED_BASIS };
}

// The day a promise puts the visit on, or null.
function promisedVisitDay(commitment, call) {
  const words = String(commitment.description || "");
  // "Schedule the follow-up by (or after) Tuesday" times the booking, and "the technician will call you Tuesday" is no visit.
  if (commitment.kind === "schedule_visit" && commitment.due_type) return null;
  if (['call', 'sms', 'email'].includes(commitment.channel) || /\b(?:call|phone|text|email)\b/i.test(words)) return null;
  const { etDateString, parseQuotedETDay } = require("../utils/datetime-et");
  if (commitment.due_at && commitment.due_basis !== "default_kind") return etDateString(new Date(commitment.due_at));
  return parseQuotedETDay(/\(([^()]{3,40})\)\s*$/.exec(words)?.[1], new Date(call.created_at));
}

// The first of `visits` in the promise's service line: a lawn visit never keeps a promise about pests. A promise that names
// no line is judged only for a customer we serve in one: with two, which one was meant is not known.
async function visitOfPromisedLine(conn, commitment, visits, { customerId, day }) {
  if (!visits.length) return null;
  const promised = linesOfServiceName(commitment.description);
  if (promised.length) {
    // Pest and lawn promised: both lines have to have been there.
    const came = visits.filter((row) => linesOfServiceName(row.service_type).some((line) => promised.includes(line)));
    return promised.every((line) => came.some((row) => linesOfServiceName(row.service_type).includes(line))) ? came.at(-1) : null;
  }
  const near = await conn("scheduled_services").where({ customer_id: customerId }).whereNotIn("status", SLOT_OFF_BOOKS_STATUSES)
    .whereRaw("scheduled_date BETWEEN ?::date - 90 AND ?::date + 90", [day, day]).select("service_type");
  return new Set(near.flatMap((row) => linesOfServiceName(row.service_type))).size > 1 ? null : visits[0];
}

// The live customer records carrying each number, kept only where they are
// ONE person (same normalized first+last name: duplicate records, not a
// household): Map<phoneDigits, customerId[]>. A number with two different
// names — or a record with no name to compare — is truly shared and absent
// from the map, so a linked estimate on it proves nothing for an unlinked
// caller. Matches customers.phone, the column every matcher here uses.
const nameKey = (c) => `${c.first_name || ""} ${c.last_name || ""}`.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
// Names intake writes when it has no real one. ONE list: the promise-chaser
// bell's headline lookup and the shared-number rule both read it, and the
// promised-estimate digest SQL builds its regex from it. Entries are in the
// normalized form nameKey/isMissingName compare against (punctuation becomes a
// space, so "N/A" is "n a"; "-" and "?" normalize to blank, already missing).
const PLACEHOLDER_NAMES = Object.freeze([
  "unknown", "unknown caller", "unknown unknown", "caller", "lead", "customer", "new",
  "no name", "anonymous", "n a", "na", "none", "test",
]);
const PLACEHOLDER_NAME_SQL_RE = `^(${PLACEHOLDER_NAMES.join("|")})$`;
// A name that tells us nothing about who this is: blank or a placeholder.
const isMissingName = (text) => {
  const key = String(text || "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  return !key || PLACEHOLDER_NAMES.includes(key);
};
async function sameNameNumberOwners(conn, phones) {
  const out = new Map();
  const keys = [...new Set((phones || []).map(phoneDigits).filter(Boolean))];
  if (!keys.length) return out;
  const rows = await phoneWhereAny(conn("customers"), "phone", keys).whereNull("deleted_at").select("id", "phone", "first_name", "last_name");
  const byKey = new Map();
  for (const r of rows) {
    const k = phoneDigits(r.phone);
    byKey.set(k, [...(byKey.get(k) || []), r]);
  }
  for (const [k, recs] of byKey) {
    const names = new Set(recs.map(nameKey));
    // One real name only. A blank or placeholder name on ANY live record means
    // the number is not corroborated as one person (it could be anyone), so a
    // linked estimate on it proves nothing for an unlinked caller.
    if (names.size === 1 && !recs.some((r) => isMissingName(nameKey(r)))) out.set(k, recs.map((r) => String(r.id)));
  }
  return out;
}

// send_estimate's association lookup, shared with kind 'other': an estimate
// handed off to the same customer after the call (or, for an unlinked call,
// an unlinked estimate on the caller's phone, or a linked one when the number
// belongs to one person's duplicate records: sameNameNumberOwners).
//
// `accept(row)` (optional) vets a candidate for the promise being judged: the
// first accepted estimate in handoff order wins, so a rejected one does not hide
// a later estimate in the window. Bounded by ASSOCIATION_CANDIDATE_LIMIT.
async function estimateSentTo(conn, { after, until, phone, customerId }, accept = null) {
  const estQ = handedOffWithin(conn("estimates"), after, until);
  if (customerId) {
    // A lead can acquire its customer before its estimate does. Reuse the
    // precise FK / lead-id mirror, never contact matching. This remains
    // an association; conflicting or unknown live-lead ownership blocks
    // the unowned-estimate fallback in either linkage direction.
    // Uncorrelated membership sets avoid rescanning leads per estimate.
    // Exclude NULL FK values so NOT IN does not reject unrelated rows.
    whereEstimateCustomerOwnership(estQ, customerId);
  } else if (phone) {
    // An unlinked call is matched by its NUMBER. An UNLINKED estimate on the
    // caller's phone always counts (commercial proposals). A LINKED estimate
    // counts only when the number is not truly shared (codex #3738 P1,
    // narrowed 2026-10-21): every live customer record carrying it is one
    // person's duplicate (same name), and the estimate's owner is one of them.
    // Two different names on one number: a linked estimate clears nothing.
    const safeOwners = (await sameNameNumberOwners(conn, [phone])).get(phoneDigits(phone)) || [];
    estQ.where((b) => {
      b.where((u) => { u.whereNull("customer_id"); phoneWhere(u, "customer_phone", phone); });
      if (safeOwners.length) b.orWhereIn("customer_id", safeOwners);
    });
  } else {
    return null;
  }
  if (accept) {
    const rows = await estQ.orderByRaw(handoffOrder(conn, after, until)).limit(ASSOCIATION_CANDIDATE_LIMIT).select(...HANDOFF_COLS(conn), "service_interest", "estimate_data");
    const est = typeof accept === "function" ? rows.find(accept) : accept.selectCovering(rows);
    return est ? { id: est.id, at: witnessAt(est, after) } : null;
  }
  const est = await estQ.orderByRaw(handoffOrder(conn, after, until)).first(...HANDOFF_COLS(conn));
  return est ? { id: est.id, at: witnessAt(est, after) } : null;
}

// A service report sent to the caller: the report text, or the report email.
async function reportTextTo(conn, { after, until, phone, customerId }) {
  if (!phone) return null;
  const row = await conn("sms_log")
    .where("direction", "outbound")
    .where("message_type", "like", "service_report%")
    .whereIn("status", PROVIDER_ACCEPTED)
    .where("created_at", ">", after)
    .where("created_at", "<=", until)
    // A LINKED call is kept only by a text linked to the same customer
    // (shared household numbers), like the human-text helper.
    .modify((b) => { phoneWhere(b, "to_phone", phone); sameCustomerWhere(b, "customer_id", customerId); })
    .orderBy("created_at", "asc")
    .first("id", "created_at");
  return row ? { id: row.id, at: row.created_at } : null;
}

async function reportEmailTo(conn, { after, until, customerId }) {
  if (!customerId) return null;
  const row = await conn("email_messages")
    .where({ recipient_type: "customer", recipient_id: String(customerId) })
    .where("template_key", "like", "service.report%")
    .whereIn("status", PROVIDER_ACCEPTED)
    .where("sent_at", ">", after)
    .where("sent_at", "<=", until)
    .orderBy("sent_at", "asc")
    .first("id", "sent_at");
  return row ? { id: row.id, at: row.sent_at } : null;
}

// A text sent to the caller after the call: what a promise to text them is
// kept by (the promise may be any "text you ..." — appointment options, a link,
// a summary). Two kinds of row keep it, each fenced to the call's customer when
// the call has one (shared household numbers): a text a PERSON wrote
// (operatorReply) that was DELIVERED (smsDelivered, the callback proof's bar:
// 'sent' is only the provider handoff and the row can still turn undelivered),
// and the booking lane's own link text once the provider accepted it. A
// proactive draft counts: a text nobody asked for is how "I'll text you" is
// kept. Never an automated reminder, review ask or confirmation. The booking
// lane logs its text with no customer id when it texts a lead, and nothing the
// portal keeps durably ties that row to this call, so such a row is not
// guessed at by phone: it keeps no promise here.
const PROMISED_TEXT_AUTOMATED_TYPES = ["call_booking_link_text"];
async function textToCaller(conn, { after, until = null, phone, customerId }) {
  if (!phone) return null;
  const { excludeUnresolvedSendReservations } = require("./messaging/review-ask-reservation");
  const row = await firstContactMatch((cursor, size) => excludeUnresolvedSendReservations(conn("sms_log as os")
    .where("os.direction", "outbound"), "os")
    .whereIn("os.status", PROVIDER_ACCEPTED)
    .where(function promisedText() {
      this.whereRaw(operatorSentSql("os")).orWhereIn("os.message_type", [...STAFF_APPROVED_SMS_TYPES, ...PROMISED_TEXT_AUTOMATED_TYPES]);
    })
    .where("os.created_at", ">", after)
    .modify((b) => { if (until) b.where("os.created_at", "<=", until); })
    .modify((b) => { phoneWhere(b, "os.to_phone", phone); sameCustomerWhere(b, "os.customer_id", customerId); afterCursor(b, "os", cursor); })
    .orderBy([{ column: "os.created_at", order: "asc" }, { column: "os.id", order: "asc" }])
    .limit(size)
    .select("os.id", "os.created_at", conn.raw("os.created_at::text as cursor_at"), "os.status", "os.message_type", "os.from_phone", ...smsContactSelects(conn, "os")),
  (r) => PROMISED_TEXT_AUTOMATED_TYPES.includes(r.message_type) || (operatorReply(r) && smsDelivered(r)));
  return row ? { id: row.id, at: row.created_at } : null;
}

// A call placed to the caller that keeps an "other" call promise: a staff-bridge
// call that reached them (returnedOutboundCall, which leaves out every
// card-policy call), or a completed card-policy customer leg for this promise or
// its source call (cardConnectedCall's stricter bar). The earlier wins.
async function callPlacedTo(conn, x, commitment) {
  if (!x.phone && !x.customerId) return null;
  const plain = await returnedOutboundCall(conn, x);
  const card = commitment ? await cardConnectedCall(conn, commitment, x, { siblings: true }) : null;
  const cardHit = card ? { id: card.id, at: cardCallAt(card) } : null;
  if (plain && cardHit) return new Date(plain.at).getTime() <= new Date(cardHit.at).getTime() ? plain : cardHit;
  return plain || cardHit;
}

// name → how to look, and what the proof is called.
const EVIDENCE = {
  visit_done: { find: completedVisit, kind: "visit_completed", type: "scheduled_service", basis: `visit_completed_for_same_customer_${WITHIN}` },
  report_text: { find: reportTextTo, kind: "sms_sent", type: "sms_log", basis: `service_report_text_to_caller_${WITHIN}` },
  report_email: { find: reportEmailTo, kind: "email_sent", type: "email_message", basis: `service_report_email_to_customer_${WITHIN}` },
  text_sent: { find: textToCaller, kind: "sms_sent", type: "sms_log", basis: `text_sent_to_caller_${WITHIN}` },
    call_placed: { find: callPlacedTo, kind: "outbound_call", type: "call_log", basis: `outbound_call_to_caller_${WITHIN}` },
};
// Kind → the follow-up evidence beyond what its own case already looks for.
// Each name answers "what keeps THIS kind of promise" and nothing else: a
// booked or finished visit is not an estimate, a text or a call back, and the
// customer phoning in is not Waves calling them.
//   send_estimate, callback: nothing beyond their own lookups (an estimate
//     sent; a call placed to the caller).
//   other: what its channel names, a text or a call (otherEvidence); else an estimate sent.
//   schedule_visit: the visit done.
const EVIDENCE_BY_KIND = {
  schedule_visit: ["visit_done"],
  send_report: ["report_text", "report_email"],
  send_paperwork: ["report_text", "report_email"],
};

// A catch-all ("other") promise is kept only through its CHANNEL (owner audit
// 2026-10-05; the free-text wording is never read: rounds of wording edges never
// converged). ONE channel table, read by the resolver and the contact check (JS)
// and, as the same table in SQL, by the lapse scan:
//   proof: media a record alone keeps (no model): sms -> a text sent to the
//     caller, call -> a call placed to the caller (a card-policy leg included).
//     An unknown channel has none: any text or call would keep "link them into
//     the email list", so only the contact check's grounded model judgment can.
//   judge: media the contact check may offer as witnesses: sms -> texts,
//     call -> calls, unknown / absent -> either. email, in_person and any other
//     channel: nothing automatic, a person closes it.
// An estimate never keeps an "other" promise (send_estimate keeps estimates).
const CHANNEL_MEDIA = Object.freeze({
  sms: { proof: ["text"], judge: ["text"] },
  call: { proof: ["call"], judge: ["call"] },
  unknown: { proof: [], judge: ["text", "call"] },
});
const channelKey = (channel) => String(channel || "unknown");
const otherPromiseMedia = (commitment, use = "proof") => CHANNEL_MEDIA[channelKey(commitment?.channel)]?.[use] || [];
// The SQL twin over a call_commitments alias: whether the promise's current
// channel allows this medium for that use, from the same table.
const promiseMediumSql = (medium, use = "proof", cc = "cc") => {
  const channels = Object.keys(CHANNEL_MEDIA).filter((key) => CHANNEL_MEDIA[key][use].includes(medium));
  return channels.length ? `(COALESCE(${cc}.channel, 'unknown') IN (${channels.map((c) => `'${c}'`).join(", ")}))` : "FALSE";
};
const MEDIUM_EVIDENCE = { text: "text_sent", call: "call_placed" };
const otherEvidence = (commitment) => otherPromiseMedia(commitment, "proof").map((m) => MEDIUM_EVIDENCE[m]);
const evidenceNamesFor = (commitment) => (commitment.kind === "other" ? otherEvidence(commitment) : (EVIDENCE_BY_KIND[commitment.kind] || []));

// The kinds an association closes (every other kind keeps it as a hint): a
// booked visit says nothing about a promised technician follow-up, photos
// the customer sent are not photos Waves promised, and a payment is the
// customer's to make.
const ASSOCIATION_CLOSE_KINDS = new Set(["send_estimate", "send_appointment_confirmation", "callback", "schedule_visit", "send_report", "send_paperwork", "other"]);

// Whether the portal may close this promise on its own: the switch is on,
// the promise is Waves', and nobody has touched it — a claimed, snoozed or
// edited callback card (still refreshed, for its own direct proof) and
// every reviewed row stay the person's.
function evidenceCloseApplies(commitment) {
  return promiseEvidenceCloseLive() && commitment.party === "waves" && !commitment.human_state;
}
const associationCloses = (commitment) => evidenceCloseApplies(commitment) && ASSOCIATION_CLOSE_KINDS.has(commitment.kind);

// Where an association that could close the promise starts to count: the
// evidence boundary, or a later stated time that is not a deadline (a
// floor, or an untyped time) — the follow-up pager's own rule
// (evidenceFrom), so a text or a booking from before "after the
// inspection" never keeps it. Direct proof is not held to it.
function associationFrom(commitment, after) {
  const stated = commitment.due_at && commitment.due_type !== "deadline" ? new Date(commitment.due_at) : null;
  return stated && !Number.isNaN(stated.getTime()) && stated.getTime() > after.getTime() ? stated : after;
}

// The association proof for a promise: each resolver passes the lookups it
// always made, in its order (`tries`, each () => proof | null). For a
// promise the portal may close on it (associationCloses), the kind's
// follow-up evidence joins them (EVIDENCE_BY_KIND), and the proof is the
// EARLIEST of everything found — the stored proof and fulfilled_at name
// when the promise was kept, not which lookup ran first. Any other promise
// gets the first found, exactly as before.
async function associationProof(ctx, tries) {
  const { conn, commitment } = ctx;
  if (!associationCloses(commitment)) {
    for (const attempt of tries) {
      const proof = await attempt();
      if (proof) return proof;
    }
    return null;
  }
  const extra = evidenceNamesFor(commitment).map((name) => async () => {
    const spec = EVIDENCE[name];
    const hit = await spec.find(conn, ctx.associated, commitment);
    return hit ? { kind: spec.kind, record_type: spec.type, record_id: hit.id, matched_at: hit.at, strength: "association", basis: spec.basis } : null;
  });
  // The earliest proof that can close the promise wins; a hint_only proof (a
  // reused lead's estimate) is kept only when nothing that can close was found,
  // so an earlier hint never hides a later proof that keeps the promise.
  const earliest = { closing: null, hint: null };
  for (const attempt of [...tries, ...extra]) {
    const proof = await attempt();
    const slot = proof?.hint_only ? "hint" : "closing";
    if (proof && (!earliest[slot] || new Date(proof.matched_at).getTime() < new Date(earliest[slot].matched_at).getTime())) earliest[slot] = proof;
  }
  return earliest.closing || earliest.hint;
}

// The end of the call — or, for an obligation RENEWED (reopened by staff, or
// edited into a new promise), that renewal: the record that kept the promise
// before is not proof it was kept again. Claiming, snoozing or confirming
// does not move the boundary, so a call returned before that action still
// counts.
// `endOf` picks how the call's end is read (default callEndedAt, the
// ledger's own); the model-judged contact check passes the booking lane's
// exact end (call-booking-link-text.js callEndFor).
async function evidenceBoundary(conn, commitment, call, { endOf = callEndedAt } = {}) {
  const ended = endOf(call);
  const renewed = ended ? await obligationRenewedAt(conn, commitment) : null;
  return renewed && renewed.getTime() > ended.getTime() ? renewed : ended;
}

// The promise is moot once the customer it was made to has left: churned
// NOW (the live pipeline stage — churned_at is history a reactivated
// customer can still carry; email-division eligibility reads it the same
// way), after the boundary, the same day included (no window). refreshFulfillment
// writes it as a dismissal, never as a kept promise. A soft delete is NOT
// leaving — a merge soft-deletes the duplicate profile while the caller is
// still a customer on the surviving one.
const CUSTOMER_LEFT = "customer_left";
// The office called the voicemail back and reached a solicitor: the callback
// row the admin "Call back" action wrote (source admin-callback, linked to
// this promise or to its call) settled as spam. The promise is moot, not
// kept — refreshFulfillment writes it as a dismissal, like CUSTOMER_LEFT —
// and it is judged from the evidence boundary like every other proof, so a
// callback staff renewed after the attempt is never dismissed by it. The
// callback processor asks for the refresh the moment the verdict lands
// (closeParentOnCallbackSpam); the watchdog's sweep is the fallback.
const CALLBACK_SPAM = "callback_spam";
// A callback proves a kept promise only once SETTLED and not spam: no pass
// holds its token, and its status is not spam nor one a later pass may still
// turn into spam (processing, and pending, and the retry states
// extraction_failed / no_transcription; a row never processed counts only while
// it has no recording to process). Otherwise a refresh that ran mid-pass would
// record a solicitor call as the office keeping its word, and the spam
// settlement scans open promises only.
const UNSETTLED_CALLBACK_STATUSES = ["spam", "pending", "processing", "extraction_failed", "no_transcription"];
// A PARENT voicemail in one of these is not settled either: a pass in flight
// or a retryable failure (its token cleared, its old markers kept) that a
// retry may yet read as an answered call. Shared by every settlement site.
const RETRYABLE_PARENT_STATUSES = ["pending", "processing", "extraction_failed", "no_transcription"];
// SQL twin over a call_log alias, for the lapse scan (constants inlined: the
// scan's raw query binds by position).
// An extraction_failed row the sweep no longer retries (config/call-extraction-retry:
// attempts at the cap, or older than the window) is SETTLED, not spam: no pass
// will ever say spam about it, so nothing it settled may wait on one.
const exhaustedExtractionSql = (t) => {
  const { CALL_EXTRACTION_MAX_ATTEMPTS, EXTRACTION_RETRY_WINDOW_DAYS } = require("../config/call-extraction-retry");
  // Mirrors pendingCandidatesQuery: an extraction_failed row retries under the
  // attempt cap inside the 7-day creation window; a no_transcription row
  // retries under the cap with no window (adoption resets the count). Past
  // either, no pass revisits the row.
  const atCap = `COALESCE(${t}.extraction_attempts, 0) >= ${Number(CALL_EXTRACTION_MAX_ATTEMPTS)}`;
  return `((${t}.processing_status = 'extraction_failed' AND (${atCap} OR ${t}.created_at < now() - interval '${Number(EXTRACTION_RETRY_WINDOW_DAYS)} days')) OR (${t}.processing_status = 'no_transcription' AND ${atCap}))`;
};
// POSITIVE proof (the office returned the call, a conversation connected):
// a genuinely processed call only. An exhausted failure is never evidence of
// contact: its stale extraction fields say nothing about the last pass.
const settledNonSpamCallbackSql = (t) => `(${t}.processing_token IS NULL AND ((${t}.processing_status IS NULL AND ${t}.recording_sid IS NULL) OR ${t}.processing_status NOT IN (${UNSETTLED_CALLBACK_STATUSES.map((v) => `'${v}'`).join(", ")})))`;
// TERMINAL for a correction: the same, plus an exhausted failure, which no
// pass will revisit, so nothing it settled may wait on one.
const terminalNonSpamCallbackSql = (t) => `(${settledNonSpamCallbackSql(t)} OR ${exhaustedExtractionSql(t)})`;
function settledNonSpamCallback(b) {
  // Never a voice-agent sandbox row (the shared exclusion every call_log reader carries).
  require("./voice-agent/relay-protocol").whereNotSandboxCall(b).whereRaw(settledNonSpamCallbackSql("call_log"));
}
// The PARENT voicemail, settled: ended (a reported duration), no pass holding
// its token, not in a retryable state, and no adopted recording still waiting
// for its pass (status null with a recording_sid). JS and SQL twins; every
// settlement site (processor, promise proof, sweep) reads one of them.
function isSettledParentRow(row) {
  return row?.duration_seconds != null && !row?.processing_token
    && !RETRYABLE_PARENT_STATUSES.includes(row?.processing_status)
    && !(row?.processing_status == null && row?.recording_sid);
}
const settledParentSql = (t) => `(${t}.duration_seconds IS NOT NULL AND ${t}.processing_token IS NULL AND (${t}.processing_status IS NULL OR ${t}.processing_status NOT IN (${RETRYABLE_PARENT_STATUSES.map((v) => `'${v}'`).join(", ")})) AND NOT (${t}.processing_status IS NULL AND ${t}.recording_sid IS NOT NULL))`;
// TERMINAL for a correction: settled, or an exhausted extraction failure (a
// replacement recording's pass that ran out of retries: no pass will revisit
// it, so an obsolete settlement must not wait on one). Never evidence for a
// NEW settlement.
const terminalParentSql = (t) => `(${settledParentSql(t)} OR (${t}.processing_token IS NULL AND ${exhaustedExtractionSql(t)}))`;
// The PARENT no longer supports a callback-spam settlement: re-read as not a
// voicemail (every marker cleared; NULL-safe) and terminal, OR its last pass
// ran out of retries. The second arm matters for an ordinary voicemail whose
// audio was replaced: a Twilio dial stamp (answered_by / call_outcome =
// 'voicemail') survives the replacement and forces the next pass into the
// voicemail lane, so the markers alone never say "obsolete"; an exhausted
// pass on that row does (codex #6271 r47).
const obsoleteParentSql = (t) => `((${t}.call_outcome IS DISTINCT FROM 'voicemail' AND ${t}.answered_by IS DISTINCT FROM 'voicemail' AND ${t}.processing_status IS DISTINCT FROM 'voicemail' AND ${terminalParentSql(t)}) OR (${t}.processing_token IS NULL AND ${exhaustedExtractionSql(t)}))`;
// The write-time fence every callback_spam dismissal carries: the parent must
// still be a settled voicemail IN the conditional UPDATE, read FOR SHARE like
// the callback arm, so an adoption or reprocess that holds the parent row
// makes this write wait and then re-read it (and one that committed since
// callbackReachedSolicitor's read makes it skip). Lock order is the
// processor's (call_log, then call_commitments); the adoption transaction
// touches call_log and triage_items only, so no cycle (codex #6271 r40-r42).
function whereParentStillSettledVoicemail(q, t, parentId) {
  q.whereExists(function parentStillSettledVoicemail() {
    this.select(t.raw("1")).from("call_log as p").where({ "p.id": parentId }).modify((b) => require("./voice-agent/relay-protocol").whereNotSandboxCall(b, "p.source"))
      .whereRaw(settledParentSql("p"))
      .whereRaw("(p.call_outcome = 'voicemail' OR p.answered_by = 'voicemail' OR p.processing_status = 'voicemail')")
      .forShare();
  });
}
async function callbackReachedSolicitor(conn, commitment, { after, phone }) {
  if (!phone || commitment.kind !== "callback" || commitment.party !== "waves") return null;
  // Both link arms imply an index: relatedCommitmentId its own, relatedCallId
  // the admin-callback + spam partial index (20261010270000). The promise's
  // call must be a VOICEMAIL (the processor's and the sweep's eligibility): a
  // spam callback linked to an answered call says nothing about that call's
  // promise.
  const row = await conn("call_log")
    .where("direction", "like", "outbound%")
    .where({ source: "admin-callback", processing_status: "spam" })
    .whereNull("processing_token")
    // Admin provenance (stamped by the call route from the verified session).
    .whereRaw("metadata->>'placed_by_role' = 'admin'")
    .where("created_at", ">", after)
    .whereRaw("(metadata->>'relatedCommitmentId' = ? OR (metadata->>'relatedCommitmentId' IS NULL AND metadata->>'relatedCallId' = ?))", [commitment.id, commitment.call_log_id])
    .whereExists(function parentIsVoicemail() {
      this.select(conn.raw("1")).from("call_log as parent").where({ "parent.id": commitment.call_log_id, "parent.direction": "inbound" })
        .modify((b) => require("./voice-agent/relay-protocol").whereNotSandboxCall(b, "parent.source"))
        .whereRaw("(parent.call_outcome = 'voicemail' OR parent.answered_by = 'voicemail' OR parent.processing_status = 'voicemail')")
        // ...and settled (lockCallbackPair's parent_not_settled): without the
        // duration the boundary reads the call as ended at its start, and a
        // callback placed while the caller was still recording would count.
        .whereRaw(settledParentSql("parent"));
    })
    .modify((b) => phoneWhere(b, "to_phone", phone))
    .orderBy("created_at", "asc")
    // Share-locked: inside the correction's transaction (rejudge) a pass that
    // would claim this callback waits until the re-pointed dismissal commits;
    // on a plain connection the lock ends with the statement.
    .forShare()
    .first("id", "created_at");
  return row ? { kind: CALLBACK_SPAM, record_type: "call_log", record_id: row.id, matched_at: row.created_at, strength: "direct", basis: "callback_reached_solicitor" } : null;
}
// A callback-spam dismissal settles the callback itself, like a staff action
// on its card (callback-cards.actOnCallback): the promise's open reminders
// (the overdue bell, the SLA notice) close with it, done by `callback:spam`,
// a closer no Reopen undoes; a person's earlier read and done stand. A later
// correction reopens the promise, and the watchdog's next sweep re-arms it.
async function closeCallbackReminders(conn, commitmentId) {
  const notifications = require("./notification-service")._private;
  const now = new Date();
  const id = String(commitmentId);
  // Two shapes name a promise: the overdue bell's metadata.commitment_id and
  // the promise-chaser alert's metadata.payload.commitmentId (notification-triggers).
  const closed = await conn("notifications").where({ recipient_type: "admin" })
    .whereRaw("(metadata->>'commitment_id' = ? OR metadata->'payload'->>'commitmentId' = ?)", [id, id])
    .modify((q) => notifications.openToCloser(q, "callback:spam"))
    .update(notifications.doneColumns({ by: "callback:spam", resolution: "Callback reached a solicitor; the voicemail was spam", at: now, keepExisting: true, conn }));
  // The rolling missed-follow-up list (followup-sla-watcher) names its
  // members in metadata.missed_commitment_ids and its text lists them. A
  // list naming this promise closes here, marked emptied with the members
  // that remain recorded: the watcher's next tick posts an accurate list
  // of those (its text is composed from rows this file does not load), as
  // it does for a list whose every promise was followed up.
  const { ROLLING_KEY } = require("./followup-sla-watcher");
  const rolling = await conn("notifications").where({ recipient_type: "admin" }).whereNull("done_at")
    .whereRaw("metadata->>'dedupeKey' LIKE ?", [`${ROLLING_KEY}:%`])
    // jsonb_exists, not the ? operator: knex reads ? as a binding.
    .whereRaw("jsonb_exists(metadata->'missed_commitment_ids', ?)", [id])
    .forUpdate().select("id", "metadata");
  for (const row of rolling) {
    const meta = typeof row.metadata === "string" ? JSON.parse(row.metadata) : (row.metadata || {});
    const rest = (meta.missed_commitment_ids || []).map(String).filter((v) => v !== id);
    await conn("notifications").where({ id: row.id }).update({
      ...notifications.doneColumns({ by: "callback:spam", resolution: rest.length ? "A listed promise was settled; the list is posted again on the next sweep" : "Every listed promise was followed up or settled", at: now, keepExisting: true, conn }),
      metadata: JSON.stringify({ ...meta, missed_commitment_ids: rest, emptied: true, dedupeVersion: "emptied" }),
    });
  }
  return closed;
}
// The rows a callback's spam verdict dismissed: the same scope the dismissal
// could reach (refreshableVerdictSql lets this evidence close a callback card
// staff confirmed or edited, so the correction reaches those too); a card
// staff dismissed themselves stands.
function callbackSpamDismissalsQ(conn, callLogId, callbackCallId) {
  return conn("call_commitments")
    .where({ call_log_id: callLogId, party: "waves", kind: "callback", status: "dismissed" })
    .where((q) => q.whereNull("human_state").orWhereIn("human_state", ["confirmed", "edited"]))
    .whereRaw("fulfillment->>'kind' = ? AND fulfillment->>'record_id' = ?", [CALLBACK_SPAM, String(callbackCallId)]);
}
// The correction: that callback reprocessed into anything but spam, and no
// other spam callback stands. The dismissal it produced is owed again.
// An automatic reopen is a durable event (audit_log callback_spam_reopen):
// the promise-chaser bell versions its dedupe key on the count of them, so
// the obligation owed again can ring again. It is NOT a renewal boundary
// (obligationRenewedAt reads callback_edit / callback_reopen only): the
// corrected callback itself, placed before this reopen, may still keep it.
const CALLBACK_SPAM_REOPEN_ACTION = "callback_spam_reopen";
async function noteCallbackSpamReopen(conn, commitmentId, fromCallbackCallId) {
  await conn("audit_log").insert({ actor_type: "system", action: CALLBACK_SPAM_REOPEN_ACTION, resource_type: "call_commitment", resource_id: commitmentId,
    metadata: JSON.stringify({ from_callback_call_id: fromCallbackCallId || null, reopened_at: new Date().toISOString() }) });
}
async function callbackSpamReopenCount(conn, commitmentId) {
  const row = await conn("audit_log").where({ resource_type: "call_commitment", resource_id: commitmentId, action: CALLBACK_SPAM_REOPEN_ACTION }).count({ n: "*" }).first();
  return Number(row?.n) || 0;
}
// The promise-chaser dedupe key's version segment for those reopens: empty
// (the key every existing row already carries) until the first one.
async function callbackSpamReopenKeySuffix(conn, commitmentId) {
  const n = await callbackSpamReopenCount(conn, commitmentId);
  return n ? `:r${n}` : "";
}
// Inside the correction's transaction: each row read FOR UPDATE and written
// only as read (status, human state, evidence, version), so a staff edit of
// the dismissed promise that landed first stands.
async function reopenCallbackSpamDismissals(conn, callLogId, callbackCallId) {
  const rows = await callbackSpamDismissalsQ(conn, callLogId, callbackCallId).forUpdate().select("id", "human_state", "updated_at");
  let reopened = 0;
  for (const row of rows) {
    const n = await callbackSpamDismissalsQ(conn, callLogId, callbackCallId).where({ id: row.id })
      .whereRaw("human_state IS NOT DISTINCT FROM ?", [row.human_state ?? null])
      .whereRaw("date_trunc('milliseconds', updated_at) = ?", [row.updated_at])
      .update({ status: "open", fulfillment: null, fulfilled_at: null, updated_at: new Date() });
    if (n) await noteCallbackSpamReopen(conn, row.id, callbackCallId);
    reopened += n;
  }
  return reopened;
}
// The correction while OTHER spam callbacks may still stand: each dismissal
// the corrected callback produced is judged again with the FULL proof
// predicate (callbackReachedSolicitor, from the promise's own evidence
// boundary: the call's end, or the staff reopen / edit that renewed it, and
// the proof's linkage rule, so a sibling promise's callback proves nothing).
// A standing proof keeps the promise dismissed on that callback's evidence,
// so correcting that one later reopens it; none, and the promise is owed
// again. The corrected callback no longer reads spam, so it never proves.
// Runs inside the correction's transaction: each row is read FOR UPDATE and
// written only while it still is the dismissal that was read (status, human
// state and evidence re-asserted), so a staff action on the ledger that
// landed first (a fulfil, a dismissal, an edit, a reopen) stands.
async function rejudgeCallbackSpamDismissals(conn, callLogId, fromCallbackCallId) {
  const rows = await callbackSpamDismissalsQ(conn, callLogId, fromCallbackCallId).forUpdate().select("*");
  if (!rows.length) return { repointed: 0, reopened: 0 };
  const call = await conn("call_log").where({ id: callLogId }).first("id", "customer_id", "from_phone", "to_phone", "direction", "created_at", "bridged_at", "duration_seconds");
  let repointed = 0;
  let reopened = 0;
  for (const commitment of rows) {
    const after = await evidenceBoundary(conn, commitment, call);
    const proof = after ? await callbackReachedSolicitor(conn, commitment, { after, phone: contactPhoneOf(call), correction: true }) : null;
    const target = callbackSpamDismissalsQ(conn, callLogId, fromCallbackCallId).where({ id: commitment.id, human_state: commitment.human_state })
      .whereRaw("date_trunc('milliseconds', updated_at) = ?", [commitment.updated_at]);
    if (proof) {
      repointed += await target.update({ fulfillment: JSON.stringify(storedProof(proof, call.customer_id)), updated_at: new Date() });
    } else {
      const n = await target.update({ status: "open", fulfillment: null, fulfilled_at: null, updated_at: new Date() });
      if (n) await noteCallbackSpamReopen(conn, commitment.id, fromCallbackCallId);
      reopened += n;
    }
  }
  return { repointed, reopened };
}
// Money, a complaint and our equipment are still owed to a customer who left (owner 2026-12-28), so the leaving
// proves nothing about a promise that names one: it stays open for a person. Words are read here only to KEEP a promise.
const OWED_AFTER_LEAVING_RE = /\b(?:refund\w*|reimburs\w*|credit\w*|money back|over(?:paid|pay\w*|charg\w*)|deposit\w*|invoice\w*|bill(?:s|ed|ing)?|charge[ds]?|payments?|receipts?|complain\w*|damage\w*)\b|\b(?:pick\w*[ -]?(?:\w+ ){0,3}up|pickup|retriev\w*|collect\w*|remov\w*)\b.{0,40}\b(?:stations?|traps?|equipment|devices?)\b|\b(?:stations?|traps?|equipment|devices?)\b.{0,40}\b(?:pick\w* up|pickup|retriev\w*|collect\w*|remov\w*)/i;
async function customerLeftProof(conn, commitment, call) {
  if (OWED_AFTER_LEAVING_RE.test(String(commitment.description || ""))) return null;
  const after = await evidenceBoundary(conn, commitment, call);
  if (!call?.customer_id || !after) return null;
  const customer = await conn("customers").where({ id: call.customer_id })
    .first("id", "pipeline_stage", "pipeline_stage_changed_at", conn.raw("to_char(churned_at, 'YYYY-MM-DD') as churned_at"));
  const leftAt = customer?.pipeline_stage === "churned" ? require("./customer-stages").churnedAfter(customer, after) : null;
  if (!leftAt) return null;
  return { kind: CUSTOMER_LEFT, record_type: "customer", record_id: customer.id, matched_at: leftAt, strength: "association", basis: "customer_left_after_promise" };
}

// ── Per-kind fulfillment resolvers ─────────────────────────────────────────
// resolveFulfillment builds one context per promise and hands it to the
// resolver for its kind (RESOLVERS). Each answers a proof — { kind,
// record_type, record_id, matched_at, strength, basis } — or null: direct
// proof first, then associationProof over the lookups it has always made.

// send_estimate's reused-lead lookup: an estimate on a lead this call did not
// mint (a hint: never direct, and never closes either — the lead's estimate
// is not necessarily this customer's), handed off once associations count,
// within the association window for a promise the portal can close.
async function reusedLeadEstimate({ conn, call, commitment, leadIds, associated }, probe, accept = null) {
  const { after } = associated;
  const until = associationCloses(commitment) ? associated.until : null;
  // A REUSED earlier call's lead — reached through the lead_id /
  // relay_lead_id stamp, or carrying this call's SID only because
  // attribution re-stamped a lead older than the call — is a hint,
  // never direct proof (Codex #3738 r13 P1): an estimate later sent on
  // it is not necessarily this call's. Same guard as buildCallOutcomes:
  // no lead key, no lead lookup. No local catch: a failed lead lookup
  // reaches refreshFulfillment's failed accounting (r13 P2) instead of
  // reading as "no leads".
  const stampedLeads = (leadIds.length || call.twilio_call_sid) ? await conn("leads")
    .where(function scope() {
      if (leadIds.length) this.orWhereIn("id", leadIds);
      if (call.twilio_call_sid) this.orWhere("twilio_call_sid", call.twilio_call_sid);
    })
    .select("id", "estimate_id", "twilio_call_sid", "created_at") : [];
  const mintedHere = (lead) => Boolean(lead.twilio_call_sid) && lead.twilio_call_sid === call.twilio_call_sid && mintedByCall(lead, probe);
  const mintedIds = new Set(stampedLeads.filter(mintedHere).map((l) => String(l.id)));
  const reused = stampedLeads.filter((l) => !mintedHere(l));
  const reusedLeadIds = [...new Set([...leadIds.filter((id) => !mintedIds.has(id)), ...reused.map((l) => String(l.id))])];
  const reusedEstimateIds = reused.map((l) => l.estimate_id).filter(Boolean);
  if (reusedEstimateIds.length || reusedLeadIds.length) {
    const reusedQ = handedOffWithin(conn("estimates")
      .where(function linkedToLeads() {
        if (reusedEstimateIds.length) this.orWhereIn("id", reusedEstimateIds);
        if (reusedLeadIds.length) this.orWhereRaw(`estimate_data ->> 'lead_id' IN (${reusedLeadIds.map(() => "?").join(", ")})`, reusedLeadIds);
      }), after, until)
      .orderByRaw(handoffOrder(conn, after, until));
    // Same service-line vetting as estimateSentTo (audit 2026-10-19).
    const onReused = accept
      ? (() => {
        const rows = reusedQ.limit(ASSOCIATION_CANDIDATE_LIMIT).select(...HANDOFF_COLS(conn), "service_interest", "estimate_data");
        return rows.then((list) => (typeof accept === "function" ? list.find(accept) : accept.selectCovering(list)));
      })()
      : reusedQ.first(...HANDOFF_COLS(conn));
    const resolvedReused = await onReused;
    if (resolvedReused) return { kind: "estimate_sent", record_type: "estimate", record_id: resolvedReused.id, matched_at: witnessAt(resolvedReused, after), strength: "association", basis: "estimate_sent_on_a_lead_reused_from_an_earlier_call", hint_only: true };
  }
  return null;
}

const FREE_EMAIL_DOMAINS = new Set([
  'gmail.com', 'googlemail.com', 'yahoo.com', 'ymail.com', 'outlook.com', 'hotmail.com',
  'live.com', 'msn.com', 'icloud.com', 'me.com', 'mac.com', 'aol.com', 'comcast.net',
  'verizon.net', 'att.net', 'sbcglobal.net', 'bellsouth.net', 'cox.net', 'charter.net',
  'proton.me', 'protonmail.com',
]);

// Parse JSON arrays (e.g. email_messages.cc_email_snapshot), JS arrays, or RFC 5322 strings
// into normalized lowercase mailbox addresses.
function parseEmailSnapshotAddresses(value) {
  if (value == null) return [];
  if (Array.isArray(value)) return [...new Set(value.flatMap(extractEmailAddresses))];
  const raw = String(value).trim();
  if (!raw) return [];
  if (raw.startsWith('[')) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return [...new Set(parsed.flatMap(extractEmailAddresses))];
    } catch { /* fall through to RFC 5322 parser */ }
  }
  return extractEmailAddresses(raw);
}

// True when two email addresses match exactly, OR share a non-freemail domain with
// local parts >= 5 chars at Levenshtein distance <= 1 (1-letter transcription typo on a
// corporate domain, never across free webmail domains).
function matchesEmailAddressForQuote(callerEmail, targetEmail) {
  const a = String(callerEmail || '').trim().toLowerCase();
  const b = String(targetEmail || '').trim().toLowerCase();
  if (!a || !b) return false;
  if (a === b) return true;
  const aAt = a.lastIndexOf('@');
  const bAt = b.lastIndexOf('@');
  if (aAt <= 0 || bAt <= 0) return false;
  const aLocal = a.slice(0, aAt);
  const bLocal = b.slice(0, bAt);
  const aDomain = a.slice(aAt + 1);
  const bDomain = b.slice(bAt + 1);
  if (!aDomain || aDomain !== bDomain || FREE_EMAIL_DOMAINS.has(aDomain)) return false;
  if (aLocal.length < 5 || bLocal.length < 5) return false;
  return levenshtein(aLocal, bLocal) <= 1;
}

function sanitizeLookupError(label, err) {
  const safe = new Error(`${label} (${err?.code || err?.name || 'error'})`);
  if (err?.code) safe.code = err.code;
  return safe;
}

function pushCallerEmails(confirmedByEmail, raw, confirmed) {
  for (const email of extractEmailAddresses(raw)) {
    if (confirmed || !confirmedByEmail.has(email)) confirmedByEmail.set(email, confirmed);
  }
}

async function collectCallerEmails(conn, { customerId, call, leadIds = [] }) {
  try {
    const confirmedByEmail = new Map();
    if (customerId) {
      const cust = await conn("customers").where({ id: customerId }).whereNull("deleted_at").first("email");
      if (cust?.email) pushCallerEmails(confirmedByEmail, cust.email, true);
    }
    const sid = call?.twilio_call_sid || null;
    if (sid || leadIds.length) {
      const leads = await conn("leads")
        .whereNull("deleted_at")
        .whereNotNull("email")
        .where(function scope() {
          if (sid) this.orWhere("twilio_call_sid", sid);
          if (leadIds.length) this.orWhereIn("id", leadIds);
        })
        .select("email", "twilio_call_sid", "created_at");
      const callStartedAt = call?.created_at || null;
      for (const l of leads) {
        if (!l?.email) continue;
        const confirmed = Boolean(sid && l.twilio_call_sid === sid && mintedByCall(l, { callStartedAt }));
        pushCallerEmails(confirmedByEmail, l.email, confirmed);
      }
    }
    return [...confirmedByEmail.entries()].map(([email, confirmed]) => ({ email, confirmed }));
  } catch (err) {
    throw sanitizeLookupError('caller email lookup failed', err);
  }
}

function matchMessageRecipients(callerEntries, msg) {
  const channels = [
    ['to', parseEmailSnapshotAddresses(msg.recipient_email_snapshot)],
    ['cc', parseEmailSnapshotAddresses(msg.cc_email_snapshot)],
  ];
  const matches = [];
  for (const [channel, addrs] of channels) {
    for (const target of addrs) {
      for (const entry of callerEntries) {
        if (matchesEmailAddressForQuote(entry.email, target)) {
          matches.push({ channel, addr: target, fuzzy: entry.email !== target, confirmed: entry.confirmed });
        }
      }
    }
  }
  return matches;
}

const WEBHOOK_DELIVERED_EVENTS = new Set(['delivered', 'open', 'click']);
const WEBHOOK_BOUNCED_EVENTS = new Set(['bounce', 'blocked', 'dropped', 'spamreport']);
const EMAIL_DELIVERED_STATUSES = new Set(['delivered', 'opened', 'clicked']);
const EMAIL_BOUNCED_STATUSES = new Set(['bounced', 'bounce', 'dropped', 'blocked']);
const EMAIL_PRE_SEND_STATUSES = new Set(['draft', 'queued', 'cancelled', 'suppressed']);

function isVerifiedRecipientDelivery(msg, m, eventsByMsgEmail) {
  const pid = msg.provider_message_id;
  const ev = pid ? eventsByMsgEmail.get(`${pid}|${m.addr}`) : null;
  if (ev?.bounced) return false;
  if (m.channel === 'cc') return Boolean(pid && ev?.delivered);
  const msgStatus = String(msg.status || '').toLowerCase();
  if (EMAIL_BOUNCED_STATUSES.has(msgStatus)) return false;
  return Boolean((pid && ev?.delivered) || EMAIL_DELIVERED_STATUSES.has(msgStatus));
}

function pickBestVerifiedMatch(msg, matches, eventsByMsgEmail) {
  let best = null;
  for (const m of matches) {
    if (!isVerifiedRecipientDelivery(msg, m, eventsByMsgEmail)) continue;
    const hintOnly = Boolean(m.fuzzy || !m.confirmed);
    if (!best || (best.hintOnly && !hintOnly) || (best.hintOnly === hintOnly && best.match.channel === 'cc' && m.channel === 'to')) {
      best = { msg, match: m, hintOnly };
    }
  }
  return best;
}

async function filterVerifiedEmailMatches(conn, candidates) {
  const providerIds = [...new Set(candidates.map((c) => c.msg.provider_message_id).filter(Boolean))];
  const eventsByMsgEmail = new Map();
  if (providerIds.length) {
    let evRows;
    try {
      evRows = await conn("sendgrid_webhook_events")
        .whereIn("message_id", providerIds)
        .whereIn("event_type", [...WEBHOOK_DELIVERED_EVENTS, ...WEBHOOK_BOUNCED_EVENTS])
        .select("message_id", "email", "event_type");
    } catch (err) {
      throw sanitizeLookupError('sendgrid webhook lookup failed', err);
    }
    for (const ev of evRows || []) {
      const k = `${ev.message_id}|${String(ev.email || '').trim().toLowerCase()}`;
      const cur = eventsByMsgEmail.get(k) || { delivered: false, bounced: false };
      if (WEBHOOK_DELIVERED_EVENTS.has(ev.event_type)) cur.delivered = true;
      if (WEBHOOK_BOUNCED_EVENTS.has(ev.event_type)) cur.bounced = true;
      eventsByMsgEmail.set(k, cur);
    }
  }
  return candidates.map(({ msg, matches }) => pickBestVerifiedMatch(msg, matches, eventsByMsgEmail)).filter(Boolean);
}

const EMAIL_CANDIDATE_PAGE = 200;
const MAX_EMAIL_CANDIDATE_PAGES = 25;

async function fetchQuoteEmailPage(conn, templateKeys, prefilterTokens, { after, until, cursor }) {
  try {
    return await conn("email_messages")
      .whereIn("template_key", templateKeys)
      .whereNotNull("status")
      .whereNotIn("status", [...EMAIL_PRE_SEND_STATUSES])
      .whereNotNull("estimate_id")
      .where("sent_at", ">", after)
      .modify((b) => { if (until) b.where("sent_at", "<=", until); })
      .where(function recipientFilter() {
        for (const token of prefilterTokens) {
          this.orWhereRaw("strpos(LOWER(COALESCE(recipient_email_snapshot, '') || ' ' || COALESCE(cc_email_snapshot::text, '')), ?) > 0", [token]);
        }
      })
      .modify((b) => {
        if (cursor) b.whereRaw("(sent_at, id) > (?::timestamptz, ?::uuid)", [cursor.at, cursor.id]);
      })
      .orderBy([{ column: "sent_at", order: "asc" }, { column: "id", order: "asc" }])
      .limit(EMAIL_CANDIDATE_PAGE)
      .select("id", "estimate_id", "sent_at", "status", "provider_message_id", "recipient_email_snapshot", "cc_email_snapshot", "payload_snapshot", "text_snapshot");
  } catch (err) {
    throw sanitizeLookupError('quote email lookup failed', err);
  }
}

async function loadMatchedQuoteEmails(conn, callerEntries, { after, until }) {
  const prefilterTokens = [...new Set(callerEntries.map(({ email: e }) => {
    const domain = e.slice(e.lastIndexOf('@') + 1);
    return FREE_EMAIL_DOMAINS.has(domain) ? e : `@${domain}`;
  }).filter(Boolean))];
  if (!prefilterTokens.length) return [];
  const templateKeys = require('./estimate-emailed-service-name').DELIVERY_TEMPLATE_KEYS();
  const verified = [];
  let cursor = null;
  for (let p = 0; p < MAX_EMAIL_CANDIDATE_PAGES; p += 1) {
    const page = await fetchQuoteEmailPage(conn, templateKeys, prefilterTokens, { after, until, cursor });
    const pageCandidates = [];
    for (const msg of page) {
      const matches = matchMessageRecipients(callerEntries, msg);
      if (matches.length) pageCandidates.push({ msg, matches });
    }
    if (pageCandidates.length) {
      verified.push(...(await filterVerifiedEmailMatches(conn, pageCandidates)));
    }
    if (page.length < EMAIL_CANDIDATE_PAGE) break;
    const last = page[page.length - 1];
    cursor = { at: new Date(last.sent_at).toISOString(), id: last.id };
  }
  return verified;
}

function emailedServiceSummary(msg) {
  let payload = msg?.payload_snapshot;
  if (typeof payload === 'string') {
    try { payload = JSON.parse(payload); } catch { payload = null; }
  }
  const stored = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload.service_summary : null;
  if (typeof stored === 'string' && stored.trim()) return stored.trim();
  if (typeof msg?.text_snapshot === 'string') {
    for (const line of msg.text_snapshot.split('\n')) {
      const m = /^\s*Service:\s*(.+)$/i.exec(line);
      if (m && m[1].trim()) return m[1].trim();
    }
  }
  return null;
}

function vetRowForEmailHit(v, est, requireSendTimeService, { keepEstimateData = false } = {}) {
  if (keepEstimateData) return { ...est, _hit: v, _uncertainService: false };
  const summary = emailedServiceSummary(v.msg);
  const hasSendTimeService = Boolean(summary && linesOfServiceName(summary).length > 0);
  if (hasSendTimeService) {
    return { ...est, _hit: v, _uncertainService: false, service_interest: summary, estimate_data: null };
  }
  return { ...est, _hit: v, _uncertainService: Boolean(requireSendTimeService) };
}

function selectCoveringEmailHit(items, estById, accept, requireSendTimeService = false, opts = {}) {
  const orderedRows = [];
  for (const v of items) {
    const est = estById.get(String(v.msg.estimate_id));
    if (est) orderedRows.push(vetRowForEmailHit(v, est, requireSendTimeService, opts));
  }
  if (!orderedRows.length) return null;
  const siblingsByGroup = opts.siblingsByGroup || null;
  const siblingsFor = (row) => (siblingsByGroup && row.estimate_group_id
    ? (siblingsByGroup.get(String(row.estimate_group_id)) || []).filter((s) => String(s.id) !== String(row.id))
    : []);
  const chosen = accept
    ? (typeof accept === "function" ? orderedRows.find((r) => accept(r, siblingsFor(r))) : accept.selectCovering(orderedRows))
    : orderedRows[0];
  return chosen ? { id: chosen.id, at: chosen._hit.msg.sent_at } : null;
}

async function loadEstimateGroupSiblings(conn, estRows, after) {
  const groupIds = [...new Set(estRows.map((r) => r.estimate_group_id).filter(Boolean))];
  if (!groupIds.length) return null;
  const siblingRows = await conn("estimates")
    .whereIn("estimate_group_id", groupIds)
    .whereNull("archived_at")
    .select(...HANDOFF_COLS(conn), "estimate_group_id", "estimate_data", "created_at");
  const byGroup = new Map();
  for (const s of siblingRows) {
    const w = witnessAt(s, after);
    if (!w || !s.created_at || new Date(s.created_at) > w) continue;
    const key = String(s.estimate_group_id);
    byGroup.set(key, [...(byGroup.get(key) || []), s]);
  }
  return byGroup;
}

async function loadSharedCustomerMailboxes(conn, emails) {
  const unique = new Set((emails || []).filter(Boolean));
  if (!unique.size) return new Set();
  const haystackSql = `LOWER(CONCAT_WS(' ', ${CUSTOMER_EMAIL_COLS.join(', ')}, COALESCE(irrigation_email_contacts::text, '')))`;
  try {
    const rows = await conn("customers")
      .whereNull("deleted_at")
      .where(function matchEmails() {
        for (const e of unique) this.orWhereRaw(`strpos(${haystackSql}, ?) > 0`, [e]);
      })
      .select("id", ...CUSTOMER_EMAIL_COLS, "irrigation_email_contacts");
    const byEmail = new Map();
    const recordOwner = (addr, id) => {
      if (!unique.has(addr) || id == null) return;
      const ids = byEmail.get(addr) || new Set();
      ids.add(String(id));
      byEmail.set(addr, ids);
    };
    for (const r of rows || []) {
      for (const addr of customerContactEmails(r)) recordOwner(addr, r.id);
    }
    return new Set([...byEmail.entries()].filter(([, ids]) => ids.size > 1).map(([addr]) => addr));
  } catch (err) {
    throw sanitizeLookupError('shared mailbox lookup failed', err);
  }
}

function isVerifiedExactEmailHit(v, est, { customerId, sharedMailboxes, requireSendTimeService }) {
  if (!est || v.hintOnly) return false;
  if (est.customer_id && (!customerId || String(est.customer_id) !== String(customerId))) return false;
  if (!est.customer_id && sharedMailboxes.has(v.match.addr)) return false;
  if (requireSendTimeService) {
    const summary = emailedServiceSummary(v.msg);
    if (!summary || linesOfServiceName(summary).length === 0) return false;
  }
  return true;
}

// Delivered estimate email (To or CC) matching the caller's email on file (including
// a 1-char local-part typo on a corporate domain, returned as hint_only), vetted against
// the promise's asked service lines at send time.
async function estimateEmailDeliveredTo(conn, { call, customerId, leadIds, associated }, accept = null, { keepEstimateData = false } = {}) {
  const { after, until } = associated;
  const callerEntries = await collectCallerEmails(conn, { customerId, call, leadIds });
  if (!callerEntries.length) return null;
  const verified = await loadMatchedQuoteEmails(conn, callerEntries, { after, until });
  if (!verified.length) return null;
  const estIds = [...new Set(verified.map((v) => String(v.msg.estimate_id)))];
  const estRows = await conn("estimates")
    .whereIn("id", estIds)
    .select(...HANDOFF_COLS(conn), "customer_id", "service_interest", "estimate_data", ...(keepEstimateData ? ["estimate_group_id"] : []));
  const estById = new Map(estRows.map((r) => [String(r.id), r]));
  const siblingsByGroup = keepEstimateData ? await loadEstimateGroupSiblings(conn, estRows, new Date(after)) : null;
  const unownedExactEmails = verified
    .filter((v) => !v.hintOnly && estById.get(String(v.msg.estimate_id))?.customer_id == null)
    .map((v) => v.match.addr);
  const sharedMailboxes = await loadSharedCustomerMailboxes(conn, unownedExactEmails);
  const requireSendTimeService = Boolean(accept) && !keepEstimateData;
  const exactItems = verified.filter((v) => isVerifiedExactEmailHit(v, estById.get(String(v.msg.estimate_id)), { customerId, sharedMailboxes, requireSendTimeService }));
  const exact = selectCoveringEmailHit(exactItems, estById, accept, requireSendTimeService, { keepEstimateData, siblingsByGroup });
  if (exact) return { ...exact, hintOnly: false };
  const hinted = selectCoveringEmailHit(verified, estById, accept, requireSendTimeService, { keepEstimateData, siblingsByGroup });
  return hinted ? { ...hinted, hintOnly: true } : null;
}

async function resolveSendEstimate(ctx) {
  const { conn, call, commitment, after, phone, customerId, associated } = ctx;
  let asked;
  const loadAsked = async () => {
    if (asked === undefined) {
      const row = await conn("call_log").where({ id: call.id }).modify((b) => require("./voice-agent/relay-protocol").whereNotSandboxCall(b)).first(...ASK_CALL_COLUMNS);
      asked = askedRequiredLinesForPromise(commitment, row);
    }
    return asked;
  };
  const requiredLines = await loadAsked();
  // Direct: the shared primitive above (estimator stamp; lead FK or
  // public-quote mirror on a lead this call minted). When the caller asked for
  // multiple service lines (e.g. pest + lawn), direct proof still checks that
  // the delivered estimate (plus delivered group siblings) covers all asked lines.
  const probe = {
    key: "call", callId: call.id, twilioCallSid: call.twilio_call_sid, callStartedAt: call.created_at, customerId, phone, after,
    ...(requiredLines.length > 1 ? { covers: (row, siblings) => estimatesCoverAskedLines(requiredLines, [row, ...siblings]) } : {}),
  };
  const direct = (await directEstimatesSentAfter(conn, [probe])).get("call");
  if (direct) return direct;
  // Association is "some estimate reached this customer", so it must be for the
  // service line the caller asked about (audit 2026-10-19, calls 5f7d3fc9 +
  // 8d1e8e2c: a LAWN quote asked, a Pest Control estimate sent 4 days later
  // closed the promise and no follow-up alert fired). Fail-safe: only a clear
  // conflict rejects an estimate, so an unknown line on either side keeps
  // today's behavior. A rejected estimate is skipped, not fatal: a later one
  // that matches still closes the promise.
  const vet = async () => {
    const lines = await loadAsked();
    return lines.length ? { selectCovering: (rows) => findCoveringEstimate(lines, rows) } : null;
  };
  return associationProof(ctx, [
    async () => reusedLeadEstimate(ctx, probe, await vet()),
    // An estimate linked only through estimates.customer_phone still keeps
    // the promise (commercial proposals store the phone with a NULL
    // customer_id, so a same-customer lookup misses them). Mirror the
    // promised-estimate-watcher phone predicate (Codex #3738 P1): a LINKED
    // call is cleared by its own customer's estimate; an UNLINKED call only
    // by an UNLINKED estimate whose phone matches the caller — a shared
    // household number never lets one customer's estimate clear another's
    // promise. A visit booked or done is NOT proof of an estimate sent
    // (owner audit 2026-10-05): the estimate itself is the only witness.
    async () => {
      // No window's end: the promise stays open until the quote is sent, so one sent late still keeps it (owner 2026-12-30).
      const est = await estimateSentTo(conn, { ...associated, until: null }, await vet());
      const when = associated.until && est?.at > associated.until ? "after" : "within";
      return est ? { kind: "estimate_sent", record_type: "estimate", record_id: est.id, matched_at: est.at, strength: "association", basis: `estimate_sent_to_${customerId ? "same_customer" : "caller_phone"}_${when}_${ASSOCIATION_WINDOW_DAYS}_days` } : null;
    },
    async () => {
      const est = await estimateEmailDeliveredTo(conn, ctx, await vet());
      return est ? { kind: "estimate_sent", record_type: "estimate", record_id: est.id, matched_at: est.at, strength: "association", basis: `estimate_email_or_cc_delivered_within_${ASSOCIATION_WINDOW_DAYS}_days`, ...(est.hintOnly ? { hint_only: true } : {}) } : null;
    },
  ]);
}

async function confirmationEmailTo(conn, { after, until, customerId }) {
  if (!customerId) return null;
  const row = await conn("email_messages")
    .where({ recipient_type: "customer", recipient_id: String(customerId) })
    .where("template_key", "like", "appointment.confirmation%")
    .whereIn("status", PROVIDER_ACCEPTED)
    .where("sent_at", ">", after)
    .where("sent_at", "<=", until)
    .orderBy("sent_at", "asc")
    .first("id", "sent_at");
  return row ? { id: row.id, at: row.sent_at } : null;
}

async function resolveAppointmentConfirmation({ conn, commitment, phone, customerId, associated: { after, until } }) {
  // A confirmation that failed or was never delivered is not a kept
  // promise; the earliest surviving row is the hint so a later delivery
  // is not hidden behind an earlier failure (Codex r16 P2). Once the proof
  // CLOSES the promise (PROMISE_EVIDENCE_CLOSE), it must also have reached
  // the provider — a quiet-hours row is still `scheduled` — and, for a linked
  // call, belong to the same customer (shared household numbers). Both SMS
  // confirmations and provider-accepted appointment.confirmation% emails count,
  // unless the promised channel explicitly requires non-email (e.g. 'sms').
  const closing = associationCloses(commitment);
  const promisedChannel = String(commitment?.channel || '').trim().toLowerCase();
  const emailPermitted = !promisedChannel || promisedChannel === 'email' || promisedChannel === 'unknown';
  const [sms, email] = await Promise.all([
    phone ? conn("sms_log")
      .where({ direction: "outbound", message_type: "confirmation" })
      .modify((b) => {
        if (!closing) return b.whereNotIn("status", ["failed", "undelivered", "canceled", "error"]);
        return b.whereIn("status", PROVIDER_ACCEPTED).modify((q) => sameCustomerWhere(q, "customer_id", customerId));
      })
      .where("created_at", ">", after)
      .where("created_at", "<=", until)
      .modify((b) => phoneWhere(b, "to_phone", phone))
      .orderBy("created_at", "asc")
      .first("id", "created_at", "status") : null,
    emailPermitted ? confirmationEmailTo(conn, { after, until, customerId }) : null,
  ]);
  const smsProof = sms ? { kind: "sms_sent", record_type: "sms_log", record_id: sms.id, matched_at: sms.created_at, strength: "association", basis: `confirmation_text_to_caller_within_${ASSOCIATION_WINDOW_DAYS}_days` } : null;
  const emailProof = email ? { kind: "email_sent", record_type: "email_message", record_id: email.id, matched_at: email.at, strength: "association", basis: `confirmation_email_to_customer_within_${ASSOCIATION_WINDOW_DAYS}_days` } : null;
  if (smsProof && emailProof) {
    return new Date(smsProof.matched_at).getTime() <= new Date(emailProof.matched_at).getTime() ? smsProof : emailProof;
  }
  return smsProof || emailProof;
}

// A card-policy attempt (the callback card, or the Call Log action's
// source-call link) whose CUSTOMER leg completed >= 60 s with a reviewed
// extraction of a real conversation: the stricter bar a card call needs (the
// stored parent-leg duration and status are the staff leg's). Shared by the
// callback proof (no `until`: a callback returned late was still returned) and
// by an "other" call promise, which the same Call Log action can return and
// which, as an association proof, stays inside the 14-day window (`until`).
// Answers the call row, or null.
async function cardConnectedCall(conn, commitment, { after, until = null, phone, customerId }, { siblings = false } = {}) {
  if (!phone) return null;
  const policyLink = "(metadata->>'relatedCommitmentId' = ? OR (metadata->>'relatedCommitmentId' IS NULL AND metadata->>'relatedCallId' = ? AND metadata->>'callback_policy' = 'card'))";
  return conn('call_log').where('direction', 'outbound')
    .modify((b) => require('./voice-agent/relay-protocol').whereNotSandboxCall(b))
    .where('created_at', '>', after).where('v2_extraction_status', 'valid')
    .modify((b) => { if (until) b.where('created_at', '<=', until); })
    .where(function linkedToThisPromise() {
      this.whereRaw(policyLink, [commitment.id, commitment.call_log_id]);
      // An "other" call promise is also kept by a card call placed for a SIBLING
      // promise on the same source call (the callback card's own call): the
      // customer was reached either way. The callback proof never takes it.
      if (siblings) this.orWhereRaw("metadata->>'relatedCommitmentId' IN (SELECT id::text FROM call_commitments WHERE call_log_id = ? AND id <> ?)", [commitment.call_log_id, commitment.id]);
    })
    .whereRaw("metadata->'customer_leg'->>'status' = 'completed'")
    .whereRaw("CASE WHEN metadata->'customer_leg'->>'duration_seconds' ~ '^[0-9]+$' THEN (metadata->'customer_leg'->>'duration_seconds')::numeric >= 60 ELSE FALSE END")
    .whereRaw("ai_extraction_enriched->'meta'->>'is_voicemail' = 'false'")
    // A callback proves a kept promise only once SETTLED and not spam: a pass
    // still holding the row's token may yet write the spam verdict, and a
    // refresh that ran meanwhile would have recorded a solicitor call as the
    // office keeping its word.
    .modify(settledNonSpamCallback)
    .modify((b) => { phoneWhere(b, 'to_phone', phone); if (customerId) b.where('customer_id', customerId); })
    .orderBy('created_at', 'asc').first('id', 'created_at', 'metadata');
}
// When that call kept the promise: the customer leg's end, not the staff dial.
const cardCallAt = (call) => {
  const legEnded = Date.parse(call.metadata?.customer_leg?.ended_at || '');
  return Number.isFinite(legEnded) ? new Date(legEnded) : call.created_at;
};

async function resolveCallback(ctx) {
  const { conn, commitment, after, phone, customerId, evidence } = ctx;
  // A call with no usable contact phone (blocked caller ID) has no
  // phone-based direct proof to look for, but a customer linked to it can
  // still keep the promise by email (that lookup is
  // customer-scoped): skip only the phone-based lookups.
  // Each attempt is judged under the policy it was placed under. An
  // attempt under the CARD policy — the card's commitment link, or the
  // Call Log action's policy-stamped source-call link — needs a
  // completed customer leg plus a reviewed extraction of a real
  // conversation; ringing the staff phone or voicemail is not proof. A
  // pre-policy call keeps the legacy connected-call rule below. The gate
  // plays no part, so rollback cannot weaken a card attempt and enabling
  // the gate cannot strip an earlier attempt of its rule.
  // Two plain arms, no COALESCE: each arm implies one of the partial
  // expression indexes on call_log.metadata (relatedCommitmentId;
  // relatedCallId under the card policy), so the watchdog's per-promise
  // probes are index lookups rather than sequential scans of call_log.
  // The source-call arm covers the Call Log action only (no commitment
  // link): a card call for a SIBLING promise on the same source call
  // carries both keys and must never be this promise's proof or its
  // text-fallback suppressor.
  const policyLink = "(metadata->>'relatedCommitmentId' = ? OR (metadata->>'relatedCommitmentId' IS NULL AND metadata->>'relatedCallId' = ? AND metadata->>'callback_policy' = 'card'))";
  const policyBindings = [commitment.id, commitment.call_log_id];
  // Reaching a solicitor is judged before any connected-call proof: the
  // same completed customer leg must not read as a kept promise.
  const solicitor = await callbackReachedSolicitor(conn, commitment, { after, phone });
  if (solicitor) return solicitor;
  const connected = await cardConnectedCall(conn, commitment, { after, phone, customerId });
  if (connected) {
    // The proof is the completed customer leg, so the promise is kept
    // when that leg ended, not when the staff leg was dialed.
    return { kind: 'outbound_call', record_type: 'call_log', record_id: connected.id,
      matched_at: cardCallAt(connected),
      strength: 'direct', basis: 'callback_customer_conversation' };
  }
  // A returned callback IS the fulfilment — the phone is the linkage.
  // Same completion predicate as the callbacks digest
  // (unworked-comms-watcher, "Already returned"): a CONNECTED outbound
  // call to the caller's number after this call (>= 60 s — the stored
  // duration is the parent leg, so a pickup-and-abandon is short), or
  // a HUMAN-authored text to it (manual / ai_approved / ai_revised —
  // never the assistant's automatic reply, and not a proactive draft
  // with no inbound anchor). A LINKED call is returned only by a
  // record linked to the same customer (shared household numbers);
  // an unlinked call keeps the phone-level match. No outer window: a
  // callback returned late was still returned. No card-policy attempt
  // — this promise's or any other's, whose parent-leg duration says
  // nothing about the customer leg — is ever judged by this rule. A text
  // closes it even after such an attempt, like an email (owner 2026-12-28).
  const outbound = phone ? await returnedOutboundCall(conn, { ...evidence, until: null }) : null;
  if (outbound) return { kind: "outbound_call", record_type: "call_log", record_id: outbound.id, matched_at: outbound.at, strength: "direct", basis: "callback_returned_connected_outbound_call" };
  const text = phone ? await humanTextTo(conn, { ...evidence, until: null }) : null;
  // No local catch: a failed lookup must reach refreshFulfillment's
  // `failed` accounting so the watchdog leaves this call out of the bell.
  if (text) return { kind: "sms_sent", record_type: "sms_log", record_id: text.id, matched_at: text.at, strength: "direct", basis: "callback_returned_by_human_text" };
  // They called in and talked with a person, or a person emailed them (owner
  // 2026-12-26) or wrote to them in the portal. A card attempt that did not
  // reach them takes none of these away.
  const contact = await contactKeepingCallback(conn, evidence, phoneWhere);
  if (contact) return contact;
  if (await conn('call_log').whereRaw(policyLink, policyBindings).first('id')) return null;
  // Nothing else keeps a callback: not a visit booked, an estimate sent, or a
  // call in that no person answered.
  return associationProof(ctx, []);
}

async function resolveCallBack({ conn, call, after, until, phone }) {
  // The CUSTOMER's promise to call us back: the inbound counterpart of
  // the outbound lookup above — a later completed inbound call from the
  // caller's number (Codex r8 P2). Same association strength: the call
  // proves contact, not what was said.
  if (!phone) return null;
  const inbound = await conn("call_log")
    .whereNot("id", call.id)
    .where("direction", "like", "inbound%")
    .where("created_at", ">", after)
    .where("created_at", "<=", until)
    .where("status", "completed")
    .where("duration_seconds", ">=", 20)
    // A bake-off call from a customer's phone is not the customer calling back.
    .modify((b) => require('./voice-agent/relay-protocol').whereNotSandboxCall(b))
    .modify((b) => phoneWhere(b, "from_phone", phone))
    .orderBy("created_at", "asc")
    .first("id", "created_at");
  return inbound ? { kind: "inbound_call", record_type: "call_log", record_id: inbound.id, matched_at: inbound.created_at, strength: "association", basis: `completed_inbound_call_from_caller_within_${ASSOCIATION_WINDOW_DAYS}_days` } : null;
}

function escapeLikePattern(value) {
  return String(value || "").replace(/[\\%_]/g, "\\$&");
}

function escapeRegExp(value) {
  return String(value || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Held Visits -> "Book it" creates a manual visit with `Call ID: <call.id>` in
// internal_notes without stamping source_call_log_id. Verify a whole-token
// boundary after the ID so a shorter ID never matches a longer prefix.
function notesCarryCallId(row, callId) {
  const id = String(callId || "").trim();
  if (!id || !row) return false;
  const re = new RegExp(`\\bCall ID:\\s*${escapeRegExp(id)}(?:$|[^A-Za-z0-9_-])`, "i");
  return re.test(String(row.internal_notes || "")) || re.test(String(row.notes || ""));
}

async function resolveScheduleVisit(ctx) {
  const { conn, commitment, call, after, customerId, associated } = ctx;
  // Booked AFTER the call, like every other match: a reprocess can link
  // an existing visit to this call.
  const direct = await conn("scheduled_services")
    .where("source_call_log_id", call.id)
    .where("created_at", ">", after)
    .whereNotIn("status", SLOT_OFF_BOOKS_STATUSES)
    .orderBy("created_at", "asc")
    .first("id", "created_at", "scheduled_date", "status");
  if (direct) return { kind: "appointment_booked", record_type: "scheduled_service", record_id: direct.id, matched_at: direct.created_at, strength: "direct", basis: "visit_booked_from_this_call" };
  // Staff clicking "Book it" on Held Visits writes `Booked from a phone call.
  // Call ID: <call.id>.` in internal_notes instead of setting source_call_log_id.
  // Match same-customer post-call visits carrying this exact call ID as direct
  // proof for schedule_visit so the promise closes when booked rather than
  // waiting behind a future appointment-slot floor.
  if (commitment.kind === "schedule_visit" && customerId && call?.id) {
    const notePattern = `%Call ID: ${escapeLikePattern(String(call.id).trim())}%`;
    const noteCandidates = await conn("scheduled_services")
      .where("customer_id", customerId)
      .where("created_at", ">", after)
      .whereNotIn("status", SLOT_OFF_BOOKS_STATUSES)
      .where(function matchCallIdNotes() {
        this.whereRaw("internal_notes ILIKE ? ESCAPE '\\'", [notePattern])
          .orWhereRaw("notes ILIKE ? ESCAPE '\\'", [notePattern]);
      })
      .orderBy("created_at", "asc")
      .limit(25)
      .select("id", "created_at", "scheduled_date", "status", "internal_notes", "notes");
    const manualDirect = Array.isArray(noteCandidates)
      ? noteCandidates.find((row) => notesCarryCallId(row, call.id))
      : null;
    if (manualDirect) {
      return { kind: "appointment_booked", record_type: "scheduled_service", record_id: manualDirect.id, matched_at: manualDirect.created_at, strength: "direct", basis: "visit_booked_from_this_call" };
    }
  }
  // An agent who MOVED an on-the-books visit kept a schedule_visit promise
  // without creating a row, so neither lookup above can witness it and the
  // watchdog reported the promise overdue (GH codex #4204 r6 P2). The
  // applier's own activity row names this call and the visit it moved —
  // direct proof, same standard as a booking from this call.
  // schedule_visit ONLY. A moved visit proves an existing appointment
  // changed time; it says nothing about a promised technician follow-up,
  // and closing that owed work on this evidence would drop it silently
  // (GH codex #4204 r7 P2).
  // A make-up move (a missed recurring visit moved from the call)
  // is the same proof under its own action.
  const { ACTIVITY_ACTION: RESCHEDULE_APPLIED, MAKEUP_ACTIVITY_ACTION: MAKEUP_APPLIED } = require("./call-reschedule-apply");
  const movedRow = commitment.kind !== "schedule_visit" ? null : await conn("activity_log")
    .whereIn("action", [RESCHEDULE_APPLIED, MAKEUP_APPLIED])
    .whereRaw("metadata->>'call_log_id' = ?", [String(call.id)])
    .orderBy("created_at", "asc")
    .first("created_at", "metadata");
  const movedMeta = typeof movedRow?.metadata === "string" ? JSON.parse(movedRow.metadata) : movedRow?.metadata;
  if (movedMeta?.scheduled_service_id) {
    return { kind: "appointment_rescheduled", record_type: "scheduled_service", record_id: movedMeta.scheduled_service_id, matched_at: movedRow.created_at, strength: "direct", basis: "visit_rescheduled_from_this_call" };
  }
  if (!customerId) return null;
  const slot = await confirmedPromisedSlot(conn, commitment, call, after);
  const propertyId = await require("./schedule-visit-proof").promisedPropertyId(conn, { kind: commitment.kind, call_log_id: call.id, customer_id: customerId });
  const slotProof = slot && await slotBookingProof(conn, slot, { customerId, propertyId }, after);
  if (slotProof) return slotProof;
  const atHome = { ...associated, propertyId };
  const proof = await associationProof({ ...ctx, associated: atHome }, [() => arrivedOnPromisedDay(conn, commitment, call, { customerId, after }), async () => {
    const visit = await bookedVisit(conn, atHome);
    return visit ? { kind: "appointment_booked", record_type: "scheduled_service", record_id: visit.id, matched_at: visit.at, strength: "association", basis: `visit_booked_for_same_customer_within_${ASSOCIATION_WINDOW_DAYS}_days` } : null;
  }]);
  // A promise for a slot the call confirmed is kept only by a booking for that
  // slot: any other visit stays a hint (slot_bound), never a close — or a
  // lapsed slot booking would reopen the promise only for another visit on the
  // books to close it again for good.
  return proof && slot ? { ...proof, slot_bound: true } : proof;
}

// We reached them, or the visit is done (owner 2026-12-30).
const FOLLOW_UP_VISIT_BASIS = "technician_visit_done_after_promise";
async function resolveTechnicianFollowUp(ctx) {
  const call = ctx.phone && ctx.commitment.party === "waves" ? await callPlacedTo(ctx.conn, { ...ctx.evidence, until: null }, ctx.commitment) : null;
  if (call) return { kind: "outbound_call", record_type: "call_log", record_id: call.id, matched_at: call.at, strength: "direct", basis: "customer_reached_by_call" };
  const visit = await resolveScheduleVisit(ctx);
  if (visit?.strength === "direct" || visit?.basis === VISIT_DONE_BASIS) return visit;
  const propertyId = await require("./schedule-visit-proof").promisedPropertyId(ctx.conn, { kind: "schedule_visit", call_log_id: ctx.call.id, customer_id: ctx.customerId });
  const done = await completedVisit(ctx.conn, { ...ctx.evidence, after: associationFrom(ctx.commitment, ctx.after), propertyId });
  return done ? { kind: "visit_completed", record_type: "scheduled_service", record_id: done.id, matched_at: done.at, strength: "association", basis: FOLLOW_UP_VISIT_BASIS } : visit;
}

async function resolveSendPhotos({ conn, after, until, phone }) {
  if (!phone) return null;
  const msg = await conn("messages as m")
    .join("conversations as c", "c.id", "m.conversation_id")
    .where("m.direction", "inbound")
    .where("m.created_at", ">", after)
    .where("m.created_at", "<=", until)
    .whereRaw("m.media IS NOT NULL AND jsonb_typeof(m.media) = 'array' AND jsonb_array_length(m.media) > 0")
    .modify((b) => phoneWhere(b, "c.contact_phone", phone))
    .orderBy("m.created_at", "asc")
    .first("m.id", "m.created_at")
    .catch(() => null);
  return msg ? { kind: "inbound_media", record_type: "message", record_id: msg.id, matched_at: msg.created_at, strength: "association", basis: `inbound_message_with_media_from_caller_within_${ASSOCIATION_WINDOW_DAYS}_days` } : null;
}

async function resolveMakePayment({ conn, call, after, until, customerId }) {
  // Paid AFTER the call, like every other match: a visit re-linked to
  // this call during a reprocess can carry an invoice paid before it.
  // And PAID means a payment: an invoice closed with pre-existing credit
  // (apply-credit stamps paid_at and creates no payment row) or a
  // goodwill adjustment is not the customer keeping a promise to pay —
  // the witness is a paid payments row (Codex #3738 r11 P2) — and it
  // must be THAT invoice's payment, recorded after the call. payments
  // has no invoice_id column: a row is linked to its invoice through
  // metadata.invoice_id / waves_invoice_id or a shared Stripe
  // PaymentIntent (the completion + refund paths key on the same). A
  // same-day payment on some other invoice cannot vouch for one closed
  // with account credit after the call (Codex #3738 r12 P2). payment_date
  // is a DATE (business day, Eastern), so the post-call instant is the
  // row's created_at, with the business day as the floor.
  if (!customerId) return null;
  const paidByItsOwnPayment = (qb) => qb.whereExists(function paymentForThisInvoice() {
    this.select(conn.raw("1")).from("payments as p")
      .where("p.status", "paid")
      .where("p.created_at", ">", after)
      .whereRaw("p.payment_date >= (?::timestamptz AT TIME ZONE 'America/New_York')::date", [after])
      .whereRaw("(p.metadata::jsonb ->> 'invoice_id' = i.id::text OR p.metadata::jsonb ->> 'waves_invoice_id' = i.id::text"
        + " OR (p.stripe_payment_intent_id IS NOT NULL AND p.stripe_payment_intent_id = i.stripe_payment_intent_id)"
        + " OR (p.metadata IS NULL AND p.customer_id = i.customer_id AND i.invoice_number IS NOT NULL"
        + " AND LEFT(p.description, LENGTH('Invoice ' || i.invoice_number || ' —')) = 'Invoice ' || i.invoice_number || ' —'))");
  });
  const direct = await conn("invoices as i")
    .join("scheduled_services as ss", "ss.id", "i.scheduled_service_id")
    .where("ss.source_call_log_id", call.id)
    .whereNotNull("i.paid_at")
    .where("i.paid_at", ">", after)
    .modify(paidByItsOwnPayment)
    .orderBy("i.paid_at", "asc")
    .first("i.id", "i.paid_at")
    .catch(() => null);
  if (direct) return { kind: "invoice_paid", record_type: "invoice", record_id: direct.id, matched_at: direct.paid_at, strength: "direct", basis: "invoice_for_the_visit_booked_from_this_call_paid" };
  const inv = await conn("invoices as i")
    .where("i.customer_id", customerId)
    .whereNotNull("i.paid_at")
    .where("i.paid_at", ">", after)
    .where("i.paid_at", "<=", until)
    .modify(paidByItsOwnPayment)
    .orderBy("i.paid_at", "asc")
    .first("i.id", "i.paid_at")
    .catch(() => null);
  return inv ? { kind: "invoice_paid", record_type: "invoice", record_id: inv.id, matched_at: inv.paid_at, strength: "association", basis: `customer_invoice_paid_within_${ASSOCIATION_WINDOW_DAYS}_days` } : null;
}

// No record linked to the promise to look for: the report or a staff email,
// a later human contact, or the customer's own next visit or estimate is the
// follow-up (associationProof's evidence for the kind).
const resolveByFollowUp = (ctx) => associationProof(ctx, []);

const RESOLVERS = {
  send_estimate: resolveSendEstimate,
  send_appointment_confirmation: resolveAppointmentConfirmation,
  callback: resolveCallback,
  call_back: resolveCallBack,
  schedule_visit: resolveScheduleVisit,
  technician_follow_up: resolveTechnicianFollowUp,
  send_photos: resolveSendPhotos,
  make_payment: resolveMakePayment,
  send_report: resolveByFollowUp,
  send_paperwork: resolveByFollowUp,
  other: resolveByFollowUp,
};

async function resolveFulfillment(conn, commitment, call) {
  const started = call?.created_at ? new Date(call.created_at) : null;
  // Evidence counts from the end of the call — or, for a callback card whose
  // obligation was RENEWED (reopened by staff, or edited into a new
  // promise), from that renewal (evidenceBoundary).
  // A visit staff booked while the caller was still on the line keeps a
  // promise to schedule one, so that kind counts from the call's start.
  const after = await evidenceBoundary(conn, commitment, call, commitment.kind === "schedule_visit" ? { endOf: () => started } : {});
  if (!started || Number.isNaN(started.getTime()) || !after) return null;
  const resolver = RESOLVERS[commitment.kind];
  if (!resolver) return null;
  const until = windowEnd(after);
  const phone = commitment.kind === 'callback' ? require('./callback-cards').callbackTargetPhone(call) : contactPhoneOf(call);
  const customerId = call?.customer_id || null;
  // `evidence` counts from the boundary (direct proof); `associated` from
  // where an association that could close the promise starts to count, up to
  // the SAME window end: a later start never buys a new 14 days (a start past
  // the end leaves no association at all).
  const evidence = { callId: call.id, phone, customerId, after, until, promisedFrom: after };
  const from = associationCloses(commitment) ? associationFrom(commitment, after) : after;
  const associated = from === after ? evidence : { ...evidence, after: from };
  const found = await resolver({ conn, commitment, call, after, until, phone, customerId, leadIds: leadIdsOf(call), evidence, associated });
  return untilVisitDone(conn, commitment, call, { found, from, closes: (proof) => proof.strength === "direct" || closesOnAssociation(commitment, proof) });
}

// Direct proof marks an open AI row fulfilled. Association proof is stored
// as a hint (status stays open) unless PROMISE_EVIDENCE_CLOSE is on, when it
// closes a Waves promise too — with the evidence kept on the row for Reopen.
// Human-touched rows are left to the human either way.
// When a WAVES obligation was last (re)stated: a human-recorded promise
// exists from the moment it was typed, and — for every alertable SLA kind
// (callback via callback_edit/callback_reopen, every other one via
// commitment_edit/commitment_reopen, Codex #5019 r17 structural fix) — its
// OWN audited renewal events restate it (the row's human_state/reviewed_at
// are overwritten by every later action, including an ordinary confirm, so
// neither can carry that history on its own — see applyHumanUpdate's
// writers for both event families). Null for anything that is not a
// reviewed, party:'waves' SLA commitment.
// True when a non-callback SLA promise's renewal boundary cannot be known:
// a row from before renewal_trail existed, now 'confirmed', with no
// commitment_edit / commitment_reopen event. The old path left a reopen, and
// an edit followed by a confirm, looking exactly like a bare confirm, and no
// record tells them apart (Codex #5019 r19 P0) — a caller that would act on
// the boundary declines instead of guessing.
async function renewalBoundaryUnknown(conn, commitment) {
  if (!commitment || commitment.party !== 'waves' || commitment.kind === 'callback') return false;
  if (commitment.renewal_trail === true || commitment.human_state !== 'confirmed') return false;
  if (!require('./followup-sla-watcher').SLA_KINDS.includes(commitment.kind)) return false;
  const event = await conn('audit_log').where({ resource_type: 'call_commitment', resource_id: commitment.id })
    .whereIn('action', ['commitment_edit', 'commitment_reopen']).first('id');
  return !event;
}

async function obligationRenewedAt(conn, commitment) {
  if (!commitment || commitment.party !== 'waves') return null;
  if (!['confirmed', 'edited'].includes(commitment.human_state)) return null;
  // Every OTHER alertable SLA kind (send_estimate, schedule_visit — Codex
  // #5019 r11 P2), additive: callers outside this lane are unaffected,
  // since none of them ever pass a non-callback row through this far
  // (followup-sla-watcher's own renewedFloors keeps its pre-existing
  // `kind !== 'callback'` guard before it ever calls this). A lazy require
  // — not a top-level one — since followup-sla-watcher.js already requires
  // this file; the module is fully initialized by the time this runs.
  if (commitment.kind !== 'callback') {
    if (!require('./followup-sla-watcher').SLA_KINDS.includes(commitment.kind)) return null;
    // The durable commitment_edit/commitment_reopen event is the ONLY
    // renewal boundary for these kinds (Codex #5019 r17, superseding r16's
    // human_state === 'edited' rule — CLAUDE.md rule 19; the r16 code is
    // removed, not kept alongside this). r16 read the boundary off
    // human_state, but applyHumanUpdate's 'confirm' CASE only ever
    // preserves 'edited' for kind === 'callback' — for these kinds a later
    // ORDINARY confirm always resets human_state to 'confirmed' regardless
    // of a genuine prior edit, which silently erased a human_state-based
    // boundary the moment anyone confirmed the row afterward. A durable
    // audit_log event, once written, is unaffected by anything a later
    // confirm does to the row — exactly the same shape callback already
    // uses below, just under its own action names so nothing reading the
    // callback events changes.
    const events = await conn('audit_log').where({ resource_type: 'call_commitment', resource_id: commitment.id })
      .whereIn('action', ['commitment_edit', 'commitment_reopen']).select('created_at', 'metadata');
    const meta = (e) => { try { return typeof e.metadata === 'string' ? JSON.parse(e.metadata) : (e.metadata || {}); } catch { return {}; } };
    const times = [commitment.source === 'human' ? commitment.created_at : null, ...events.map((e) => meta(e).renewed_at || e.created_at)];
    // A row edited before these events existed (renewal_trail NULL) has
    // none: while none exists at all, a legacy 'edited' row's reviewed_at is
    // the only boundary on record (at worst later than the edit, never
    // earlier) — the same legacy rule the callback branch below applies to
    // a pre-card edit (Codex #5019 r18 P0). A newer row's edit that wrote no
    // event restated nothing, so it is no boundary; once any event exists,
    // reviewed_at may have been advanced by an ordinary confirm.
    if (commitment.renewal_trail !== true && commitment.human_state === 'edited' && !events.length) times.push(commitment.reviewed_at);
    const ms = times.filter(Boolean).map((t) => new Date(t).getTime()).filter(Number.isFinite);
    return ms.length ? new Date(Math.max(...ms)) : null;
  }
  const events = await conn('audit_log').where({ resource_type: 'call_commitment', resource_id: commitment.id })
    .whereIn('action', ['callback_edit', 'callback_reopen']).select('action', 'created_at', 'metadata');
  const meta = (e) => { try { return typeof e.metadata === 'string' ? JSON.parse(e.metadata) : (e.metadata || {}); } catch { return {}; } };
  // A save that changed nothing (metadata.restated === false) restates
  // nothing — but the first such save on a card edited before callback
  // cards existed carries legacy_boundary: the reviewed_at that pre-card
  // edit left, captured before the save advanced it.
  const edits = events.filter((e) => e.action === 'callback_edit');
  const restatements = events.filter((e) => !(e.action === 'callback_edit' && meta(e).restated === false));
  // The boundary is the event's renewed_at, stamped after the action took
  // its row lock: the row's created_at defaults to the transaction start,
  // and a call returned while the action waited for the lock preceded it.
  const times = [commitment.source === 'human' ? commitment.created_at : null, ...restatements.map((e) => meta(e).renewed_at || e.created_at),
    ...edits.map((e) => meta(e).legacy_boundary)];
  // A card edited before callback cards existed went through the generic
  // path, which wrote no callback_edit event: while none exists at all its
  // reviewed_at is the only boundary on record (at worst later than the
  // edit, never earlier), so an outbound call from before that historical
  // edit cannot close the revised obligation. Once any callback_edit event
  // exists, reviewed_at may have been advanced by a save that restated
  // nothing and is not a boundary.
  if (commitment.human_state === 'edited' && !edits.length) times.push(commitment.reviewed_at);
  const ms = times.filter(Boolean).map((t) => new Date(t).getTime()).filter(Number.isFinite);
  return ms.length ? new Date(Math.max(...ms)) : null;
}

// The rows fulfillment refresh may still write: no human verdict, or a
// callback card's confirm / edit while the card policy is on or the card
// already placed a call (a persisted attempt keeps its proof path after
// rollback).
function refreshableVerdictSql() {
  const { VOICE_RELAY_SANDBOX_SOURCE } = require('./voice-agent/relay-protocol');
  return ["(human_state IS NULL OR (kind = 'callback' AND party = 'waves' AND human_state IN ('confirmed', 'edited') AND (? OR EXISTS ("
    + "SELECT 1 FROM call_log attempt WHERE (attempt.metadata->>'relatedCommitmentId' = call_commitments.id::text"
    // The source-call arm covers the Call Log action only: a sibling
    // promise's card attempt (both keys) must not make THIS row refreshable.
    + " OR (attempt.metadata->>'relatedCommitmentId' IS NULL AND attempt.metadata->>'relatedCallId' = call_commitments.call_log_id::text AND attempt.metadata->>'callback_policy' = 'card'))"
    + " AND COALESCE(attempt.source, '') <> ?))))",
  [require('./callback-cards').enabled(), VOICE_RELAY_SANDBOX_SOURCE]];
}

// What refreshFulfillment writes for one open row: the promise's own proof
// when it closes the row; else — for a promise the portal may close
// (evidenceCloseApplies) — a customer who has left; else the hint, if any.
async function judgeOpenRow(conn, commitment, call) {
  const proof = await resolveFulfillment(conn, commitment, call);
  if (!evidenceCloseApplies(commitment) || proof?.strength === "direct" || (proof && closesOnAssociation(commitment, proof))) return proof;
  return (await customerLeftProof(conn, commitment, call)) || proof;
}

// The marker every proof refreshFulfillment closes a row with on its own
// carries (an association close, a customer-left dismissal): the re-judge and
// the Owed tab's closed-automatically list select on it, so a proof another
// writer stored is never re-judged or listed as this file's. Beside it, the
// customer the call had when the proof was judged: a call relinked since —
// whenever, and however the refresh after it went — is found by the sweep
// (listLapsedEvidenceClosedCallIds) and judged again. And when the portal
// closed it (`closed_at`): fixed for as long as the row stays closed, unlike
// updated_at, which a reprocess of the call rewrites on every untouched row.
const CLOSED_BY_EVIDENCE = "promise_evidence";
// Direct proofs found through the call's customer: written only while the call still has that customer.
const CUSTOMER_BOUND_BASES = new Set([SLOT_BOOKING_BASIS, VISIT_DONE_BASIS, ...CONTACT_BASES]);
const storedProof = (proof, customerId, closedAt = new Date().toISOString()) => (proof.strength === "direct" ? proof
  : { ...proof, closed_by: CLOSED_BY_EVIDENCE, judged_customer_id: customerId || null, closed_at: closedAt });
// A close a MODEL judged (call-commitment-contact-check.js, PROMISE_CONTACT_CHECK):
// a person's later delivered text or call back to the call's customer that
// delivered what an "other" promise said it would. It rests on that one
// record, so the re-judge below keeps it while the record still stands
// (contactCloseStands, no model call) and the lapse scan lists it when the
// record goes.
const PERSON_CONTACT_KIND = "person_contact";
// What makes an automatic close the SAME close when it is judged again.
const SAME_CLOSE_KEYS = ["basis", "record_id", "judged_customer_id"];
const PERSON_CONTACT_BASIS = "model_judged_person_contact";
// The same instant as SQL over a call_commitments alias: the stored ISO-Z
// text, whose text order is time order (compared with ISO strings), so the
// partial index call_commitments_evidence_closed_idx can serve it.
const closedAtSql = (cc = "cc") => `(${cc}.fulfillment ->> 'closed_at')`;

// An association proof closes a promise the portal may close, of a kind an
// association closes (associationCloses) — never one bound to a confirmed
// slot (resolveScheduleVisit), nor a hint_only proof (a reused lead's
// estimate). A customer who left dismisses any promise the portal may close,
// whatever its kind, unless it is still owed (OWED_AFTER_LEAVING_RE): the promise is moot, not kept. The visit a technician came to on the promised day, and
// one made for it, also keep a promised follow-up visit once finished.
function closesOnAssociation(commitment, proof) {
  if (proof.kind === CUSTOMER_LEFT || proof.basis === FOLLOW_UP_VISIT_BASIS || (CAME_THAT_DAY.has(proof.basis) && !proof.slot_bound && !proof.hint_only)) return evidenceCloseApplies(commitment);
  return proof.strength === "association" && !proof.slot_bound && !proof.hint_only && associationCloses(commitment);
}

async function refreshFulfillment(conn, callLogId, call = null) {
  const row = call || await conn("call_log").where({ id: callLogId }).first("id", "twilio_call_sid", "customer_id", "from_phone", "to_phone", "direction", "created_at", "bridged_at", "duration_seconds", "metadata");
  if (!row) return { checked: 0, fulfilled: 0, hinted: 0 };
  // A human verdict is the office's call and is never rewritten — except
  // the review a callback CARD records when staff claim, snooze or start
  // calling (callback-cards.actOnCallback, the callback bridge): that
  // confirm protects the promise from a later extraction withdrawing it,
  // and the card's own conversation evidence must still close it.
  const open = await conn("call_commitments").where({ call_log_id: callLogId, status: "open" }).whereRaw(...refreshableVerdictSql())
    .whereRaw(`NOT ${ownerOnlySql("call_commitments")}`);
  // A promise kept by a booking for its promised slot rests on facts that
  // move after it is kept — the call's customer (a relink), the stated or
  // confirmed slot (a reprocess), the visit itself (cancelled, moved,
  // rescheduled) — so it is never final: every refresh judges it again,
  // read before the open rows are settled below. So, while
  // PROMISE_EVIDENCE_CLOSE is on, is one the portal closed on association
  // proof or dismissed because its customer left: a relink to another
  // customer takes that evidence away. Untouched AI rows only; a human
  // verdict stands.
  const kept = await conn("call_commitments")
    .where({ call_log_id: callLogId })
    .whereNull("human_state")
    .whereRaw(...autoClosedSql(promiseEvidenceCloseLive()));
  // A promise kept on a DIRECT outbound-call proof is judged again too (the
  // refreshable scope, so a card's confirmed row included): that call
  // reprocessed to spam is a solicitor, not the office keeping its word, and
  // the resolvers refuse it (settledNonSpamCallback) or read it as callback_spam.
  const keptOnCall = await conn("call_commitments").where({ call_log_id: callLogId, status: "fulfilled" }).whereRaw(...refreshableVerdictSql())
    .whereRaw("((fulfillment ->> 'record_type' = 'call_log' AND fulfillment ->> 'kind' = 'outbound_call') OR fulfillment ->> 'basis' = ANY(?)) AND fulfillment ->> 'strength' = 'direct'", [CONTACT_BASES])
    .whereNotIn("id", kept.map((k) => k.id));
  let fulfilled = 0;
  let hinted = 0;
  let cleared = 0;
  // A lookup that threw proves nothing either way: the row is left as is
  // and the failure is COUNTED, so the watchdog can keep that call out of
  // the bell instead of paging on a row it could not verify.
  let failed = 0;
  const LOOKUP_FAILED = Symbol("lookup_failed");
  for (const c of open) {
    const proof = await judgeOpenRow(conn, c, row).catch((err) => {
      logger.warn(`[call-commitments] fulfillment lookup failed for ${c.id}: ${err.message}`);
      return LOOKUP_FAILED;
    });
    if (proof === LOOKUP_FAILED) { failed += 1; continue; }
    if (!proof) {
      // A hint the current facts no longer support — the call was relinked
      // to another customer, or the record it pointed at is gone — must not
      // keep saying "possibly kept": the panel would steer a manual
      // completion off a record that is not this customer's. Only a
      // completed lookup clears it; an error above leaves it alone.
      cleared += await conn("call_commitments")
        .where({ id: c.id, status: "open" })
        .whereRaw(...refreshableVerdictSql())
        // Proof was computed from the snapshot row: a claim or reopen that
        // landed meanwhile moved the evidence boundary, so the write is
        // skipped and the next refresh judges the new version.
        .whereRaw("date_trunc('milliseconds', updated_at) = ?", [c.updated_at])
        .whereRaw("fulfillment ->> 'strength' = 'association'")
        .update({ fulfillment: null, updated_at: new Date() });
      continue;
    }
    if (proof.strength === "direct" || closesOnAssociation(c, proof)) {
      // A customer who left, or a callback that reached a solicitor,
      // dismisses the promise; every other proof keeps it.
      const left = proof.kind === CUSTOMER_LEFT || proof.kind === CALLBACK_SPAM;
      // The settlement write, on `t`: the caller's transaction, or one of its
      // own for a callback-spam dismissal (below).
      const settle = (t) => t("call_commitments")
        .where({ id: c.id, status: "open" })
        .whereRaw(...refreshableVerdictSql())
        // Proof was computed from the snapshot row: a claim or reopen that
        // landed meanwhile moved the evidence boundary, so the write is
        // skipped and the next refresh judges the new version.
        .whereRaw("date_trunc('milliseconds', updated_at) = ?", [c.updated_at])
        // A slot proof — and every association close, all found through the
        // call's CUSTOMER — is written only while the call still has that
        // customer, read under a share lock in this same statement: a relink
        // either waits for this write (and the refresh after it re-judges
        // the row) or has already moved the call (and nothing is written).
        .modify((q) => {
          if (proof.strength === "direct" && !CUSTOMER_BOUND_BASES.has(proof.basis)) return;
          q.whereExists(function callStillHasThatCustomer() {
            this.select(t.raw("1")).from("call_log").where({ id: callLogId, customer_id: row.customer_id }).forShare();
          });
        })
        // A callback-spam dismissal is written only while that callback still
        // reads spam with no live token, under a share lock on its row: the
        // correction (reopenParentOnCallbackCorrected) locks the callback FOR
        // UPDATE, so a refresh that judged the row before a reprocess waits
        // for the correction and then writes nothing.
        .modify((q) => {
          if (proof.kind !== CALLBACK_SPAM) return;
          whereParentStillSettledVoicemail(q, t, callLogId);
          q.whereExists(function callbackStillSpam() {
            this.select(t.raw("1")).from("call_log as cb").where({ "cb.id": proof.record_id, "cb.processing_status": "spam" }).modify((b) => require("./voice-agent/relay-protocol").whereNotSandboxCall(b, "cb.source")).whereNull("cb.processing_token").forShare();
          });
        })
        .update({ status: left ? "dismissed" : "fulfilled", fulfillment: JSON.stringify(storedProof(proof, row.customer_id)), fulfilled_at: left ? null : proof.matched_at || new Date(), updated_at: new Date() });
      if (proof.kind !== CALLBACK_SPAM) {
        fulfilled += await settle(conn);
        continue;
      }
      // A callback-spam dismissal and the close of the promise's reminders
      // are one write: both in the caller's transaction, or in one of their
      // own, so a reminder can never outlive the settled promise.
      const dismissSpam = async (t) => {
        const closed = await settle(t);
        if (closed > 0) await closeCallbackReminders(t, c.id);
        return closed;
      };
      fulfilled += conn.isTransaction ? await dismissSpam(conn) : await conn.transaction(dismissSpam);
    } else {
      // A hint is written once and refreshed only while it is still a hint.
      hinted += await conn("call_commitments")
        .where({ id: c.id, status: "open" })
        .whereRaw(...refreshableVerdictSql())
        // Proof was computed from the snapshot row: a claim or reopen that
        // landed meanwhile moved the evidence boundary, so the write is
        // skipped and the next refresh judges the new version.
        .whereRaw("date_trunc('milliseconds', updated_at) = ?", [c.updated_at])
        .whereRaw("(fulfillment IS NULL OR fulfillment ->> 'strength' = 'association')")
        .whereRaw("fulfillment IS DISTINCT FROM ?::jsonb", [JSON.stringify(proof)])
        // A booked visit sets the promise's date, so it is written like a close: only while the call still has the
        // customer it was found for, read under a share lock.
        .modify((q) => proof.awaiting_visit && q.whereExists(
          conn("call_log").where({ id: callLogId, customer_id: row.customer_id || null }).select(conn.raw("1")).forShare(),
        ))
        .update({ fulfillment: JSON.stringify(proof), updated_at: new Date() });
    }
  }
  const rejudged = await rejudgeAutoClosed(conn, [...kept, ...keptOnCall], row, callLogId);
  failed += rejudged.failed;
  return { checked: open.length + kept.length + keptOnCall.length, fulfilled, hinted, cleared, failed, reopened: rejudged.reopened };
}

// The rows refreshFulfillment re-judges after they closed: a slot booking's
// direct proof always, and — with PROMISE_EVIDENCE_CLOSE on — an association
// close or a customer-left dismissal (only the portal writes those, never a
// person, so the human_state IS NULL fence above keeps human verdicts out).
function autoClosedSql(evidenceClose) {
  if (!evidenceClose) return ["status = 'fulfilled' AND fulfillment ->> 'basis' IN (?, ?)", [SLOT_BOOKING_BASIS, VISIT_DONE_BASIS]];
  return ["((status = 'fulfilled' AND fulfillment ->> 'basis' IN (?, ?)) OR (status IN ('fulfilled', 'dismissed') AND fulfillment ->> 'closed_by' = ?))",
    [SLOT_BOOKING_BASIS, VISIT_DONE_BASIS, CLOSED_BY_EVIDENCE]];
}

// The proof an automatically closed row still stands on, judged the way it
// would close today: a slot row only on direct proof (as before), a
// customer-left row on the customer still having left, anything else on a
// proof refreshFulfillment would close an open row with. Null = owed again.
function proofThatKeeps(c, proof, prior) {
  if (!proof) return null;
  if (prior?.basis === SLOT_BOOKING_BASIS) return proof.strength === "direct" ? proof : null;
  return proof.strength === "direct" || proof.kind === CUSTOMER_LEFT || closesOnAssociation(c, proof) ? proof : null;
}

// The deterministic stand check of each close a model judged, by its proof's basis.
const MODEL_CLOSE_STANDS = {
  [PERSON_CONTACT_BASIS]: (...args) => require("./call-commitment-contact-check").contactCloseStands(...args),
  ai_check: (...args) => require("./call-promise-ai-close").aiCloseStands(...args),
};

// Judges refreshFulfillment's automatically closed rows again: still kept by
// the same record (untouched), kept by another (re-pointed, same customer
// guard as the open-row write for a slot proof), or reopened carrying
// whatever hint the facts support. A relink to another customer is the
// case this exists for: the proof that closed the row was the old
// customer's.
async function rejudgeAutoClosed(conn, kept, row, callLogId) {
  const LOOKUP_FAILED = Symbol("lookup_failed");
  let failed = 0;
  let reopened = 0;
  for (const c of kept) {
    const prior = typeof c.fulfillment === "string" ? JSON.parse(c.fulfillment) : c.fulfillment;
    // A close a model judged stays while the record it cites stands — a person's
    // text or call back (PERSON_CONTACT_BASIS), or any line's record found by the
    // AI check (call-promise-ai-close.js) — read again here, deterministically,
    // whether or not its gate is on (the switch only stops NEW checks). Anything
    // else falls through to the ordinary re-judge below, which reopens it.
    const closeStands = MODEL_CLOSE_STANDS[prior?.basis];
    if (closeStands) {
      const stands = await closeStands(conn, c, row, prior).catch((err) => {
        logger.warn(`[call-commitments] model-close lookup failed for ${c.id}: ${err.message}`);
        return LOOKUP_FAILED;
      });
      if (stands === LOOKUP_FAILED) { failed += 1; continue; }
      if (stands) continue;
    }
    const proof = await judgeOpenRow(conn, c, row).catch((err) => {
      logger.warn(`[call-commitments] fulfillment lookup failed for ${c.id}: ${err.message}`);
      return LOOKUP_FAILED;
    });
    if (proof === LOOKUP_FAILED) { failed += 1; continue; }
    const keeps = proofThatKeeps(c, proof, prior);
    // A row still closed keeps the time it first closed.
    const stored = keeps ? storedProof(keeps, row.customer_id, prior?.closed_at) : null;
    // Same record, judged for the same customer: nothing to write.
    if (stored && SAME_CLOSE_KEYS.every((k) => (stored[k] ?? null) === (prior?.[k] ?? null))) continue;
    // The row as read: status, human state (NULL for every evidence close;
    // a callback card's confirmed row only via keptOnCall) and version.
    const unchanged = (q) => q
      .where({ id: c.id, status: c.status })
      .whereRaw("human_state IS NOT DISTINCT FROM ?", [c.human_state ?? null])
      .whereRaw("date_trunc('milliseconds', updated_at) = ?", [c.updated_at]);
    if (keeps) {
      // Kept by another record now (another visit at the slot, a canonical
      // proof, another follow-up): same customer guard as the open-row write.
      // A callback that reached a solicitor dismisses, as on an open row:
      // written only while that callback still reads spam (share lock), with
      // the promise's reminders closed in the same transaction.
      const left = keeps.kind === CUSTOMER_LEFT || keeps.kind === CALLBACK_SPAM;
      const settle = (t) => unchanged(t("call_commitments"))
        .modify((q) => {
          if (keeps.strength === "direct" && !CUSTOMER_BOUND_BASES.has(keeps.basis)) return;
          q.whereExists(function callStillHasThatCustomer() {
            this.select(t.raw("1")).from("call_log").where({ id: callLogId, customer_id: row.customer_id }).forShare();
          });
        })
        .modify((q) => {
          if (keeps.kind !== CALLBACK_SPAM) return;
          // Same fence as the open-row write (codex #6271 r41 P1).
          whereParentStillSettledVoicemail(q, t, callLogId);
          q.whereExists(function callbackStillSpam() {
            this.select(t.raw("1")).from("call_log as cb").where({ "cb.id": keeps.record_id, "cb.processing_status": "spam" }).modify((b) => require("./voice-agent/relay-protocol").whereNotSandboxCall(b, "cb.source")).whereNull("cb.processing_token").forShare();
          });
        })
        .update({ status: left ? "dismissed" : "fulfilled", fulfillment: JSON.stringify(stored), fulfilled_at: left ? null : keeps.matched_at || new Date(), updated_at: new Date() });
      if (keeps.kind !== CALLBACK_SPAM) { await settle(conn); continue; }
      const dismissSpam = async (t) => { if ((await settle(t)) > 0) await closeCallbackReminders(t, c.id); };
      if (conn.isTransaction) await dismissSpam(conn); else await conn.transaction(dismissSpam);
      continue;
    }
    // No longer kept: owed again, carrying whatever hint the facts support.
    reopened += await unchanged(conn("call_commitments"))
      .update({ status: "open", fulfillment: proof ? JSON.stringify(proof) : null, fulfilled_at: null, updated_at: new Date() });
  }
  return { reopened, failed };
}

// Calls holding a promise kept by a booking for its promised slot whose
// proof no longer holds in the records themselves: the visit is gone, off
// the books, moved off the stated slot, entered once the slot had come, or
// no longer the call's customer's. The periodic sweep refreshes them beside
// the calls with open promises, so a lapse is caught whenever it happened —
// long after the slot, or while the commitments gate was off (codex #5081
// r5/r6 P1) — while the sweep's work follows the lapses, not every promise
// this rule ever kept (r7 P2). A reprocess only rewrites rows, so the
// grounding is checked here too: the promise turned into a deadline, or the
// call's V2 extraction no longer confirms that wall clock (an ET-offset or
// naive confirmed_start_at compared as written — the booking path's rule;
// any other encoding is simply re-judged).
async function listSlotKeptCallIds(conn) {
  // The basis is inlined (a constant) so the planner can match the partial
  // index call_commitments_slot_kept_idx.
  const rows = await conn.raw(
    `SELECT DISTINCT cc.call_log_id
       FROM call_commitments cc
       JOIN call_log cl ON cl.id = cc.call_log_id
       LEFT JOIN scheduled_services ss ON ss.id::text = cc.fulfillment ->> 'record_id'
      WHERE cc.status = 'fulfilled' AND cc.human_state IS NULL
        AND (cc.fulfillment ->> 'basis') = '${SLOT_BOOKING_BASIS}'
        AND (ss.id IS NULL
          OR ss.status = ANY(?)
          OR ss.customer_id IS DISTINCT FROM cl.customer_id
          OR cc.due_at IS NULL
          OR ss.created_at >= cc.due_at
          -- The call's start, as resolveFulfillment counts a schedule_visit.
          OR ss.created_at <= cl.created_at
          OR to_char(ss.scheduled_date, 'YYYY-MM-DD') IS DISTINCT FROM to_char(cc.due_at AT TIME ZONE 'America/New_York', 'YYYY-MM-DD')
          OR to_char(ss.window_start, 'HH24:MI') IS DISTINCT FROM to_char(cc.due_at AT TIME ZONE 'America/New_York', 'HH24:MI')
          OR cc.kind IS DISTINCT FROM 'schedule_visit'
          OR cc.due_type IS NOT DISTINCT FROM 'deadline'
          OR cl.v2_extraction_status IS DISTINCT FROM 'valid'
          OR cl.ai_extraction_enriched #>> '{scheduling,status}' IS DISTINCT FROM 'confirmed'
          OR NOT COALESCE(
            cl.ai_extraction_enriched #>> '{scheduling,confirmed_start_at}' ~ '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}(:\\d{2}(\\.\\d+){0,1}){0,1}(-0[45]:{0,1}00){0,1}$'
            AND left(cl.ai_extraction_enriched #>> '{scheduling,confirmed_start_at}', 16)
              = to_char(cc.due_at AT TIME ZONE 'America/New_York', 'YYYY-MM-DD"T"HH24:MI'), false))
     UNION
     -- A promise its visit kept (promise-visit-done.js): the visit is no longer done, or no longer this customer's.
     SELECT cc.call_log_id
       FROM call_commitments cc
       JOIN call_log cl ON cl.id = cc.call_log_id
       LEFT JOIN scheduled_services ss ON ss.id = CASE WHEN (cc.fulfillment ->> 'basis') IN ('${VISIT_DONE_BASIS}', '${FOLLOW_UP_VISIT_BASIS}') THEN (cc.fulfillment ->> 'record_id')::uuid END
      WHERE cc.status = 'fulfilled' AND cc.human_state IS NULL AND (cc.fulfillment ->> 'basis') IN ('${VISIT_DONE_BASIS}', '${FOLLOW_UP_VISIT_BASIS}')
        AND (ss.id IS NULL OR ss.status <> 'completed' OR ss.customer_id IS DISTINCT FROM COALESCE(cl.customer_id, ss.customer_id))`,
    [SLOT_OFF_BOOKS_STATUSES],
  );
  return (rows?.rows || []).map((r) => r.call_log_id);
}



// Calls holding a promise the evidence close shut (the CLOSED_BY_EVIDENCE
// marker) whose proof may no longer hold: the call's customer is not the one
// the proof was judged for (a relink, whenever it happened and whatever
// kind of evidence closed it — the gate off at the time, or the refresh
// after it failed), a visit booked or done that is now gone or off the
// books, a close on evidence that does not match the promise's kind (a visit
// for an estimate, the customer phoning in for a callback), a customer-left dismissal whose customer is no longer churned
// (the live stage), or an association proof from no later than the stated
// time a reprocess has since given the promise (associationFrom: the
// association no longer counts).
// The periodic sweep refreshes them beside the calls with open promises, so
// the lapse reopens the promise whenever it happened; the sweep's work
// follows the lapses, not every promise ever closed — and only closes from
// the last LAPSE_SCAN_DAYS: a promise closed longer ago than that is history,
// and reopening it would put a stale promise back on the Owed list (a refresh
// of its call for any other reason still re-judges it). Sent texts, emails,
// calls and estimates are not taken back. Nothing while the switch is off
// (refreshFulfillment does not re-judge those rows then).
const LAPSE_SCAN_DAYS = 30;
// A card-policy call that reached the customer, as SQL over a call_log alias:
// the same stricter bar cardConnectedCall reads (a valid extraction of a live
// conversation, the customer leg completed >= 60 s).
const cardLegSql = (t) => `(${t}.v2_extraction_status = 'valid'
  AND ${t}.ai_extraction_enriched->'meta'->>'is_voicemail' = 'false'
  AND ${t}.metadata->'customer_leg'->>'status' = 'completed'
  AND CASE WHEN ${t}.metadata->'customer_leg'->>'duration_seconds' ~ '^[0-9]+$' THEN (${t}.metadata->'customer_leg'->>'duration_seconds')::numeric >= 60 ELSE FALSE END)`;

async function listLapsedEvidenceClosedCallIds(conn) {
  const ids = promiseEvidenceCloseLive() ? await listLapsedAssociationCloses(conn) : [];
  const since = new Date(Date.now() - LAPSE_SCAN_DAYS * 24 * 60 * 60 * 1000);
  for (const id of await lapsedContactCloses(conn, since)) if (!ids.includes(id)) ids.push(id);
  // A promise kept on a DIRECT outbound-call proof (resolveCallback's, no
  // closed_by marker) whose call is no longer a settled non-spam call: it was
  // reprocessed to spam, or is back in a pass that may yet say so. Listed so
  // refreshFulfillment (keptOnCall) judges it again. Partial index
  // call_commitments_direct_call_proof_index (migration 20261010300000).
  // Independent of the association kill switch above.
  // Driven from the evidence side: outbound calls changed inside the scan
  // window (a reprocess rewrites updated_at; call_log_outbound_updated_at_index)
  // that are not settled non-spam, joined to the promises kept on them
  // through the partial index's expression. Never a walk of every proof.
  const direct = await conn.raw(
    `SELECT DISTINCT cc.call_log_id
       FROM call_log ev
       JOIN call_commitments cc ON (cc.fulfillment ->> 'record_id') = ev.id::text
        AND cc.status = 'fulfilled' AND (cc.fulfillment ->> 'record_type') = 'call_log' AND (cc.fulfillment ->> 'strength') = 'direct'
        AND (cc.fulfillment ->> 'kind') = 'outbound_call'
      WHERE ev.direction LIKE 'outbound%' AND ev.updated_at > ?
        AND COALESCE(ev.source, '') <> ?
        -- IS NOT TRUE, not NOT: a status NULL row with a recording waiting
        -- (adoption) makes the predicate NULL, and that row is unsettled too.
        -- Also recheck the connection / person-callback bar so a short human
        -- callback whose AMD or extraction later changes reopens promptly.
        AND ((${settledNonSpamCallbackSql("ev")}) IS NOT TRUE
          OR (CASE WHEN ev.metadata->>'callback_policy' = 'card' THEN (${cardLegSql('ev')})
            ELSE (${connectedOutboundCallSql('ev')} AND ${personCallBackSql('ev')}) END) IS NOT TRUE)`,
    [new Date(Date.now() - LAPSE_SCAN_DAYS * 24 * 60 * 60 * 1000), require("./voice-agent/relay-protocol").VOICE_RELAY_SANDBOX_SOURCE],
  );
  for (const r of direct?.rows || []) if (!ids.includes(r.call_log_id)) ids.push(r.call_log_id);
  // The AI check's closes (call-promise-ai-close.js) are read again on a bounded schedule rather than by a field
  // list: the oldest-read few, whose re-judge re-runs the evidence path that admitted them.
  for (const id of await require("./call-promise-ai-close").listRecheckCallIds(conn)) if (!ids.includes(id)) ids.push(id);
  return ids;
}
async function listLapsedAssociationCloses(conn) {
  // The recent automatic closes first (a handful, off the partial index
  // call_commitments_evidence_closed_idx — closed_by inlined as a constant so
  // the planner can match it), then each joined to its visit or customer by
  // the native uuid — a text-cast join would defeat the
  // primary-key index and scan both tables on every watchdog run. The cast is
  // guarded by the record type, so another kind of record id never reaches it.
  const rows = await conn.raw(
    `WITH closes AS MATERIALIZED (
       SELECT cc.call_log_id, cc.kind, cc.channel, cc.description, cc.fulfillment, cc.due_at, cc.due_type
         FROM call_commitments cc
        WHERE cc.human_state IS NULL AND cc.status IN ('fulfilled', 'dismissed')
          AND (cc.fulfillment ->> 'closed_by') = '${CLOSED_BY_EVIDENCE}'
          AND ${closedAtSql('cc')} > ?
     )
     SELECT DISTINCT cc.call_log_id
       FROM closes cc
       JOIN call_log cl ON cl.id = cc.call_log_id
       LEFT JOIN scheduled_services ss ON ss.id = CASE WHEN (cc.fulfillment ->> 'record_type') = 'scheduled_service' THEN (cc.fulfillment ->> 'record_id')::uuid END
       LEFT JOIN customers cu ON cu.id = CASE WHEN (cc.fulfillment ->> 'kind') = ? THEN (cc.fulfillment ->> 'record_id')::uuid END
       -- Keyed by the proof's own record id: no evidence finder ever records a sandbox call.
       LEFT JOIN call_log ev ON ev.id = (CASE WHEN (cc.fulfillment ->> 'record_type') = 'call_log' THEN (cc.fulfillment ->> 'record_id')::uuid END)
       -- A person's text that a model judged kept the promise: the same, by id.
       LEFT JOIN sms_log sw ON sw.id = (CASE WHEN (cc.fulfillment ->> 'record_type') = 'sms_log' AND (cc.fulfillment ->> 'kind') = '${PERSON_CONTACT_KIND}' THEN (cc.fulfillment ->> 'record_id')::uuid END)
      WHERE ((cc.fulfillment ->> 'judged_customer_id') IS DISTINCT FROM cl.customer_id::text
          -- A close an earlier version wrote on evidence that does not match
          -- the promise's kind: a visit booked or done keeps only a scheduling
          -- promise (never an estimate, a text, a callback or an "other"), and
          -- the customer phoning in keeps no Waves promise at all. Reopened
          -- here, so a wrong close does not wait for its own call to be opened.
          OR ((cc.fulfillment ->> 'kind') IN ('appointment_booked', 'visit_completed')
              AND cc.kind NOT IN ('schedule_visit', 'technician_follow_up'))
          OR ((cc.fulfillment ->> 'kind') = 'inbound_call' AND cc.kind IS DISTINCT FROM 'call_back')
          -- An estimate keeps an estimate promise only: never a callback, never an
          -- "other" promise.
          OR ((cc.fulfillment ->> 'kind') = 'estimate_sent' AND cc.kind IN ('callback', 'other'))
          -- An "other" promise's close rests on a text or a call (deterministic
          -- proof or a model-judged person contact); the promise's CURRENT channel
          -- must still allow that medium (otherPromiseMedia's SQL twin), so a
          -- reprocess to email, or to the other medium, reopens it.
          OR (cc.kind = 'other' AND (cc.fulfillment ->> 'kind') = 'sms_sent' AND (cc.fulfillment ->> 'basis') LIKE 'text\\_sent\\_to\\_caller%'
              AND NOT ${promiseMediumSql('text', 'proof')})
          OR (cc.kind = 'other' AND (cc.fulfillment ->> 'kind') = 'outbound_call' AND (cc.fulfillment ->> 'basis') LIKE 'outbound\\_call\\_to\\_caller%'
              AND NOT ${promiseMediumSql('call', 'proof')})
          OR (cc.kind = 'other' AND (cc.fulfillment ->> 'kind') = '${PERSON_CONTACT_KIND}' AND (cc.fulfillment ->> 'record_type') = 'sms_log'
              AND NOT ${promiseMediumSql('text', 'judge')})
          OR (cc.kind = 'other' AND (cc.fulfillment ->> 'kind') = '${PERSON_CONTACT_KIND}' AND (cc.fulfillment ->> 'record_type') = 'call_log'
              AND NOT ${promiseMediumSql('call', 'judge')})
          OR ((cc.fulfillment ->> 'record_type') = 'scheduled_service' AND (cc.fulfillment ->> 'basis') IS DISTINCT FROM 'ai_check'
              AND (ss.id IS NULL OR ss.status = ANY(?) OR ss.customer_id IS DISTINCT FROM cl.customer_id))
          -- A close resting on a call (the customer phoning in): the evidence
          -- call was relinked to another customer (or is gone), so it no
          -- longer proves this customer's promise. Only closes the portal made
          -- on association reach this scan (closes, closed_by above): a
          -- callback's DIRECT call proof carries no marker and never does.
          OR ((cc.fulfillment ->> 'record_type') = 'call_log'
              AND (ev.id IS NULL OR ((cc.fulfillment ->> 'judged_customer_id') IS NOT NULL AND ev.customer_id::text IS DISTINCT FROM (cc.fulfillment ->> 'judged_customer_id'))
                -- A close on a call a person placed to the caller (call_placed):
                -- it must still be a staff-bridge call that reached the customer
                -- (personCallBack's SQL twin, >= 60 s), or a reprocess that
                -- reads it as voicemail / invalid reopens the promise.
                -- ... and inside the association window (14 days from the promise
                -- call's end), as the resolver reads it.
                OR ((cc.fulfillment ->> 'kind') = 'outbound_call' AND (cc.fulfillment ->> 'basis') LIKE 'outbound\\_call\\_to\\_caller%'
                  AND ev.created_at > CASE
                    WHEN cl.bridged_at IS NOT NULL THEN cl.bridged_at + make_interval(secs => GREATEST(COALESCE(cl.duration_seconds, 0), 0))
                    WHEN cl.direction = 'inbound' THEN cl.created_at + make_interval(secs => GREATEST(COALESCE(cl.duration_seconds, 0), 0))
                    ELSE cl.created_at END + make_interval(days => ${ASSOCIATION_WINDOW_DAYS}))
                OR ((cc.fulfillment ->> 'kind') = 'outbound_call' AND (ev.direction IS DISTINCT FROM 'outbound'
                  OR (CASE WHEN ev.metadata->>'callback_policy' = 'card' THEN (${cardLegSql('ev')})
                    ELSE (${connectedOutboundCallSql('ev')} AND ${personCallBackSql('ev')}) END) IS NOT TRUE))
                -- A model-judged close on a person's call back: it must still
                -- be a call a person placed that reached the customer
                -- (personCallBack, read from the same extraction fields).
                OR ((cc.fulfillment ->> 'kind') = '${PERSON_CONTACT_KIND}'
                  AND (ev.direction IS DISTINCT FROM 'outbound' OR (${personCallBackSql('ev')}) IS NOT TRUE
                    -- ... and still say what the model read (a reprocess re-transcribes).
                    OR md5(COALESCE(ev.transcription, '')) IS DISTINCT FROM (cc.fulfillment ->> 'witness_md5')))))
          -- A close resting on an outbound call (plain, card, or model-judged)
          -- whose call has since been reprocessed to spam, or is back in a pass
          -- that may yet say spam: the resolvers no longer acquire it
          -- (settledNonSpamCallback), so the close is judged again.
          -- IS NOT TRUE, not NOT (codex #6271 r45): an adopted recording
          -- (status NULL, recording_sid set) makes the predicate NULL, and
          -- that row is unsettled too.
          OR ((cc.fulfillment ->> 'record_type') = 'call_log' AND (cc.fulfillment ->> 'kind') IN ('outbound_call', '${PERSON_CONTACT_KIND}')
              AND ev.id IS NOT NULL AND (${settledNonSpamCallbackSql('ev')}) IS NOT TRUE)
          -- ... or on a person's delivered text: gone, relinked to another
          -- customer, or no longer a text a person sent that was delivered.
          OR ((cc.fulfillment ->> 'kind') = '${PERSON_CONTACT_KIND}' AND (cc.fulfillment ->> 'record_type') = 'sms_log'
              AND (sw.id IS NULL OR sw.customer_id::text IS DISTINCT FROM (cc.fulfillment ->> 'judged_customer_id')
                OR sw.direction IS DISTINCT FROM 'outbound'
                OR (${operatorReplySql('sw')} AND ${smsDeliveredSql('sw')}) IS NOT TRUE
                OR md5(COALESCE(sw.message_body, '')) IS DISTINCT FROM (cc.fulfillment ->> 'witness_md5')))
          OR ((cc.fulfillment ->> 'kind') = ?
              AND (cu.id IS NULL OR cu.pipeline_stage IS DISTINCT FROM 'churned' OR cu.churned_at IS NULL OR cu.id IS DISTINCT FROM cl.customer_id))
          -- ISO-Z text both sides (the stored proof's matched_at), so a
          -- stored value that is not a timestamp can never fail the scan.
          OR ((cc.fulfillment ->> 'kind') IS DISTINCT FROM ? AND cc.due_at IS NOT NULL AND cc.due_type IS DISTINCT FROM 'deadline'
              AND (cc.fulfillment ->> 'matched_at') <= to_char(cc.due_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')))`,
    [new Date(Date.now() - LAPSE_SCAN_DAYS * 24 * 60 * 60 * 1000).toISOString(), CUSTOMER_LEFT, SLOT_OFF_BOOKS_STATUSES, CUSTOMER_LEFT, CUSTOMER_LEFT],
  );
  return (rows?.rows || []).map((r) => r.call_log_id);
}

// ── Queue reads (the Owed tab, Customer 360, the lead card, the bell) ─────
// A Waves promise with no stated due time is still owed promptly. The
// implicit deadline per kind preserves what the lanes this queue takes
// over from already enforced, so handing a promise to the pager never
// loosens it: an estimate is owed within 24 hours (the promised-estimate
// watcher's grace), a report or paperwork within 24 hours too (owner
// 2026-12-28), a callback by the end of the call's ET day (the
// end-of-day unworked digest), a confirmation within
// OVERDUE_IMPLICIT_DAYS. Every other promise has a date too (owner
// 2026-12-30, "there needs to be a due date"): a technician follow-up within
// 24 hours, a visit to schedule and anything else within OVERDUE_IMPLICIT_DAYS.
// Only a promised reschedule link has none: its own worker sends it. The
// clock starts at the call for an AI row and at
// the moment it was recorded for a human one (a promise the office adds to
// a weeks-old call is not overdue the instant it is typed).
// `effectiveDueSql` is the same rule for the queue's SQL ordering.
const OVERDUE_IMPLICIT_DAYS = 3;
const OVERDUE_IMPLICIT_ESTIMATE_HOURS = 24;
const DAY_KINDS = ['send_estimate', 'send_report', 'send_paperwork', 'technician_follow_up'];
const PROMPT_KINDS = new Set([...DAY_KINDS, 'send_appointment_confirmation', 'callback', 'schedule_visit', 'other']);

// The first ET midnight after `date`.
function endOfETDay(date) {
  return parseETDateTime(`${etDateString(addETDays(date, 1))}T00:00`);
}

function implicitDueAt(row) {
  if (row.party !== 'waves' || !PROMPT_KINDS.has(row.kind)) return null;
  const basis = row.source === 'human' ? row.created_at : (row.call_started_at || row.created_at);
  const from = basis ? new Date(basis) : null;
  if (!from || Number.isNaN(from.getTime())) return null;
  if (DAY_KINDS.includes(row.kind) || row.owner_only) return new Date(from.getTime() + OVERDUE_IMPLICIT_ESTIMATE_HOURS * 60 * 60 * 1000);
  // A callback card's staffed deadline; a card left undated (calendar or
  // configuration failure at preparation) keeps the legacy implicit
  // deadline — the end of the call's ET day — so it stays in the reminder
  // lane instead of waiting for someone to open the queue.
  if (row.kind === 'callback') return require('./callback-cards').enabled()
    ? (row.callback_due_at ? new Date(row.callback_due_at) : endOfETDay(from)) : endOfETDay(from);
  return new Date(from.getTime() + OVERDUE_IMPLICIT_DAYS * 24 * 60 * 60 * 1000);
}

// The moment a promise becomes overdue: the stated due time, else the
// implicit one; a snoozed callback card waits for the later of that and
// its snooze; a promise whose visit is booked waits for the end of that day
// (promise-visit-done.js). effectiveDueSql is the same rule in SQL.
function overdueAt(row) {
  const visitDay = row.fulfillment?.visit_due_at;
  if (visitDay) return new Date(visitDay);
  const due = row.due_at ? new Date(row.due_at) : implicitDueAt(row);
  if (!due) return null;
  const snoozed = row.snoozed_until && require('./callback-cards').enabled() ? new Date(row.snoozed_until) : null;
  return snoozed && snoozed.getTime() > due.getTime() ? snoozed : due;
}

function isOverdue(row, now = new Date()) {
  if (!row || row.party === 'customer' || row.status !== 'open' || row.human_state === 'dismissed') return false;
  const due = overdueAt(row);
  return !!due && due.getTime() < now.getTime();
}

// isOverdue's deadline as SQL over a call_commitments alias and its
// call_log alias: the stated due time, else the implicit one, else NULL.
// Static SQL — every value is a constant from this module.
function effectiveDueSql(cc = 'cc', cl = 'cl') {
  const basis = `CASE WHEN ${cc}.source = 'human' THEN ${cc}.created_at ELSE ${cl}.created_at END`;
  const promptKinds = [...PROMPT_KINDS].map((k) => `'${k}'`).join(', ');
  const cardsEnabled = require('./callback-cards').enabled();
  const legacyCallbackDue = `(((${basis}) AT TIME ZONE 'America/New_York')::date + 1)::timestamp AT TIME ZONE 'America/New_York'`;
  // An undated card keeps the legacy implicit deadline (implicitDueAt).
  const callbackDue = cardsEnabled ? `COALESCE(${cc}.callback_due_at, ${legacyCallbackDue})` : legacyCallbackDue;
  const deadline = `CASE WHEN ${cc}.fulfillment ->> 'visit_due_at' IS NOT NULL THEN (${cc}.fulfillment ->> 'visit_due_at')::timestamptz`
    + ` WHEN ${cc}.due_at IS NOT NULL THEN ${cc}.due_at`
    + ` WHEN ${cc}.party <> 'waves' THEN NULL`
    + ` WHEN ${cc}.kind IN (${DAY_KINDS.map((k) => `'${k}'`).join(', ')}) THEN (${basis}) + interval '${OVERDUE_IMPLICIT_ESTIMATE_HOURS} hours'`
    + ` WHEN ${ownerOnlySql(cc)} THEN (${basis}) + interval '${OVERDUE_IMPLICIT_ESTIMATE_HOURS} hours'`
    + ` WHEN ${cc}.kind = 'callback' THEN ${callbackDue}`
    + ` WHEN ${cc}.kind IN (${promptKinds}) THEN (${basis}) + interval '${OVERDUE_IMPLICIT_DAYS} days'`
    + ' ELSE NULL END';
  if (!cardsEnabled) return deadline;
  // A snoozed callback card is owed when the snooze ends, not before: the
  // same rule isOverdue applies, so the queue order, the overdue flag and
  // the watchdog agree. Only callback cards carry snoozed_until; a NULL
  // deadline stays NULL (GREATEST of a NULL deadline and NULL is NULL).
  return `GREATEST((${deadline}), CASE WHEN (${deadline}) IS NULL THEN NULL ELSE ${cc}.snoozed_until END)`;
}

// An untouched AI row a LATER commitments pass no longer detected: kept for
// the audit trail, labelled stale by the panel, never live work — not in
// the queue, not a bell, and not a reason for the legacy watcher to stand
// down. "Later pass" means a pass that demonstrably COMPLETED its
// commitments step on this call — some row of the call carries a higher
// last_seen_generation — never the call's processing_generation, which
// advances the moment a reprocess claims the row (r15): a reprocess that
// times out or fails before recording commitments must not hide the
// promises the last good pass found. (A later pass that detected nothing
// at all leaves the earlier rows live — the safe direction.) A
// human-confirmed or edited row is the office's call and never stale.
// Static SQL; `cc` is the call_commitments alias of the enclosing query.
function staleAiRowSql(cc = 'cc') {
  return `(${cc}.human_state IS NULL AND ${cc}.source = 'ai' AND ${cc}.last_seen_generation IS NOT NULL AND ${cc}.last_seen_generation < (SELECT MAX(later.last_seen_generation) FROM call_commitments later WHERE later.call_log_id = ${cc}.call_log_id))`;
}

// Pure, exported for the watchdog tests.
function selectOverdue(rows, { now = new Date() } = {}) {
  return (rows || []).filter((r) => isOverdue(r, now));
}

// The customer / lead / phone scope of a commitments read, over the `cl`
// call_log alias. Shared by the queue query and callback preparation so a
// filtered read prepares exactly the rows it returns.
// `phone`: matches the CONTACT number of the promise's own call — the
// dialed number on an outbound call, the caller ID on an inbound one (the
// same rule contactPhoneOf applies) — for a caller with no customerId/leadId
// yet (the promise-chaser bell's own case: a lead calling back before any
// link exists).
function scopeCommitmentRows(builder, { customerId = null, leadId = null, leadSid = null, phone = null } = {}) {
  if (customerId) builder.where('cl.customer_id', customerId);
  if (leadId) {
    builder.where(function leadScope() {
      this.whereRaw("cl.metadata ->> 'lead_id' = ?", [String(leadId)]);
      // A relay call that REUSED an existing lead leaves leads.twilio_call_sid
      // on the original call and stamps itself relay_lead_id (capture_lead).
      this.orWhereRaw("cl.metadata ->> 'relay_lead_id' = ?", [String(leadId)]);
      if (leadSid) this.orWhere('cl.twilio_call_sid', leadSid);
    });
  }
  // The contact number of the promise's own call (dialed number outbound,
  // caller ID inbound), matched by this file's own phoneWhere digits rule.
  if (phone) phoneWhere(builder, "CASE WHEN cl.direction LIKE 'outbound%' THEN cl.to_phone ELSE cl.from_phone END", phone);
  return builder;
}

// `prepare`: the staff queue and the reminder scan initialize undated
// callback cards (deadline, default owner, audit row) as they read; every
// other caller — the Intelligence Bar's read-only tool, the integrations
// worker — gets a pure read and sees whatever those paths persisted.
// A call that is not a customer or prospect: a vendor or partner (disposition vendor_logged, which a job applicant
// shares), a spam call (spam_discarded), or one whose valid extraction says the
// caller is a job applicant. A promise made on it stays on the Owed tab, but the promise-chaser bell, the follow-up
// SLA pager and the overdue watchdog do not page for it (owner 2026-11-04). Over a
// call_log alias; no bare question mark (a knex raw would read it as a binding).
const quietCallSql = (cl = 'cl') => `(COALESCE(${cl}.disposition, '') IN ('vendor_logged', 'spam_discarded')
  OR (${cl}.v2_extraction_status = 'valid' AND ${cl}.ai_extraction_enriched->>'call_nature' = 'job_applicant'))`;

// What the promise pagers (promise-chaser bell, follow-up SLA pager, overdue watchdog) page for, from a page of
// listOpenCommitments rows: a promise on a vendor, spam or applicant call (the row's quiet_call) is left out.
// The Owed tab reads listOpenCommitments directly and keeps every promise.
const pagerRows = (rows) => rows.filter((r) => !r.quiet_call);

async function listOpenCommitments(conn, { party = null, kind = null, kinds = null, customerId = null, leadId = null, phone = null, limit = 100, offset = 0, includeHints = true, prepare = false, now = new Date(), activeSince = null, customerScope = null, search, withBooked } = {}) {
  let leadSid = null;
  if (leadId) {
    // No local catch: a failed lookup must reach the route's error handler
    // (a SID-only linked call would otherwise read as nothing owed — Codex
    // #3725 r18 P2).
    const lead = await conn('leads').where({ id: leadId }).first('twilio_call_sid');
    leadSid = lead?.twilio_call_sid || null;
  }
  // Preparation happens on the FIRST page only: a deadline installed
  // between pages re-sorts the queue under a walker's offset (Load more,
  // the watchdog scan) and would skip rows or repeat them. Later pages read
  // the snapshot the first page established; the next first-page read
  // prepares whatever arrived meanwhile.
  if (prepare && !(Number(offset) > 0)) await require('./callback-cards').prepareCallbackCards(conn, { customerId, leadId, leadSid, customerScope });
  const rows = await conn('call_commitments as cc')
    .join('call_log as cl', 'cl.id', 'cc.call_log_id')
    .leftJoin('customers as cu', 'cu.id', 'cl.customer_id')
    .where('cc.status', 'open')
    .whereRaw(`NOT ${staleAiRowSql('cc')}`)
    .modify((b) => {
      if (['waves', 'customer'].includes(party)) b.where('cc.party', party);
      // Additive: kinds (a list) pushes a multi-kind filter into the QUERY
      // itself, page and limit both — a caller scanning for one of several
      // kinds on a shared/long-lived number must not have those rows
      // crowded out of every LIMIT-bounded page by unrelated kinds it will
      // only discard client-side anyway (Codex #5019 r10 P2). kind (single)
      // is unchanged for every existing caller.
      const kindFilter = kinds && kinds.length ? kinds : (kind ? [kind] : null);
      if (kindFilter) b.whereIn('cc.kind', kindFilter);
      scopeCommitmentRows(b, { customerId, leadId, leadSid, phone });
      // customerScope: a subquery of customer ids (a technician login's own customers, GATE_TECH_LOGIN_PRIVACY).
      if (customerScope) b.whereIn('cl.customer_id', customerScope);
      // search: { text, phones }, the words typed on the Promises screen.
      require('./commitment-search').applyCommitmentSearch(b, search);
      if (!includeHints) b.whereNull('cc.fulfillment');
      // withBooked: the staff list and the overdue checks also want a promise whose visit is booked and not done yet.
      // Every other reader means "not booked".
      if (!withBooked) b.whereRaw(`NOT ${visitBookedSql('cc')}`);
      // activeSince (the follow-up pager): only promises made, dated or
      // snoozed since then — a large historical backlog must not page
      // recent work out of the scan.
      if (activeSince) b.where(function recent() {
        this.where('cl.created_at', '>=', activeSince).orWhere('cc.created_at', '>=', activeSince)
          .orWhere('cc.due_at', '>=', activeSince).orWhere('cc.snoozed_until', '>=', activeSince);
      });
    })
    // Overdue first — by the SAME rule isOverdue applies (the stated due
    // time, else the per-kind implicit deadline, in the past) — then
    // soonest EFFECTIVE due (a callback owed by tonight ahead of an
    // estimate owed tomorrow morning; undated scheduling rows last), then
    // oldest call.
    // cc.id last: a page boundary between rows tied on deadline and call
    // (several undated promises from one call) must fall the same way on
    // every offset query, or Load more / the watchdog scan would duplicate
    // one row and skip another (Codex #3725 r19 P2).
    .orderByRaw(`CASE WHEN cc.party = 'waves' AND (${effectiveDueSql('cc', 'cl')}) < NOW() THEN 0 ELSE 1 END, (${effectiveDueSql('cc', 'cl')}) ASC NULLS LAST, cl.created_at ASC, cc.id ASC`)
    // 200 rows per page + one probe row the route uses to say has_more.
    .limit(Math.max(1, Math.min(201, Number(limit) || 100)))
    .offset(Math.max(0, Number(offset) || 0))
    .select(
      'cc.*',
      'cl.twilio_call_sid', 'cl.created_at as call_started_at', 'cl.direction', 'cl.from_phone', 'cl.to_phone',
      conn.raw("NULLIF(cl.metadata->'gpt_live'->>'callback_phone', '') as phone"),
      'cl.customer_id', 'cu.first_name as customer_first_name', 'cu.last_name as customer_last_name', 'cu.phone as customer_phone',
      conn.raw(`${quietCallSql('cl')} as quiet_call`),
      conn.raw(`${ownerOnlySql('cc')} as owner_only`),
    );
  // Only whether the caller's number is the customer's own leaves here, never the number on file.
  return rows.map(({ customer_phone: onFile, ...r }) => ({ ...normalizeRow(r), overdue: isOverdue(r, now), effective_due_at: overdueAt(r),
    phone_on_file: Boolean(phoneDigits(onFile)) && phoneDigits(onFile) === phoneDigits(r.phone || contactPhoneOf(r)) }));
}

// The Waves promises the portal closed on its own in the last `days` days,
// newest first: kept on association proof or dismissed because the customer
// left (PROMISE_EVIDENCE_CLOSE), or expired by the nightly age-out
// (promise-age-out.js). The Owed tab lists them with the stored proof and a
// Reopen; a promise reopened (open again) or dismissed by a person drops
// out. Call rows only (an inner join on call_log).
// Pages of `limit` (at most 100) walk back from `before` ({ at, id }, the
// last row of the page before — a position, not an offset, so a Reopen or a
// new close between pages never skips or repeats a row); `next` is the
// cursor for the page after, null on the last page.
const AUTO_CLOSED_LIMIT = 100;
async function listAutoClosedCommitments(conn, { days = 7, limit = AUTO_CLOSED_LIMIT, before = null, customerScope = null } = {}) {
  const since = new Date(Date.now() - Math.max(1, Math.min(30, Number(days) || 7)) * 24 * 60 * 60 * 1000);
  const pageSize = Math.max(1, Math.min(AUTO_CLOSED_LIMIT, Number(limit) || AUTO_CLOSED_LIMIT));
  // When the portal closed it (storedProof's closed_at, a JS instant, so the
  // cursor round-trips exactly) — never updated_at, which a reprocess rewrites.
  const position = closedAtSql('cc');
  const rows = await conn('call_commitments as cc')
    .join('call_log as cl', 'cl.id', 'cc.call_log_id')
    .leftJoin('customers as cu', 'cu.id', 'cl.customer_id')
    .whereNotNull('cc.call_log_id')
    .where('cc.party', 'waves')
    .whereRaw(`${position} >= ?`, [since.toISOString()])
    .whereRaw("cc.human_state IS DISTINCT FROM 'dismissed'")
    .whereRaw(`NOT ${staleAiRowSql('cc')}`)
    // Closed by the portal on its own: this file's association close or
    // customer-left dismissal (the CLOSED_BY_EVIDENCE marker), or the nightly
    // age-out's dismissal (its own marker) — never another writer's.
    .whereIn('cc.status', ['fulfilled', 'dismissed'])
    .whereRaw("cc.fulfillment ->> 'closed_by' IN (?, ?)", [CLOSED_BY_EVIDENCE, require('./promise-age-out').CLOSED_BY_AGE_OUT])
    .modify((q) => { if (customerScope) q.whereIn('cl.customer_id', customerScope); })
    .modify((q) => { if (before) q.whereRaw(`(${position}, cc.id) < (?, ?::uuid)`, [new Date(before.at).toISOString(), before.id]); })
    .orderByRaw(`${position} DESC, cc.id DESC`)
    // One row past the page says whether another follows.
    .limit(pageSize + 1)
    .select(
      'cc.*', 'cl.twilio_call_sid', 'cl.created_at as call_started_at', 'cl.direction', 'cl.from_phone', 'cl.to_phone',
      'cl.customer_id', 'cu.first_name as customer_first_name', 'cu.last_name as customer_last_name',
    );
  const last = rows.length > pageSize ? rows[pageSize - 1] : null;
  const lastProof = last && (typeof last.fulfillment === 'string' ? JSON.parse(last.fulfillment) : last.fulfillment);
  return {
    commitments: rows.slice(0, pageSize).map(normalizeRow),
    next: last ? { at: new Date(lastProof.closed_at).toISOString(), id: last.id } : null,
  };
}

// Which of these commitment ids are still LIVE work right now — open, not
// dismissed, and not gone stale (a reprocess that finished after the
// snapshot and no longer detects the row: the same predicate that keeps it
// out of the queue). The watchdog re-checks its snapshot immediately
// before paging, so a promise the office settled — or a pass withdrew —
// while the scan was refreshing never rings.
async function stillOpenIds(conn, ids, { now = new Date() } = {}) {
  if (!ids?.length) return new Set();
  const rows = await conn('call_commitments as cc')
    .join('call_log as cl', 'cl.id', 'cc.call_log_id')
    .whereIn('cc.id', ids)
    .where('cc.status', 'open')
    .whereRaw("cc.human_state IS DISTINCT FROM 'dismissed'")
    .whereRaw(`NOT ${staleAiRowSql('cc')}`)
    .modify((q) => {
      if (require('./callback-cards').enabled()) q.whereRaw(
        "(cc.kind <> 'callback' OR cc.party <> 'waves' OR cc.snoozed_until IS NULL OR cc.snoozed_until <= ?)", [now]);
    })
    .select('cc.id');
  return new Set(rows.map((r) => r.id));
}

// ── The AI phone assistant's own promises ────────────────────────────────
// Relay calls never go through processRecording, so Sandy's "someone will
// call you back" existed only in the transcript. The session's close writes
// the scrubbed transcript; this reads the AGENT lines of that text (never
// the raw turns) and records a commitment for each promise it finds. The
// capture_lead tool's own verdict on the estimate (queued or refused) is
// the stronger signal and outranks the wording.
// English AND Spanish: a caller who chose Spanish on the keypad hears the
// model and the deterministic closes (relay-language COPY.es — "le
// devolverá la llamada", "se comunicará con usted", "le dé seguimiento")
// in Spanish, and those promises are owed just the same. Accented letters
// are not \\w, so the Spanish alternatives end without a trailing \\b.
const RELAY_PROMISE_PATTERNS = Object.freeze([
  { kind: 'callback', re: /\b(call(?:ing)? you back|give you a call( back)?|get back to you|reach out to you|follow(?:s|ing)? up with you|team member will follow up|someone will follow up|(?:a )?note for the team to follow up|team to follow up|will follow up (?:with you )?(?:shortly|as soon as possible|first thing|when the office opens))\b/i },
  { kind: 'callback', re: /\b(le devolver(?:á|a|emos) la llamada|devolverle la llamada|se comunicar(?:á|a|án) con usted|nos comunicar(?:emos|íamos) con usted|le llamar(?:á|a|emos|án)(?: de vuelta)?|le regresar(?:á|a|emos) la llamada|nos pondremos en contacto|se pondr(?:á|a|án) en contacto con usted|le d(?:é|e|ar(?:á|a|án|emos)) seguimiento|dar(?:á|a|án|emos)? seguimiento a (?:esto|su))/i },
  { kind: 'send_estimate', re: /\b(written estimate|send (?:you )?(?:an?|the|your) (?:written )?(?:estimate|quote)|(?:estimate|quote) (?:usually )?(?:goes|will go|will be sent|is sent) out|email (?:you )?(?:an?|the|your) (?:estimate|quote))\b/i },
  { kind: 'send_estimate', re: /\b((?:le )?(?:enviar|mandar)(?:é|emos|á|án|le|emos)?(?: a usted)? (?:un|una|el|la|su) (?:presupuesto|cotizaci(?:ó|o)n)(?: por escrito)?|(?:presupuesto|cotizaci(?:ó|o)n)(?: por escrito)? (?:se (?:le )?(?:enviar(?:á|a)|env(?:í|i)a)|(?:le )?llegar(?:á|a)|(?:normalmente )?sale)|(?:presupuesto|cotizaci(?:ó|o)n) por escrito)/i },
]);
const RELAY_EXTRACTOR_VERSION = 'relay-v1';

// The phrase has to be an AFFIRMATIVE promise. "Would you like me to call
// you back?" is an offer and "I can't send you an estimate yet" a refusal;
// both contain the pattern and neither is work the office owes (Codex
// #3725 r16 P2). The check runs on the CLAUSE that carries the match —
// sentences, and ", but" / "pero" splits — so "I can't send the estimate
// yet, but someone will call you back" still records the callback.
const RELAY_NON_PROMISE_RE = /\b(can(?:'|’)?t|cannot|can not|won(?:'|’)?t|will not|not able|unable|not be able|not going to|no puedo|no podemos|no podr(?:é|e|á|a|emos|án|an)|no (?:le |se )?(?:va|vamos|voy) a|would you like|do you want|want me to|shall i|should i|quiere que|quisiera que|le gustar(?:í|i)a|desea que)\b/i;
function relayClauses(line) {
  return String(line).split(/(?<=[.!?])\s+|,?\s+(?:but|pero)\s+/i).map((c) => c.trim()).filter(Boolean);
}
function isAffirmativePromise(clause) {
  return !/\?\s*$/.test(clause) && !clause.startsWith('¿') && !RELAY_NON_PROMISE_RE.test(clause);
}
function affirmativeRelayHit(line, re) {
  // The first clause that matches AND is affirmative: "Would you like me to
  // call you back? Someone will follow up tomorrow." rejects the offer and
  // still records the promise that follows it (Codex #3725 r17 P2).
  const clause = relayClauses(line).find((c) => re.test(c) && isAffirmativePromise(c));
  return clause ? line : null;
}

// capture_lead's spoken expectation for the estimate ('about_15_minutes'
// when the office is open; 'when_office_opens' / 'as_soon_as_possible'
// otherwise). Only the 15-minute wording names a time the caller can hold
// Waves to; the other two carry no timestamp and keep the implicit window.
const RELAY_ESTIMATE_DUE_MS = { about_15_minutes: 15 * 60 * 1000 };

// `estimatePromisedAt` is when capture_lead spoke the expectation ("about
// 15 minutes"): the deadline runs from that instant, not from the close of
// a conversation that may have gone on for minutes afterwards.
function deriveRelayCommitments({ transcript = '', estimateQueued = null, estimateExpectation = null, estimatePromisedAt = null, now = new Date() } = {}) {
  const promisedAt = estimatePromisedAt && !Number.isNaN(new Date(estimatePromisedAt).getTime()) ? new Date(estimatePromisedAt) : now;
  const agentLines = String(transcript || '')
    .split('\n')
    .filter((l) => l.startsWith('Agent: '))
    .map((l) => l.slice('Agent: '.length).trim())
    .filter(Boolean);
  const items = [];
  for (const { kind, re } of RELAY_PROMISE_PATTERNS) {
    let hit = null;
    for (const line of agentLines) { hit = affirmativeRelayHit(line, re); if (hit) break; }
    if (!hit) continue;
    // The tool refused the estimate (missing fields / could not queue): the
    // prompt tells Sandy not to promise one, and a stray phrase is not an
    // obligation the office can act on.
    if (kind === 'send_estimate' && estimateQueued === false) continue;
    const dueMs = kind === 'send_estimate' ? RELAY_ESTIMATE_DUE_MS[estimateExpectation] : null;
    items.push({
      party: 'waves',
      kind,
      description: kind === 'callback'
        ? 'Call the caller back (promised by the AI phone assistant)'
        : 'Send the caller a written estimate (promised by the AI phone assistant)',
      channel: kind === 'callback' ? 'call' : 'unknown',
      due_at: dueMs ? new Date(promisedAt.getTime() + dueMs).toISOString() : null,
      due_basis: dueMs ? 'stated' : null,
      confidence: kind === 'send_estimate' && estimateQueued === true ? 0.95 : 0.75,
      evidence: [{ quote: hit.slice(0, 300), speaker: 'agent' }],
      origin: 'relay',
    });
  }
  if (estimateQueued === true && !items.some((i) => i.kind === 'send_estimate')) {
    const dueMs = RELAY_ESTIMATE_DUE_MS[estimateExpectation];
    items.push({
      party: 'waves',
      kind: 'send_estimate',
      description: 'Send the caller a written estimate (queued by the AI phone assistant)',
      channel: 'unknown',
      due_at: dueMs ? new Date(promisedAt.getTime() + dueMs).toISOString() : null,
      due_basis: dueMs ? 'stated' : null,
      confidence: 0.9,
      evidence: [],
      origin: 'relay_tool',
    });
  }
  return items;
}

// Called from the relay session's end() after its reconcile UPDATE landed.
// Relay rows have no processing_token; the session-owner fence below
// protects their commitment transaction. Never throws.
function relayClaimOwner(metadata) {
  try {
    const meta = typeof metadata === 'string' ? JSON.parse(metadata) : (metadata || {});
    const owner = meta?.relay_session_claim_owner;
    return owner == null ? null : String(owner);
  } catch {
    return null;
  }
}

// `sessionKey` is the closing session's claim nonce. The reconcile UPDATE
// that precedes this call is owner-fenced, but a replacement socket can take
// the claim between that UPDATE and this write; the row is therefore locked
// and its owner re-checked in the SAME transaction as the upsert, so a
// superseded conversation's promises never reach the Owed queue. A NULL
// owner is an unclaimed row (an unverified session still records its own
// honest promises); only a FOREIGN owner refuses.
async function recordRelayCommitments(conn, { callSid, transcript, estimateQueued = null, estimateExpectation = null, estimatePromisedAt = null, sessionKey = null } = {}) {
  const summary = { found: 0, written: 0 };
  try {
    if (!callSid) return summary;
    return await conn.transaction(async (trx) => {
      // Same lock-order requirement as upsertCommitments (see its own doc
      // comment, and reschedule-link-promises.js's module comment): this
      // transaction locks call_log FOR UPDATE below, then reaches
      // upsertCommitments, which locks call_commitments — the advisory lock
      // has to come first, before either. callLogId is not known until
      // call_log is read, so an unlocked pre-read gets the id the advisory
      // lock needs before the locked (FOR UPDATE) read that actually reads
      // this transaction's working snapshot (codex #4293 P1, this round).
      const pre = await trx('call_log').where({ twilio_call_sid: callSid }).first('id');
      if (!pre) return summary;
      await require('../utils/triage-locks').lockTriageCall(trx, pre.id);
      const call = await trx('call_log').where({ twilio_call_sid: callSid }).forUpdate().first('id', 'metadata', 'source', 'call_outcome');
      if (!call) return summary;
      // A voice-agent sandbox call is a test: a promise Sandy makes on it
      // must never become office work in the Owed queue.
      if (call.source === require('./voice-agent/relay-protocol').VOICE_RELAY_SANDBOX_SOURCE) return { ...summary, sandbox: true };
      if (sessionKey) {
        const owner = relayClaimOwner(call.metadata);
        if (owner && owner !== String(sessionKey)) return { ...summary, superseded: true };
      }
      // Segment-backed calls must derive evidence from this locked snapshot.
      // A late socket may have read an earlier expectation under the SAME
      // owner; ownership alone does not make that pre-read current.
      const metadata = typeof call.metadata === 'string' ? JSON.parse(call.metadata) : (call.metadata || {});
      if (Array.isArray(metadata.relay_segments) && metadata.relay_segments.length) {
        // A late append must have the same durable eligibility as normal
        // finalization: handled calls, or a real transfer/reconnect salvage.
        const eligible = ['ai_handled', 'ai_transferred'].includes(call.call_outcome)
          || (call.call_outcome === 'voicemail' && (metadata.relay_handoff || Number(metadata.relay_reconnects) > 0));
        if (!eligible) return summary;
        const { segmentsText, latestPromises } = require('./voice-agent/relay-segments');
        transcript = segmentsText(metadata.relay_segments);
        const estimate = latestPromises(metadata.relay_segments).find((p) => p.kind === 'send_estimate');
        estimateQueued = estimate ? estimate.verdict : null;
        estimateExpectation = estimate?.expectation || null;
        estimatePromisedAt = estimate?.at || null;
      }
      const items = deriveRelayCommitments({ transcript, estimateQueued, estimateExpectation, estimatePromisedAt })
        .map((item) => ({ ...item, evidence: anchorEvidence(item.evidence, { transcript }) }));
      summary.found = items.length;
      if (!items.length) return summary;
      const result = await upsertCommitments(trx, call.id, items, { generation: null, extractorVersion: RELAY_EXTRACTOR_VERSION });
      summary.written = result.written;
      // A late relay pass re-upserting an unreviewed callback clears its
      // prepared deadline (the upsert's callback_due_at reset): prepare it
      // again here, in the same transaction, the way recordCallCommitments
      // does, so no pure consumer sees a dated card turn undated.
      if (result.written && require('./callback-cards').enabled()) await require('./callback-cards').prepareCallbackCards(trx, { callId: call.id });
      return summary;
    });
  } catch (err) {
    logger.warn(`[call-commitments] relay commitments not recorded for ${callSid ? String(callSid).slice(0, 2) + '…' + String(callSid).slice(-6) : 'n/a'}: ${err.message}`);
    return { ...summary, error: err.message };
  }
}

// ── Human corrections ──────────────────────────────────────────────────────
const HUMAN_ACTIONS = new Set(['confirm', 'dismiss', 'fulfill', 'reopen', 'edit']);

// `renewalAudit`: a callback card's reopen, or an edit that changes the
// obligation, moves the evidence boundary fulfillment refresh honours
// (obligationRenewedAt reads the audited callback_reopen / callback_edit
// events). The card action path (callback-cards.actOnCallback) records
// those events itself and passes false; every other caller — the generic
// PATCH while the card gate is off, SMS actions — gets them recorded here,
// so a card reopened after a gate rollback is not closed again by the
// conversation that fulfilled it before.
async function applyHumanUpdate(conn, id, { action, description, due_at, note, reviewedBy, ending = null, dueType = 'floor', renewalAudit = true, expectedAt = null } = {}) {
  if (!HUMAN_ACTIONS.has(action)) throw Object.assign(new Error(`Unknown commitment action: ${action}`), { status: 400 });
  // The row update and its renewal boundary commit together: a refresh
  // running between them would close a reopened callback on the old
  // conversation, and a failed audit insert would leave the boundary
  // missing for good. Callers that pass the plain connection get one
  // transaction here; a caller's own transaction is reused as is.
  // A dismiss or fulfill recorded straight on the ledger is an explicit
  // office verdict for a send_reschedule_link commitment (see the branch
  // below) — reconciling the promise's own outbox rows has to land in the
  // SAME transaction as this status flip, or an office Reopen racing in
  // right after could read the commitment as open again before that
  // reconciliation ever ran (reschedule-link-promises.retireAttemptsOnLedgerVerdict's
  // own doc comment has the full reasoning). Gated on renewalAudit for the
  // same reason as the reopen/edit case above, not because the flag means
  // anything for this kind: settleParkedPromiseCard already runs inside its
  // OWN transaction and passes renewalAudit: false specifically so this
  // never opens a second, nested one around a connection its caller already
  // committed to reusing as-is.
  // A Confirm recorded on the ledger can ALSO be the office verdict that
  // revives a send_reschedule_link commitment's generation (see the
  // linkPromiseConfirm branch below) — that write has to land in the SAME
  // transaction as the human_state flip, for the identical reason as
  // the two above: a separate write
  // racing a concurrent sweep pass could act on a state this transaction is
  // about to change out from under it.
  if (renewalAudit && !conn.isTransaction && typeof conn.transaction === 'function') {
    return conn.transaction((trx) => applyHumanUpdate(trx, id, { action, description, due_at, note, reviewedBy, ending, dueType, renewalAudit, expectedAt }));
  }
  // Locked: the edit is classified (restated or not) against the row the
  // update will overwrite, never a snapshot another save has since changed.
  const before = renewalAudit && ['reopen', 'edit'].includes(action)
    ? await conn('call_commitments').where({ id }).forUpdate().first('id', 'kind', 'party', 'description', 'due_at', 'human_state', 'reviewed_at', 'subject', 'updated_at') : null;
  // The office acted on the version it was shown (the Owed tab's Reopen on an
  // automatically closed promise, `expectedAt` = that row's updated_at): a
  // newer verdict since — another person's dismiss or Mark done — is never
  // silently overwritten. Judged on the locked row.
  if (expectedAt && before && new Date(before.updated_at).getTime() !== new Date(expectedAt).getTime()) {
    throw Object.assign(new Error('This promise changed since you opened it — refresh and try again'), { status: 409 });
  }
  // Same kind/party check as `before` above, but scoped to dismiss/fulfill
  // and independent of renewalAudit (which the callback branch below still
  // needs `before` — populated only for reopen/edit — to gate on).
  const linkPromiseVerdict = ['dismiss', 'fulfill'].includes(action)
    ? await conn('call_commitments').where({ id }).first('kind', 'party', 'call_log_id') : null;
  // CANONICAL LOCK ORDER for this feature (see the module doc comment near
  // the top of reschedule-link-promises.js for the full table): advisory
  // call lock (lockTriageCall) FIRST, then the call_commitments row, then
  // any outbox_messages rows, then triage_items. Every other multi-lock path
  // in this feature (settleDelivery, markLinkUsed, applyContextSkip,
  // parkReview, settleReconciledReceipt, admin-triage's transitionCore)
  // already takes the locks in this order. This ledger dismiss/fulfill path
  // used to be the one exception: the UPDATE below used to run first, and
  // only afterward — inside retireAttemptsOnLedgerVerdict — did it acquire
  // this SAME advisory lock. A concurrent settleDelivery (or any other
  // advisory-lock-first path) could hold the advisory lock waiting on this
  // row while this transaction held the row waiting on the advisory lock:
  // a lock-order-inversion deadlock, with Postgres aborting one side and
  // losing either an office verdict or a delivery reconciliation (codex
  // #4293 P1). Taking the lock here, before the row is ever touched, is
  // what keeps this path in the same order as every other one — a no-op
  // (pg_advisory_xact_lock is per-session reentrant) when a caller such as
  // settleParkedPromiseCard's transitionCore chain already holds it.
  if (linkPromiseVerdict && linkPromiseVerdict.kind === 'send_reschedule_link' && linkPromiseVerdict.party === 'waves') {
    await require('../utils/triage-locks').lockTriageCall(conn, linkPromiseVerdict.call_log_id);
  }
  // Confirm's own LOCKED pre-read, deliberately separate from `before`
  // (which only covers reopen/edit) so an ordinary callback Confirm never
  // feeds the callback audit branch below. human_state/status are read before
  // the patch overwrites them because the transition rule turns on what they
  // WERE. The lock makes that classification and the UPDATE one serialized
  // decision: without it, a concurrent Edit could land after this read, the
  // promise sweep could cancel that edited attempt, and Confirm could then
  // overwrite human_state from the stale snapshot without renewing the
  // generation, stranding an open/confirmed promise behind its cancelled row.
  // renewPromiseOnOfficeVerdict takes no advisory lock and locks only this
  // same call_commitments row (its outbox lookup is an unlocked SELECT), so
  // this keeps the module's documented single-resource exception and cannot
  // invert the advisory-first paths.
  const linkPromiseConfirm = action === 'confirm'
    ? await conn('call_commitments').where({ id }).forUpdate().first('kind', 'party', 'human_state', 'status') : null;
  const patch = { reviewed_by: reviewedBy || null, reviewed_at: new Date(), updated_at: new Date() };
  if (note !== undefined) patch.human_note = note ? String(note).slice(0, 2000) : null;
  switch (action) {
    case 'confirm':
      // Confirming an EDITED callback card reaffirms the edit rather than
      // un-editing it: the edited state and its review time stay, because
      // for a card edited before callback cards existed that reviewed_at
      // is the only evidence boundary on record (obligationRenewedAt).
      // Other commitments keep the plain confirm.
      // The portal stops following the visit of a promise a person has judged, so its booked day goes too.
      patch.fulfillment = conn.raw(`CASE WHEN ${visitBookedSql('call_commitments')} THEN NULL ELSE fulfillment END`);
      patch.human_state = conn.raw("CASE WHEN kind = 'callback' AND party = 'waves' AND human_state = 'edited' THEN 'edited' ELSE 'confirmed' END");
      patch.reviewed_at = conn.raw("CASE WHEN kind = 'callback' AND party = 'waves' AND human_state = 'edited' THEN reviewed_at ELSE ? END", [patch.reviewed_at]);
      patch.reviewed_by = conn.raw("CASE WHEN kind = 'callback' AND party = 'waves' AND human_state = 'edited' THEN reviewed_by ELSE ? END", [patch.reviewed_by]);
      break;
    case 'dismiss':
      patch.human_state = 'dismissed';
      patch.status = 'dismissed';
      // Why it was not needed (promise-endings.js), kept beside any proof it carried.
      if (ending) patch.fulfillment = conn.raw("?::jsonb || CASE WHEN fulfillment IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('prior', fulfillment) END", [JSON.stringify({ kind: 'not_needed', basis: 'dismissed_by_office', reason: ending })]);
      break;
    case 'fulfill':
      patch.human_state = 'confirmed';
      patch.status = 'fulfilled';
      patch.fulfilled_at = new Date();
      patch.fulfillment = JSON.stringify({ kind: 'manual', basis: 'marked_done_by_office', matched_at: new Date().toISOString(), note: note || null, ...(ending ? { how: ending } : {}) });
      break;
    case 'reopen':
      patch.human_state = 'confirmed';
      patch.status = 'open';
      patch.fulfilled_at = null;
      patch.fulfillment = null;
      break;
    case 'edit':
      patch.human_state = 'edited';
      if (description !== undefined) {
        const text = String(description || '').trim();
        if (!text) throw Object.assign(new Error('description is required'), { status: 400 });
        patch.description = text.slice(0, 2000);
      }
      if (due_at !== undefined) {
        const parsed = parseDueAt(due_at);
        if (Number.isNaN(parsed)) throw Object.assign(new Error('due_at is not a valid date'), { status: 400 });
        patch.due_at = parsed;
        patch.due_basis = parsed ? 'stated' : null;
        // An office-entered time does not carry the model's original
        // deadline classification. Default it to the safe send floor; a move
        // (promise-endings.js) names the day it is due by.
        patch.due_type = parsed ? dueType : null;
        if (before?.kind === 'send_reschedule_link' && before.party === 'waves') {
          const subject = parseRescheduleSubject(before.subject);
          const marked = subject && typeof subject === 'object' ? { ...subject } : {};
          // Backend-only provenance for the exact office-entered instant.
          // The model schema rejects this field. Confirm must still affirm
          // the edit before the promise worker may trust it.
          if (parsed) marked.office_due_at = parsed.toISOString();
          else delete marked.office_due_at;
          patch.subject = Object.keys(marked).length ? JSON.stringify(marked) : null;
        }
      }
      // An edited obligation is a NEW obligation: the proof that kept the
      // old wording ("send estimate") is not proof for the new one ("send
      // revised estimate"). A fulfilled row goes back to open with its
      // fulfillment cleared; open and dismissed rows are left as they are
      // (Codex #3738 r13 P2). SQL-side so no pre-read races the update.
      if (description !== undefined || due_at !== undefined) {
        patch.status = conn.raw("CASE WHEN status = 'fulfilled' THEN 'open' ELSE status END");
        // A booked visit's day (promise-visit-done.js) gives way to what the office just wrote.
        patch.fulfillment = conn.raw(`CASE WHEN status = 'fulfilled' OR ${visitBookedSql('call_commitments')} THEN NULL ELSE fulfillment END`);
        patch.fulfilled_at = conn.raw("CASE WHEN status = 'fulfilled' THEN NULL ELSE fulfilled_at END");
      }
      break;
  }
  const updated = await conn('call_commitments').where({ id }).update(patch);
  if (!updated) throw Object.assign(new Error('Commitment not found'), { status: 404 });
  if (before && before.kind === 'callback' && before.party === 'waves') {
    const renewal = action === 'edit' ? await callbackEditEventMetadata(conn, before, { description, due_at }) : {};
    // renewed_at is taken here, after the locked pre-read and the update —
    // not the audit row's created_at, which is the transaction start.
    await require('./audit-log').recordAuditEvent({ actor_type: reviewedBy ? 'technician' : 'system', actor_id: reviewedBy || null,
      action: `callback_${action}`, resource_type: 'call_commitment', resource_id: id,
      metadata: { via: 'ledger', renewed_at: new Date().toISOString(), ...renewal }, critical: true, trx: conn });
  } else if (before && before.party === 'waves' && before.kind !== 'callback'
    && require('./followup-sla-watcher').SLA_KINDS.includes(before.kind)
    && (action === 'reopen' || (action === 'edit' && editRestatesRow(before, { description, due_at })))) {
    // The durable renewal event for every OTHER alertable SLA kind
    // (send_estimate, schedule_visit), mirroring callback's own
    // callback_edit/callback_reopen trail above — structural fix for Codex
    // #5019 r17, superseding r16's human_state-based rule (CLAUDE.md rule
    // 19: the r16 guard in obligationRenewedAt is removed, not kept
    // alongside this). r16 read the boundary off human_state === 'edited',
    // but applyHumanUpdate's own 'confirm' CASE above only ever preserves
    // 'edited' for kind === 'callback' — for these kinds a later ORDINARY
    // confirm always resets human_state to 'confirmed' regardless of a
    // genuine prior edit, silently erasing a human_state-based boundary.
    // A durable audit_log event, once written, is unaffected by anything a
    // later confirm does to the row — a distinct action name
    // (commitment_edit / commitment_reopen, never callback_*) so nothing
    // reading the callback events changes. A bare confirm never reaches
    // this branch at all (`before` is populated only for reopen/edit,
    // above), and a non-substantive edit (wording/due_at unchanged) writes
    // nothing, since nothing about the obligation was actually restated.
    await require('./audit-log').recordAuditEvent({ actor_type: reviewedBy ? 'technician' : 'system', actor_id: reviewedBy || null,
      action: `commitment_${action}`, resource_type: 'call_commitment', resource_id: id,
      metadata: { via: 'ledger', renewed_at: new Date().toISOString() }, critical: true, trx: conn });
  } else if (before && before.kind === 'send_reschedule_link' && before.party === 'waves' && action === 'reopen') {
    // The inverse of a dismiss is not a no-op for this kind: an explicit
    // office verdict is one of only two things allowed to move the
    // promised-link ledger's generation/uncertainty bookkeeping (see
    // reschedule-link-promises.renewPromiseOnOfficeVerdict for the full
    // reasoning and the delivery-dedup decision).
    await require('./reschedule-link-promises').renewPromiseOnOfficeVerdict(conn, id, { reviewedBy, trigger: 'reopen' });
  } else if (linkPromiseVerdict && linkPromiseVerdict.kind === 'send_reschedule_link' && linkPromiseVerdict.party === 'waves'
    && ['dismiss', 'fulfill'].includes(action)) {
    // The other half of the same rule: a dismiss or a manual "mark done"
    // recorded directly on the ledger is exactly the office verdict
    // settleParkedPromiseCard already retires delivery uncertainty for when
    // it comes through this promise's own triage card. The ledger path
    // never touched the outbox at all, so without this an office Reopen
    // landing before the next sweep could find the old attempt still
    // flagged uncertain with nothing left to ever clear it (see
    // retireAttemptsOnLedgerVerdict's own doc comment).
    await require('./reschedule-link-promises').retireAttemptsOnLedgerVerdict(conn, id,
      { callLogId: linkPromiseVerdict.call_log_id, action, reviewedBy, note });
  } else if (linkPromiseConfirm && linkPromiseConfirm.kind === 'send_reschedule_link' && linkPromiseConfirm.party === 'waves'
    && linkPromiseConfirm.status === 'open' && require('./reschedule-link-promises').humanStateBlocksPromise(linkPromiseConfirm.human_state)) {
    // Confirm is not always a no-op for this kind either: status 'open'
    // combined with a genuinely BLOCKING human_state can only mean 'edited'
    // (a 'dismissed' row's own action always sets status 'dismissed' in the
    // very same patch, so the two never separate) — an office Edit that the
    // very next sweep already found blocking (applyContextSkip's
    // promise_closed branch, humanStateBlocksPromise) and cancelled the
    // then-current outbox row for, at the commitment's UNCHANGED
    // processing_generation (edit never bumps it). A later Confirm affirms
    // the same live obligation is still correct, restoring human_state to
    // 'confirmed' — but leaves that generation exactly where the cancelled
    // row already occupies it, so stagePromises' own NOT EXISTS predicate
    // would exclude this promise from every future sweep forever without
    // the identical renewal Reopen already gets. Routed through the SAME
    // helper Reopen uses — never a second, bespoke bump — so this decision
    // cannot be skipped by a future transition that reaches 'open' +
    // 'confirmed' some other way.
    await require('./reschedule-link-promises').renewPromiseOnOfficeVerdict(conn, id, { reviewedBy, trigger: 'confirm' });
  }
  return normalizeRow(await conn('call_commitments').where({ id }).first());
}

// The callback_edit event's metadata, read against the LOCKED pre-update
// row: whether the obligation was restated, and — for the first save that
// restates nothing on a card edited before callback cards existed (no
// callback_edit event yet) — legacy_boundary, the reviewed_at that pre-card
// edit left, so obligationRenewedAt keeps it once reviewed_at moves on.
async function callbackEditEventMetadata(conn, row, { description, due_at }) {
  const restated = editRestatesRow(row, { description, due_at });
  if (restated || row.human_state !== 'edited') return { restated };
  const prior = await conn('audit_log').where({ resource_type: 'call_commitment', resource_id: row.id, action: 'callback_edit' }).first('id');
  return prior ? { restated } : { restated, legacy_boundary: row.reviewed_at ? new Date(row.reviewed_at).toISOString() : null };
}

// Whether an edit changes the obligation itself: the wording, or the stated
// deadline at the minute precision the editor round-trips. A malformed
// due_at counts as a restatement (applyHumanUpdate rejects it anyway).
function editRestatesRow(row, { description, due_at }) {
  if (description !== undefined && String(description || '').trim().slice(0, 2000) !== String(row.description || '')) return true;
  if (due_at !== undefined) {
    const parsed = parseDueAt(due_at);
    if (Number.isNaN(parsed)) return true;
    const minute = (t) => (t ? Math.floor(new Date(t).getTime() / 60000) : null);
    if (minute(parsed) !== minute(row.due_at)) return true;
  }
  return false;
}

async function addHumanCommitment(conn, callLogId, { party, kind, description, due_at = null, channel = null, reviewedBy = null } = {}) {
  // Strict: an unknown party or a kind that does not belong to that party
  // is a bad request, never a silently different obligation.
  if (party !== 'waves' && party !== 'customer') throw Object.assign(new Error('party must be waves or customer'), { status: 400 });
  if (!COMMITMENT_KINDS.includes(kind)) throw Object.assign(new Error(`kind must be one of: ${COMMITMENT_KINDS.join(', ')}`), { status: 400 });
  if (!kindBelongsToParty(party, kind)) throw Object.assign(new Error(`kind "${kind}" is not a ${party} commitment`), { status: 400 });
  const p = party;
  const k = kind;
  const text = String(description || '').trim();
  if (!text) throw Object.assign(new Error('description is required'), { status: 400 });
  const due = parseDueAt(due_at);
  if (Number.isNaN(due)) throw Object.assign(new Error('due_at is not a valid date'), { status: 400 });
  // The :h<hash> suffix is what keeps a human row from colliding with the
  // AI row of the same kind, so the base is trimmed to leave room for it —
  // never the suffix.
  const suffix = `:h${crypto.createHash('sha1').update(text).digest('hex').slice(0, 6)}`;
  const key = `${commitmentKey({ party: p, kind: k, description: text }).slice(0, 160 - suffix.length)}${suffix}`;
  // Idempotent: the key is deterministic on (party, kind, wording), so a
  // retried or double-submitted request returns the row it already created
  // instead of tripping the unique constraint.
  const [row] = await conn('call_commitments').insert({
    call_log_id: callLogId,
    commitment_key: key,
    party: p,
    kind: k,
    description: text.slice(0, 2000),
    channel: CHANNELS.includes(channel) ? channel : 'unknown',
    due_at: due,
    due_basis: due ? 'stated' : null,
    due_type: due ? 'floor' : null,
    confidence: null,
    evidence: JSON.stringify([]),
    source: 'human',
    human_state: 'confirmed',
    reviewed_by: reviewedBy,
    reviewed_at: new Date(),
    status: 'open',
  }).onConflict(['call_log_id', 'commitment_key']).ignore().returning('*');
  const prepared = await require('./callback-cards').prepareCallbackCards(conn, { callId: callLogId });
  if (row && !prepared) return normalizeRow(row);
  const existing = await conn('call_commitments').where({ call_log_id: callLogId, commitment_key: key }).first();
  return normalizeRow(existing);
}

// ── Later outcomes (revenue / operational linkage) ────────────────────────
// Association, not causation: every entry says how it was matched.
async function buildCallOutcomes(conn, call) {
  const after = call?.created_at ? new Date(call.created_at) : null;
  const out = { lead: null, estimates: [], appointments: [], invoices: [], revenue_cents: 0, basis_note: 'Records linked by this call\'s SID/id are direct; records matched by customer after the call are associations.' };
  if (!after) return out;
  let leadId = null;
  try {
    const meta = typeof call.metadata === 'string' ? JSON.parse(call.metadata) : (call.metadata || {});
    leadId = meta?.lead_id || null;
  } catch { leadId = null; }
  // No lead key at all (an imported call: no stamped lead_id, no SID) means
  // no lead — an empty scope would read the first lead in the table and
  // hang its estimates and revenue on this call.
  const lead = (leadId || call.twilio_call_sid) ? await conn('leads')
    .where(function scope() {
      if (leadId) this.orWhere('id', leadId);
      if (call.twilio_call_sid) this.orWhere('twilio_call_sid', call.twilio_call_sid);
    })
    .whereNull('deleted_at')
    .orderBy('created_at', 'asc')
    .first('id', 'status', 'lost_reason', 'customer_id', 'estimate_id', 'converted_at', 'created_at')
    .catch(() => null) : null;
  if (lead) {
    out.lead = { id: lead.id, status: lead.status, lost_reason: lead.lost_reason, converted_at: lead.converted_at, basis: leadId && lead.id === leadId ? 'stamped_on_call' : 'lead_carries_call_sid' };
  }
  const customerId = call.customer_id || lead?.customer_id || null;
  if (customerId || lead?.estimate_id) {
    const estimates = await conn('estimates')
      // After the call only — a reused lead can carry an estimate from an
      // earlier call, which is not this call's outcome.
      .where('created_at', '>', after)
      .where(function scope() {
        if (customerId) this.orWhere('customer_id', customerId);
        if (lead?.estimate_id) this.orWhere('id', lead.estimate_id);
      })
      .orderBy('created_at', 'asc')
      .limit(5)
      .select('id', 'status', 'sent_at', 'accepted_at', 'created_at', 'customer_id')
      .catch(() => []);
    out.estimates = estimates.map((e) => ({ id: e.id, status: e.status, sent_at: e.sent_at, accepted_at: e.accepted_at, created_at: e.created_at, basis: lead?.estimate_id === e.id ? 'lead_estimate' : 'customer_estimate_after_call' }));
  }
  const appointments = await conn('scheduled_services')
    .where(function scope() {
      this.where('source_call_log_id', call.id);
      if (customerId) this.orWhere(function c() { this.where('customer_id', customerId).where('created_at', '>', after); });
    })
    .orderBy('created_at', 'asc')
    .limit(5)
    .select('id', 'status', 'scheduled_date', 'completed_at', 'created_at', 'source_call_log_id', 'service_type')
    .catch(() => []);
  // A pre-existing booking the processor ATTACHED to this call (a
  // confirmation call stamps the old row with source_call_log_id) predates
  // the call and is labelled as such, not as booked from it (Codex r16 P2).
  out.appointments = appointments.map((a) => ({
    id: a.id, status: a.status, scheduled_date: a.scheduled_date, completed_at: a.completed_at, service_type: a.service_type,
    basis: a.source_call_log_id === call.id
      ? (a.created_at && new Date(a.created_at) > after ? 'booked_from_this_call' : 'existing_booking_attached_to_this_call')
      : 'customer_visit_after_call',
  }));
  if (customerId) {
    const invoices = await conn('invoices')
      .where('customer_id', customerId)
      .where('created_at', '>', after)
      .orderBy('created_at', 'asc')
      .limit(5)
      .select('id', 'status', 'total', 'paid_at', 'created_at')
      .catch(() => []);
    out.invoices = invoices.map((i) => ({ id: i.id, status: i.status, total: i.total == null ? null : Number(i.total), paid_at: i.paid_at, basis: 'customer_invoice_after_call' }));
    // The list above is a capped display; the paid total is a separate
    // aggregate over EVERY later paid invoice, in integer cents.
    const paid = await conn('invoices')
      .where('customer_id', customerId)
      .where('created_at', '>', after)
      .whereNotNull('paid_at')
      .first(conn.raw('COALESCE(ROUND(SUM(total) * 100), 0)::bigint AS cents'))
      .catch(() => null);
    out.revenue_cents = Number(paid?.cents || 0);
  }
  return out;
}

module.exports = {
  leadIdsOf,
  asThirdPartyPromise,
  AUTOMATION_HOLD_KINDS,
  COMMITMENT_KINDS,
  normalizeChannel,
  normalizeKind,
  normalizeModelOutput,
  REPEATABLE_KINDS,
  WAVES_KINDS,
  CUSTOMER_KINDS,
  CHANNELS,
  EXTRACTOR_VERSION,
  ASSOCIATION_WINDOW_DAYS,
  MODEL_TIMEOUT_MS,
  MIN_MODEL_CONFIDENCE,
  MODEL_OUTPUT_SCHEMA,
  commitmentKey,
  kindBelongsToParty,
  parseDueAt,
  anchorEvidence,
  speakerTurns,
  normalizeForMatch,
  deriveCommitmentsFromExtraction,
  callbackDueAt,
  callEndedAt,
  phoneDigits,
  phoneWhereAny,
  sameNameNumberOwners,
  PLACEHOLDER_NAMES,
  PLACEHOLDER_NAME_SQL_RE,
  isMissingName,
  whereEstimateCustomerOwnership,
  estimateOwnershipSql,
  whereEstimateOwnedByAny,
  whereEstimateOnCustomerRecord,
  ESTIMATE_OWNER_SQL,
  handedOffWithin,
  handoffOrder,
  HANDOFF_COLS,
  witnessAt,
  LATEST_HANDOFF_SQL,
  latestHandoffAt,
  directEstimatesSentAfter,
  implicitDueAt,
  effectiveDueSql,
  staleAiRowSql,
  stillOpenIds,
  OVERDUE_IMPLICIT_ESTIMATE_HOURS,
  buildCommitmentsPrompt,
  groundModelCommitments,
  toRow,
  extractCommitmentsWithModel,
  upsertCommitments,
  recordCallCommitments,
  listForCall,
  normalizeRow,
  resolveFulfillment,
  evidenceNamesFor,
  otherPromiseMedia,
  promiseMediumSql,
  refreshFulfillment,
  listSlotKeptCallIds,
  listLapsedEvidenceClosedCallIds,
  storedProof,
  associationFrom,
  evidenceBoundary,
  windowEnd,
  refreshableVerdictSql,
  withoutProactiveDraft,
  bookedVisit,
  notesCarryCallId,
  PERSON_CONTACT_KIND,
  PERSON_CONTACT_BASIS,
  applyHumanUpdate,
  editRestatesRow,
  callbackEditEventMetadata,
  addHumanCommitment,
  obligationRenewedAt,
  callbackReachedSolicitor,
  reopenCallbackSpamDismissals,
  rejudgeCallbackSpamDismissals,
  RETRYABLE_PARENT_STATUSES,
  callbackSpamReopenCount,
  callbackSpamReopenKeySuffix,
  isSettledParentRow,
  settledParentSql,
  settledNonSpamCallbackSql,
  terminalNonSpamCallbackSql,
  terminalParentSql,
  obsoleteParentSql,
  // Shared with call-phone-yes-word.js: a failed read no pass revisits.
  exhaustedExtractionSql,
  FIRST_HANDOFF_SQL,
  UNSETTLED_CALLBACK_STATUSES,
  CALLBACK_SPAM,
  renewalBoundaryUnknown,
  buildCallOutcomes,
  OVERDUE_IMPLICIT_DAYS,
  PROMPT_KINDS,
  RELAY_EXTRACTOR_VERSION,
  isOverdue,
  overdueAt,
  selectOverdue,
  scopeCommitmentRows,
  listOpenCommitments,
  quietCallSql,
  pagerRows,
  listAutoClosedCommitments,
  deriveRelayCommitments,
  recordRelayCommitments,
  estimateEmailDeliveredTo,
  matchesEmailAddressForQuote,
  parseEmailSnapshotAddresses,
};
