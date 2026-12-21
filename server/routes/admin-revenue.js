const express = require('express');
const router = express.Router();
const db = require('../models/db');
const { computeMrrBreakdown } = require('../services/mrr-breakdown');
const { adminAuthenticate, requireAdmin } = require('../middleware/admin-auth');
const { etDateString, etMonthStart, etMonthEnd, etQuarterStart, etYearStart, etParts, parseETDateTime } = require('../utils/datetime-et');
const { recordAuditEvent } = require('../services/audit-log');
const { VEHICLE_METHODS } = require('../services/pnl-report');

// 2026-08-25 role lockdown: revenue is owner-only, every read and write.
// GET /settings used to admit technicians for the Settings → Operating Costs
// tab; Settings now hides that tab from them (#5683) and company overhead is
// owner-only under the 2026-10-02 technician allow-list (settings audit SET-01).
router.use(adminAuthenticate, requireAdmin);

function getPeriodDates(period, dateStr) {
  const d = dateStr ? parseETDateTime(dateStr + 'T12:00') : new Date();
  let start, end;
  if (period === 'month') {
    start = etMonthStart(d);
    end = etMonthEnd(d);
  } else if (period === 'quarter') {
    start = etQuarterStart(d);
    const { year, month } = etParts(d);
    const qEndMonth = Math.floor((month - 1) / 3) * 3 + 3; // 3, 6, 9, 12
    const lastDay = new Date(Date.UTC(year, qEndMonth, 0)).getUTCDate();
    end = `${year}-${String(qEndMonth).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`;
  } else {
    start = etYearStart(d);
    end = `${etParts(d).year}-12-31`;
  }
  return { start, end };
}

// Canonical classifier now lives in services/service-line.js (shared with the
// revenue IB tools + the dashboard margin-by-line card); still re-exported at
// the bottom of this module for the existing turf regression tests.
const { classifyServiceLine } = require('../services/service-line');
const { whereNotInternalTestCustomer } = require('../services/internal-test-customers');

