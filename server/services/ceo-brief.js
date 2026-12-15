'use strict';

/**
 * 7:10 AM ET CEO Brief & Graduation Scoreboard (PR 3).
 *
 * Read-only daily executive digest answering four operational questions:
 *   1. Tech #2 Mon-Thu billable pest stops booked vs the 48/wk target.
 *   2. Yesterday's autonomous `agent_runs` wins grouped by workflow.
 *   3. Canonical SMS Graduation Scoreboard via `sms-graduation.js`
 *      (`computeReadiness` + `rollupSuggestOutcomes`, cohort + backstop aware).
 *   4. Up to 5 owner-actionable open exceptions (excluding Activity-only alerts).
 */

const db = require('../models/db');
const logger = require('./logger');
const { dateOnlyString, validDateOnly } = require('../utils/date-only');
const { etDateString, addETDays, parseETDateTime } = require('../utils/datetime-et');
const { applyAssignable } = require('./technician-eligibility');
const { isInternalTestCustomerId } = require('./internal-test-customers');
const { isAlwaysFreeServiceType, isConsultationServiceType } = require('./no-cost-visit-types');
const { THRESHOLDS } = require('./sms-graduation');
const { CUSTOMER_STAGES, CONVERSION_DATE_SQL } = require('./customer-stages');
const { MEMBERSHIP_TIER_SQL, isMembershipTier } = require('./billing-lane');
const { isUndeliveredSelfServe, firstDeliveryEvidenceMs } = require('./self-serve-estimates');
const { VOICE_RELAY_SANDBOX_SOURCE, TECH_VOICE_SOURCE, whereNotSandboxCall } = require('./voice-agent/relay-protocol');
const NotificationService = require('./notification-service');

const WEEKLY_TECH2_PEST_TARGET = 48;
const GRADUATION_TARGET_REVIEWS = THRESHOLDS.suggestToAutosend.minDecided;
const GRADUATION_MIN_APPROVAL_PCT = Math.round(THRESHOLDS.suggestToAutosend.minAcceptedRate * 100);
const MAX_EXCEPTIONS = 5;
const FUNNEL_SHORT_DAYS = 7;
const FUNNEL_LONG_DAYS = 30;
const CALLBACK_SERVICE_PATTERN = /re-?service|reservice|callback/i;

const EXCLUDED_VISIT_STATUSES = Object.freeze(['cancelled', 'canceled', 'rescheduled', 'skipped']);

function monThuRangeForDate(dateEt) {
  const [y, m, d] = String(dateEt).split('-').map(Number);
  const noonUtc = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
  const dow = noonUtc.getUTCDay();
  const offsetToMon = dow === 0 ? -6 : 1 - dow;
  const monday = addETDays(noonUtc, offsetToMon);
  const thursday = addETDays(monday, 3);
  return {
    startDate: etDateString(monday),
    endDate: etDateString(thursday),
  };
}

function etDayBounds(dateEt) {
  const start = parseETDateTime(`${dateEt}T00:00:00`);
  const noon = parseETDateTime(`${dateEt}T12:00:00`);
  const nextDate = etDateString(addETDays(noon, 1));
  const end = parseETDateTime(`${nextDate}T00:00:00`);
  return { start, end };
}

function resolveTech2ConfigId(env = process.env) {
  const raw = env?.CEO_BRIEF_TECH2_ID ?? env?.TECH_2_TECHNICIAN_ID ?? env?.SECOND_TECH_ID ?? '';
  const trimmed = String(raw).trim();
  return trimmed || null;
}

function pickTechNumber2(rows, env = process.env) {
  if (!Array.isArray(rows) || !rows.length) return { tech: null, seatStatus: 'unassigned' };
  const explicitId = resolveTech2ConfigId(env);
  const nonAdmin = rows.filter((r) => String(r.role || '').toLowerCase() !== 'admin');
  if (explicitId) {
    const matched = rows.find((r) => String(r.id) === explicitId) || null;
    return matched ? { tech: matched, seatStatus: 'assigned' } : { tech: null, seatStatus: 'unassigned' };
  }
  if (nonAdmin.length === 1) return { tech: nonAdmin[0], seatStatus: 'assigned' };
  if (nonAdmin.length > 1) return { tech: null, seatStatus: 'ambiguous' };
  return { tech: null, seatStatus: 'unassigned' };
}

function isBillablePestStop(row) {
  if (!row || isInternalTestCustomerId(row.customer_id)) return false;
  if (isAlwaysFreeServiceType(row.service_type)) return false;
  if (isConsultationServiceType(row.service_type) && !(Number(row.estimated_price) > 0)) return false;
  return true;
}

function countDistinctPestStops(rows) {
  const seen = new Set();
  for (const row of rows || []) {
    if (!isBillablePestStop(row)) continue;
    const key = row.visit_id ? `visit:${row.visit_id}` : `row:${row.id}`;
    seen.add(key);
  }
  return seen.size;
}

