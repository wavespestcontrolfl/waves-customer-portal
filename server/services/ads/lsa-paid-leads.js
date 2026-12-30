'use strict';

/**
 * What each paid Local Services lead cost and brought (owner 2026-12-30: "if we do book a call, does it learn from this in
 * terms of how much we spent for it and how much the job is itself ... how quick we're booking jobs?"). One row per lead that
 * Google charged and did not credit back: answered or not, booked or not and how fast, the service, the ZIP, and the first sale.
 * Google gives a cost per day, not per lead, so a lead's cost is that day's cost shared by its paid leads; null until a sync
 * ran after the day ended. Read only: no Google call, no message, and it returns no name, phone number or record id.
 * The rules for "became a customer" and "first sale" live here; the LSA simulation (gone in February) uses the same ones.
 */
const db = require('../../models/db');
const { etDateString, addETDays } = require('../../utils/datetime-et');
const { NOT_A_ROUTE_STOP_STATUSES } = require('../stops-ahead');
const { classifyServiceCategory } = require('../auto-dispatch/service-category');
const { ownsCampaign } = require('./google-lsa');

const et = (col) => `(${col} at time zone 'America/New_York')`;

// SQL about the lead `ld` of a call. A lead became a customer when it is won and a visit is still on the calendar or an
// invoice is paid: a won lead that cancelled every visit and paid nothing is not a customer. The first sale is the first
// visit with a price (a free check does not count), else the first paid invoice.
const NO_STOP = NOT_A_ROUTE_STOP_STATUSES.map((status) => `'${status}'`).join(', ');
const visits = (day) => `from scheduled_services s where s.customer_id = ld.customer_id and s.status not in (${NO_STOP}) and (s.track_state is null or s.track_state <> 'cancelled') and s.scheduled_date >= ${day}`;
const paid = (since) => `from invoices i where i.customer_id = ld.customer_id and i.status = 'paid' and i.created_at >= ${since} - interval '1 day'`;
const customerSql = (day, since) => `coalesce(ld.status = 'won' and (exists (select 1 ${visits(day)}) or exists (select 1 ${paid(since)})), false)`;
const firstSaleSql = (day, since) => `coalesce(
      (select sum(s.estimated_price) ${visits(day)} and s.estimated_price > 0 group by s.scheduled_date order by s.scheduled_date limit 1),
      (select i.total ${paid(since)} order by i.created_at limit 1), 0)`;

/** The kind of work a service name or a Google service id means: the lines that route the work. */
const lineOf = (name) => {
  const line = classifyServiceCategory(String(name || '').replace(/_/g, ' '));
  return line === 'exclusion' ? 'rodent' : line;
};

// `at` = the call itself, else the lead. The booking is the first visit put on the calendar after it that still stands.
const LEADS_SQL = `
  with paid_leads as (
    select x.id, x.lead_type, x.service_id, x.lead_created_at, ${et('x.lead_created_at')} as at_et, x.lead_id, cl.id as call_id, cl.answered_by, coalesce(cl.created_at, x.lead_created_at) as at
    from lsa_leads x left join call_log cl on cl.id = x.call_log_id
    where x.account_id = :account and x.charged is true and coalesce(x.credit_state, '') <> 'CREDITED' and ${et('x.lead_created_at')}::date between :since::date and :until::date
  )
  select to_char(p.at_et, 'YYYY-MM-DD') as date, to_char(p.at_et, 'HH24:MI') as time, p.lead_type as type,
    case when p.lead_type <> 'calls' or p.call_id is null then null else p.answered_by = 'human' end as answered,
    ${customerSql('p.at_et::date', 'p.lead_created_at')} as won, ${firstSaleSql('p.at_et::date', 'p.lead_created_at')} as first_sale,
    coalesce(cu.created_at < p.at - interval '5 minutes', false) as was_customer, ld.customer_id,
    coalesce(v.service_type, ld.service_interest, p.service_id) as service, v.is_recurring,
    round(greatest(0, extract(epoch from v.created_at - p.at)) / 3600.0, 1) as hours_to_book, v.scheduled_date - p.at_et::date as days_to_visit, z.zip, z.area
  from paid_leads p
  left join leads ld on ld.id = p.lead_id and ld.deleted_at is null
  left join customers cu on cu.id = ld.customer_id
  left join lateral (select s.service_type, s.is_recurring, s.created_at, s.scheduled_date, s.service_address_zip ${visits('p.at_et::date')}
    and s.created_at >= p.at - interval '5 minutes' order by s.created_at, s.scheduled_date limit 1) v on true
  left join territory_zips z on z.zip = left(trim(coalesce(v.service_address_zip, cu.zip, ld.zip)), 5)
  order by p.lead_created_at`;