// GET /api/admin/revenue/overview
router.get('/overview', async (req, res, next) => {
  try {
    const { period = 'month', date } = req.query;
    const { start, end } = getPeriodDates(period, date);

    // Get previous period for comparison
    const d = parseETDateTime(start + 'T12:00');
    let prevStart;
    if (period === 'month') {
      prevStart = etMonthStart(d, -1);
    } else if (period === 'quarter') {
      prevStart = etMonthStart(d, -3);
    } else {
      const { year, month } = etParts(d);
      prevStart = `${year - 1}-${String(month).padStart(2, '0')}-01`;
    }

    const services = await db('service_records').modify(whereNotInternalTestCustomer, 'service_records.customer_id')
      .where('service_date', '>=', start).where('service_date', '<=', end)
      .where('status', 'completed')
      .leftJoin('technicians', 'service_records.technician_id', 'technicians.id')
      .leftJoin('customers', 'service_records.customer_id', 'customers.id')
      .select('service_records.*', 'technicians.name as tech_name', 'customers.waveguard_tier', 'customers.monthly_rate as cust_monthly');

    const prevServices = await db('service_records').modify(whereNotInternalTestCustomer, 'service_records.customer_id')
      // Half-open bounds keep the first day of this period out of both totals.
      .where('service_date', '>=', prevStart).where('service_date', '<', start)
      .where('status', 'completed');

    const totalRev = services.reduce((s, r) => s + parseFloat(r.revenue || 0), 0);
    const totalCost = services.reduce((s, r) => s + parseFloat(r.total_job_cost || 0), 0);
    const totalProfit = totalRev - totalCost;
    const totalHours = services.reduce((s, r) => s + parseFloat(r.labor_hours || 0), 0);
    const prevRev = prevServices.reduce((s, r) => s + parseFloat(r.revenue || 0), 0);

    // Headline MRR = the shared breakdown (monthly lane ∪ payment-pending
    // prepay, internal excluded) — one definition with the dashboard tile and
    // the snapshot (Codex #3669 r3).
    const mrr = await computeMrrBreakdown(db);
    const custCount = await db('customers').where({ active: true }).whereNull('deleted_at').count('* as count').first();

    // By service line
    const byLine = {};
    services.forEach(s => {
      const line = classifyServiceLine(s.service_type);
      if (!byLine[line]) byLine[line] = { revenue: 0, cost: 0, services: 0, hours: 0 };
      byLine[line].revenue += parseFloat(s.revenue || 0);
      byLine[line].cost += parseFloat(s.total_job_cost || 0);
      byLine[line].services++;
      byLine[line].hours += parseFloat(s.labor_hours || 0);
    });

    // By tier
    const byTier = {};
    services.forEach(s => {
      const tier = s.waveguard_tier || 'None';
      if (!byTier[tier]) byTier[tier] = { customers: new Set(), revenue: 0, services: 0 };
      byTier[tier].customers.add(s.customer_id);
      byTier[tier].revenue += parseFloat(s.revenue || 0);
      byTier[tier].services++;
    });

    // By technician
    const byTech = {};
    services.forEach(s => {
      const tech = s.tech_name || 'Unknown';
      if (!byTech[tech]) byTech[tech] = { revenue: 0, cost: 0, hours: 0, services: 0 };
      byTech[tech].revenue += parseFloat(s.revenue || 0);
      byTech[tech].cost += parseFloat(s.total_job_cost || 0);
      byTech[tech].hours += parseFloat(s.labor_hours || 0);
      byTech[tech].services++;
    });

    // Daily chart
    const daily = {};
    services.forEach(s => {
      const day = typeof s.service_date === 'string' ? s.service_date.split('T')[0] : etDateString(new Date(s.service_date));
      if (!daily[day]) daily[day] = { date: day, revenue: 0, cost: 0, services: 0 };
      daily[day].revenue += parseFloat(s.revenue || 0);
      daily[day].cost += parseFloat(s.total_job_cost || 0);
      daily[day].services++;
    });

    // Alerts
    const alerts = [];
    Object.entries(byLine).forEach(([line, data]) => {
      const margin = data.revenue > 0 ? ((data.revenue - data.cost) / data.revenue * 100) : 0;
      if (margin < 45) alerts.push({ type: 'low_margin', severity: 'warning', message: `${line} averaging ${margin.toFixed(1)}% margin — below 45% floor` });
    });
    Object.entries(byTech).forEach(([tech, data]) => {
      const rpmh = data.hours > 0 ? data.revenue / data.hours : 0;
      if (rpmh < 120 && rpmh > 0) alerts.push({ type: 'rpmh_below_target', severity: 'info', message: `${tech}'s RPMH $${rpmh.toFixed(0)} is below $120 target` });
    });

    res.json({
      period: { start, end, label: parseETDateTime(start + 'T12:00').toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'America/New_York' }) },
      topline: {
        totalRevenue: Math.round(totalRev * 100) / 100,
        totalCost: Math.round(totalCost * 100) / 100,
        grossProfit: Math.round(totalProfit * 100) / 100,
        grossMarginPct: totalRev > 0 ? Math.round((totalProfit / totalRev) * 1000) / 10 : 0,
        mrr: parseFloat(mrr?.total || 0),
        arr: parseFloat(mrr?.total || 0) * 12,
        activeCustomers: parseInt(custCount?.count || 0),
        revenuePerManHour: totalHours > 0 ? Math.round((totalRev / totalHours) * 100) / 100 : 0,
        totalLaborHours: Math.round(totalHours * 10) / 10,
        totalServices: services.length,
      },
      vsLastPeriod: {
        revenueChange: prevRev > 0 ? Math.round(((totalRev - prevRev) / prevRev) * 1000) / 10 : 0,
      },
      byServiceLine: Object.entries(byLine).map(([line, d]) => ({
        serviceLine: line, revenue: Math.round(d.revenue), cost: Math.round(d.cost),
        margin: d.revenue > 0 ? Math.round((d.revenue - d.cost) / d.revenue * 1000) / 10 : 0,
        services: d.services, rpmh: d.hours > 0 ? Math.round(d.revenue / d.hours * 100) / 100 : 0,
        avgJobRevenue: d.services > 0 ? Math.round(d.revenue / d.services * 100) / 100 : 0,
      })).sort((a, b) => b.revenue - a.revenue),
      byTier: Object.entries(byTier).map(([tier, d]) => ({
        tier, customers: d.customers.size, revenue: Math.round(d.revenue), services: d.services,
        avgMonthly: d.customers.size > 0 ? Math.round(d.revenue / d.customers.size) : 0,
      })).sort((a, b) => b.revenue - a.revenue),
      byTechnician: Object.entries(byTech).map(([tech, d]) => ({
        tech, services: d.services, hours: Math.round(d.hours * 10) / 10,
        revenue: Math.round(d.revenue), cost: Math.round(d.cost),
        rpmh: d.hours > 0 ? Math.round(d.revenue / d.hours * 100) / 100 : 0,
        margin: d.revenue > 0 ? Math.round((d.revenue - d.cost) / d.revenue * 1000) / 10 : 0,
      })).sort((a, b) => b.revenue - a.revenue),
      revenueChart: { daily: Object.values(daily).sort((a, b) => a.date.localeCompare(b.date)) },
      alerts,
    });
  } catch (err) { next(err); }
});