async function loadTech2MonThuPest(database, weekRange, env = process.env) {
  const assignable = await applyAssignable(database('technicians'))
    .select('id', 'name', 'role')
    .orderBy('id', 'asc');
  const { tech: tech2, seatStatus } = pickTechNumber2(assignable, env);
  if (!tech2) {
    return {
      technicianId: null,
      name: null,
      seatStatus,
      monThuPestStops: 0,
      target: WEEKLY_TECH2_PEST_TARGET,
      gapToTarget: WEEKLY_TECH2_PEST_TARGET,
      utilizationPct: 0,
      weekRange,
    };
  }
  const rows = await database('scheduled_services')
    .where('technician_id', tech2.id)
    .where('scheduled_date', '>=', weekRange.startDate)
    .where('scheduled_date', '<=', weekRange.endDate)
    .whereNotIn('status', EXCLUDED_VISIT_STATUSES)
    .select('id', 'visit_id', 'customer_id', 'service_type', 'scheduled_date', 'estimated_price');
  const monThuPestStops = countDistinctPestStops(rows);
  return {
    technicianId: tech2.id,
    name: tech2.name || null,
    seatStatus,
    monThuPestStops,
    target: WEEKLY_TECH2_PEST_TARGET,
    gapToTarget: Math.max(0, WEEKLY_TECH2_PEST_TARGET - monThuPestStops),
    utilizationPct: Math.round((monThuPestStops / WEEKLY_TECH2_PEST_TARGET) * 1000) / 10,
    weekRange,
  };
}

function summarizeYesterdayRuns(rows) {
  const byWorkflow = new Map();
  const erroredRuns = [];
  let totalSucceeded = 0;
  let totalErrored = 0;

  for (const row of rows || []) {
    const wf = row.workflow_id || 'unknown';
    const entry = byWorkflow.get(wf) || { workflowId: wf, total: 0, succeeded: 0, errored: 0 };
    entry.total += 1;
    if (row.result === 'succeeded') {
      entry.succeeded += 1;
      totalSucceeded += 1;
    } else if (row.result === 'errored' || row.result === 'timed_out') {
      entry.errored += 1;
      totalErrored += 1;
      erroredRuns.push(row);
    }
    byWorkflow.set(wf, entry);
  }

  const workflows = [...byWorkflow.values()].sort((a, b) => b.total - a.total);
  return { workflows, totalRuns: (rows || []).length, totalSucceeded, totalErrored, erroredRuns };
}

async function loadYesterdayAgentWins(database, yesterdayEt) {
  const { start, end } = etDayBounds(yesterdayEt);
  const rows = await database('agent_runs')
    .where('started_at', '>=', start)
    .where('started_at', '<', end)
    .whereNotNull('workflow_id')
    .select('workflow_id', 'result', 'error_message', 'link', 'summary', 'source_run_id', 'started_at');
  const summary = summarizeYesterdayRuns(rows);
  return { date: yesterdayEt, ...summary };
}

async function loadYesterdayBellCount(database, yesterdayEt) {
  const { start, end } = etDayBounds(yesterdayEt);
  const { _private: notifPrivate } = require('./notification-service');
  let query = database('notifications')
    .where({ recipient_type: 'admin' })
    .where('created_at', '>=', start)
    .where('created_at', '<', end);
  if (typeof notifPrivate?.excludeActivityOnlyFromBell === 'function') {
    query = notifPrivate.excludeActivityOnlyFromBell(query);
  } else {
    query = query.whereRaw("COALESCE(metadata->>'feed', '') <> 'activity'");
  }
  const rows = await query.select('id', 'done_at');
  const list = Array.isArray(rows) ? rows : [];
  const open = list.filter((r) => !r.done_at).length;
  return { date: yesterdayEt, total: list.length, open };
}

function buildIntentMap({ rows, seenIntents, outcomeRollup, suggestMode }) {
  const byIntent = new Map();
  const ensure = (rawIntent) => {
    const intent = rawIntent || 'GENERAL';
    if (!byIntent.has(intent)) {
      byIntent.set(intent, {
        intent,
        mode: 'shadow',
        locked: suggestMode.isEscalationIntent(intent),
        cohort: { accepted: 0, corrected: 0, ignored: 0 },
      });
    }
    return byIntent.get(intent);
  };
  for (const row of rows || []) {
    const b = ensure(row.intent);
    b.mode = b.locked ? 'shadow' : (row.mode || 'shadow');
  }
  for (const intent of seenIntents || []) ensure(intent);
  for (const [intent, entry] of outcomeRollup.entries()) {
    ensure(intent).cohort = entry.cohort;
  }
  return byIntent;
}

function resolveScoreboardReadiness(locked, mode, verdict) {
  if (mode === 'auto_send') {
    const activeHealth = verdict?.autoSendHealth || null;
    const blockers = activeHealth?.blockers || (activeHealth ? [] : ['Auto-send health unavailable.']);
    return { ready: Boolean(!locked && activeHealth?.sendReady), autoSendHealth: activeHealth, blockers };
  }
  return {
    ready: Boolean(!locked && verdict?.eligible),
    autoSendHealth: null,
    blockers: verdict?.blockers || [],
  };
}

