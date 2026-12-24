'use strict';

/**
 * Wave 1C — Safe Caller Promise Email-Only Auto-Fulfillment ($0 spend).
 *
 * Owner directives:
 *   - 2026-11-28 ("ok go", Wave 1C): fulfill safe non-quote caller promises
 *     ('send_appointment_confirmation' and non-WDO 'send_report') via email only
 *     ($0, no SMS), closing the call_commitments row ONLY on verified logged
 *     provider-accepted email_messages send proof via canonical refreshFulfillment.
 *   - Standing exclusions: termite / WDO reports always stay with a licensed
 *     person; cross-call do-not-contact opt-outs (including schema_failed V2
 *     extractions via utils/call-dnc.js) always hold; ambiguous multi-visit or
 *     multi-report customers stay for a person; explicit SMS/call channel
 *     promises are never substituted with email.
 *
 * Ships 100% DARK behind GATE_CALL_PROMISE_AUTO_FULFILL=true + strict ISO-with-zone
 * CALL_PROMISE_AUTO_FULFILL_CREATED_AFTER. Off = zero DB queries, zero sends.
 */

const db = require('../models/db');
const logger = require('./logger');
const { callPromiseAutoFulfillLive } = require('../config/feature-gates');
const { parseCreatedAfter } = require('./lead-estimate-auto-send');
const callCommitments = require('./call-commitments');
const { whereNotSandboxCall } = require('./voice-agent/relay-protocol');
const { TRANSCRIPTION_PROVIDER: RELAY_TRANSCRIPTION_PROVIDER } = require('./voice-agent/relay-transcript');
const { whereCallDoNotContact } = require('../utils/call-dnc');
const { etDateString, addETDays } = require('../utils/datetime-et');
const { detectServiceLine } = require('./service-report/service-line-configs');

const SAFE_PROMISE_KINDS = Object.freeze(['send_appointment_confirmation', 'send_report']);
const EXCLUDED_PROMISED_REPORT_LINES = new Set(['termite', 'lawn', 'palm', 'tree_shrub']);
const EMAIL_ALLOWED_CHANNELS = new Set(['', 'email', 'unknown']);
const PROVIDER_ACCEPTED_EMAIL_STATUSES = Object.freeze(['sent', 'delivered', 'opened', 'clicked']);
const ACTIVE_VISIT_EXCLUDED_STATUSES = Object.freeze(['completed', 'cancelled', 'skipped', 'no_show']);
const AUDIT_ACTION_ATTEMPT = 'call_promise_auto_fulfill_attempt';
const EMAIL_SUPPRESSING_FLAGS = Object.freeze([
  'do_not_email',
  'do_not_contact',
  'attorney_represented',
  'legal_threat',
  'dispute_open',
]);
const DEFAULT_LIMIT = 15;
const PAGE_SIZE_FLOOR = 40;
const REPORT_LOOKBACK_DAYS = 30;
const SIMPLE_EMAIL_RE = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/;
const WDO_OR_TERMITE_RE = /\b(wdo|wood[\s-]?destroying|termite|termites|subterranean|drywood|fumigation|tenting|sentricon|trelona|bora[\s-]?care)\b/i;

