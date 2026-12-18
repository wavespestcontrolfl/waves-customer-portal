/**
 * Audit-caught call booking-miss helper (owned by call-booking-miss-watchdog.js).
 * Sweeps nightly self_audit findings (appointment_agreed false -> true) not owned by
 * the primary valid-V2 pass, rings one deduped bell:true Schedule alert, and closes
 * open audit bells once booked, dismissed, replaced, or aged out past 14 days.
 */
const db = require('../models/db');
const logger = require('./logger');
const { raiseAdminAlert, cutAtWord, MAX_HEADLINE_CHARS } = require('./admin-alert-compose');
const { etDateString } = require('../utils/datetime-et');
const { callStartedAt } = require('../utils/call-timeline');

const BELL_DEDUPE_PREFIX = 'call-booking-miss';
const AUDIT_BELL_DEDUPE_PREFIX = `${BELL_DEDUPE_PREFIX}:audit:`;
const NAMESAKE_LIVE_STATUSES = new Set(['pending', 'confirmed', 'en_route', 'on_site', 'completed']);
const AUDIT_VISIT_MAX_DAYS_OUT = 30;
const PAST_AFTER_DAYS = 14;
const REPLACED = 'Replaced by a newer alert for this call';
const DISMISSED_ON_DISPATCH = 'Dismissed on Dispatch: not booking';
const REPLACED_BY_OFFICE_TASK = 'Replaced by the one-time job notification for this call';

// Persisted V2 primary_service_category enum -> non-overlapping service_type matchers
// used only when specific_service_name is null ("other" fails closed to provenance only).
const SPECIALIZED_PEST_LINE = /\b(?:rodent|termite|mosquito|bed\s*bug|wdo|wasp|hornet|bee|lawn|palm|exclusion)\b/i;
const CATEGORY_SERVICE_MATCHERS = new Map([
  ['pest_general', (s) => /\b(?:pest\s+control|general\s+pest|roach|cockroach|ant|spider|flea|tick|silverfish)\b/i.test(s) && !SPECIALIZED_PEST_LINE.test(s)],
  ['termite', (s) => /\b(?:termite|termidor|pre-?slab|subterranean|drywood|trelona|sentricon)\b/i.test(s)],
  ['rodent', (s) => /\b(?:rodent|rat|mouse|mice|trap|trapping)\b/i.test(s)],
  ['mosquito', (s) => /\bmosquito\b/i.test(s)],
  ['stinging_insect', (s) => /\b(?:wasp|hornet|yellow\s*jacket|bee|stinging)\b/i.test(s)],
  ['lawn_care', (s) => /\b(?:lawn|turf|sod|tree\s*&?\s*shrub|ornamental|chinch|weed|fertiliz)\b/i.test(s)],
  ['palm_injection', (s) => /\bpalm\b/i.test(s)],
  ['bed_bug', (s) => /\bbed\s*bug\b/i.test(s)],
  ['wdo', (s) => /\b(?:wdo|wood[\s-]destroying)\b/i.test(s)],
  ['exclusion', (s) => /\bexclusion\b/i.test(s)],
  ['inspection_only', (s) => /\b(?:assessment|inspection)\b/i.test(s)],
  ['bundled_waveguard', (s) => /\bwaveguard\b/i.test(s)],
]);

const dayNumber = (dateET) => Date.parse(`${dateET}T00:00:00Z`) / 86400000;
const newestFirst = (a, b) => (new Date(b.created_at) - new Date(a.created_at)) || String(b.id).localeCompare(String(a.id));

function readJson(raw) {
  if (typeof raw !== 'string') return raw && typeof raw === 'object' ? raw : null;
  try { return JSON.parse(raw); } catch { return null; }
}

function rowCarriesCall(row, call) {
  if (row.source_call_log_id && row.source_call_log_id === call.id) return true;
  const text = `${row.notes || ''}\n${row.internal_notes || ''}`;
  if (call.id && text.includes(`Call ID: ${call.id}`)) return true;
  return !!call.twilio_call_sid && text.includes(`Call SID: ${call.twilio_call_sid}`);
}

function rowCarriesOtherCall(row, call) {
  if (row.source_call_log_id && row.source_call_log_id !== call.id) return true;
  const text = `${row.notes || ''}\n${row.internal_notes || ''}`;
  const idMatch = /Call ID:\s*([^\s.,;]+)/.exec(text);
  if (idMatch && idMatch[1] !== String(call.id)) return true;
  const sidMatch = /Call SID:\s*([^\s.,;]+)/.exec(text);
  return !!(sidMatch && (!call.twilio_call_sid || sidMatch[1] !== String(call.twilio_call_sid)));
}