function formatScoreboardEntry(b, verdict, workflow, targetConfig) {
  const accepted = b.cohort.accepted || 0;
  const corrected = b.cohort.corrected || 0;
  const ignored = b.cohort.ignored || 0;
  const reviewed = accepted + corrected + ignored;
  const approvalPct = reviewed > 0 ? Math.round((accepted / reviewed) * 1000) / 10 : null;
  const status = resolveScoreboardReadiness(b.locked, b.mode, verdict);
  return {
    workflow,
    intent: b.intent,
    mode: b.mode,
    locked: b.locked,
    accepted,
    corrected,
    ignored,
    reviewed,
    targetReviews: targetConfig.minDecided,
    approvalPct,
    targetApprovalPct: Math.round(targetConfig.minAcceptedRate * 100),
    nextRung: verdict?.nextRung || null,
    eligibleFor: verdict?.eligibleFor || null,
    ...status,
  };
}

function formatScoreboardEntries(byIntent, readiness, workflow) {
  const t = THRESHOLDS.suggestToAutosend;
  return [...byIntent.values()]
    .map((b) => formatScoreboardEntry(b, readiness.get(b.intent) || null, workflow, t))
    .sort((a, b) => b.reviewed - a.reviewed || a.intent.localeCompare(b.intent));
}

async function resolveCohortAndPin(database, graduation) {
  const judgeCohort = graduation.resolveCohortVersions();
  let voiceProfilePin = '__unresolved__';
  try {
    voiceProfilePin = await graduation.resolveVoiceProfilePin({ dbi: database });
  } catch (err) {
    logger.warn(`[ceo-brief] voice-profile pin failed: ${err?.message}`);
  }
  return { judgeCohort, voiceProfilePin };
}

async function loadGraduationScoreboard(database) {
  const suggestMode = require('./sms-suggest-mode');
  const graduation = require('./sms-graduation');
  const { judgeCohort, voiceProfilePin } = await resolveCohortAndPin(database, graduation);
  const [rows, seenIntents, outcomes] = await Promise.all([
    database('sms_intent_modes').select('intent', 'mode').orderBy('intent', 'asc'),
    database('message_drafts').whereNotNull('intent').distinct('intent').pluck('intent'),
    database({ a: 'agent_decisions' })
      .leftJoin({ md: 'message_drafts' }, 'md.id', 'a.entity_id')
      .where('a.workflow', suggestMode.SUGGEST_WORKFLOW)
      .select('a.detected_intent as intent', 'a.status', 'a.prompt_version')
      .select(database.raw("md.intended_actions::jsonb->>'voice_profile_version' as voice_profile_version"))
      .count('* as count')
      .groupBy('a.detected_intent', 'a.status', 'a.prompt_version', database.raw("md.intended_actions::jsonb->>'voice_profile_version'")),
  ]);
  const outcomeRollup = graduation.rollupSuggestOutcomes(outcomes, judgeCohort, voiceProfilePin);
  const byIntent = buildIntentMap({ rows, seenIntents, outcomeRollup, suggestMode });
  const readiness = await graduation.computeReadiness({
    intents: [...byIntent.values()].map((b) => ({ intent: b.intent, mode: b.mode, locked: b.locked, suggest: b.cohort })),
    dbi: database,
  });
  return formatScoreboardEntries(byIntent, readiness, suggestMode.SUGGEST_WORKFLOW);
}

function formatRunException(row) {
  return {
    source: 'agent_run',
    title: row.workflow_id || 'autonomous run',
    detail: row.error_message || row.summary?.title || 'Autonomous run errored.',
    severity: 'broken',
    link: row.link || '/admin/agents',
    createdAt: row.started_at || null,
  };
}

function formatAlertException(row) {
  const meta = typeof row.metadata === 'string' ? JSON.parse(row.metadata) : (row.metadata || {});
  return {
    source: 'admin_alert',
    title: row.title || meta.area || 'Admin alert',
    detail: row.body || null,
    severity: meta.severity || 'needs-you',
    link: row.link || '/admin/agents',
    createdAt: row.created_at || null,
  };
}

async function loadOpenExceptions(database, erroredRuns = []) {
  const alertRows = await NotificationService._private.excludeActivityOnlyFromBell(
    database('notifications')
      .where({ recipient_type: 'admin' })
      .whereNull('done_at')
      .whereRaw("metadata->>'autoCleared' IS DISTINCT FROM 'true'")
      .whereRaw("metadata->>'severity' IN ('broken', 'needs-you')"),
  )
    .orderBy('created_at', 'desc')
    .limit(MAX_EXCEPTIONS)
    .select('id', 'title', 'body', 'link', 'metadata', 'created_at');

  const items = [
    ...erroredRuns.map(formatRunException),
    ...alertRows.map(formatAlertException),
  ];
  return items.slice(0, MAX_EXCEPTIONS);
}