function parsePositiveInt(value, fallback) {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function callPromiseAutoFulfillConfigFromEnv(env = process.env) {
  return {
    ...parseCreatedAfter(env.CALL_PROMISE_AUTO_FULFILL_CREATED_AFTER),
    limit: parsePositiveInt(env.CALL_PROMISE_AUTO_FULFILL_LIMIT, DEFAULT_LIMIT),
  };
}

function last10(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  return digits.length >= 10 ? digits.slice(-10) : '';
}

function parseJsonObject(value) {
  if (!value) return {};
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function isWdoOrTermiteRecord(record = {}) {
  const notes = parseJsonObject(record.structured_notes);
  if (notes.wdo || notes.wdoInspectionId || notes.wdoReport || notes.isWdo === true) return true;
  const combined = [
    record.service_type,
    record.visit_service_type,
    record.service_line,
    notes.serviceType,
    notes.serviceLine,
    notes.category,
  ].filter(Boolean).join(' ');
  return WDO_OR_TERMITE_RE.test(combined);
}

// Exclude lawn reports here because delivery-queue.js enforces recommendation
// grounding seals, assessment pinning, and render-window fencing for lawn copy.
function isLawnServiceRecord(record = {}) {
  if (String(record.service_line || '').trim().toLowerCase() === 'lawn') return true;
  if (record.service_type && detectServiceLine(record.service_type) === 'lawn') return true;
  if (record.visit_service_type && detectServiceLine(record.visit_service_type) === 'lawn') return true;
  return false;
}

function hasGroundedEvidence(evidence) {
  let items = evidence;
  if (typeof items === 'string') {
    try { items = JSON.parse(items); } catch { return false; }
  }
  if (!Array.isArray(items) || !items.length) return false;
  return items.some((entry) => {
    if (typeof entry === 'string') return Boolean(entry.trim());
    if (entry && typeof entry === 'object') return Boolean(String(entry.quote || '').trim());
    return false;
  });
}

function promiseCorpus(row = {}) {
  let items = row.evidence;
  if (typeof items === 'string') {
    try { items = JSON.parse(items); } catch { items = []; }
  }
  const quotes = Array.isArray(items)
    ? items.map((e) => (typeof e === 'string' ? e : e?.quote)).filter(Boolean)
    : [];
  return [row.subject, row.description, ...quotes].filter(Boolean).join(' ');
}

const PROMISED_LINE_RULES = [
  [WDO_OR_TERMITE_RE, 'termite'],
  [/\b(lawn|turf|fertiliz|weed|grass|soil)\b/i, 'lawn'],
  [/\bpalm(s)?\b/i, 'palm'],
  [/\bmosquito(es)?\b/i, 'mosquito'],
  [/\b(rodent|rat|mice|mouse)\b/i, 'rodent'],
  [/\b(tree|shrub|ornamental)\b/i, 'tree_shrub'],
  [/\b(general\s+pest|quarterly\s+pest|pest\s+control|interior\s+pest|perimeter\s+pest)\b/i, 'pest'],
];

function promisedReportLine(row = {}) {
  const corpus = promiseCorpus(row);
  if (!corpus) return null;
  for (const [re, line] of PROMISED_LINE_RULES) {
    if (re.test(corpus)) return line;
  }
  return null;
}

function isDeferredByFloor(row, now) {
  const dueType = String(row?.due_type || '').trim().toLowerCase();
  if (!row?.due_at || dueType === 'deadline') return false;
  const floorMs = new Date(row.due_at).getTime();
  return Number.isFinite(floorMs) && now instanceof Date && floorMs > now.getTime();
}

function isMarinTranscriptOnlyCallPromise(row) {
  return row?.call_answered_by === 'ai_agent'
    && !row?.call_recording_url
    && row?.call_transcription_provider === RELAY_TRANSCRIPTION_PROVIDER;
}

function commitmentRowEligible(row, createdAfter, now = new Date()) {
  if (!row || row.party !== 'waves' || row.status !== 'open' || row.human_state != null) {
    return { eligible: false, reason: 'not_open_waves_commitment' };
  }
  if (isMarinTranscriptOnlyCallPromise(row)) {
    return { eligible: false, reason: 'marin_ai_post_process_no_comms' };
  }
  if (!SAFE_PROMISE_KINDS.includes(row.kind)) {
    return { eligible: false, reason: 'unsupported_kind' };
  }
  if (row.kind === 'send_report' && EXCLUDED_PROMISED_REPORT_LINES.has(promisedReportLine(row))) {
    return { eligible: false, reason: 'excluded_promised_report_line' };
  }
  const channel = String(row.channel || '').trim().toLowerCase();
  if (!EMAIL_ALLOWED_CHANNELS.has(channel)) {
    return { eligible: false, reason: 'non_email_channel_promised' };
  }
  if (!row.customer_id || !row.call_log_id) {
    return { eligible: false, reason: 'unlinked_call_or_customer' };
  }
  const createdMs = row.created_at ? new Date(row.created_at).getTime() : NaN;
  if (!Number.isFinite(createdMs) || !(createdAfter instanceof Date) || createdMs <= createdAfter.getTime()) {
    return { eligible: false, reason: 'predates_cutoff' };
  }
  if (isDeferredByFloor(row, now)) {
    return { eligible: false, reason: 'before_promised_floor' };
  }
  if (!hasGroundedEvidence(row.evidence)) return { eligible: false, reason: 'ungrounded_commitment' };
  return { eligible: true, reason: null };
}

function customerCallPhone(row) {
  return String(row?.call_direction || '').startsWith('outbound') ? row?.to_phone : row?.from_phone;
}

async function customerHasCollectionsEmailBlock(database, customerId) {
  if (!customerId) return false;
  const hit = await database('collections_flags')
    .where({ customer_id: customerId })
    .whereNull('released_at')
    .whereIn('flag', EMAIL_SUPPRESSING_FLAGS)
    .first('id');
  return Boolean(hit);
}

async function customerHasCallDoNotContact(database, { customerId, callId, phones = [] }) {
  const digits = [...new Set(phones.map(last10).filter(Boolean))];
  const hit = await database('call_log')
    .modify((q) => whereNotSandboxCall(q))
    .where((scope) => {
      if (customerId) scope.orWhere({ customer_id: customerId });
      if (callId) scope.orWhere({ id: callId });
      for (const d of digits) {
        scope.orWhereRaw(
          "RIGHT(regexp_replace(COALESCE(CASE WHEN COALESCE(direction, '') LIKE 'outbound%' THEN to_phone ELSE from_phone END, ''), '[^0-9]', '', 'g'), 10) = ?",
          [d],
        );
      }
    })
    .modify((q) => whereCallDoNotContact(q))
    .first('id');
  return Boolean(hit);
}

function callEvidenceBounds(row) {
  const fallback = new Date(row.call_created_at || row.created_at);
  const baseAfter = (typeof callCommitments.callEndedAt === 'function'
    ? callCommitments.callEndedAt({
      created_at: row.call_created_at || row.created_at,
      bridged_at: row.call_bridged_at,
      direction: row.call_direction,
      duration_seconds: row.call_duration_seconds,
    })
    : null) || fallback;
  const after = typeof callCommitments.associationFrom === 'function'
    ? callCommitments.associationFrom(row, baseAfter)
    : baseAfter;
  const until = typeof callCommitments.windowEnd === 'function'
    ? callCommitments.windowEnd(baseAfter)
    : null;
  return { after, until };
}

async function findAcceptedEmailProof(database, { customerId, templatePrefix, after, until = null }) {
  if (!customerId || !after) return null;
  let query = database('email_messages')
    .where({ recipient_type: 'customer', recipient_id: String(customerId) })
    .where('template_key', 'like', `${templatePrefix}%`)
    .whereIn('status', PROVIDER_ACCEPTED_EMAIL_STATUSES)
    .where('sent_at', '>', after);
  if (until instanceof Date && Number.isFinite(until.getTime())) {
    query = query.where('sent_at', '<=', until);
  }
  return query.orderBy('sent_at', 'asc').first('id', 'sent_at');
}

async function resolveUnambiguousAppointmentVisit(database, customerId, now) {
  const todayEt = etDateString(now);
  const upcoming = await database('scheduled_services')
    .where({ customer_id: customerId })
    .where('scheduled_date', '>=', todayEt)
    .whereNotIn('status', ACTIVE_VISIT_EXCLUDED_STATUSES)
    .orderBy('scheduled_date', 'asc')
    .limit(2)
    .select('id', 'scheduled_date', 'window_start', 'window_end', 'service_type', 'status');
  if (!upcoming || upcoming.length !== 1) return null;
  const visit = upcoming[0];
  const { composeScheduledApptTime } = require('./appointment-reminders');
  const appointmentTime = composeScheduledApptTime(visit);
  if (!appointmentTime || Number.isNaN(appointmentTime.getTime())) return null;
  if (!(now instanceof Date) || appointmentTime.getTime() <= now.getTime()) return null;
  return { visit, appointmentTime };
}

async function resolveUnambiguousCompletedReport(database, row, now) {
  const promisedLine = promisedReportLine(row);
  if (EXCLUDED_PROMISED_REPORT_LINES.has(promisedLine)) return null;

  const floorDate = addETDays(now, -REPORT_LOOKBACK_DAYS);
  const records = await database('service_records as sr')
    .leftJoin('scheduled_services as ss', 'sr.scheduled_service_id', 'ss.id')
    .where({ 'sr.customer_id': row.customer_id, 'sr.status': 'completed' })
    .where('sr.created_at', '>=', floorDate)
    .orderBy('sr.created_at', 'desc')
    .limit(2)
    .select(
      'sr.id',
      'sr.customer_id',
      'sr.report_view_token',
      'sr.service_type',
      'sr.service_line',
      'sr.structured_notes',
      'ss.service_type as visit_service_type',
    );
  if (!records || records.length !== 1) return null;
  const record = records[0];
  if (!record.report_view_token) return null;
  if (isWdoOrTermiteRecord(record) || isLawnServiceRecord(record)) return null;
  const recordLine = String(
    record.service_line || detectServiceLine(record.service_type || record.visit_service_type) || '',
  ).trim().toLowerCase();
  if (promisedLine && recordLine && promisedLine !== recordLine) return null;
  const linkedAssessment = await database('lawn_assessments').where({ service_record_id: record.id }).first('id');
  if (linkedAssessment) return null;
  return record;
}

async function appointmentVisitStillActive(database, visitId) {
  if (!visitId) return false;
  try {
    const [visit, reminder] = await Promise.all([
      database('scheduled_services').where({ id: visitId }).first('id', 'status'),
      database('appointment_reminders')
        .where({ scheduled_service_id: visitId })
        .orderBy('created_at', 'desc')
        .first('cancelled')
        .catch(() => null),
    ]);
    if (!visit) return false;
    if (ACTIVE_VISIT_EXCLUDED_STATUSES.includes(String(visit.status || '').toLowerCase())) return false;
    return reminder?.cancelled !== true;
  } catch {
    return false;
  }
}

async function claimCommitmentAttempt(database, commitmentId, kind) {
  const runInTx = (fn) => (typeof database.transaction === 'function' ? database.transaction(fn) : fn(database));
  return runInTx(async (trx) => {
    if (typeof trx.raw === 'function') {
      await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))', [AUDIT_ACTION_ATTEMPT, String(commitmentId)]);
    }
    const live = await trx('call_commitments').where({ id: commitmentId, status: 'open' }).whereNull('human_state').first('id');
    const prior = live
      ? await trx('audit_log').where({ resource_type: 'call_commitment', resource_id: commitmentId, action: AUDIT_ACTION_ATTEMPT }).first('id')
      : null;
    if (!live || prior) return null;
    const inserted = await trx('audit_log').insert({
      actor_type: 'system',
      action: AUDIT_ACTION_ATTEMPT,
      resource_type: 'call_commitment',
      resource_id: commitmentId,
      metadata: JSON.stringify({ kind, channel: 'email' }),
    }).returning('id');
    return { auditId: Array.isArray(inserted) ? inserted[0]?.id || null : null };
  });
}