function phone10(value) {
  const digits = String(value || '').replace(/\D/g, '');
  return digits.length >= 10 ? digits.slice(-10) : null;
}

function auditCallerName(call) {
  const ex = readJson(call.ai_extraction_enriched);
  const raw = ex?.caller?.name_full || ex?.caller?.first_name || '';
  return String(raw).replace(/\s+/g, ' ').trim() || 'Unknown caller';
}

// Non-provenance visits must match a VALID V2 extraction's service (specific_service_name
// first, else a known primary_service_category matcher). Invalid/missing extractions fail
// closed so only direct call provenance clears the miss.
function auditServiceMatches(visitServiceType, call, sameService) {
  if (call.v2_extraction_status !== 'valid') return false;
  const sr = readJson(call.ai_extraction_enriched)?.service_request;
  if (sr?.specific_service_name) return sameService(visitServiceType, sr.specific_service_name);
  const cat = String(sr?.primary_service_category || '').trim().toLowerCase();
  const match = CATEGORY_SERVICE_MATCHERS.get(cat);
  return Boolean(match && visitServiceType && match(String(visitServiceType)));
}

function auditRowCreatedAtOrAfterCallStart(row, call) {
  const rowAt = row.created_at ? new Date(row.created_at).getTime() : NaN;
  const started = callStartedAt(call);
  const callAt = started ? started.getTime() : NaN;
  return Number.isFinite(rowAt) && Number.isFinite(callAt) && rowAt >= callAt;
}

function auditRowClearsCall(row, call, { sameService }) {
  if (rowCarriesCall(row, call)) return true;
  if (rowCarriesOtherCall(row, call) || !NAMESAKE_LIVE_STATUSES.has(row.status) || row.recurring_parent_id) return false;
  if (!auditRowCreatedAtOrAfterCallStart(row, call)) return false;
  const started = callStartedAt(call);
  if (!started || !auditServiceMatches(row.service_type, call, sameService)) return false;
  if (!row.sched_date) return true;
  const deltaDays = dayNumber(row.sched_date) - dayNumber(etDateString(started));
  return deltaDays >= 0 && deltaDays <= AUDIT_VISIT_MAX_DAYS_OUT;
}

// Linked calls clear only via direct provenance or their own customer_id. Unlinked calls may
// also clear via an unambiguous (single-account) 10-digit phone match; shared phones and
// name-only namesakes stay open for human review.
function auditClearingRow(call, bookedRows, phoneMatchedIds, { sameService }) {
  return bookedRows.find((row) => (
    rowCarriesCall(row, call)
    || (((!!call.customer_id && row.customer_id === call.customer_id)
      || (!call.customer_id && !!phoneMatchedIds && phoneMatchedIds.has(row.customer_id)))
      && auditRowClearsCall(row, call, { sameService }))
  ));
}

function isAgedOutAuditCall(call, now) {
  const started = callStartedAt(call) || (call.created_at ? new Date(call.created_at) : null);
  return Boolean(started && !Number.isNaN(started.getTime()) && dayNumber(etDateString(now)) - dayNumber(etDateString(started)) >= PAST_AFTER_DAYS);
}

function classifyOpenAuditBookingMiss(call, bookedRows, openRows, opts) {
  const { now, phoneMatched, officeTask, hasPrimaryBell, spokenSlot, windowStartMinutes, sameService } = opts;
  const ordered = [...openRows].sort(newestFirst);
  const [newest] = ordered;
  const closesOf = (rows, resolution) => (rows.length ? [{ ids: rows.map((r) => r.id), resolution }] : []);
  const closeAll = (resolution) => closesOf(ordered, resolution);
  const result = (verdict, row, extra) => ({ verdict, row, mismatch: null, closes: [], keep: null, ring: null, ...extra });

  const cleared = auditClearingRow(call, bookedRows, phoneMatched?.get(call.id), { sameService });
  if (cleared) {
    const on = cleared.sched_date ? ` for ${spokenSlot(cleared.sched_date, windowStartMinutes(cleared.window_start))}` : '';
    const cancelled = cleared.status === 'cancelled' ? ', later cancelled' : '';
    return result('booked', cleared, { closes: closeAll(`Visit booked${on}${cancelled}`) });
  }
  if (call.held_visit_dismissed_at) return result('dismissed', null, { closes: closeAll(DISMISSED_ON_DISPATCH) });
  if (officeTask) return result('office_task', null, { closes: closeAll(REPLACED_BY_OFFICE_TASK) });
  if (hasPrimaryBell) return result('replaced', null, { closes: closeAll(REPLACED) });
  if (isAgedOutAuditCall(call, now)) return result('past', null, { closes: closeAll('Call aged out with no visit booked') });
  return result('still_missed', null, { keep: newest ? newest.id : null, closes: closesOf(ordered.slice(1), REPLACED) });
}