async function safeSection(label, fn, fallback) {
  try {
    return await fn();
  } catch (err) {
    logger.warn(`[ceo-brief] ${label} read failed: ${err?.code || err?.message}`);
    return fallback;
  }
}

function defaultFunnelMetrics() {
  return {
    liveAnswerPct7d: { unavailable: true },
    sameDayQuoteSendPct7d: { unavailable: true },
    sameDayStopClosePct7d: { unavailable: true },
    netRecurringAdds30d: { unavailable: true },
    callbackRateByTech30d: null,
  };
}

async function safeFunnelMetric(label, fn, fallback) {
  try {
    return await fn();
  } catch (err) {
    logger.warn(`[ceo-brief] funnel metric ${label} failed: ${err?.code || err?.message}`);
    return fallback;
  }
}

function summarizeInboundCalls7d(rows) {
  const real = (rows || []).filter(
    (r) => r.source !== VOICE_RELAY_SANDBOX_SOURCE && r.source !== TECH_VOICE_SOURCE,
  );
  let answered = 0;
  let marinHandled = 0;
  for (const row of real) {
    if (row.answered_by === 'ai_agent') marinHandled += 1;
    else if (row.answered_by === 'human' || row.answer_seconds != null) answered += 1;
  }
  return {
    answered,
    total: real.length,
    marinHandled,
    pct: real.length > 0 ? Math.round((answered / real.length) * 100) : null,
  };
}

function summarizeSameDayQuotes7d(rows) {
  const eligible = (rows || []).filter(
    (r) => !isInternalTestCustomerId(r.customer_id) && !isUndeliveredSelfServe(r.source, r.estimate_data),
  );
  let sentSameDay = 0;
  for (const row of eligible) {
    if (!row.created_at) continue;
    const sendMs = firstDeliveryEvidenceMs(row);
    if (!Number.isFinite(sendMs)) continue;
    if (etDateString(new Date(sendMs)) === etDateString(new Date(row.created_at))) {
      sentSameDay += 1;
    }
  }
  return {
    sentSameDay,
    total: eligible.length,
    pct: eligible.length > 0 ? Math.round((sentSameDay / eligible.length) * 100) : null,
  };
}

function summarizeSameDayStops7d(rows) {
  const excluded = new Set(EXCLUDED_VISIT_STATUSES);
  const eligible = (rows || []).filter(
    (r) => r.status && !excluded.has(String(r.status).toLowerCase()) && !isInternalTestCustomerId(r.customer_id),
  );
  let closedSameDay = 0;
  for (const row of eligible) {
    if (String(row.status).toLowerCase() !== 'completed' || !row.completed_at) continue;
    const sched = dateOnlyString(row.scheduled_date) || '';
    if (sched && etDateString(new Date(row.completed_at)) === sched) {
      closedSameDay += 1;
    }
  }
  return {
    closedSameDay,
    total: eligible.length,
    pct: eligible.length > 0 ? Math.round((closedSameDay / eligible.length) * 100) : null,
  };
}

function callbackSourceTechLive() {
  return Boolean(require('../config/feature-gates').callbackSourceTechLive());
}

function applyCreditedCallbacks(buckets, creditedCallbacks, techNames) {
  for (const entry of buckets.values()) {
    entry.callbacks = 0;
  }
  for (const [techId, count] of creditedCallbacks.entries()) {
    if (techId == null) continue;
    const id = String(techId);
    const entry = buckets.get(id) || {
      technicianId: id,
      name: techNames.get(id) || `Tech ${id}`,
      callbacks: 0,
      completed: 0,
    };
    entry.callbacks = Number(count) || 0;
    buckets.set(id, entry);
  }
}

function callbackSortRank(entry) {
  if (entry.pct != null) return entry.pct;
  return entry.callbacks > 0 ? 101 : -1;
}

function summarizeCallbacksByTech(rows, techs, creditedCallbacks = null) {
  const techNames = new Map((techs || []).map((t) => [String(t.id), t.name || `Tech ${t.id}`]));
  const buckets = new Map();
  for (const row of rows || []) {
    if (!row.technician_id || isInternalTestCustomerId(row.customer_id)) continue;
    if (row.status && String(row.status).toLowerCase() !== 'completed') continue;
    const id = String(row.technician_id);
    const entry = buckets.get(id) || {
      technicianId: id,
      name: techNames.get(id) || `Tech ${id}`,
      callbacks: 0,
      completed: 0,
    };
    entry.completed += 1;
    if (row.is_callback === true || CALLBACK_SERVICE_PATTERN.test(String(row.service_type || ''))) {
      entry.callbacks += 1;
    }
    buckets.set(id, entry);
  }
  if (creditedCallbacks instanceof Map) {
    applyCreditedCallbacks(buckets, creditedCallbacks, techNames);
  }
  return Array.from(buckets.values())
    .map((entry) => ({
      ...entry,
      pct: entry.completed > 0 ? Math.round((entry.callbacks / entry.completed) * 1000) / 10 : null,
    }))
    .sort((a, b) => (callbackSortRank(b) - callbackSortRank(a)) || (b.callbacks - a.callbacks) || (b.completed - a.completed));
}