async function releaseCommitmentAttempt(database, commitmentId, auditId = null) {
  const where = auditId
    ? { id: auditId }
    : { resource_type: 'call_commitment', resource_id: commitmentId, action: AUDIT_ACTION_ATTEMPT };
  await database('audit_log').where(where).del();
}

async function defaultResolveAppointmentDayOnly({ database, customerId, scheduledServiceId, appointmentTime }) {
  const reminders = require('./appointment-reminders');
  const [prefs, reminderRow] = await Promise.all([
    reminders.getReminderPrefs(customerId, { scheduledServiceId, conn: database }).catch(() => ({ unavailable: true })),
    database('appointment_reminders')
      .where({ scheduled_service_id: scheduledServiceId, cancelled: false })
      .orderBy('created_at', 'desc')
      .first('windows_preclosed')
      .catch(() => null),
  ]);
  if (prefs?.unavailable) return { dayOnly: false, held: true, reason: 'preferences_unavailable' };
  if (prefs?.emailEnabled === false || prefs?.appointmentConfirmation === false) {
    return {
      dayOnly: false,
      held: false,
      optedOut: true,
      reason: prefs?.emailEnabled === false ? 'email_disabled' : 'appointment_confirmation_disabled',
    };
  }
  const dayOnly = await reminders.confirmationDayOnly(reminderRow, { scheduledServiceId, apptTime: appointmentTime, prefs });
  return { dayOnly: Boolean(dayOnly), held: false };
}

