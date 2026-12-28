/**
 * Tool Health API
 *
 * GET /api/admin/tool-health?hours=24
 *   Returns status summary, contexts breakdown, recent errors, and
 *   agent health cards — everything the Tool Health dashboard needs
 *   in one call so it renders in a single round trip.
 */

const express = require('express');
const router = express.Router();
const db = require('../models/db');
const { adminAuthenticate, requireAdmin } = require('../middleware/admin-auth');
const { getCircuitStatus } = require('../services/intelligence-bar/circuit-breaker');
const { getCircuitBreakerSnapshot } = require('../services/llm/circuit-breaker');

// 2026-08-25 role lockdown: Tool Health is an owner-only system surface —
// responses expose internal tool statistics and raw error messages.
router.use(adminAuthenticate, requireAdmin);

const AGENT_SOURCES = [
  { source: 'intelligence-bar', label: 'Admin Intelligence Bar', critical: true },
  { source: 'lead-response-agent', label: 'Lead Response Agent', critical: true },
  { source: 'tech-intelligence-bar', label: 'Tech Intelligence Bar', critical: false },
];

const EXTRA_SOURCE_META = {
  'mcp-admin': { label: 'Admin MCP', critical: false },
  'mcp-knowledge': { label: 'Knowledge MCP', critical: false },
  agent_run: { label: 'Background Agents', critical: false },
  'service-report': { label: 'Service Report PDF', critical: false },
};

const MAX_WINDOW_HOURS = 24 * 30;

// The window is a whole number of hours, 1 to 30 days; anything else is a
// 400. "-1" used to move `since` into the future and report an idle window,
// and parseInt read "1.5" or "24abc" as a window (health audit HE-01).
function parseWindowHours(raw) {
  if (raw === undefined || raw === '') return 24;
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) return null;
  const hours = Number(raw);
  return hours >= 1 && hours <= MAX_WINDOW_HOURS ? hours : null;
}

const STATUS_RANK = { idle: -1, ok: 0, warning: 1, critical: 2 };
const worseStatus = (a, b) => (STATUS_RANK[b] > STATUS_RANK[a] ? b : a);

function buildAgentCard(def, row) {
  const total = parseInt(row?.total || 0);
  const failed = parseInt(row?.failed || 0);
  const errorRate = total > 0 ? failed / total : 0;
  let status = 'ok';
  if (total === 0) status = 'idle';
  else if (errorRate >= 0.2) status = 'critical';
  else if (errorRate >= 0.05) status = 'warning';
  return {
    source: def.source,
    label: def.label,
    critical: def.critical,
    total,
    failed,
    errorRate,
    status,
    avgDurationMs: row?.avg_duration_ms ? Math.round(parseFloat(row.avg_duration_ms)) : null,
    lastCallAt: row?.last_call_at || null,
  };
}

function buildAgentCards(bySource) {
  const sourceMap = new Map(bySource.map((r) => [r.source, r]));
  const primarySources = new Set(AGENT_SOURCES.map((d) => d.source));
  const cards = AGENT_SOURCES.map((def) => buildAgentCard(def, sourceMap.get(def.source)));
  for (const row of bySource) {
    if (!row?.source || primarySources.has(row.source)) continue;
    const total = parseInt(row.total || 0);
    if (total <= 0) continue;
    const meta = EXTRA_SOURCE_META[row.source] || { label: row.source, critical: false };
    cards.push(buildAgentCard({ source: row.source, ...meta }, row));
  }
  return cards;
}

function buildContextCards(byTool) {
  const contextsMap = new Map();
  for (const row of byTool) {
    const ctx = row.context;
    if (!contextsMap.has(ctx)) {
      contextsMap.set(ctx, { context: ctx, total: 0, failed: 0, toolNames: new Set(), tools: [] });
    }
    const card = contextsMap.get(ctx);
    const total = parseInt(row.total);
    const failed = parseInt(row.failed || 0);
    card.total += total;
    card.failed += failed;
    card.toolNames.add(row.tool_name);
    card.tools.push({
      toolName: row.tool_name,
      source: row.source,
      total,
      failed,
      errorRate: total > 0 ? failed / total : 0,
      avgDurationMs: row.avg_duration_ms ? Math.round(parseFloat(row.avg_duration_ms)) : null,
    });
  }
  return Array.from(contextsMap.values())
    .map(({ toolNames, ...c }) => ({ ...c, toolsUsed: toolNames.size, errorRate: c.total > 0 ? c.failed / c.total : 0 }))
    .sort((a, b) => b.failed - a.failed || b.total - a.total);
}

function buildPdfRendererMetrics(pdfRenderer) {
  const succeeded = parseInt(pdfRenderer?.succeeded || 0);
  const terminalFailed = parseInt(pdfRenderer?.terminal_failed || 0);
  const failedAttempts = parseInt(pdfRenderer?.failed_attempts || 0);
  const denominator = succeeded + terminalFailed;
  const successRate = denominator > 0 ? succeeded / denominator : null;
  let status = 'ok';
  if (denominator === 0) status = 'idle';
  else if (successRate < 0.95) status = 'critical';
  else if (terminalFailed > 0) status = 'warning';
  return {
    windowHours: 1,
    succeeded,
    failedAttempts,
    terminalFailed,
    successRate,
    p95LatencyMs: pdfRenderer?.p95_latency_ms ? parseInt(pdfRenderer.p95_latency_ms) : null,
    status,
  };
}