function isRecurringRateRow(c) {
  return !isInternalTestCustomerId(c.id) && (Number(c.churn_mrr) > 0 || Number(c.monthly_rate) > 0);
}

function parseActivityMetadata(metadata) {
  if (!metadata) return {};
  if (typeof metadata === 'string') {
    try { return JSON.parse(metadata) || {}; } catch { return {}; }
  }
  return typeof metadata === 'object' ? metadata : {};
}

function isDurableRecurringStartEvent(row) {
  const meta = parseActivityMetadata(row?.metadata);
  if (row?.action === 'estimate_converted') {
    const hasRecurringRate = Number(meta.convertedMonthlyRate) > 0 || Number(meta.monthlyRate) > 0;
    const hasPriorKeys = Array.isArray(meta.priorQualifyingKeys) && meta.priorQualifyingKeys.length > 0;
    const hasPriorRate = Number(meta.addOnPreservedRateBase) > 0;
    return hasRecurringRate && !hasPriorKeys && !hasPriorRate;
  }
  if (row?.action === 'waveguard_plan_aligned') {
    const u = meta?.updates || {};
    return u.pipeline_stage === 'active_customer'
      && (u.active === true || Number(u.monthly_rate) > 0 || Boolean(u.member_since));
  }
  return false;
}

function snapshotHadRecurringPlan(snap) {
  const tierBefore = snap?.outcome?.tierBefore ?? snap?.tier_before ?? snap?.waveguard_tier ?? null;
  const rateBefore = Number(snap?.monthly_rate_before ?? snap?.monthly_rate ?? 0);
  return rateBefore > 0 || isMembershipTier(tierBefore);
}

function isDurableWholeAccountChurnCase(row) {
  const snap = parseActivityMetadata(row?.snapshot);
  if (!snapshotHadRecurringPlan(snap)) return false;
  if (snap?.outcome && Object.prototype.hasOwnProperty.call(snap.outcome, 'tierAfter')) {
    return !isMembershipTier(snap.outcome.tierAfter);
  }
  const scope = Array.isArray(row?.scope) ? row.scope : parseActivityMetadata(row?.scope);
  return !Array.isArray(scope) || scope.length === 0;
}

function dateKeyOf(value) {
  if (!value) return null;
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? etDateString(value) : null;
  const raw = String(value).trim();
  if (validDateOnly(raw)) return raw;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? etDateString(new Date(ms)) : null;
}

function collectAddedKeys30d(conversionRows, startEventRows) {
  const addedKeys = new Set();
  const customersWithStartEvent = new Set();
  for (const row of startEventRows || []) {
    if (!row?.customer_id || isInternalTestCustomerId(row.customer_id)) continue;
    if (!isDurableRecurringStartEvent(row)) continue;
    const cid = String(row.customer_id);
    addedKeys.add(`${cid}:${dateKeyOf(row.created_at) || 'start'}`);
    customersWithStartEvent.add(cid);
  }
  for (const c of conversionRows || []) {
    if (!isRecurringRateRow(c)) continue;
    const cid = String(c.id);
    if (customersWithStartEvent.has(cid)) continue;
    addedKeys.add(`${cid}:${dateKeyOf(c.member_since) || 'conversion'}`);
  }
  return addedKeys;
}

function collectChurnedKeys30d(churnedRows, committedCancelRows) {
  const churnedKeys = new Set();
  const customersWithCancelCase = new Set();
  for (const row of committedCancelRows || []) {
    if (!row?.customer_id || isInternalTestCustomerId(row.customer_id)) continue;
    if (!isDurableWholeAccountChurnCase(row)) continue;
    const cid = String(row.customer_id);
    churnedKeys.add(`${cid}:${dateKeyOf(row.updated_at) || 'cancel'}`);
    customersWithCancelCase.add(cid);
  }
  for (const c of churnedRows || []) {
    if (!isRecurringRateRow(c)) continue;
    const cid = String(c.id);
    if (customersWithCancelCase.has(cid)) continue;
    churnedKeys.add(`${cid}:${dateKeyOf(c.churned_at) || 'churned'}`);
  }
  return churnedKeys;
}

function summarizeNetRecurringAdds30d({ conversionRows, startEventRows, churnedRows, committedCancelRows }) {
  const added = collectAddedKeys30d(conversionRows, startEventRows).size;
  const churned = collectChurnedKeys30d(churnedRows, committedCancelRows).size;
  return { added, churned, net: added - churned };
}