// GET /api/admin/revenue/settings
// The latest company_financials row (Settings → Operating Costs, the Tax
// page). Owner-only like every revenue route.
router.get('/settings', async (req, res, next) => {
  try {
    const settings = await db('company_financials').orderBy('effective_date', 'desc').first();
    res.json({ settings });
  } catch (err) { next(err); }
});

// PUT /api/admin/revenue/settings
//
// Effective-dated insert, but MERGED over the latest existing row first — the
// old version inserted only the four fields it knew about, silently resetting
// every other company_financials column (the vehicle/insurance/software/admin
// pricing inputs, and now the ovh_* operating costs) to table defaults on any
// save. buildSettingsRow is pure and exported for the regression test.
//
// Request fields (all optional; camelCase like the original four):
//   pricing: loadedLaborRate, driveCostPerStop, targetGrossMarginPct, targetRpmh
//   operating overhead (Phase 5): ovhOfficePayroll, ovhRent, ovhInsurance,
//     ovhSoftware, ovhVehicleFixed, ovhOtherGa — finite numbers ≥ 0 (null
//     clears one); any overhead key present stamps overhead_entered_at.
//   owner time (office cost per stop, buyer view): ownerOfficeHoursPerMonth,
//     ownerOfficeHourlyRate, ownerFieldHourlyRate — finite numbers ≥ 0 (null clears one). Null or 0 =
//     the owner's time is not counted. These do not stamp overhead_entered_at:
//     they are not part of the EBITDA bridge's overhead block.
const SETTINGS_FIELDS = {
  loadedLaborRate: 'loaded_labor_rate',
  driveCostPerStop: 'drive_cost_per_stop',
  targetGrossMarginPct: 'target_gross_margin_pct',
  targetRpmh: 'target_rpmh',
};
const OVH_FIELDS = {
  ovhOfficePayroll: 'ovh_office_payroll',
  ovhRent: 'ovh_rent',
  ovhInsurance: 'ovh_insurance',
  ovhSoftware: 'ovh_software',
  ovhVehicleFixed: 'ovh_vehicle_fixed',
  ovhOtherGa: 'ovh_other_ga',
};
// Owner-time allowance inputs (services/monthly-financial-snapshot.js): the column and its largest value,
// numeric(6,2) and numeric(8,2). The Settings form (SettingsPage.jsx OWNER_OFFICE_FIELDS_UI) mirrors these limits.
// The field wage is paid for the owner's completed stops (services/monthly-snapshot-buyer-columns.js).
const OWNER_OFFICE_FIELDS = {
  ownerOfficeHoursPerMonth: { col: 'owner_office_hours_per_month', max: 9999.99 },
  ownerOfficeHourlyRate: { col: 'owner_office_hourly_rate', max: 999999.99 },
  ownerFieldHourlyRate: { col: 'owner_field_hourly_rate', max: 999999.99 },
};
const OWNER_OFFICE_NUMBER = /^\d+(\.\d{1,2})?$/;

