/**
 * The charts on each campaign of the PPC Dashboard tab, by campaign id, for the period of the cards above them. Read-only.
 * Leads, customers and money are the ad results' own (ad-results.js). `collected` is what customers paid in the 90 days
 * after their first ad lead, never Google's conversion value.
 */
const db = require('../../models/db');
const { parseETDateTime } = require('../../utils/datetime-et');
const { addStaffWorkDays } = require('../../utils/staff-time-work-date');
const { inferServiceLine } = require('../../utils/service-line-infer');

// As in budget-manager.js: only a Search campaign has searches, and showings it missed.
const SEARCH_TYPES = new Set(['2', 'SEARCH', 'google_search']);
const FRESH_MS = 48 * 60 * 60 * 1000; // as in campaign-advisor.js
const SEARCHES = 4; // searches named one by one; the rest are one row
const OWN_NAME = /\bwaves\b/i;
const add = (rows, of) => rows.reduce((all, row) => all + (Number(row[of]) || 0), 0);
const cents = (n) => Math.round(n * 100) / 100;
const share = (n) => Math.round(n * 1000) / 1000;

// Google gives each day's shares. How often the ad could have shown is what it showed divided by that day's share, so the
// days add up to one answer. null when no day has a share.
function missed(days) {
  const known = days.filter((d) => Number(d.impression_share) > 0 && Number(d.impressions) > 0)
    .map((d) => ({ could: d.impressions / d.impression_share, budget: Number(d.lost_is_budget) || 0, rank: Number(d.lost_is_rank) || 0 }));
  const could = add(known, 'could');
  if (!could) return null;
  const lost = (why) => share(known.reduce((all, d) => all + d.could * d[why], 0) / could);
  const [budget, rank] = [lost('budget'), lost('rank')];
  return { shown: share(Math.max(0, 1 - budget - rank)), budget, rank };
}

// The nightly sync keeps one total for each search, over its last 30 days. Every search with the company's name is one row.
function searches(terms) {
  if (!terms.length) return [];
  const row = (term, list) => ({ term, spend: cents(add(list, 'cost')), clicks: add(list, 'clicks') });
  const own = terms.filter((t) => OWN_NAME.test(t.search_term));
  const others = terms.filter((t) => !OWN_NAME.test(t.search_term)).sort((a, b) => b.cost - a.cost);
  const [named, rest] = [others.slice(0, SEARCHES), others.slice(SEARCHES)];
  return [
    ...(own.length ? [{ ...row('Your own name', own), own: true }] : []),
    ...named.map((t) => row(t.search_term, [t])),
    ...(rest.length ? [{ ...row('All other searches', rest), rest: true }] : []),
  ];
}

const LINE_NAMES = { lawn: 'Lawn', mosquito: 'Mosquito', termite: 'Termite', rodent: 'Rodent', tree_shrub: 'Tree & shrub' };
const PEST = /pest|roach|\bants?\b|flea|tick|wasp|\bbees?\b|spider|bed bug/i;
// What a customer bought, by their first paid invoice after the lead. A bond is recurring work, with or without a plan.
function bought({ service, plan }) {
  const words = service || '';
  if (/\bbond\b/i.test(words)) return { name: 'Termite bond', recurring: true };
  const line = LINE_NAMES[inferServiceLine(words)] || (PEST.test(words) ? 'Pest' : 'Other');
  return { name: `${line} ${plan ? 'plan' : 'one-time'}`, recurring: plan };
}
function sold(customers) {
  const kinds = new Map();
  for (const { name, recurring } of customers.map(bought)) {
    kinds.set(name, { name, recurring, customers: (kinds.get(name)?.customers || 0) + 1 });
  }
  return [...kinds.values()].sort((a, b) => b.customers - a.customers);
}

// null when no complete sync ran in the last two days: old searches are not the last 30 days.
async function loadTerms(now) {
  const mark = await db('system_settings').where({ key: 'ads.search_terms.last_synced_at' }).first();
  if (!mark?.value || new Date(mark.value) < new Date(now - FRESH_MS)) return null;
  return db('ad_search_terms').where('updated_at', '>=', new Date(mark.value)).where('cost', '>', 0).select('campaign_id', 'search_term', 'cost', 'clicks');
}

const lsaLeads = (since, until) => db('lsa_leads')
  .where('lead_created_at', '>=', parseETDateTime(`${since}T00:00`)).where('lead_created_at', '<', parseETDateTime(`${addStaffWorkDays(until, 1)}T00:00`))
  .select(
    db.raw('COUNT(*)::int AS total'), db.raw("COUNT(*) FILTER (WHERE charged IS TRUE AND COALESCE(credit_state, '') <> 'CREDITED')::int AS charged"),
    ...['calls', 'messages', 'bookings'].map((type) => db.raw(`COUNT(*) FILTER (WHERE lead_type = '${type}')::int AS ${type}`)),
  ).first();

/** `rowsOf(id)` is a campaign's ad results, `bucketsOf(id)` its spend and budget over time, `knownFor(campaign)` whether its spend and leads are for the same ads. */
async function campaignCharts({ campaigns, since, until, now, rowsOf, bucketsOf, knownFor }) {
  const local = campaigns.filter((c) => c.platform === 'google_lsa');
  const [days, terms, google] = await Promise.all([
    db('ad_performance_daily').whereBetween('date', [since, until]).select('campaign_id', 'impressions', 'impression_share', 'lost_is_budget', 'lost_is_rank'),
    loadTerms(now),
    local.length === 1 ? lsaLeads(since, until) : null,
  ]);
  const own = (list, id) => list.filter((row) => row.campaign_id === id);
  return Object.fromEntries(campaigns.map((campaign) => {
    const { id, platform } = campaign;
    const isSearch = platform === 'google_ads' && SEARCH_TYPES.has(String(campaign.campaign_type ?? ''));
    const rows = rowsOf(id);
    return [id, {
      buckets: bucketsOf(id), known: knownFor(campaign), spend: cents(add(rows, 'spend')), collected: cents(add(rows, 'paid90')),
      shown: add(own(days, id), 'impressions'), clicks: add(rows, 'clicks'), leads: add(rows, 'leads'), booked: add(rows, 'booked'),
      sold: sold(rows.flatMap((row) => row.customers)),
      ...(isSearch && { missed: missed(own(days, id)), searches: terms && searches(own(terms, id)) }),
      ...(platform === 'google_lsa' && { google }),
    }];
  }));
}

module.exports = { campaignCharts, missed, searches, sold };
