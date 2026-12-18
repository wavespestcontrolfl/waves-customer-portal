/**
 * Audit-caught call booking-miss helper (owned by call-booking-miss-watchdog.js).
 * Sweeps nightly self_audit findings (appointment_agreed false -> true) not owned by
 * the primary valid-V2 pass, rings one deduped bell:true Schedule alert, and closes
 * open audit bells once booked, dismissed, replaced, or aged out past 14 days.
 */
const crypto = require('crypto');
const db = require('../models/db');
const logger = require('./logger');
const { raiseAdminAlert, cutAtWord, MAX_HEADLINE_CHARS } = require('./admin-alert-compose');
const { etDateString } = require('../utils/datetime-et');

const BELL_DEDUPE_PREFIX = 'call-booking-miss';
const AUDIT_BELL_DEDUPE_PREFIX = `${BELL_DEDUPE_PREFIX}:audit:`;
const NAMESAKE_LIVE_STATUSES = new Set(['pending', 'confirmed', 'en_route', 'on_site', 'completed']);
const AUDIT_VISIT_MAX_DAYS_OUT = 30;
const PAST_AFTER_DAYS = 14;
const REPLACED = 'Replaced by a newer alert for this call';
const DISMISSED_ON_DISPATCH = 'Dismissed on Dispatch: not booking';
const REPLACED_BY_OFFICE_TASK = 'Replaced by the one-time job notification for this call';
const SUPERSEDED_INPUT = 'Call recording or transcript changed; superseded';
const HELD_AUDIT_STEP = 'Review the call before booking it or contacting the caller.';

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

function auditCallerName(call) {
  const ex = readJson(call.ai_extraction_enriched);
  const raw = ex?.caller?.name_full || ex?.caller?.first_name || '';
  return String(raw).replace(/\s+/g, ' ').trim() || 'Unknown caller';
}

function auditRowCreatedAfterCall(row, call) {
  const rowAt = row.created_at ? new Date(row.created_at).getTime() : NaN;
  const callAt = call.created_at ? new Date(call.created_at).getTime() : NaN;
  return Number.isFinite(rowAt) && Number.isFinite(callAt) && rowAt > callAt;
}

const isDerivedChildVisit = (row) => Boolean(row.recurring_parent_id || row.parent_service_id || row.followup_source_service_id);

// Direct call provenance clears unconditionally. Without provenance, require a top-level live
// visit (not a recurring, package, or completion follow-up child) with no conflicting call
// provenance, created strictly after call.created_at (matching rowCreatedAfterCall), scheduled
// within [callDay, callDay+30d], and matching a valid V2 extraction's exact specific_service_name.
function auditRowClearsCall(row, call, { sameService }) {
  if (rowCarriesCall(row, call)) return true;
  if (rowCarriesOtherCall(row, call) || !NAMESAKE_LIVE_STATUSES.has(row.status) || isDerivedChildVisit(row)) return false;
  if (call.v2_extraction_status !== 'valid' || !auditRowCreatedAfterCall(row, call)) return false;
  const expectedService = readJson(call.ai_extraction_enriched)?.service_request?.specific_service_name;
  if (!sameService(row.service_type, expectedService)) return false;
  if (!row.sched_date) return true;
  const deltaDays = dayNumber(row.sched_date) - dayNumber(etDateString(new Date(call.created_at)));
  return deltaDays >= 0 && deltaDays <= AUDIT_VISIT_MAX_DAYS_OUT;
}

// Clears on direct call provenance (any customer) or a qualifying visit on the call's own
// linked customer_id. Unlinked calls and other accounts require direct call provenance.
function auditClearingRow(call, bookedRows, { sameService }) {
  return bookedRows.find((row) => (
    rowCarriesCall(row, call)
    || (!!call.customer_id && row.customer_id === call.customer_id && auditRowClearsCall(row, call, { sameService }))
  ));
}

function isAgedOutAuditCall(call, now) {
  const created = call.created_at ? new Date(call.created_at) : null;
  return Boolean(created && !Number.isNaN(created.getTime()) && dayNumber(etDateString(now)) - dayNumber(etDateString(created)) >= PAST_AFTER_DAYS);
}