async function candidateCallPromisePage(database, createdAfter, limit, after = null) {
  let query = database('call_commitments as cc')
    .join('call_log as cl', 'cl.id', 'cc.call_log_id')
    .join('customers as cu', 'cu.id', 'cl.customer_id')
    .where({ 'cc.party': 'waves', 'cc.status': 'open' })
    .whereNull('cc.human_state')
    .whereIn('cc.kind', SAFE_PROMISE_KINDS)
    .whereRaw(`NOT ${callCommitments.staleAiRowSql('cc')}`)
    .where('cc.created_at', '>', createdAfter)
    .whereNull('cu.deleted_at')
    .where('cu.active', true)
    .where((ps) => ps.whereNull('cu.pipeline_stage').orWhereNotIn('cu.pipeline_stage', ['churned', 'lost']))
    .where((ch) => ch.whereNull('cc.channel').orWhereIn('cc.channel', ['email', 'unknown']))
    .modify((q) => whereNotSandboxCall(q, 'cl.source'))
    .whereRaw(require('./call-second-phone').notHeldBySecondPhoneSql('cl'))
    .whereRaw("NOT (COALESCE(cl.answered_by, '') = 'ai_agent' AND COALESCE(cl.recording_url, '') = '' AND COALESCE(cl.transcription_provider, '') = ?)", [RELAY_TRANSCRIPTION_PROVIDER])
    .whereNotExists(function noPriorAttempt() {
      this.select(database.raw('1'))
        .from('audit_log as al')
        .whereRaw('al.resource_id = cc.id')
        .where('al.resource_type', 'call_commitment')
        .where('al.action', AUDIT_ACTION_ATTEMPT);
    });
  if (after && after.createdAtExact && after.id != null) {
    query = query.whereRaw('(cc.created_at, cc.id) > (?::timestamptz, ?)', [after.createdAtExact, after.id]);
  }
  return query
    .orderBy('cc.created_at', 'asc')
    .orderBy('cc.id', 'asc')
    .limit(limit)
    .select(
      'cc.id', 'cc.call_log_id', 'cc.party', 'cc.kind', 'cc.status', 'cc.human_state',
      'cc.channel', 'cc.subject', 'cc.description', 'cc.evidence', 'cc.due_at', 'cc.due_type', 'cc.created_at',
      database.raw('cc.created_at::text AS created_at_exact'),
      'cl.customer_id', 'cl.direction as call_direction', 'cl.from_phone', 'cl.to_phone',
      'cl.answered_by as call_answered_by', 'cl.recording_url as call_recording_url',
      'cl.transcription_provider as call_transcription_provider',
      'cl.created_at as call_created_at', 'cl.bridged_at as call_bridged_at',
      'cl.duration_seconds as call_duration_seconds',
      'cu.email as customer_email', 'cu.phone as customer_phone',
      'cu.active as customer_active', 'cu.pipeline_stage as customer_pipeline_stage',
    );
}

