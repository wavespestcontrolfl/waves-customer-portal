/**
 * The charts inside Quotes (owner 2026-12-24: company-wide charts stay on the Dashboard, a section's own charts sit in it).
 * speedToLead: how fast new leads hear from us, whether a person reached them, and how often each speed books.
 * estimateResults: what each month's decided estimates came to, and how far the last 30 days' sends got.
 * Read-only.
 */
const db = require('../models/db');
const { addETDays, etDateString, etMonthStart, parseETDateTime } = require('../utils/datetime-et');
const { INTERNAL_TEST_CUSTOMERS } = require('./internal-test-customers');
const { scopeToProspects } = require('./lead-statuses');
const { bookedWinSql } = require('./estimate-disposition');
const { loadLeadReachStats } = require('./lead-reach-stats');

const RECENT_DAYS = 30;
const monthStarts = (now) => Array.from({ length: 12 }, (_, i) => etMonthStart(now, i - 11));
const fullName = (alias) => db.raw(`LOWER(COALESCE(${alias}.first_name, '') || ' ' || COALESCE(${alias}.last_name, ''))`);

// Minutes from first contact to our first response, up to and including `max`.
const SPEEDS = [{ key: 'min15', max: 15 }, { key: 'hour', max: 60 }, { key: 'day', max: 1440 }, { key: 'later', max: Infinity }];

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

async function speedToLead(now = new Date()) {
  const months = monthStarts(now);
  const leads = await db('leads').whereNull('leads.deleted_at').modify(scopeToProspects)
    .where('leads.first_contact_at', '>=', parseETDateTime(`${months[0]}T00:00`))
    .where('leads.first_contact_at', '<=', now)
    .whereNotIn(fullName('leads'), INTERNAL_TEST_CUSTOMERS);
  const answered = leads.filter((lead) => lead.response_time_minutes != null);
  const monthOf = (lead) => `${etDateString(new Date(lead.first_contact_at)).slice(0, 7)}-01`;
  const recentFrom = addETDays(now, -RECENT_DAYS);
  return {
    months: months.map((month) => {
      const minutes = answered.filter((lead) => monthOf(lead) === month).map((lead) => lead.response_time_minutes);
      return { month, minutes: median(minutes), leads: minutes.length };
    }),
    reach: await loadLeadReachStats(leads.filter((lead) => new Date(lead.first_contact_at) >= recentFrom)),
    recentDays: RECENT_DAYS,
    booked: SPEEDS.map(({ key, max }, i) => {
      const group = answered.filter((lead) => lead.response_time_minutes <= max && (i === 0 || lead.response_time_minutes > SPEEDS[i - 1].max));
      return { key, leads: group.length, won: group.filter((lead) => lead.status === 'won').length };
    }),
  };
}

// Each decided estimate once, in the month it was decided: the same outcomes, dates and value as /dashboard/sales-capture.
// An expired offer whose customer booked another way is a win, without dollars: they may not have paid this price.
async function decidedByMonth(now) {
  const months = monthStarts(now);
  const expired = 'COALESCE(e.expires_at, e.updated_at, e.created_at)';
  const decidedAt = `(CASE e.status WHEN 'accepted' THEN COALESCE(e.accepted_at, e.created_at) WHEN 'declined' THEN COALESCE(e.declined_at, e.updated_at, e.created_at) ELSE ${expired} END)`;
  const day = `(${decidedAt} AT TIME ZONE 'America/New_York')::date`;
  const outcome = `(CASE WHEN e.status = 'accepted' OR ${bookedWinSql('e')} THEN 'accepted' ELSE e.status END)`;
  const rows = await db('estimates as e').leftJoin('customers as c', 'e.customer_id', 'c.id')
    .whereNull('e.archived_at').whereIn('e.status', ['accepted', 'declined', 'expired'])
    .whereNotIn(db.raw("LOWER(COALESCE(e.customer_name, ''))"), INTERNAL_TEST_CUSTOMERS)
    .whereNotIn(fullName('c'), INTERNAL_TEST_CUSTOMERS)
    .whereRaw(`${day} BETWEEN ?::date AND ?::date`, [months[0], etDateString(now)])
    .select(
      db.raw(`to_char(${day}, 'YYYY-MM-01') as month`), db.raw(`${outcome} as outcome`), db.raw('COUNT(*) as count'),
      db.raw(`COALESCE(SUM(COALESCE(e.monthly_total, 0) * 12 + COALESCE(e.onetime_total, 0)) FILTER (WHERE NOT ${bookedWinSql('e')}), 0) as value`),
    )
    .groupByRaw('1, 2');
  return months.map((month) => {
    const of = (name) => {
      const row = rows.find((r) => r.month === month && r.outcome === name);
      return { count: Number(row?.count || 0), value: Number(row?.value || 0) };
    };
    return { month, accepted: of('accepted'), expired: of('expired'), declined: of('declined') };
  });
}

async function estimateResults(now = new Date()) {
  const { executeDashboardTool } = require('./intelligence-bar/dashboard-tools');
  const [months, funnel] = await Promise.all([
    decidedByMonth(now),
    executeDashboardTool('get_estimate_funnel', { date_from: etDateString(addETDays(now, -RECENT_DAYS)), date_to: etDateString(now) }),
  ]);
  if (funnel.error) throw new Error(funnel.error);
  const { sent, viewed, accepted } = funnel.cohort;
  return { months, recentDays: RECENT_DAYS, steps: { sent, viewed, accepted } };
}

module.exports = { speedToLead, estimateResults };