async function loadNetRecurringAdds30d(database, { thirtyDaysAgoEt, todayEt, since30d, todayStartEt }) {
  const [conversionRows, startEventRows, churnedRows, committedCancelRows] = await Promise.all([
    database('customers')
      .whereIn('pipeline_stage', [...CUSTOMER_STAGES, 'churned', 'dormant'])
      .whereRaw(`(COALESCE(churn_mrr, 0) > 0 OR (${MEMBERSHIP_TIER_SQL} AND COALESCE(monthly_rate, 0) > 0))`)
      .whereRaw(`${CONVERSION_DATE_SQL} >= ? AND ${CONVERSION_DATE_SQL} < ?`, [thirtyDaysAgoEt, todayEt])
      .select('id', 'monthly_rate', 'churn_mrr', 'member_since'),
    database('activity_log')
      .whereIn('action', ['estimate_converted', 'waveguard_plan_aligned'])
      .where('created_at', '>=', since30d)
      .where('created_at', '<', todayStartEt)
      .whereNotNull('customer_id')
      .select('customer_id', 'action', 'metadata', 'created_at'),
    database('customers')
      .whereIn('pipeline_stage', ['churned', 'dormant'])
      .whereNotNull('churned_at')
      .whereRaw(`(COALESCE(churn_mrr, 0) > 0 OR (${MEMBERSHIP_TIER_SQL} AND COALESCE(monthly_rate, 0) > 0))`)
      .where('churned_at', '>=', thirtyDaysAgoEt)
      .where('churned_at', '<', todayEt)
      .select('id', 'monthly_rate', 'churn_mrr', 'churned_at'),
    database('cancellation_cases')
      .where('status', 'committed')
      .where('updated_at', '>=', since30d)
      .where('updated_at', '<', todayStartEt)
      .whereNotNull('customer_id')
      .select('customer_id', 'scope', 'snapshot', 'updated_at'),
  ]);
  return summarizeNetRecurringAdds30d({ conversionRows, startEventRows, churnedRows, committedCancelRows });
}

async function loadCallbacksByTech30d(database, { thirtyDaysAgoEt, yesterdayEt }) {
  const [stop30dRows, techRows, creditedCallbacks] = await Promise.all([
    database('scheduled_services')
      .where('scheduled_date', '>=', thirtyDaysAgoEt)
      .where('scheduled_date', '<=', yesterdayEt)
      .where('status', 'completed')
      .whereNotNull('technician_id')
      .select('id', 'customer_id', 'technician_id', 'status', 'service_type', 'is_callback'),
    database('technicians').select('id', 'name'),
    callbackSourceTechLive()
      ? require('./callback-credit').callbackCreditByTechnician(database, {
        start: thirtyDaysAgoEt,
        endDate: yesterdayEt,
        distinctVisits: true,
        performedSourcesOnly: true,
        excludeInternalTests: true,
      })
      : Promise.resolve(null),
  ]);
  return summarizeCallbacksByTech(stop30dRows, techRows, creditedCallbacks);
}

async function loadFunnelMetrics(database, { todayEt }) {
  const noon = parseETDateTime(`${todayEt}T12:00:00`);
  const yesterdayEt = etDateString(addETDays(noon, -1));
  const sevenDaysAgoEt = etDateString(addETDays(noon, -FUNNEL_SHORT_DAYS));
  const thirtyDaysAgoEt = etDateString(addETDays(noon, -FUNNEL_LONG_DAYS));
  const since7d = parseETDateTime(`${sevenDaysAgoEt}T00:00:00`);
  const since30d = parseETDateTime(`${thirtyDaysAgoEt}T00:00:00`);
  const todayStartEt = parseETDateTime(`${todayEt}T00:00:00`);
  const fallback = defaultFunnelMetrics();

  const [liveAnswerPct7d, sameDayQuoteSendPct7d, sameDayStopClosePct7d, netRecurringAdds30d, callbackRateByTech30d] = await Promise.all([
    safeFunnelMetric('live-answer-7d', async () => {
      const rows = await whereNotSandboxCall(database('call_log'))
        .where('direction', 'inbound')
        .where('created_at', '>=', since7d)
        .where('created_at', '<', todayStartEt)
        .select('id', 'answered_by', 'answer_seconds', 'call_outcome', 'source');
      return summarizeInboundCalls7d(rows);
    }, fallback.liveAnswerPct7d),
    safeFunnelMetric('same-day-quotes-7d', async () => {
      const rows = await database('estimates')
        .whereNull('archived_at')
        .where('created_at', '>=', since7d)
        .where('created_at', '<', todayStartEt)
        .select('id', 'customer_id', 'source', 'created_at', 'sent_at', 'viewed_at', 'accepted_at', 'estimate_data');
      return summarizeSameDayQuotes7d(rows);
    }, fallback.sameDayQuoteSendPct7d),
    safeFunnelMetric('same-day-stops-7d', async () => {
      const rows = await database('scheduled_services')
        .where('scheduled_date', '>=', sevenDaysAgoEt)
        .where('scheduled_date', '<=', yesterdayEt)
        .select('id', 'customer_id', 'status', 'scheduled_date', 'completed_at');
      return summarizeSameDayStops7d(rows);
    }, fallback.sameDayStopClosePct7d),
    safeFunnelMetric('net-recurring-adds-30d', () => loadNetRecurringAdds30d(database, {
      thirtyDaysAgoEt, todayEt, since30d, todayStartEt,
    }), fallback.netRecurringAdds30d),
    safeFunnelMetric('callbacks-by-tech-30d', () => loadCallbacksByTech30d(database, {
      thirtyDaysAgoEt, yesterdayEt,
    }), fallback.callbackRateByTech30d),
  ]);

  return {
    liveAnswerPct7d,
    sameDayQuoteSendPct7d,
    sameDayStopClosePct7d,
    netRecurringAdds30d,
    callbackRateByTech30d,
  };
}