function readLiveCircuitBreakers(now = Date.now()) {
  const toolStatus = typeof getCircuitStatus === 'function'
    ? getCircuitStatus(now)
    : { anyOpen: false, open: [], breakers: {} };
  const llmSnapshot = typeof getCircuitBreakerSnapshot === 'function'
    ? getCircuitBreakerSnapshot(now)
    : {};
  const openLlm = Object.entries(llmSnapshot)
    .filter(([, snap]) => (snap.state === 'open' && snap.cooldownRemainingMs > 0) || snap.state === 'half_open')
    .map(([provider, snap]) => ({ name: `llm:${provider}`, ...snap }));
  const openNames = [
    ...(toolStatus.open || []).map((b) => b.name),
    ...openLlm.map((b) => b.name),
  ];
  return {
    anyOpen: openNames.length > 0,
    openCount: openNames.length,
    openNames,
    toolBreakers: toolStatus.breakers || {},
    llmBreakers: llmSnapshot,
  };
}

// The page's own tabs say 1 hour, 24 hours, 7 days: the alert lines say the period the same way, not "168h".
function periodWords(hours) {
  if (hours > 24 && hours % 24 === 0) return `${hours / 24} days`;
  return hours === 1 ? 'hour' : `${hours} hours`;
}

// The page calls a tripped circuit breaker a shut-off ("Shut-offs" on the status card): the alerts use the same word.
function buildCircuitAlerts(liveCircuitBreakers, historicalCircuitOpenCount, hours) {
  const alerts = [];
  if (liveCircuitBreakers.anyOpen) {
    alerts.push({
      severity: 'critical',
      title: 'A tool is shut off',
      detail: `Shut off now: ${liveCircuitBreakers.openNames.join(', ')}.`,
    });
  } else if (historicalCircuitOpenCount > 0) {
    alerts.push({
      severity: 'warning',
      title: 'Earlier shut-offs',
      detail: `${historicalCircuitOpenCount} tool calls were refused in the last ${periodWords(hours)}. Every tool is back on.`,
    });
  }
  return alerts;
}

function buildPdfAlerts(pdfMetrics) {
  if (pdfMetrics.terminalFailed <= 0) return [];
  const denominator = pdfMetrics.succeeded + pdfMetrics.terminalFailed;
  if (pdfMetrics.status === 'critical') {
    return [{
      severity: 'critical',
      title: 'PDFs are failing',
      detail: `${pdfMetrics.succeeded} of ${denominator} PDFs succeeded (${Math.round(pdfMetrics.successRate * 100)}%) in the last hour.`,
    }];
  }
  return [{
    severity: 'warning',
    title: 'Some PDFs failed',
    detail: `${pdfMetrics.terminalFailed} of ${denominator} PDFs failed in the last hour.`,
  }];
}

function buildToolHealthAlerts({ liveCircuitBreakers, historicalCircuitOpenCount, hours, agents, contexts, pdfMetrics }) {
  const alerts = [
    ...buildCircuitAlerts(liveCircuitBreakers, historicalCircuitOpenCount, hours),
  ];
  for (const agent of agents) {
    if (agent.status !== 'warning' && agent.status !== 'critical') continue;
    alerts.push({
      severity: agent.critical ? agent.status : 'warning',
      title: `${agent.label} ${agent.status === 'critical' ? 'failing' : 'degraded'}`,
      detail: `${agent.failed}/${agent.total} calls failed (${Math.round(agent.errorRate * 100)}%) in the last ${periodWords(hours)}.`,
    });
  }
  for (const ctx of contexts) {
    for (const tool of ctx.tools) {
      if (tool.total >= 5 && tool.errorRate >= 0.2) {
        alerts.push({
          severity: tool.errorRate >= 0.5 ? 'critical' : 'warning',
          title: `${tool.toolName} failing`,
          detail: `${tool.failed}/${tool.total} calls failed (${Math.round(tool.errorRate * 100)}%) in ${ctx.context}.`,
        });
      }
    }
  }
  alerts.push(...buildPdfAlerts(pdfMetrics));
  return alerts;
}

function computeOverallStatus({ totalCalls, overallErrorRate, pdfStatus, alerts }) {
  let status = totalCalls === 0 ? 'idle' : 'ok';
  if (totalCalls > 0) {
    if (overallErrorRate >= 0.2) status = 'critical';
    else if (overallErrorRate >= 0.05) status = 'warning';
  }
  if (pdfStatus === 'warning' || pdfStatus === 'critical') {
    status = worseStatus(status, pdfStatus);
  }
  for (const alert of alerts) {
    status = worseStatus(status, alert.severity);
  }
  return status;
}

