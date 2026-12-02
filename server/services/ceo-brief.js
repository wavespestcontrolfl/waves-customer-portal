'use strict';

/**
 * 7:10 AM ET CEO Brief & Graduation Scoreboard (PR 3).
 *
 * Read-only daily executive digest answering four operational questions:
 *   1. Tech #2 Mon-Thu billable pest stops booked vs the 48/wk target.
 *   2. Yesterday's autonomous `agent_runs` wins grouped by workflow.
 *   3. 30-day `agent_decisions` Graduation Scoreboard (N/50 reviews, >=95% approval).
 *   4. Up to 5 open exceptions requiring owner attention.
 */

const db = require('../models/db');
const logger = require('./logger');
const { etDateString, addETDays, parseETDateTime } = require('../utils/datetime-et');
const { applyAssignable } = require('./technician-eligibility');
const { isInternalTestCustomerId } = require('./internal-test-customers');
const { isAlwaysFreeServiceType, isConsultationServiceType } = require('./no-cost-visit-types');
const { classifyServiceCategory } = require('./auto-dispatch/service-category');
const { THRESHOLDS } = require('./sms-graduation');

const WEEKLY_TECH2_PEST_TARGET = 48;
const GRADUATION_TARGET_REVIEWS = THRESHOLDS.suggestToAutosend.minDecided;
const GRADUATION_MIN_APPROVAL_PCT = Math.round(THRESHOLDS.suggestToAutosend.minAcceptedRate * 100);
const MAX_EXCEPTIONS = 5;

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

function pickTechNumber2(rows) {
  if (!Array.isArray(rows) || !rows.length) return null;
  const nonAdmin = rows.find((r) => String(r.role || '').toLowerCase() !== 'admin');
  return nonAdmin || rows[1] || rows[0] || null;
}