function formatRatioLine(label, metric, numeratorKey, emptyUnit, suffix = '') {
  if (!metric || metric.unavailable) return `${label}: unavailable.`;
  if (metric.pct == null) return `${label}: n/a (0 ${emptyUnit})${suffix}.`;
  return `${label}: ${metric.pct}% (${metric[numeratorKey]}/${metric.total})${suffix}.`;
}

function formatCallbacksLine(callbackRateByTech30d) {
  if (!Array.isArray(callbackRateByTech30d)) return 'Callback rate by tech (30d): unavailable.';
  if (!callbackRateByTech30d.length) return 'Callback rate by tech (30d): none.';
  const formatted = callbackRateByTech30d
    .map((t) => `${t.name} ${t.pct == null ? 'n/a' : `${t.pct}%`} (${t.callbacks}/${t.completed})`)
    .join(', ');
  return `Callback rate by tech (30d): ${formatted}.`;
}

function buildFunnelLines(funnel) {
  const f = funnel || defaultFunnelMetrics();
  const net = f.netRecurringAdds30d;
  const netLine = !net || net.unavailable
    ? 'Net recurring adds (30d): unavailable.'
    : `Net recurring adds (30d): ${net.net > 0 ? '+' : ''}${net.net} (+${net.added} added, -${net.churned} churned).`;
  return [
    formatRatioLine(
      'Live answer (7d)',
      f.liveAnswerPct7d,
      'answered',
      'inbound calls',
      ` (${f.liveAnswerPct7d?.marinHandled || 0} Marin handled)`,
    ),
    formatRatioLine('Same-day quotes sent (7d)', f.sameDayQuoteSendPct7d, 'sentSameDay', 'quotes'),
    formatRatioLine('Same-day stops closed (7d)', f.sameDayStopClosePct7d, 'closedSameDay', 'stops'),
    netLine,
    formatCallbacksLine(f.callbackRateByTech30d),
  ];
}

function buildDetailText(brief) {
  const { techNumber2: t2, yesterdayWins: y, graduationScoreboard: grad, exceptions, funnelMetrics, bellCount } = brief;
  const readyCount = grad.filter((g) => g.ready).length;
  const t2Line = t2.technicianId
    ? `Tech #2 Mon-Thu stops (all services): ${t2.monThuPestStops}/${t2.target} stops (${t2.gapToTarget} open, ${t2.weekRange.startDate} to ${t2.weekRange.endDate}).`
    : `Tech #2 Mon-Thu stops (all services): seat ${t2.seatStatus || 'unassigned'} (0/${t2.target} stops, ${t2.weekRange.startDate} to ${t2.weekRange.endDate}).`;
  const lines = [
    t2Line,
    ...buildFunnelLines(funnelMetrics),
    `Yesterday autonomous agent runs (excludes nightly Auto-Dispatch): ${y.totalSucceeded} succeeded, ${y.totalErrored} errored across ${y.workflows.length} lanes.`,
    ...(bellCount ? [`Yesterday phone bells: ${bellCount.total} (${bellCount.open} still open).`] : []),
    `Graduation scoreboard: ${readyCount}/${grad.length} intents meet readiness checks.`,
    `Open exceptions: ${exceptions.length}/${MAX_EXCEPTIONS}.`,
  ];
  for (const ex of exceptions) {
    lines.push(`- ${ex.title}: ${ex.detail || 'needs attention'}`);
  }
  return lines.join('\n');
}

function formatBriefWhy(brief) {
  const t2 = brief.techNumber2;
  const y = brief.yesterdayWins;
  if (!t2.technicianId) {
    return `Tech #2 seat is ${t2.seatStatus || 'unassigned'}; ${y.totalSucceeded} autonomous agent runs succeeded yesterday.`;
  }
  const line = `Tech #2 has ${t2.monThuPestStops} of ${t2.target} weekly stops and ${y.totalSucceeded} autonomous agent runs succeeded yesterday.`;
  if (line.length <= 110) return line;
  return `Tech #2 at ${t2.monThuPestStops}/${t2.target} stops; ${y.totalSucceeded} autonomous agent runs succeeded yesterday.`;
}