router.get('/', async (req, res, next) => {
  try {
    const hours = parseWindowHours(req.query.hours);
    if (hours === null) {
      return res.status(400).json({ error: `hours must be a whole number from 1 to ${MAX_WINDOW_HOURS}` });
    }
    const now = Date.now();
    const since = new Date(now - hours * 3600 * 1000);
    const pdfSince = new Date(now - 3600 * 1000);

    const [summary, bySource, byTool, recentErrors, pdfRenderer] = await Promise.all([
      db('tool_health_events')
        .where('created_at', '>=', since)
        .select(
          db.raw('COUNT(*)::int as total'),
          db.raw('SUM(CASE WHEN success THEN 1 ELSE 0 END)::int as succeeded'),
          db.raw('SUM(CASE WHEN NOT success THEN 1 ELSE 0 END)::int as failed'),
          db.raw('SUM(CASE WHEN circuit_open THEN 1 ELSE 0 END)::int as circuit_open_count'),
          db.raw('AVG(duration_ms)::int as avg_duration_ms'),
        )
        .first(),

      db('tool_health_events')
        .where('created_at', '>=', since)
        .select('source')
        .count('* as total')
        .select(db.raw('SUM(CASE WHEN NOT success THEN 1 ELSE 0 END)::int as failed'))
        .avg('duration_ms as avg_duration_ms')
        .max('created_at as last_call_at')
        .groupBy('source'),

      // A null context groups as "unknown" in SQL, so a request that named
      // "unknown" itself shares the row instead of making a second one. The
      // literal sits in the SQL text, not a binding, so SELECT and GROUP BY
      // compile to the same expression.
      db('tool_health_events')
        .where('created_at', '>=', since)
        .select(db.raw("COALESCE(context, 'unknown') as context"), 'tool_name', 'source')
        .count('* as total')
        .select(db.raw('SUM(CASE WHEN NOT success THEN 1 ELSE 0 END)::int as failed'))
        .avg('duration_ms as avg_duration_ms')
        .groupByRaw("COALESCE(context, 'unknown'), tool_name, source"),

      db('tool_health_events')
        .where('created_at', '>=', since)
        .where('success', false)
        .orderBy('created_at', 'desc')
        .limit(30)
        .select('id', 'source', 'context', 'tool_name', 'circuit_open', 'error_message', 'created_at'),

      db('tool_health_events')
        .where('created_at', '>=', pdfSince)
        .whereIn('tool_name', ['pdf_render_success', 'pdf_render_failed', 'pdf_render_terminal_failure'])
        .select(
          db.raw("SUM(CASE WHEN tool_name = 'pdf_render_success' THEN 1 ELSE 0 END)::int as succeeded"),
          db.raw("SUM(CASE WHEN tool_name = 'pdf_render_terminal_failure' THEN 1 ELSE 0 END)::int as terminal_failed"),
          db.raw("SUM(CASE WHEN tool_name = 'pdf_render_failed' THEN 1 ELSE 0 END)::int as failed_attempts"),
          db.raw("percentile_disc(0.95) WITHIN GROUP (ORDER BY duration_ms) FILTER (WHERE tool_name = 'pdf_render_success' AND duration_ms IS NOT NULL)::int as p95_latency_ms"),
        )
        .first(),
    ]);

    const agents = buildAgentCards(bySource);
    const contexts = buildContextCards(byTool);
    const pdfMetrics = buildPdfRendererMetrics(pdfRenderer);
    const liveCircuitBreakers = readLiveCircuitBreakers(now);

    const totalCalls = parseInt(summary?.total || 0);
    const totalFailed = parseInt(summary?.failed || 0);
    const overallErrorRate = totalCalls > 0 ? totalFailed / totalCalls : 0;
    const historicalCircuitOpenCount = parseInt(summary?.circuit_open_count || 0);

    const alerts = buildToolHealthAlerts({
      liveCircuitBreakers,
      historicalCircuitOpenCount,
      hours,
      agents,
      contexts,
      pdfMetrics,
    });
    const overallStatus = computeOverallStatus({
      totalCalls,
      overallErrorRate,
      pdfStatus: pdfMetrics.status,
      alerts,
    });

    res.json({
      windowHours: hours,
      generatedAt: new Date(now).toISOString(),
      overallStatus,
      summary: {
        total: totalCalls,
        succeeded: parseInt(summary?.succeeded || 0),
        failed: totalFailed,
        errorRate: overallErrorRate,
        avgDurationMs: summary?.avg_duration_ms ? Math.round(parseFloat(summary.avg_duration_ms)) : null,
        circuitOpenCount: historicalCircuitOpenCount,
        liveCircuitOpenCount: liveCircuitBreakers.openCount,
      },
      liveCircuitBreakers,
      agents,
      contexts,
      pdfRenderer: pdfMetrics,
      recentErrors: recentErrors.map((e) => ({
        id: e.id,
        source: e.source,
        context: e.context,
        toolName: e.tool_name,
        circuitOpen: e.circuit_open,
        errorMessage: e.error_message,
        at: e.created_at,
      })),
      alerts,
    });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