function isBillablePestStop(row) {
  if (!row || isInternalTestCustomerId(row.customer_id)) return false;
  if (isAlwaysFreeServiceType(row.service_type)) return false;
  if (isConsultationServiceType(row.service_type) && !(Number(row.estimated_price) > 0)) return false;
  return classifyServiceCategory(row.service_type) !== 'lawn';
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

async function loadTech2MonThuPest(database, weekRange) {
  const assignable = await applyAssignable(database('technicians'))
    .select('id', 'name', 'role')
    .orderBy('id', 'asc');
  const tech2 = pickTechNumber2(assignable);
  if (!tech2) {
    return {
      technicianId: null,
      name: null,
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

function summarizeGraduationDecisions(rows) {
  const t = THRESHOLDS.suggestToAutosend;
  const buckets = new Map();
  for (const row of rows || []) {
    const wf = row.workflow || 'unknown';
    const intent = row.detected_intent || 'all';
    const key = `${wf}::${intent}`;
    const entry = buckets.get(key) || { workflow: wf, intent, accepted: 0, corrected: 0, ignored: 0 };
    if (row.status === 'accepted') entry.accepted += 1;
    else if (row.status === 'corrected') entry.corrected += 1;
    else if (row.status === 'ignored') entry.ignored += 1;
    buckets.set(key, entry);
  }

  return [...buckets.values()]
    .map((b) => {
      const reviewed = b.accepted + b.corrected + b.ignored;
      const acceptedRate = reviewed > 0 ? b.accepted / reviewed : null;
      const correctedRate = reviewed > 0 ? b.corrected / reviewed : null;
      const approvalPct = acceptedRate !== null ? Math.round(acceptedRate * 1000) / 10 : null;
      return {
        ...b,
        reviewed,
        targetReviews: t.minDecided,
        approvalPct,
        targetApprovalPct: Math.round(t.minAcceptedRate * 100),
        ready: reviewed >= t.minDecided
          && acceptedRate !== null
          && acceptedRate >= t.minAcceptedRate
          && correctedRate !== null
          && correctedRate <= t.maxCorrectedRate,
      };
    })
    .sort((a, b) => b.reviewed - a.reviewed);
}

async function loadGraduationScoreboard(database, now) {
  const since = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
  const rows = await database('agent_decisions')
    .where('created_at', '>=', since)
    .whereIn('status', ['accepted', 'corrected', 'ignored'])
    .select('workflow', 'detected_intent', 'status');
  return summarizeGraduationDecisions(rows);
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
  const alertRows = await database('notifications')
    .where({ recipient_type: 'admin' })
    .whereNull('done_at')
    .whereRaw("metadata->>'autoCleared' IS DISTINCT FROM 'true'")
    .whereRaw("metadata->>'severity' IN ('broken', 'needs-you')")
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

function buildDetailText(brief) {
  const { techNumber2: t2, yesterdayWins: y, graduationScoreboard: grad, exceptions } = brief;
  const readyCount = grad.filter((g) => g.ready).length;
  const lines = [
    `Tech #2 Mon-Thu pest: ${t2.monThuPestStops}/${t2.target} stops (${t2.gapToTarget} open, ${t2.weekRange.startDate} to ${t2.weekRange.endDate}).`,
    `Yesterday auto runs: ${y.totalSucceeded} succeeded, ${y.totalErrored} errored across ${y.workflows.length} lanes.`,
    `Graduation scoreboard (30d): ${readyCount}/${grad.length} lanes meet 50+ reviews at >=95%.`,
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
  const line = `Tech #2 has ${t2.monThuPestStops} of ${t2.target} weekly pest stops and auto lanes closed ${y.totalSucceeded} runs yesterday.`;
  if (line.length <= 110) return line;
  return `Tech #2 at ${t2.monThuPestStops}/${t2.target} pest stops; ${y.totalSucceeded} auto runs succeeded yesterday.`;
}

async function buildCeoBrief({ database = db, now = new Date() } = {}) {
  const briefDate = etDateString(now);
  const yesterdayDate = etDateString(addETDays(parseETDateTime(`${briefDate}T12:00:00`), -1));
  const weekRange = monThuRangeForDate(briefDate);

  const [techNumber2, yesterdayData, graduationScoreboard] = await Promise.all([
    safeSection('tech2', () => loadTech2MonThuPest(database, weekRange), {
      technicianId: null, name: null, monThuPestStops: 0, target: WEEKLY_TECH2_PEST_TARGET, gapToTarget: WEEKLY_TECH2_PEST_TARGET, utilizationPct: 0, weekRange,
    }),
    safeSection('yesterday-wins', () => loadYesterdayAgentWins(database, yesterdayDate), {
      date: yesterdayDate, workflows: [], totalRuns: 0, totalSucceeded: 0, totalErrored: 0, erroredRuns: [],
    }),
    safeSection('graduation', () => loadGraduationScoreboard(database, now), []),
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
    graduationScoreboard,
    exceptions,
    maxExceptions: MAX_EXCEPTIONS,
  };
  brief.detailText = buildDetailText(brief);
  return brief;
}

async function postMorningCeoBrief({ database = db, now = new Date() } = {}) {
  const brief = await buildCeoBrief({ database, now });
  const why = formatBriefWhy(brief);
  const { raiseAdminAlert } = require('./admin-alert-compose');
  const alert = await raiseAdminAlert('system', {
    area: 'System',
    action: 'review morning CEO brief',
    why,
    severity: 'fyi',
    link: '/admin/agents',
    subject: { type: 'check', id: `ceo-brief:${brief.briefDate}` },
    doneWhen: 'ceo_brief_reviewed',
    who: 'person',
  }, {
    fyiRow: true,
    detail: brief.detailText,
    dedupeKey: `ceo-brief:${brief.briefDate}`,
    dedupeOpenOnly: false,
    metadata: { source: 'ceo-brief', briefDate: brief.briefDate },
  });
  return { brief, alert };
}

module.exports = {
  WEEKLY_TECH2_PEST_TARGET,
  GRADUATION_TARGET_REVIEWS,
  GRADUATION_MIN_APPROVAL_PCT,
  MAX_EXCEPTIONS,
  monThuRangeForDate,
  buildCeoBrief,
  postMorningCeoBrief,
};