// Unlinked calls only, and only when EXACTLY ONE active customer carries the 10-digit phone.
// Shared lines (property managers, multi-account phones) return no match and stay open.
async function loadPhoneMatchedAccounts(entries, { callFacts }) {
  const matched = new Map();
  const phoneByCall = new Map();
  for (const m of entries) {
    if (m.call.customer_id) continue;
    const p = phone10(callFacts(m.call).contactPhone);
    if (p) phoneByCall.set(m.call.id, p);
  }
  const phones = [...new Set(phoneByCall.values())];
  if (!phones.length) return matched;
  const rows = await db('customers')
    .where('active', true).whereNull('deleted_at')
    .whereRaw("right(regexp_replace(COALESCE(phone, ''), '\\D', '', 'g'), 10) = ANY(?)", [phones])
    .select('id', 'phone');
  const idsByPhone = new Map();
  for (const r of rows) {
    const p = phone10(r.phone);
    if (!p) continue;
    if (!idsByPhone.has(p)) idsByPhone.set(p, new Set());
    idsByPhone.get(p).add(r.id);
  }
  for (const [callId, p] of phoneByCall.entries()) {
    const ids = idsByPhone.get(p);
    if (ids && ids.size === 1) matched.set(callId, new Set(ids));
  }
  return matched;
}

function auditMissAlert({ call, finding, likelyAccount = null }, { callFacts, likelyAccountSentence }) {
  const { callAtET, contactPhone, direction } = callFacts(call);
  const name = auditCallerName(call);
  const action = name !== 'Unknown caller'
    ? `review ${cutAtWord(`${name}'s call`, MAX_HEADLINE_CHARS - 'Schedule — review '.length)}`
    : 'review a call for a missed booking';
  const excerpt = String(finding?.transcript_excerpt || '').replace(/\s+/g, ' ').trim();
  const excerptLine = excerpt ? ` Auditor noted: "${cutAtWord(excerpt, 220)}". ` : ' ';
  return {
    action,
    why: 'Nightly audit flagged an agreed visit; nothing is on the calendar.',
    link: `/admin/communications#tab=calls&call=${encodeURIComponent(call.id)}`,
    detail: `${name} (${contactPhone || 'no number'}) had a ${direction} call at ${callAtET} ET that the nightly audit flagged as an agreed visit, `
      + `but the schedule has no matching appointment${call.customer_id ? '' : ' — and the call is not linked to any customer'}.`
      + excerptLine + likelyAccountSentence(likelyAccount)
      + 'Open the call and book the visit if a time was agreed, or tap Done.',
  };
}

// Require the auditor's stored boolean verdict (detail.verdict.appointment_agreed === true),
// matching call-incidents.js:174 so stringified "false" coerced via Boolean() never alerts.
async function loadRecentAuditBookingFindings(windowStart) {
  const rows = await db('call_audit_findings')
    .where({ audit_source: 'self_audit', field: 'appointment_agreed', old_value: 'false', new_value: 'true' })
    .where('call_created_at', '>=', windowStart)
    .orderBy('created_at', 'desc')
    .select('id', 'call_log_id', 'audit_source', 'field', 'old_value', 'new_value', 'call_created_at', 'transcript_excerpt', 'detail', 'created_at');
  const byCall = new Map();
  for (const r of rows) {
    if (r.audit_source !== 'self_audit' || r.field !== 'appointment_agreed' || r.old_value !== 'false' || r.new_value !== 'true') continue;
    if (readJson(r.detail)?.verdict?.appointment_agreed !== true) continue;
    const callAt = r.call_created_at ? new Date(r.call_created_at) : null;
    if (!callAt || Number.isNaN(callAt.getTime()) || callAt < windowStart) continue;
    if (r.call_log_id && !byCall.has(r.call_log_id)) byCall.set(r.call_log_id, r);
  }
  return byCall;
}