async function buildCeoBrief({ database = db, now = new Date() } = {}) {
  const briefDate = etDateString(now);
  const yesterdayDate = etDateString(addETDays(parseETDateTime(`${briefDate}T12:00:00`), -1));
  const weekRange = monThuRangeForDate(briefDate);

  const [techNumber2, yesterdayData, graduationScoreboard, funnelMetrics, bellCount] = await Promise.all([
    safeSection('tech2', () => loadTech2MonThuPest(database, weekRange), {
      technicianId: null, name: null, monThuPestStops: 0, target: WEEKLY_TECH2_PEST_TARGET, gapToTarget: WEEKLY_TECH2_PEST_TARGET, utilizationPct: 0, weekRange,
    }),
    safeSection('yesterday-wins', () => loadYesterdayAgentWins(database, yesterdayDate), {
      date: yesterdayDate, workflows: [], totalRuns: 0, totalSucceeded: 0, totalErrored: 0, erroredRuns: [],
    }),
    safeSection('graduation', () => loadGraduationScoreboard(database), []),
    safeSection('funnel-metrics', () => loadFunnelMetrics(database, { todayEt: briefDate, now }), defaultFunnelMetrics()),
    safeSection('bell-count', () => loadYesterdayBellCount(database, yesterdayDate), {
      date: yesterdayDate, total: 0, open: 0,
    }),
  ]);

  const exceptions = await safeSection(
    'exceptions',
    () => loadOpenExceptions(database, yesterdayData.erroredRuns || []),
    [],
  );

  const { erroredRuns: _omit, ...yesterdayWins } = yesterdayData;
  const brief = {
    briefDate,
    yesterdayDate,
    techNumber2,
    yesterdayWins,
    bellCount,
    graduationScoreboard,
    exceptions,
    funnelMetrics,
    maxExceptions: MAX_EXCEPTIONS,
  };
  brief.detailText = buildDetailText(brief);
  return brief;
}

const CEO_BRIEF_KEY_PREFIX = 'ceo-brief:';
const CEO_BRIEF_DATE_KEY_RE = /^ceo-brief:(\d{4}-\d{2}-\d{2})$/;

async function closePriorCeoBriefs(database, keepKey, now) {
  const match = CEO_BRIEF_DATE_KEY_RE.exec(String(keepKey || ''));
  if (!match) return 0;
  const keepDate = match[1];
  const { openAdminAlertKeys, closeAdminAlertKeys } = require('./admin-alert-episodes');
  const openKeys = await openAdminAlertKeys(database, CEO_BRIEF_KEY_PREFIX);
  const olderKeys = openKeys.filter((key) => {
    const keyMatch = CEO_BRIEF_DATE_KEY_RE.exec(String(key || ''));
    return keyMatch && keyMatch[1] < keepDate;
  });
  if (!olderKeys.length) return 0;
  return closeAdminAlertKeys(database, olderKeys, 'next_morning_replaces', {
    now,
    resolution: "A newer morning's CEO brief replaced it.",
  });
}

async function postMorningCeoBrief({ database = db, now = new Date() } = {}) {
  const brief = await buildCeoBrief({ database, now });
  const why = formatBriefWhy(brief);
  const dedupeKey = `${CEO_BRIEF_KEY_PREFIX}${brief.briefDate}`;
  const { raiseAdminAlert } = require('./admin-alert-compose');
  const alert = await raiseAdminAlert('system', {
    area: 'System',
    action: 'review morning CEO brief',
    why,
    severity: 'fyi',
    link: '/admin/agents',
    subject: { type: 'check', id: dedupeKey },
    doneWhen: 'ceo_brief_reviewed',
    who: 'person',
  }, {
    fyiRow: true,
    bellDefault: true,
    detail: brief.detailText,
    dedupeKey,
    dedupeOpenOnly: false,
    // Owner 2026-12-15 ("ok go", Noise Factory Shutdown): keep the morning CEO
    // brief in the Activity feed (/admin/agents) without ringing the main bell.
    metadata: { source: 'ceo-brief', briefDate: brief.briefDate, feed: 'activity' },
  });
  if (alert && !alert.suppressed && (alert.id != null || alert.deduped)) {
    try {
      await closePriorCeoBriefs(database, dedupeKey, now);
    } catch (err) {
      logger.warn(`[ceo-brief] failed to close prior CEO brief bells: ${err.message}`);
    }
  }
  return { brief, alert };
}

module.exports = {
  WEEKLY_TECH2_PEST_TARGET,
  GRADUATION_TARGET_REVIEWS,
  GRADUATION_MIN_APPROVAL_PCT,
  MAX_EXCEPTIONS,
  monThuRangeForDate,
  pickTechNumber2,
  buildDetailText,
  formatBriefWhy,
  buildFunnelLines,
  loadFunnelMetrics,
  buildCeoBrief,
  postMorningCeoBrief,
};