async function resolvePromiseTarget(database, row, now) {
  return row.kind === 'send_appointment_confirmation'
    ? resolveUnambiguousAppointmentVisit(database, row.customer_id, now)
    : resolveUnambiguousCompletedReport(database, row, now);
}

async function sendPromiseEmail({ row, target, dayOnly = false, stillCurrent = null, sendConfirmation, sendReport }) {
  if (row.kind === 'send_appointment_confirmation') {
    return sendConfirmation({
      customerId: row.customer_id,
      scheduledServiceId: target.visit.id,
      appointmentTime: target.appointmentTime,
      serviceLabel: target.visit.service_type || 'service',
      idempotencyKey: `appointment.confirmation:${target.visit.id}:${target.appointmentTime.getTime()}:call_promise_${row.id}`,
      ...(dayOnly ? { dayOnly: true } : {}),
      ...(stillCurrent ? { stillCurrent } : {}),
    });
  }
  return sendReport(target.id, {
    token: target.report_view_token,
    forceFreshPdf: true,
    idempotencyKeySuffix: `call_promise_${row.id}`,
  });
}

async function resolveDeliveryDayOnly({ row, target, database, resolveDayOnly }) {
  if (row.kind !== 'send_appointment_confirmation') return { dayOnly: false, held: false };
  return resolveDayOnly({
    database,
    customerId: row.customer_id,
    scheduledServiceId: target.visit.id,
    appointmentTime: target.appointmentTime,
  });
}