/** Two paid calls of one new customer are two costs but one customer: only the first call gets the customer and the sale. */
function oneCustomerOnce(rows) {
  const seen = new Set();
  return rows.map((row) => {
    if (!row.won) return row;
    if (seen.has(row.customer_id)) return { ...row, won: false };
    seen.add(row.customer_id);
    return row;
  });
}

const numberOrNull = (n) => (n == null ? null : Number(n));
const cents = (n) => Math.round(n * 100) / 100;

/** The rows as the page and the agent use them. `costOn(date)` = that day's cost, or null while Google's cost is not in. Pure. */
function shapeLeads(rows, costOn) {
  const perDay = {};
  for (const row of rows) perDay[row.date] = (perDay[row.date] || 0) + 1;
  return oneCustomerOnce(rows.map((row) => ({ ...row, won: row.won && !row.was_customer }))).map((row) => {
    const cost = costOn(row.date);
    return {
      date: row.date, time: row.time, type: row.type, answered: row.answered, won: row.won, cost: cost == null ? null : cents(cost / perDay[row.date]),
      line: row.service ? lineOf(row.service) : null, zip: row.zip || null, area: row.area || null,
      firstSale: row.won ? cents(Number(row.first_sale)) : 0, recurring: row.won && row.is_recurring === true,
      hoursToBook: row.won ? numberOrNull(row.hours_to_book) : null, daysToVisit: row.won ? numberOrNull(row.days_to_visit) : null,
    };
  });
}

const middle = (list) => { const s = [...list].sort((a, b) => a - b); return s.length ? s[Math.floor((s.length - 1) / 2)] : null; };

/** One line of results over some leads. The cost counts only leads whose cost is in (`costed`). Pure. */
function resultsOf(leads) {
  const won = leads.filter((l) => l.won);
  const costed = leads.filter((l) => l.cost != null);
  return {
    leads: leads.length, calls: leads.filter((l) => l.type === 'calls').length, missed: leads.filter((l) => l.answered === false).length,
    costed: costed.length, spend: cents(costed.reduce((sum, l) => sum + l.cost, 0)),
    customers: won.length, recurring: won.filter((l) => l.recurring).length, firstSales: cents(won.reduce((sum, l) => sum + l.firstSale, 0)),
    hoursToBook: middle(won.map((l) => l.hoursToBook).filter((h) => h != null)),
  };
}

/** Results by area or by line, the most leads first; `null` is the group where it is not known. Pure. */
function resultsBy(leads, key) {
  const groups = new Map();
  for (const lead of leads) groups.set(lead[key], [...(groups.get(lead[key]) || []), lead]);
  return [...groups].map(([name, list]) => ({ [key]: name, ...resultsOf(list) })).sort((a, b) => b.leads - a.leads);
}

/** The paid leads of the synced account from `days` days ago through yesterday, or null when the sync has no Local Services row. */
async function loadPaidLeads({ conn = db, now = new Date(), days = 90 } = {}) {
  const [campaigns, job] = await Promise.all([
    conn('ad_campaigns').where({ platform: 'google_lsa' }).orderBy('created_at').select('id', 'platform', 'daily_budget_current', 'metadata'),
    conn('job_health').where({ job_name: 'google-lsa-sync' }).first('last_success_at'),
  ]);
  const campaign = campaigns.find(ownsCampaign);
  if (!campaign) return null;
  const meta = typeof campaign.metadata === 'string' ? JSON.parse(campaign.metadata) : campaign.metadata;
  const range = { since: etDateString(addETDays(now, -days)), until: etDateString(addETDays(now, -1)) };
  const [{ rows }, costs] = await Promise.all([
    conn.raw(LEADS_SQL, { account: String(meta.lsa_customer_id), ...range }),
    conn('ad_performance_daily').where({ campaign_id: campaign.id }).whereBetween('date', [range.since, range.until]).select(conn.raw("to_char(date, 'YYYY-MM-DD') as date"), 'cost'),
  ]);
  const cost = new Map(costs.map((c) => [c.date, Number(c.cost)]));
  const syncedOn = job?.last_success_at ? etDateString(new Date(job.last_success_at)) : null;
  const leads = shapeLeads(rows, (date) => (syncedOn && date < syncedOn && cost.has(date) ? cost.get(date) : null));
  const weekBudget = campaign.daily_budget_current == null ? null : cents(Number(campaign.daily_budget_current) * 7);
  return { ...range, weekBudget, leads, total: resultsOf(leads), byArea: resultsBy(leads, 'area'), byLine: resultsBy(leads, 'line') };
}

module.exports = { et, NO_STOP, customerSql, firstSaleSql, oneCustomerOnce, lineOf, shapeLeads, resultsOf, resultsBy, loadPaidLeads };
