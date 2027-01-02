/**
 * Admin — Job Costs
 *
 * Per-visit profitability. Reads from job_costs (computed by
 * services/job-costing.js at completion time).
 */

const express = require('express');
const router = express.Router();
const db = require('../models/db');
const { adminAuthenticate, requireAdmin } = require('../middleware/admin-auth');
const { etDateString } = require('../utils/datetime-et');

// 2026-08-25 role lockdown: per-job revenue/cost/profit/margin data and
// expense records are owner-only (only live consumer is the owner-only
// Equipment Costs tab; JobCostCard/ExpenseCapture components are unmounted).
router.use(adminAuthenticate, requireAdmin);

// GET /api/admin/job-costs?customer_id=&from=&to=&service_type=
router.get('/', async (req, res, next) => {
  try {
    const { customer_id, from, to, service_type, scheduled_service_id, limit = 100 } = req.query;
    let q = db('job_costs as jc')
      .leftJoin('customers as c', 'jc.customer_id', 'c.id')
      .leftJoin('technicians as t', 'jc.technician_id', 't.id')
      .select(
        'jc.*',
        'c.first_name', 'c.last_name',
        't.name as technician_name',
      )
      .orderBy('jc.service_date', 'desc')
      .limit(Number(limit) || 100);

    if (customer_id) q = q.where('jc.customer_id', customer_id);
    if (scheduled_service_id) q = q.where('jc.scheduled_service_id', scheduled_service_id);
    if (service_type) q = q.where('jc.service_type', service_type);
    if (from) q = q.where('jc.service_date', '>=', from);
    if (to) q = q.where('jc.service_date', '<=', to);

    const rows = await q;
    res.json({ job_costs: rows });
  } catch (err) { next(err); }
});

// GET /api/admin/job-costs/summary?from=&to=
router.get('/summary', async (req, res, next) => {
  try {
    const { from, to } = req.query;
    let q = db('job_costs');
    if (from) q = q.where('service_date', '>=', from);
    if (to) q = q.where('service_date', '<=', to);

    const rows = await q.select(
      db.raw('COUNT(*)::int AS jobs'),
      db.raw('COALESCE(SUM(revenue), 0)::numeric AS revenue'),
      db.raw('COALESCE(SUM(total_cost), 0)::numeric AS cost'),
      db.raw('COALESCE(SUM(gross_profit), 0)::numeric AS profit'),
      db.raw('COALESCE(AVG(margin_pct), 0)::numeric AS avg_margin_pct'),
    );

    res.json({ summary: rows[0] });
  } catch (err) { next(err); }
});

// GET /api/admin/job-costs/margins?months=3|12: what every service should keep and what it made (Pricing > Margins).
router.get('/margins', async (req, res, next) => {
  try {
    const { PERIODS, getRealMargins } = require('../services/real-margins');
    const months = req.query.months === undefined ? PERIODS[0] : Number(req.query.months);
    if (!PERIODS.includes(months)) return res.status(400).json({ error: 'months must be 3 or 12' });
    const { TARGET_PCT } = require('../services/customer-margins');
    const { besideMade, plannedServices } = require('../services/planned-margins');
    const { offeredServices } = require('../services/margin-rows');
    // `services` and `programs` stay here: the screen shows `planned` in their place, and they are most of the bytes.
    const { byName, madeOver, services: _services, programs, ...margins } = await getRealMargins(db, { months });
    res.json({ ...margins, targetPct: TARGET_PCT, planned: await besideMade(db, await plannedServices(db, { known: { buyerRate: margins.buyerRate, programs } }), { byName, madeOver }, await offeredServices(db)) });
  } catch (err) { next(err); }
});

// GET /api/admin/job-costs/margins/trend: each service over or under its target, by month (Pricing > Margins, its chart).
router.get('/margins/trend', async (_req, res, next) => {
  try {
    res.json(await require('../services/margin-trend').getMarginTrend(db));
  } catch (err) { next(err); }
});

// GET /api/admin/job-costs/margins/findings: what lost money lately, each with its visits, customers or bills (Pricing > Margins).
router.get('/margins/findings', async (_req, res, next) => {
  try {
    res.json(await require('../services/margin-findings').getMarginFindings(db));
  } catch (err) { next(err); }
});

// GET /api/admin/job-costs/margins/price-check: whether each service is priced too high or too low (Pricing > Margins > Price check).
router.get('/margins/price-check', async (_req, res, next) => {
  try {
    res.json(await require('../services/price-study').getPriceStudy(db));
  } catch (err) { next(err); }
});

// GET /api/admin/job-costs/margins/customers?year=: what each customer makes this year or next (Pricing > Margins > Customers).
router.get('/margins/customers', async (req, res, next) => {
  try {
    const thisYear = Number(etDateString().slice(0, 4));
    const year = req.query.year === undefined ? thisYear : Number(req.query.year);
    if (![thisYear, thisYear + 1].includes(year)) return res.status(400).json({ error: 'year must be this year or next' });
    res.json(await require('../services/customer-margins').getCustomerMargins(db, { year }));
  } catch (err) { next(err); }
});

// GET /api/admin/job-costs/underperforming?threshold=20&from=&to=
router.get('/underperforming', async (req, res, next) => {
  try {
    const threshold = Number(req.query.threshold) || 20;
    const { from, to } = req.query;
    let q = db('job_costs as jc')
      .leftJoin('customers as c', 'jc.customer_id', 'c.id')
      .leftJoin('technicians as t', 'jc.technician_id', 't.id')
      .select('jc.*', 'c.first_name', 'c.last_name', 't.name as technician_name')
      .where('jc.margin_pct', '<', threshold)
      .whereNotNull('jc.margin_pct')
      .orderBy('jc.margin_pct', 'asc')
      .limit(100);

    if (from) q = q.where('jc.service_date', '>=', from);
    if (to) q = q.where('jc.service_date', '<=', to);

    const rows = await q;
    res.json({ jobs: rows, threshold });
  } catch (err) { next(err); }
});

// POST /api/admin/job-costs/recalc/:scheduledServiceId
router.post('/recalc/:scheduledServiceId', async (req, res, next) => {
  try {
    const JobCosting = require('../services/job-costing');
    const result = await JobCosting.calculateJobCost(req.params.scheduledServiceId);
    res.json({ success: true, result });
  } catch (err) { next(err); }
});

module.exports = router;