function isPreDispatchDeferral(outcome) {
  return Boolean(
    outcome && (
      outcome.held === true
      || outcome.deferred === true
      || outcome.transient === true
      || outcome.retryable === true
    ),
  );
}

async function dispatchAndVerifyPromise({
  row, target, dayOnly, database, bounds, templatePrefix, sendConfirmation, sendReport, refreshCall, results,
}) {
  const stillCurrent = row.kind === 'send_appointment_confirmation'
    ? () => appointmentVisitStillActive(database, target.visit.id)
    : null;
  if (stillCurrent && !(await stillCurrent())) {
    results.skipped += 1;
    logger.info(`[call-promise-auto-fulfill] visit ${target.visit.id} cancelled/closed before claim — skipping commitment ${row.id}`);
    return false;
  }

  const claim = await claimCommitmentAttempt(database, row.id, row.kind);
  if (!claim) { results.skipped += 1; return false; }

  const outcome = await sendPromiseEmail({ row, target, dayOnly, stillCurrent, sendConfirmation, sendReport });
  if (!outcome?.ok) {
    if (isPreDispatchDeferral(outcome)) {
      await releaseCommitmentAttempt(database, row.id, claim.auditId);
      results.skipped += 1;
      logger.info(`[call-promise-auto-fulfill] ${row.kind} deferred (${outcome.reason || 'transient'}) for commitment ${row.id} — released for retry`);
      return false;
    }
    results.failed += 1;
    logger.warn(`[call-promise-auto-fulfill] ${row.kind} email not delivered for commitment ${row.id}: ${outcome?.error || outcome?.reason || 'unknown'}`);
    return false;
  }

  const loggedProof = await findAcceptedEmailProof(database, { customerId: row.customer_id, templatePrefix, ...bounds });
  if (!loggedProof) {
    results.failed += 1;
    logger.warn(`[call-promise-auto-fulfill] ${row.kind} email returned ok without logged email_messages proof for commitment ${row.id} — left open`);
    return false;
  }

  await refreshCall(database, row.call_log_id);
  results.fulfilled += 1;
  logger.info(`[call-promise-auto-fulfill] fulfilled ${row.kind} commitment ${row.id} via email_messages ${loggedProof.id}`);
  return true;
}

async function fulfillSingleCallPromise({
  row, database, now, createdAfter, sendConfirmation, sendReport, resolveDayOnly, refreshCall, results,
}) {
  if (!commitmentRowEligible(row, createdAfter, now).eligible || !SIMPLE_EMAIL_RE.test(String(row.customer_email || '').trim())) {
    results.skipped += 1;
    return false;
  }

  const [dnc, flagged] = await Promise.all([
    customerHasCallDoNotContact(database, {
      customerId: row.customer_id,
      callId: row.call_log_id,
      phones: [customerCallPhone(row), row.customer_phone],
    }),
    customerHasCollectionsEmailBlock(database, row.customer_id),
  ]);
  if (dnc || flagged) { results.skipped += 1; return false; }

  const bounds = callEvidenceBounds(row);
  const templatePrefix = row.kind === 'send_appointment_confirmation' ? 'appointment.confirmation' : 'service.report';
  if (await findAcceptedEmailProof(database, { customerId: row.customer_id, templatePrefix, ...bounds })) {
    await refreshCall(database, row.call_log_id);
    results.alreadyFulfilled += 1;
    return false;
  }
  if (bounds.until instanceof Date && Number.isFinite(bounds.until.getTime()) && now.getTime() > bounds.until.getTime()) {
    results.skipped += 1;
    return false;
  }

  const target = await resolvePromiseTarget(database, row, now);
  if (!target) { results.skipped += 1; return false; }

  const dayDecision = await resolveDeliveryDayOnly({ row, target, database, resolveDayOnly });
  if (dayDecision?.held || dayDecision?.optedOut) {
    results.skipped += 1;
    logger.info(`[call-promise-auto-fulfill] ${row.kind} skipped (${dayDecision.reason || 'preference_or_hold'}) for commitment ${row.id}`);
    return false;
  }

  return dispatchAndVerifyPromise({
    row,
    target,
    dayOnly: dayDecision?.dayOnly === true,
    database,
    bounds,
    templatePrefix,
    sendConfirmation,
    sendReport,
    refreshCall,
    results,
  });
}