function selectAuditMissCandidates(calls, findingsByCall, now, { extractConfirmedSlot, heldWaitStart, heldGraceMinutes }) {
  const graceCutoff = new Date(now.getTime() - heldGraceMinutes * 60 * 1000);
  const candidates = [];
  for (const call of calls) {
    const finding = findingsByCall.get(call.id);
    if (!finding || call.held_visit_dismissed_at || !call.processing_status || call.processing_status === 'processing') continue;
    if (call.v2_extraction_status === 'valid' && extractConfirmedSlot(call.ai_extraction_enriched)) continue;
    const createdAt = call.created_at ? new Date(call.created_at) : null;
    const endedAt = createdAt ? heldWaitStart(call, createdAt) : null;
    if (!endedAt || endedAt > graceCutoff) continue;
    candidates.push({ call, finding, slot: null });
  }
  return candidates;
}

async function ringAuditMiss(entry, { dedupeKey }, { callFacts, likelyAccountSentence, maskPhone }) {
  const text = auditMissAlert(entry, { callFacts, likelyAccountSentence });
  const created = await raiseAdminAlert(
    'alert',
    { area: 'Schedule', action: text.action, why: text.why, severity: 'needs-you', link: text.link, subject: { type: 'call', id: entry.call.id }, doneWhen: 'visit_booked', who: 'person' },
    { detail: text.detail, bell: true, dedupeKey, metadata: { call_log_id: entry.call.id, customer_id: entry.call.customer_id || null, audit_miss: true, audit_finding_id: entry.finding?.id || null } },
  );
  if (!created || (created.id == null && !created.suppressed)) {
    throw new Error(`[call-booking-miss] notification insert failed for ${dedupeKey} — pager output lost`);
  }
  if (created.deduped) return 'deduped';
  if (created.suppressed) {
    logger.info(`[call-booking-miss] audit miss bell silenced (${created.reason || 'suppressed'}) for call ${entry.call.id}`);
    return 'silenced';
  }
  logger.warn(`[call-booking-miss] Unbooked audit-flagged call ${entry.call.id} (${maskPhone(callFacts(entry.call).contactPhone)}) — alert fired`);
  return 'rung';
}

async function runAuditBookingMissPass({ now, windowStart, remainingBudget }, deps) {
  const findingsByCall = await loadRecentAuditBookingFindings(windowStart);
  if (!findingsByCall.size) return { misses: 0, alerted: 0 };
  const calls = await db('call_log')
    .whereIn('id', [...findingsByCall.keys()])
    .whereRaw("processing_status IS NOT NULL AND processing_status <> 'processing'")
    .select('id', 'twilio_call_sid', 'customer_id', 'direction', 'created_at', 'from_phone', 'to_phone', 'ai_extraction_enriched',
      'v2_extraction_status', 'processing_status', 'processing_started_at', 'metadata', 'duration_seconds', 'recording_duration_seconds', 'bridged_at',
      db.raw("metadata->'held_visit_dismissed'->>'at' AS held_visit_dismissed_at"));
  const candidates = selectAuditMissCandidates(calls, findingsByCall, now, deps);
  if (!candidates.length) return { misses: 0, alerted: 0 };
  const { namesakes, accounts } = await deps.loadNamesakeAccounts(candidates);
  const phoneMatched = await loadPhoneMatchedAccounts(candidates, deps);
  const bookedRows = await deps.loadBookingRows(candidates, phoneMatched);
  const unbooked = candidates.filter((entry) => !auditClearingRow(entry.call, bookedRows, phoneMatched.get(entry.call.id), deps));
  if (!unbooked.length) return { misses: 0, alerted: 0 };
  deps.nameLikelyAccounts(unbooked, namesakes, accounts);
  const officeTaskCalls = await deps.loadAgreedJobTaskCallIds(unbooked);
  let alerted = 0;
  for (const entry of unbooked) {
    if (officeTaskCalls.has(String(entry.call.id))) continue;
    const auditKey = `${AUDIT_BELL_DEDUPE_PREFIX}${entry.call.id}`;
    if (await deps.alreadyAlerted(`${BELL_DEDUPE_PREFIX}:${entry.call.id}`) || await deps.alreadyAlerted(auditKey)) continue;
    if (alerted >= remainingBudget) {
      logger.warn(`[call-booking-miss] per-run alert cap hit (${deps.maxAlertsPerRun}); audit booking miss(es) wait for the next tick`);
      break;
    }
    if (await ringAuditMiss(entry, { dedupeKey: auditKey }, deps) === 'rung') alerted += 1;
  }
  return { misses: unbooked.length, alerted };
}

module.exports = {
  AUDIT_BELL_DEDUPE_PREFIX,
  AUDIT_VISIT_MAX_DAYS_OUT,
  auditRowClearsCall,
  auditClearingRow,
  classifyOpenAuditBookingMiss,
  loadPhoneMatchedAccounts,
  auditMissAlert,
  runAuditBookingMissPass,
};
