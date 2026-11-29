const express = require('express');
const router = express.Router();
const { adminAuthenticate, requireAdmin } = require('../middleware/admin-auth');
const db = require('../models/db');
const logger = require('../services/logger');
const healthService = require('../services/customer-health');
const alertService = require('../services/health-alerts');
const { LAST_TOUCH_SQL, resolveQuietDays, mapQuietRow } = require('../services/customer-intelligence/quiet-customers');
const { CUSTOMER_STAGES } = require('../services/customer-stages');

// Health-score rows outlive an archive or stage transition, and legacy batches
// scored pre-sale leads (active=true on new_lead rows). Dashboard aggregates
// over customer_health_scores must match whereLiveCustomer (active, not
// soft-deleted, and in CUSTOMER_STAGES), expressed as an anti-join because
// these aggregate queries don't join customers directly.
function liveScoresOnly(q) {
  return q.whereNotExists(function () {
    this.select(db.raw('1'))
      .from('customers as ac')
      .whereRaw('ac.id = customer_health_scores.customer_id')
      .where(function () {
        this.whereNotNull('ac.deleted_at')
          .orWhereRaw('ac.active IS DISTINCT FROM true')
          .orWhereNull('ac.pipeline_stage')
          .orWhereNotIn('ac.pipeline_stage', CUSTOMER_STAGES);
      });
  });
}

// Owner-only surface: monthly rate, lifetime revenue, CRM notes, gate/lockbox
// codes and Stripe ids ride on every health row, and the client already hides
// /admin/health from technicians (adminNavigation.js TECH_ALLOWED_PATH_PREFIXES,
// admin-customers.js TECH_360_STRIPPED_CUSTOMER_FIELDS). No technician surface
// calls this router, so it is admin-only end to end (ADMIN-BUG-R06).
router.use(adminAuthenticate, requireAdmin);

// Auto-create health tables if missing
async function ensureHealthTables() {
  if (!(await db.schema.hasTable('customer_health_scores'))) {
    await db.schema.createTable('customer_health_scores', t => {
      t.uuid('id').primary().defaultTo(db.raw("gen_random_uuid()"));
      t.uuid('customer_id').notNullable().unique();
      t.integer('health_score').defaultTo(50);
      t.integer('overall_score').defaultTo(50);
      t.string('score_grade', 1).defaultTo('C');
      t.integer('payment_score').defaultTo(50); t.integer('service_score').defaultTo(50);
      t.integer('engagement_score').defaultTo(50); t.integer('satisfaction_score').defaultTo(50);
      t.integer('loyalty_score').defaultTo(50); t.integer('growth_score').defaultTo(50);
      t.jsonb('payment_details'); t.jsonb('service_details'); t.jsonb('engagement_details');
      t.jsonb('satisfaction_details'); t.jsonb('loyalty_details'); t.jsonb('growth_details');
      t.string('churn_risk', 10).defaultTo('low'); t.string('churn_risk_level', 20).defaultTo('low');
      t.decimal('churn_probability', 5, 4); t.jsonb('churn_signals');
      t.integer('days_until_predicted_churn');
      t.string('score_trend', 10).defaultTo('stable');
      t.integer('previous_score'); t.integer('score_change_30d');
      t.timestamp('scored_at').defaultTo(db.fn.now());
      t.timestamps(true, true);
      t.index('churn_risk'); t.index('overall_score'); t.index('score_grade');
    });
    console.log('[health] Auto-created customer_health_scores table');
  }
  if (!(await db.schema.hasTable('customer_health_alerts'))) {
    await db.schema.createTable('customer_health_alerts', t => {
      t.uuid('id').primary().defaultTo(db.raw("gen_random_uuid()"));
      t.uuid('customer_id').notNullable();
      t.string('alert_type', 30).notNullable(); t.string('severity', 10).notNullable();
      t.string('title', 300).notNullable(); t.text('description');
      t.jsonb('trigger_data'); t.jsonb('recommended_actions');
      t.string('status', 20).defaultTo('new'); t.string('resolved_by', 100);
      t.timestamp('resolved_at'); t.text('resolution_notes'); t.jsonb('auto_action_taken');
      t.timestamps(true, true);
      t.index('status'); t.index('severity'); t.index('customer_id');
    });
    console.log('[health] Auto-created customer_health_alerts table');
  }
  if (!(await db.schema.hasTable('customer_health_history'))) {
    await db.schema.createTable('customer_health_history', t => {
      t.increments('id'); t.uuid('customer_id').notNullable();
      t.integer('overall_score').notNullable();
      t.integer('payment_score'); t.integer('service_score'); t.integer('engagement_score');
      t.integer('satisfaction_score'); t.integer('loyalty_score'); t.integer('growth_score');
      t.string('churn_risk', 10); t.date('scored_at').notNullable();
      t.timestamp('created_at').defaultTo(db.fn.now());
      t.index(['customer_id', 'scored_at']); t.index('scored_at');
    });
    console.log('[health] Auto-created customer_health_history table');
  }
  // Ensure score_grade and churn_risk columns exist on customer_health_scores
  try {
    if (!(await db.schema.hasColumn('customer_health_scores', 'score_grade'))) {
      await db.schema.alterTable('customer_health_scores', t => { t.string('score_grade', 1).defaultTo('C'); });
    }
    if (!(await db.schema.hasColumn('customer_health_scores', 'churn_risk'))) {
      await db.schema.alterTable('customer_health_scores', t => { t.string('churn_risk', 10).defaultTo('low'); });
    }
    if (!(await db.schema.hasColumn('customer_health_scores', 'overall_score'))) {
      await db.schema.alterTable('customer_health_scores', t => { t.integer('overall_score').defaultTo(50); });
    }
  } catch (e) { logger.error('[health] Column check error:', e.message); }
}

