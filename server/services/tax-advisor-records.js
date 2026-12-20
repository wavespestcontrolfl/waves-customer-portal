// The portal and Intelligence Bar must use the same report and alert history.
const db = require('../models/db');
const { dateOnlyString } = require('../utils/date-only');

// Same nullable deduction and bounds used in the quarterly estimate.
const DEDUCTIBLE_SQL = 'LEAST(expenses.amount, GREATEST(0, COALESCE(expenses.tax_deductible_amount, expenses.amount)))';
const CLOSED_FILING_STATUSES = ['filed', 'paid', 'skipped'];
const WAGE_CATEGORY = 'Finalized payroll';
const LEGACY_REASON = 'Legacy data-only report. Check Profit & Loss and the filing calendar for reliable amounts and dates.';
const LEGACY_RE = /^Data-only report \(AI unavailable\)(?!\w)/i;
const parseJsonb = (val, fb) => {
  let v = val;
  if (typeof v === 'string') { try { v = JSON.parse(v); } catch { return fb; } }
  return Array.isArray(fb) ? (Array.isArray(v) ? v : fb) : (v && typeof v === 'object' && !Array.isArray(v) ? v : fb);
};
const isLegacyReport = (r, snap = parseJsonb(r?.financial_snapshot, {})) => Boolean(
  r && snap.reportSource !== 'verified_records' && (LEGACY_RE.test(String(r.executive_summary || '').trim()) || Object.prototype.hasOwnProperty.call(snap, 'daysTracked')),
);
// Only a calendar-backed entry can leave the pending list when a filing closes.
// Keep manual alerts and the original report history intact.
const normalizeAlertTitle = (title) => String(title || '').trim().replace(/\s+/g, ' ').toLowerCase();
function linkedFilings(row) {
  if (row.alert_type !== 'compliance' || !['new', 'reviewed', 'acknowledged'].includes(row.status) || row.report_model) return [];
  if (parseJsonb(row.report_snapshot, {}).reportSource !== 'verified_records') return [];
  return parseJsonb(row.report_compliance, [])
    .filter((a) => normalizeAlertTitle(a?.alert) === normalizeAlertTitle(row.title) && a?.deadline === dateOnlyString(row.action_by_date)
      && /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(a.filingId))
    .map((a) => a.filingId);
}
const alertRecords = (conn) => conn('tax_advisor_alerts').leftJoin('tax_advisor_reports', 'tax_advisor_alerts.report_id', 'tax_advisor_reports.id')
    .select('tax_advisor_alerts.*', 'tax_advisor_reports.compliance_alerts as report_compliance',
      'tax_advisor_reports.model_used as report_model', 'tax_advisor_reports.executive_summary as report_summary', 'tax_advisor_reports.financial_snapshot as report_snapshot');
const loadAdvisorAlerts = async (status) => {
  let q = alertRecords(db).orderBy([{ column: 'tax_advisor_alerts.priority', order: 'asc' }, { column: 'tax_advisor_alerts.created_at', order: 'desc' }]);
  if (status) q = q.where('tax_advisor_alerts.status', status);
  const alerts = (await q).filter((a) => !(a?.alert_type === 'compliance' && isLegacyReport({ executive_summary: a.report_summary, financial_snapshot: a.report_snapshot })));
  const links = new Map(alerts.map((a) => [a, linkedFilings(a)]));
  const ids = [...new Set([...links.values()].flat())];
  if (!ids.length) return alerts;
  const filings = await db('tax_filing_calendar').whereIn('id', ids).select('id', 'status', 'due_date');
  const open = new Map(filings.filter((f) => !CLOSED_FILING_STATUSES.includes(f.status)).map((f) => [f.id, dateOnlyString(f.due_date)]));
  return alerts.filter((a) => !links.get(a).length || links.get(a).some((id) => open.get(id) === dateOnlyString(a.action_by_date)));
};
function formatAdvisorReport(r, brief) {
  if (!r) return null;
  const snap = parseJsonb(r.financial_snapshot, {}), unverified = isLegacyReport(r, snap), date = dateOnlyString(r.report_date) || r.report_date;
  if (brief) return { date, grade: r.grade, unverified, summary: unverified ? 'Unverified legacy data-only report. Check Profit & Loss and the filing calendar.' : r.executive_summary };
  // Older model responses can contain null entries or nested objects in text fields.
  const list = (v, label) => (unverified ? [] : parseJsonb(v, []))
    .filter((item) => typeof item?.[label] === 'string' && item[label].trim())
    .map((item) => Object.fromEntries(Object.entries(item)
      .filter(([, value]) => value == null || ['number', 'string'].includes(typeof value))));
  return {
    id: r.id, date, period: r.period, grade: r.grade, modelUsed: r.model_used || null, unverified, unverifiedReason: unverified ? LEGACY_REASON : null,
    summary: unverified ? LEGACY_REASON : (typeof r.executive_summary === 'string' ? r.executive_summary : ''),
    financialSnapshot: unverified ? {} : snap, regulationChanges: list(r.regulation_changes, 'change'), savingsOpportunities: list(r.savings_opportunities, 'title'),
    deductionGaps: list(r.deduction_gaps, 'deduction'), complianceAlerts: list(r.compliance_alerts, 'alert'), actionItems: list(r.action_items, 'action'), smsSent: r.sms_sent,
  };
}

module.exports = { alertRecords, linkedFilings, normalizeAlertTitle, CLOSED_FILING_STATUSES, WAGE_CATEGORY, DEDUCTIBLE_SQL, loadAdvisorAlerts, formatAdvisorReport };