async function processBatchPage({
  page, database, now, createdAfter, sendConfirmation, sendReport, resolveDayOnly, refreshCall, results, state,
}) {
  for (const row of page) {
    if (state.actions >= state.maxActions) break;
    state.cursor = { createdAtExact: row.created_at_exact || null, id: row.id };
    results.scanned += 1;
    try {
      const sent = await fulfillSingleCallPromise({
        row, database, now, createdAfter, sendConfirmation, sendReport, resolveDayOnly, refreshCall, results,
      });
      if (sent) state.actions += 1;
    } catch (err) {
      results.failed += 1;
      logger.warn(`[call-promise-auto-fulfill] commitment ${row.id} failed — continuing batch: ${err.message}`);
    }
  }
}

async function processCallPromiseAutoFulfillBatch({
  database = db,
  now = new Date(),
  config = callPromiseAutoFulfillConfigFromEnv(),
  sendConfirmationEmail,
  sendServiceReportEmail,
  resolveAppointmentDayOnly,
  refreshCallCommitments,
} = {}) {
  const results = {
    gateOff: false,
    cutoffProblem: null,
    scanned: 0,
    fulfilled: 0,
    alreadyFulfilled: 0,
    skipped: 0,
    failed: 0,
  };
  if (!callPromiseAutoFulfillLive()) {
    results.gateOff = true;
    return results;
  }
  if (!(config.createdAfter instanceof Date) || !Number.isFinite(config.createdAfter.getTime())) {
    results.cutoffProblem = config.createdAfterProblem || 'unset';
    return results;
  }

  const sendConfirmation = sendConfirmationEmail || ((args) => require('./appointment-email').sendAppointmentConfirmationEmail(args));
  const sendReport = sendServiceReportEmail || ((id, opts) => require('./service-report/email-delivery').sendServiceReportV1Email(id, opts));
  const resolveDayOnly = resolveAppointmentDayOnly || defaultResolveAppointmentDayOnly;
  const refreshCall = refreshCallCommitments || ((conn, callId) => callCommitments.refreshFulfillment(conn, callId));
  const maxActions = Math.max(1, Number(config.limit || DEFAULT_LIMIT));
  const pageSize = Math.max(maxActions * 2, PAGE_SIZE_FLOOR);
  const state = { actions: 0, maxActions, cursor: null };

  while (state.actions < state.maxActions) {
    const page = await candidateCallPromisePage(database, config.createdAfter, pageSize, state.cursor);
    if (!page.length) break;
    await processBatchPage({
      page,
      database,
      now,
      createdAfter: config.createdAfter,
      sendConfirmation,
      sendReport,
      resolveDayOnly,
      refreshCall,
      results,
      state,
    });
    if (page.length < pageSize) break;
  }
  return results;
}

module.exports = {
  SAFE_PROMISE_KINDS,
  AUDIT_ACTION_ATTEMPT,
  EMAIL_SUPPRESSING_FLAGS,
  callPromiseAutoFulfillConfigFromEnv,
  isWdoOrTermiteRecord,
  isLawnServiceRecord,
  promisedReportLine,
  customerCallPhone,
  hasGroundedEvidence,
  commitmentRowEligible,
  processCallPromiseAutoFulfillBatch,
};