// The safety net runs only in front of the routes that WRITE (rescore, alert updates and actions). The
// reads (dashboard, scores, alerts, quiet) never create a table or add a column: the migrations own the
// tables, so a read has no side effect and the Intelligence Bar's general read can reach /scores/:customerId.
let _healthTablesChecked = false;
async function ensureHealthTablesOnce(req, res, next) {
  if (!_healthTablesChecked) {
    _healthTablesChecked = true;
    try { await ensureHealthTables(); } catch (e) { console.error('[health] Auto-create error:', e.message); }
  }
  next();
}

// =========================================================================
// GET /dashboard — Summary stats for the health dashboard
// =========================================================================
router.get('/dashboard', async (req, res) => {
  try {
    let complete = true;
    // Fleet health average
    const avgResult = await liveScoresOnly(db('customer_health_scores'))
      .avg('overall_score as avg')
      .first().catch(() => { complete = false; return null; });
    const fleetHealthAvg = avgResult?.avg == null ? null : Math.round(Number(avgResult.avg));

    // At-risk count. A single canonical engine (customer-health.js) now owns
    // churn_risk with one vocabulary: low / moderate / high / critical. The
    // at-risk band is high + critical. (Legacy churn_risk_level fallback kept
    // only for the auto-created-table edge case where churn_risk is absent.)
    let atRiskCount = 0;
    try {
      const atRiskResult = await liveScoresOnly(db('customer_health_scores'))
        .whereIn('churn_risk', ['high', 'critical'])
        .count('* as count').first();
      atRiskCount = parseInt(atRiskResult?.count || 0);
    } catch {
      try {
        const atRiskResult = await liveScoresOnly(db('customer_health_scores'))
          .whereIn('churn_risk_level', ['high', 'critical'])
          .count('* as count').first();
        atRiskCount = parseInt(atRiskResult?.count || 0);
      } catch { complete = false; }
    }

    // Healthy count (score >= 65)
    const healthyResult = await liveScoresOnly(db('customer_health_scores'))
      .where('overall_score', '>=', 65)
      .count('* as count')
      .first().catch(() => { complete = false; return { count: 0 }; });
    const healthyCount = parseInt(healthyResult?.count || 0);

    // 30-day churn forecast
    let predictedChurns = 0;
    try {
      const churnForecast = await liveScoresOnly(db('customer_health_scores'))
        .whereNotNull('churn_probability')
        .sum('churn_probability as total').first();
      predictedChurns = Math.round(parseFloat(churnForecast?.total || 0));
    } catch { complete = false; }

    // Grade distribution — score_grade may not exist, derive from health_score
    let gradeDistribution = [];
    try {
      gradeDistribution = await liveScoresOnly(db('customer_health_scores'))
        .select('score_grade').count('* as count').groupBy('score_grade').orderBy('score_grade');
    } catch {
      // Derive grades from health_score
      try {
        const all = await liveScoresOnly(db('customer_health_scores')).select('overall_score');
        const grades = { A: 0, B: 0, C: 0, D: 0, F: 0 };
        all.forEach(r => {
          const s = r.overall_score || 0;
          if (s >= 80) grades.A++; else if (s >= 65) grades.B++; else if (s >= 50) grades.C++; else if (s >= 35) grades.D++; else grades.F++;
        });
        gradeDistribution = Object.entries(grades).map(([g, c]) => ({ score_grade: g, count: c }));
      } catch { complete = false; }
    }

    // Churn risk breakdown
    let riskBreakdown = [];
    try {
      riskBreakdown = await liveScoresOnly(db('customer_health_scores')).select('churn_risk').count('* as count').groupBy('churn_risk');
    } catch {
      try {
        riskBreakdown = await liveScoresOnly(db('customer_health_scores')).select('churn_risk_level as churn_risk').count('* as count').groupBy('churn_risk_level');
      } catch { complete = false; }
    }

    // Top at-risk customers (top 10)
    let atRiskCustomers = [];
    try {
      atRiskCustomers = await db('customer_health_scores')
        .join('customers', 'customer_health_scores.customer_id', 'customers.id')
        .where('customers.active', true)
        .whereNull('customers.deleted_at')
        .whereIn('customers.pipeline_stage', CUSTOMER_STAGES)
        .whereIn('customer_health_scores.churn_risk', ['high', 'critical'])
        .select('customers.id', 'customers.first_name', 'customers.last_name', 'customers.waveguard_tier', 'customer_health_scores.overall_score', 'customer_health_scores.score_grade', 'customer_health_scores.churn_risk', 'customer_health_scores.days_until_predicted_churn')
        .orderBy('customer_health_scores.overall_score', 'asc')
        .limit(10);
    } catch { complete = false; }

    // Recent alerts (last 10)
    let recentAlerts = [];
    try {
    recentAlerts = await db('customer_health_alerts')
      .leftJoin('customers', 'customer_health_alerts.customer_id', 'customers.id')
      .select(
        'customer_health_alerts.*',
        'customers.first_name',
        'customers.last_name'
      )
      .orderBy('customer_health_alerts.created_at', 'desc')
      .limit(10);
    } catch { complete = false; }

    res.json({
      complete,
      fleetHealthAvg,
      atRiskCount,
      healthyCount,
      predictedChurns,
      gradeDistribution: gradeDistribution.map(g => ({
        grade: g.score_grade,
        count: parseInt(g.count),
      })),
      riskBreakdown: riskBreakdown.map(r => ({
        risk: r.churn_risk,
        count: parseInt(r.count),
      })),
      atRiskCustomers: atRiskCustomers.map(c => ({
        ...c,
        churn_signals: typeof c.churn_signals === 'string' ? JSON.parse(c.churn_signals) : c.churn_signals,
      })),
      recentAlerts: recentAlerts.map(a => ({
        ...a,
        trigger_data: typeof a.trigger_data === 'string' ? JSON.parse(a.trigger_data) : a.trigger_data,
        recommended_actions: typeof a.recommended_actions === 'string' ? JSON.parse(a.recommended_actions) : a.recommended_actions,
      })),
    });
  } catch (err) {
    logger.error(`[health-api] Dashboard error: ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

// =========================================================================
// GET /scores — Paginated list with filters
// =========================================================================
router.get('/scores', async (req, res) => {
  try {
    const { grade, churn_risk, trend, search, sort = 'health_score', order = 'asc', limit = 50, offset = 0 } = req.query;

    let query = db('customer_health_scores')
      .join('customers', 'customer_health_scores.customer_id', 'customers.id')
      .where('customers.active', true)
      .whereNull('customers.deleted_at')
      .whereIn('customers.pipeline_stage', CUSTOMER_STAGES)
      .select(
        'customers.id as customer_id',
        'customers.first_name',
        'customers.last_name',
        'customers.email',
        'customers.phone',
        'customers.waveguard_tier',
        'customer_health_scores.overall_score',
        'customer_health_scores.score_grade',
        'customer_health_scores.payment_score',
        'customer_health_scores.service_score',
        'customer_health_scores.engagement_score',
        'customer_health_scores.satisfaction_score',
        'customer_health_scores.loyalty_score',
        'customer_health_scores.growth_score',
        'customer_health_scores.churn_risk',
        'customer_health_scores.churn_probability',
        'customer_health_scores.score_trend',
        'customer_health_scores.score_change_30d',
        'customer_health_scores.scored_at'
      );

    if (grade) query = query.where('customer_health_scores.score_grade', grade);
    if (churn_risk) query = query.where('customer_health_scores.churn_risk', churn_risk);
    if (trend) query = query.where('customer_health_scores.score_trend', trend);
    if (search) {
      query = query.where(function() {
        this.whereILike('customers.first_name', `%${search}%`)
          .orWhereILike('customers.last_name', `%${search}%`)
          .orWhereILike('customers.email', `%${search}%`);
      });
    }

    const countQuery = query.clone().clearSelect().clearOrder().count('* as count').first();
    const total = parseInt((await countQuery)?.count || 0);

    const allowedSorts = ['overall_score', 'score_grade', 'churn_risk', 'scored_at', 'first_name'];
    const sortCol = allowedSorts.includes(sort) ? sort : 'overall_score';
    const sortOrder = order === 'desc' ? 'desc' : 'asc';

    const scores = await query
      .orderBy(sortCol, sortOrder)
      .limit(parseInt(limit))
      .offset(parseInt(offset));

    res.json({ scores, total });
  } catch (err) {
    logger.error(`[health-api] Scores list error: ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

// =========================================================================
// GET /scores/:customerId — Single customer detail with history
// =========================================================================
router.get('/scores/:customerId', async (req, res) => {
  try {
    const { customerId } = req.params;

    const score = await db('customer_health_scores')
      .join('customers', 'customer_health_scores.customer_id', 'customers.id')
      .where('customer_health_scores.customer_id', customerId)
      .select(
        'customers.*',
        'customer_health_scores.overall_score',
        'customer_health_scores.score_grade',
        'customer_health_scores.payment_score',
        'customer_health_scores.service_score',
        'customer_health_scores.engagement_score',
        'customer_health_scores.satisfaction_score',
        'customer_health_scores.loyalty_score',
        'customer_health_scores.growth_score',
        'customer_health_scores.payment_details',
        'customer_health_scores.service_details',
        'customer_health_scores.engagement_details',
        'customer_health_scores.satisfaction_details',
        'customer_health_scores.loyalty_details',
        'customer_health_scores.growth_details',
        'customer_health_scores.churn_risk',
        'customer_health_scores.churn_probability',
        'customer_health_scores.churn_signals',
        'customer_health_scores.days_until_predicted_churn',
        'customer_health_scores.score_trend',
        'customer_health_scores.previous_score',
        'customer_health_scores.score_change_30d',
        'customer_health_scores.scored_at'
      )
      .first();

    if (!score) return res.status(404).json({ error: 'No health score found for this customer' });

    // Parse JSON fields
    const jsonFields = ['payment_details', 'service_details', 'engagement_details', 'satisfaction_details', 'loyalty_details', 'growth_details', 'churn_signals'];
    for (const f of jsonFields) {
      if (typeof score[f] === 'string') {
        try { score[f] = JSON.parse(score[f]); } catch { /* ok */ }
      }
    }

    // History (last 90 days)
    const history = await db('customer_health_history')
      .where('customer_id', customerId)
      .orderBy('scored_at', 'desc')
      .limit(90);

    // Active alerts
    const alerts = await db('customer_health_alerts')
      .where('customer_id', customerId)
      .whereIn('status', ['new', 'acknowledged'])
      .orderBy('created_at', 'desc')
      .limit(20);

    res.json({
      score,
      history,
      alerts: alerts.map(a => ({
        ...a,
        trigger_data: typeof a.trigger_data === 'string' ? JSON.parse(a.trigger_data) : a.trigger_data,
        recommended_actions: typeof a.recommended_actions === 'string' ? JSON.parse(a.recommended_actions) : a.recommended_actions,
      })),
    });
  } catch (err) {
    logger.error(`[health-api] Score detail error: ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

// =========================================================================
// POST /rescore/:customerId — Trigger rescore for one customer
// =========================================================================
router.post('/rescore/:customerId', ensureHealthTablesOnce, async (req, res) => {
  try {
    const result = await healthService.scoreCustomer(req.params.customerId);
    if (!result) return res.status(404).json({ error: 'Customer not found or scoring failed' });
    res.json(result);
  } catch (err) {
    logger.error(`[health-api] Rescore error: ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

// =========================================================================
// POST /rescore-all — Batch rescore all customers (async)
// =========================================================================
router.post('/rescore-all', ensureHealthTablesOnce, async (req, res) => {
  try {
    // Return immediately, run in background
    res.json({ message: 'Batch rescore started', status: 'processing' });

    // Fire and forget
    healthService.scoreAllCustomers().then(result => {
      logger.info(`[health-api] Batch rescore complete: ${result.scored} scored, ${result.failed} failed`);
    }).catch(err => {
      logger.error(`[health-api] Batch rescore failed: ${err.message}`);
    });
  } catch (err) {
    logger.error(`[health-api] Rescore-all error: ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

// =========================================================================
// GET /alerts — Paginated alerts
// =========================================================================
router.get('/alerts', async (req, res) => {
  try {
    const { status, severity, alert_type, limit = 50, offset = 0 } = req.query;
    const result = await alertService.getAlerts({
      status,
      severity,
      alertType: alert_type,
      limit: parseInt(limit),
      offset: parseInt(offset),
    });
    res.json(result);
  } catch (err) {
    logger.error(`[health-api] Alerts error: ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

// =========================================================================
// PUT /alerts/:id — Update alert
// =========================================================================
router.put('/alerts/:id', ensureHealthTablesOnce, async (req, res) => {
  try {
    const { status, resolutionNotes, resolvedBy } = req.body;
    const alert = await alertService.updateAlert(req.params.id, { status, resolutionNotes, resolvedBy });
    res.json(alert);
  } catch (err) {
    logger.error(`[health-api] Alert update error: ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

// =========================================================================
// POST /alerts/:id/action — Execute a recommended action
// =========================================================================
router.post('/alerts/:id/action', ensureHealthTablesOnce, async (req, res) => {
  try {
    const { actionIndex } = req.body;
    const result = await alertService.executeAction(req.params.id, actionIndex);
    res.json(result);
  } catch (err) {
    logger.error(`[health-api] Action execution error: ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

// =========================================================================
// GET /quiet — Healthy-but-quiet customers (no recent meaningful touch).
// These DON'T show up in the at-risk views (their score is fine), but a long
// silence is exactly how customers start to feel neglected. Surface them for a
// proactive personal check-in before they drift. Read-only — no messages sent.
// =========================================================================
router.get('/quiet', async (req, res) => {
  try {
    const quietDays = resolveQuietDays();
    const limit = Math.min(200, Math.max(1, parseInt(req.query.limit || '50', 10) || 50));
    const cutoff = new Date(Date.now() - quietDays * 86400000);

    let rows = [];
    try {
      rows = await db('customer_health_scores as h')
        .join('customers as c', 'h.customer_id', 'c.id')
        .where('c.active', true)
        .whereNull('c.deleted_at')                                          // archived customers set deleted_at without clearing active
        .whereIn('c.pipeline_stage', ['active_customer', 'won', 'at_risk']) // real customers, not leads
        .whereIn('h.churn_risk', ['low', 'moderate'])                       // healthy band — not already at-risk
        .whereRaw('COALESCE(c.member_since, c.created_at) < ?', [cutoff])   // exclude brand-new customers awaiting a first visit
        .whereRaw(`${LAST_TOUCH_SQL} < ?`, [cutoff])
        .select(
          'c.id', 'c.first_name', 'c.last_name', 'c.waveguard_tier',
          'c.phone', 'c.city', 'c.monthly_rate',
          'h.overall_score', 'h.score_grade', 'h.churn_risk',
          db.raw(`(SELECT MAX(sr.service_date) FROM service_records sr WHERE sr.customer_id = c.id AND sr.status = 'completed') as last_service_at`),
          db.raw(`(SELECT MAX(sl.created_at) FROM sms_log sl WHERE sl.customer_id = c.id AND sl.direction = 'inbound') as last_inbound_at`),
          db.raw(`${LAST_TOUCH_SQL} as last_touch_at`)
        )
        .orderByRaw(`${LAST_TOUCH_SQL} ASC`)
        .limit(limit);
    } catch (e) {
      logger.error(`[health-api] Quiet query failed: ${e.message}`);
      rows = [];
    }

    const now = Date.now();
    const customers = rows.map((r) => mapQuietRow(r, now));

    res.json({ quietDays, count: customers.length, customers });
  } catch (err) {
    logger.error(`[health-api] Quiet error: ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