function auditMediaKey(call) {
  const input = `${call.recording_sid || ''}\n${call.direction || ''}\n${String(call.transcription || '')}`;
  return crypto.createHash('sha256').update(input).digest('hex').slice(0, 16);
}

function auditBellMediaStale(openRows, call) {
  const newest = [...openRows].sort(newestFirst)[0];
  return Boolean(newest?.audit_media_key && newest.audit_media_key !== auditMediaKey(call));
}

function classifyOpenAuditBookingMiss(call, bookedRows, openRows, opts) {
  const { now, officeTask, hasPrimaryBell, holdReason = null, spokenSlot, windowStartMinutes, sameService } = opts;
  const ordered = [...openRows].sort(newestFirst);
  const [newest] = ordered;
  const closesOf = (rows, resolution) => (rows.length ? [{ ids: rows.map((r) => r.id), resolution }] : []);
  const closeAll = (resolution) => closesOf(ordered, resolution);
  const result = (verdict, row, extra) => ({ verdict, row, mismatch: null, closes: [], keep: null, ring: null, ...extra });

  const cleared = auditClearingRow(call, bookedRows, { sameService });
  if (cleared) {
    const on = cleared.sched_date ? ` for ${spokenSlot(cleared.sched_date, windowStartMinutes(cleared.window_start))}` : '';
    const cancelled = cleared.status === 'cancelled' ? ', later cancelled' : '';
    return result('booked', cleared, { closes: closeAll(`Visit booked${on}${cancelled}`) });
  }
  if (call.held_visit_dismissed_at) return result('dismissed', null, { closes: closeAll(DISMISSED_ON_DISPATCH) });
  if (officeTask) return result('office_task', null, { closes: closeAll(REPLACED_BY_OFFICE_TASK) });
  if (hasPrimaryBell) return result('replaced', null, { closes: closeAll(REPLACED) });
  if (auditBellMediaStale(ordered, call)) return result('superseded', null, { closes: closeAll(SUPERSEDED_INPUT) });
  if (isAgedOutAuditCall(call, now)) return result('past', null, { closes: closeAll('Call aged out with no visit booked') });
  // If reprocessing added or changed a hold on an unconfirmed open audit bell, replace it once
  // so staff sees the current hold restriction (e.g. do_not_contact_requested).
  if (holdReason && newest && newest.audit_hold_reason !== holdReason) {
    return result('still_missed', null, {
      ring: { mismatch: null, auditHold: true, dedupeKey: `${AUDIT_BELL_DEDUPE_PREFIX}hold:${call.id}:${newest.id}` },
      closes: closeAll(REPLACED),
    });
  }
  return result('still_missed', null, { keep: newest ? newest.id : null, closes: closesOf(ordered.slice(1), REPLACED) });
}