// DATE cell → 'YYYY-MM-DD' via LOCAL getters (node-postgres parses DATE
// columns to local-midnight Dates; toISOString/String() would drift or fail).
function effectiveDateStr(v) {
  if (v == null) return '';
  if (typeof v === 'string') return v.slice(0, 10);
  const d = new Date(v);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// Copies each sent field of `fields` onto `row`: a finite number ≥ 0, or null to clear it.
// Returns { touched } (any field present) or { error }.
function applyNullableNumbers(row, body, fields) {
  let touched = false;
  for (const [key, col] of Object.entries(fields)) {
    if (body[key] === undefined) continue;
    touched = true;
    const v = body[key] === null ? null : (typeof body[key] === 'number' ? body[key] : parseFloat(body[key]));
    if (v !== null && (!Number.isFinite(v) || v < 0)) return { error: `${key} must be a number ≥ 0 (or null to clear)` };
    row[col] = v;
  }
  return { touched };
}

// The owner-time fields, strictly: null clears; otherwise the value is read as written (a number or a string)
// and must be plain digits with at most two decimals, from 0 to the column's largest value. A numeric prefix
// like "12oops", an exponent, a third decimal or a value too big for the column is refused here (a 400), never
// coerced and never left for the database to fail on (a 500).
function applyOwnerOfficeTime(row, body) {
  for (const [key, { col, max }] of Object.entries(OWNER_OFFICE_FIELDS)) {
    if (body[key] === undefined) continue;
    if (body[key] === null) { row[col] = null; continue; }
    const text = ['number', 'string'].includes(typeof body[key]) ? String(body[key]).trim() : '';
    if (!OWNER_OFFICE_NUMBER.test(text) || Number(text) > max) {
      return { error: `${key} must be a number from 0 to ${max} with at most two decimals (or null to clear)` };
    }
    row[col] = Number(text);
  }
  return {};
}

function buildSettingsRow(latest, body, todayStr, now = new Date()) {
  // Carry EVERY prior value forward (minus row identity/bookkeeping), then
  // overlay only the fields this request explicitly sent.
  const carried = { ...(latest || {}) };
  delete carried.id;
  delete carried.created_at;
  const row = { ...carried, effective_date: todayStr };

  for (const [key, col] of Object.entries(SETTINGS_FIELDS)) {
    if (body[key] === undefined) continue;
    const v = typeof body[key] === 'number' ? body[key] : parseFloat(body[key]);
    if (!Number.isFinite(v) || v < 0) return { error: `${key} must be a number ≥ 0` };
    row[col] = v;
  }
  // Both blocks take a number ≥ 0 or null (a deliberate clear); only the overhead block stamps overhead_entered_at.
  const overhead = applyNullableNumbers(row, body, OVH_FIELDS);
  if (overhead.error) return { error: overhead.error };
  if (overhead.touched) row.overhead_entered_at = now;
  const ownerTime = applyOwnerOfficeTime(row, body);
  if (ownerTime.error) return { error: ownerTime.error };

  // Vehicle deduction method election (Schedule C line 9) — server-owned
  // allow-list: 'standard_mileage' | 'actual_expenses' | null (un-elect).
  // The P&L fails closed until this is set; see pnl-report.js.
  if (body.vehicleDeductionMethod !== undefined) {
    const m = body.vehicleDeductionMethod;
    if (m !== null && !VEHICLE_METHODS.includes(m)) {
      return { error: `vehicleDeductionMethod must be one of ${VEHICLE_METHODS.join(', ')} or null` };
    }
    row.vehicle_deduction_method = m;
    row.vehicle_deduction_method_set_at = now;
  }
  return { row };
}

router.put('/settings', async (req, res, next) => {
  try {
    const latest = await db('company_financials').orderBy('effective_date', 'desc').first();
    const { row, error } = buildSettingsRow(latest, req.body || {}, etDateString());
    if (error) return res.status(400).json({ error });
    // Same-day saves update today's row in place instead of stacking
    // duplicate effective_date rows (GET/first() would be ambiguous).
    if (latest && effectiveDateStr(latest.effective_date) === row.effective_date) {
      const { effective_date, ...patch } = row;
      await db('company_financials').where({ id: latest.id }).update(patch);
    } else {
      await db('company_financials').insert(row);
    }
    const settings = await db('company_financials').orderBy('effective_date', 'desc').first();
    await recordAuditEvent({
      actor_type: 'technician',
      actor_id: req.technicianId || null,
      action: 'finance.operating_costs.update',
      resource_type: 'company_financials',
      resource_id: settings?.id || latest?.id || null,
      metadata: {
        effectiveDate: row.effective_date,
        updatedFields: Object.keys(req.body || {}).sort(),
      },
      ip_address: req.ip,
      user_agent: req.get?.('user-agent') || null,
    });
    res.json({ success: true, settings });
  } catch (err) { next(err); }
});

module.exports = router;
// Exported for regression tests (turf revenue must classify as Lawn Care, not Pest).
module.exports.classifyServiceLine = classifyServiceLine;
// Exported for the settings-merge regression test (the old PUT reset unlisted columns).
module.exports.buildSettingsRow = buildSettingsRow;