function auditMissAlert({ call, finding, likelyAccount = null, holdReason = null }, { callFacts, likelyAccountSentence }) {
  const { callAtET, contactPhone, direction } = callFacts(call);
  const name = auditCallerName(call);
  const action = name !== 'Unknown caller'
    ? `review ${cutAtWord(`${name}'s call`, MAX_HEADLINE_CHARS - 'Schedule — review '.length)}`
    : 'review a call for a missed booking';
  const excerpt = String(finding?.transcript_excerpt || '').replace(/\s+/g, ' ').trim();
  const excerptLine = excerpt ? ` Auditor noted: "${cutAtWord(excerpt, 220)}". ` : ' ';
  const holdLine = holdReason ? `The call agent held this call, because ${holdReason}. ` : '';
  return {
    action,
    why: holdReason
      ? `Nightly audit flagged a visit; held because ${holdReason}.`
      : 'Nightly audit flagged an agreed visit; nothing is on the calendar.',
    link: `/admin/communications#tab=calls&call=${encodeURIComponent(call.id)}`,
    detail: `${name} (${contactPhone || 'no number'}) had a ${direction} call at ${callAtET} ET that the nightly audit flagged as an agreed visit, `
      + `but the schedule has no matching appointment${call.customer_id ? '' : ' — and the call is not linked to any customer'}.`
      + excerptLine + holdLine + likelyAccountSentence(likelyAccount)
      + HELD_AUDIT_STEP,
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

function isPastAuditGrace(call, holdReason, now, { heldWaitStart, graceMinutes, heldGraceMinutes }) {
  const createdAt = call.created_at ? new Date(call.created_at) : null;
  if (!createdAt || Number.isNaN(createdAt.getTime())) return false;
  const clock = holdReason ? heldWaitStart(call, createdAt) : createdAt;
  const cutoff = new Date(now.getTime() - (holdReason ? heldGraceMinutes : graceMinutes) * 60 * 1000);
  return Boolean(clock && clock <= cutoff);
}

function selectAuditMissCandidates(calls, findingsByCall, now, deps) {
  const { auditInputHash, AUDIT_TRANSCRIPT_CHARS } = require('./call-self-audit');
  const candidates = [];
  for (const call of calls) {
    const finding = findingsByCall.get(call.id);
    if (!finding || call.held_visit_dismissed_at || !call.processing_status || call.processing_status === 'processing') continue;
    if (call.v2_extraction_status === 'valid' && deps.extractConfirmedSlot(call.ai_extraction_enriched)) continue;
    // Match call-incidents.js:175-177: skip truncated transcripts (where a later retraction
    // could sit past the auditor's window) and stale findings whose input hash changed.
    if (String(call.transcription || '').length > AUDIT_TRANSCRIPT_CHARS) continue;
    const storedHash = readJson(finding.detail)?.audit_input_hash;
    if (!storedHash || storedHash !== auditInputHash(call)) continue;
    const holdReason = deps.callHoldReason(call);
    if (!isPastAuditGrace(call, holdReason, now, deps)) continue;
    candidates.push({ call, finding, slot: null, mediaKey: auditMediaKey(call), holdReason });
  }
  return candidates;
}

async function ringAuditMiss(entry, { dedupeKey }, { callFacts, likelyAccountSentence, maskPhone }) {
  const text = auditMissAlert(entry, { callFacts, likelyAccountSentence });
  const excerpt = String(entry.finding?.transcript_excerpt || '').replace(/\s+/g, ' ').trim();
  const created = await raiseAdminAlert(
    'alert',
    { area: 'Schedule', action: text.action, why: text.why, severity: 'needs-you', link: text.link, subject: { type: 'call', id: entry.call.id }, doneWhen: 'visit_booked', who: 'person' },
    {
      detail: text.detail, bell: true, dedupeKey,
      metadata: {
        call_log_id: entry.call.id, customer_id: entry.call.customer_id || null, audit_miss: true,
        audit_finding_id: entry.finding?.id || null, audit_media_key: entry.mediaKey || auditMediaKey(entry.call),
        audit_hold_reason: entry.holdReason || null, ...(excerpt ? { audit_excerpt: excerpt } : {}),
      },
    },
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

async function alreadyAlertedForMedia(dedupeKey, mediaKey) {
  const existing = await db('notifications')
    .where({ recipient_type: 'admin' })
    .whereRaw("metadata->>'dedupeKey' = ?", [dedupeKey])
    .whereRaw("(metadata->>'audit_media_key' IS NULL OR metadata->>'audit_media_key' = ?)", [mediaKey])
    .first('id')
    .catch(() => null);
  return !!existing;
}

// Scoped to the exact mismatch so historical date checks on a previous recording never block
// a newly discovered wrong-day mismatch after recording replacement.
async function alreadyAlertedDateCheck(callId, confirmedDateET, mismatch) {
  const suffix = `${mismatch.visit_id}:${mismatch.date}:${mismatch.time ?? 'none'}`;
  const existing = await db('notifications')
    .where({ recipient_type: 'admin' })
    .whereRaw("metadata->>'dedupeKey' LIKE ?", [`${BELL_DEDUPE_PREFIX}-date:${callId}:%:${suffix}`])
    .whereRaw("metadata->>'confirmed_date_et' = ?", [confirmedDateET])
    .first('id')
    .catch(() => null);
  return !!existing;
}

function splitOpenCallEntries(call, rows, { buildOpenSlotEntry, callHoldReason }) {
  const auditRows = rows.filter((r) => String(r.dedupe_key || '').startsWith(AUDIT_BELL_DEDUPE_PREFIX));
  const slotRows = rows.filter((r) => !String(r.dedupe_key || '').startsWith(AUDIT_BELL_DEDUPE_PREFIX));
  const out = [];
  const slotEntry = slotRows.length ? buildOpenSlotEntry(call, slotRows) : null;
  if (slotEntry) out.push(slotEntry);
  if (!auditRows.length) return out;
  const terminal = Boolean(call.processing_status && call.processing_status !== 'processing');
  if (!terminal) return out;
  const upgraded = !slotRows.length && !auditBellMediaStale(auditRows, call) && call.v2_extraction_status === 'valid'
    ? buildOpenSlotEntry(call, auditRows) : null;
  if (upgraded) upgraded.upgradedFromAudit = true;
  out.push(upgraded || { call, slot: null, rows: auditRows, audit: true, hasPrimaryBell: slotRows.length > 0, holdReason: callHoldReason(call) });
  return out;
}

function applyUpgradedAuditHoldRefresh(entry, plan) {
  const newest = [...entry.rows].sort(newestFirst)[0];
  if (entry.upgradedFromAudit && plan.verdict === 'still_missed' && !plan.ring && entry.holdReason && newest && newest.audit_hold_reason !== entry.holdReason) {
    plan.ring = { mismatch: null, dedupeKey: `${AUDIT_BELL_DEDUPE_PREFIX}hold:${entry.call.id}:${newest.id}` };
    plan.keep = null;
    plan.closes = [{ ids: entry.rows.map((r) => r.id), resolution: REPLACED }];
  }
  return newest?.audit_excerpt || null;
}

async function runAuditBookingMissPass({ now, windowStart, remainingBudget }, deps) {
  const findingsByCall = await loadRecentAuditBookingFindings(windowStart);
  if (!findingsByCall.size) return { misses: 0, alerted: 0 };
  const calls = await db('call_log')
    .whereIn('id', [...findingsByCall.keys()])
    .whereRaw("processing_status IS NOT NULL AND processing_status <> 'processing'")
    .select('id', 'twilio_call_sid', 'recording_sid', 'customer_id', 'direction', 'created_at', 'from_phone', 'to_phone',
      'transcription', 'ai_extraction', 'ai_extraction_enriched', 'v2_extraction_status', 'processing_status',
      'processing_started_at', 'metadata', 'duration_seconds', 'recording_duration_seconds', 'bridged_at',
      db.raw(deps.liveDecisionSelect),
      db.raw("metadata->'held_visit_dismissed'->>'at' AS held_visit_dismissed_at"));
  const candidates = selectAuditMissCandidates(calls, findingsByCall, now, deps);
  if (!candidates.length) return { misses: 0, alerted: 0 };
  const { namesakes, accounts } = await deps.loadNamesakeAccounts(candidates);
  const bookedRows = await deps.loadBookingRows(candidates, new Map());
  const unbooked = candidates.filter((entry) => !auditClearingRow(entry.call, bookedRows, deps));
  if (!unbooked.length) return { misses: 0, alerted: 0 };
  deps.nameLikelyAccounts(unbooked, namesakes, accounts);
  const officeTaskCalls = await deps.loadAgreedJobTaskCallIds(unbooked);
  let alerted = 0;
  for (const entry of unbooked) {
    if (officeTaskCalls.has(String(entry.call.id))) continue;
    // Version the audit key by mediaKey (recording_sid + direction + transcript) so a replaced
    // recording can alert again while keeping same-recording dismissals silent forever.
    const auditKey = `${AUDIT_BELL_DEDUPE_PREFIX}${entry.call.id}:${entry.mediaKey}`;
    if (await alreadyAlertedForMedia(`${BELL_DEDUPE_PREFIX}:${entry.call.id}`, entry.mediaKey) || await deps.alreadyAlerted(auditKey)) continue;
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
  SUPERSEDED_INPUT,
  auditMediaKey,
  auditBellMediaStale,
  alreadyAlertedForMedia,
  alreadyAlertedDateCheck,
  splitOpenCallEntries,
  applyUpgradedAuditHoldRefresh,
  auditRowClearsCall,
  auditClearingRow,
  classifyOpenAuditBookingMiss,
  auditMissAlert,
  ringAuditMiss,
  runAuditBookingMissPass,
};
