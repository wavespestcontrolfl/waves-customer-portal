'use strict';

/**
 * LSA simulation for the Route Fill tab and the 5:30 AM Morning Ops email (owner 2026-12-21: "simulate lsa ... how it
 * would actually work in real time"). It reads the inputs, plays the model (lsa-practice.js) and shapes the result:
 *  - until Dec 27: the practice ad, day by day, on the newest real callers, at the approved $300 a week and without that
 *    limit (owner 2026-12-21: "we would not limit to 300 per week, if the gaps are there, for matt");
 *  - from Dec 28 to Jan 31: the real ad, next to what the simulation expected for the same number of days;
 *  - always: how many of Matt's places are booked in his next weeks, from the ride-along weeks on.
 * Read only: it writes nothing, calls no Google API, sends no message, and returns no name, phone number or record id.
 */
const db = require('../../models/db');
const logger = require('../logger');
const { etDateString } = require('../../utils/datetime-et');
const { NOT_A_ROUTE_STOP_STATUSES, placedOrLegacySql } = require('../stops-ahead');
const { heldSqlGuard } = require('../visit-hold');
const { VOICE_RELAY_SANDBOX_SOURCE, TECH_VOICE_SOURCE } = require('../voice-agent/relay-protocol');
const { ownsCampaign, _private: { customerId } } = require('./google-lsa');
const P = require('./lsa-practice');

// The approved LSA run (owner 2026-12-18). The simulation follows this fixed plan, never a live setting: a finished
// practice day must not change when someone edits the ad later. From Jan 18, when Matt starts (owner 2026-12-26), the limit may go up while he
// has open places (owner 2026-12-21: "we would raise lsa as needed to fill gaps ... begin on jan 4, or when matt starts").
// So from that day the simulation takes the limit that Google has now. (After a later raise, the days since Jan 18 count
// with the new limit too: nothing in the database keeps the limit of a past day.)
const PLAN = { start: '2026-12-28', days: 14, weekBudget: 300.02, followFrom: '2027-01-18', price: { pest: 60, lawn: 40 } };
const RUN_END = '2027-01-31'; // the last compared day: the end of the ride-along weeks, a test with real money
const OPEN_WEEK_BUDGET = 1000; // "no $300 limit": the most a week that stays inside the $4,500 a month for ads (owner 2026-11-29)
// Matt's days: Monday to Thursday, 12 stops a day less one place a day for call-backs (owner 2026-11-29). In the ride-along
// weeks he and Adam share one truck, so those weeks have the places of one truck too.
const MATT = { start: '2027-01-18', solo: '2027-02-01', places: 44, weeksShown: 5 };
const PRACTICE_START = '2026-12-07';
const EMAIL_LAST_DAY = '2027-02-01'; // the day after the run: the email shows the result once
const LAST_DAY = '2027-02-14'; // the panel is gone after this day
const PAST_DAYS = 91; // full past days the ranges are played over
const CALLS_A_DAY = { enough: 1, few: 0.1 }; // how many calls Google may send; nobody knows before the real ad runs
const ORDINARY_PICK = 18; // the pick of callers that stays closest to the middle result over all past two-week stretches

const last10 = (col) => `right(regexp_replace((${col})::text, '\\D', '', 'g'), 10)`;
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

/** New callers since `:since`, in time order: the first call ever of a number that was no customer yet. No LSA calls, and
 * no test calls to the voice assistant and no calls of our technicians to it (as whereNotSandboxCall). */
const CALLERS_SQL = `
  with fresh as (
    select cl.id, cl.from_phone, cl.created_at, cl.answered_by, cl.duration_seconds, ${et('cl.created_at')} as et
    from call_log cl
    where coalesce(cl.source, '') not in ('${VOICE_RELAY_SANDBOX_SOURCE}', '${TECH_VOICE_SOURCE}') and cl.direction = 'inbound' and cl.created_at >= :since and cl.from_phone is not null
      and cl.answered_by in ('human', 'voicemail', 'missed')
      and not exists (select 1 from call_log o where ${last10('o.from_phone')} = ${last10('cl.from_phone')} and o.direction = 'inbound' and o.created_at < cl.created_at
        and coalesce(o.source, '') not in ('${VOICE_RELAY_SANDBOX_SOURCE}', '${TECH_VOICE_SOURCE}'))
      and not exists (select 1 from customers cu where ${last10('cu.phone')} = ${last10('cl.from_phone')} and cu.created_at < cl.created_at - interval '5 minutes')
      and not exists (select 1 from lsa_leads x where x.call_log_id = cl.id)
  ), linked as (
    select f.*, (
      select l.id from leads l
      where ${last10('l.phone')} = ${last10('f.from_phone')} and l.deleted_at is null and l.status <> 'duplicate'
        and l.created_at between f.created_at - interval '1 day' and f.created_at + interval '14 days'
      order by (l.status = 'won') desc, l.created_at limit 1
    ) as lead_id
    from fresh f
  )
  select to_char(k.et, 'YYYY-MM-DD') as date, extract(hour from k.et)::int as hour, extract(minute from k.et)::int as minute,
    (k.answered_by = 'human') as answered, coalesce(k.duration_seconds, 0) as seconds, (k.lead_id is not null) as lead,
    ('x' || substr(md5(k.id::text), 1, 8))::bit(32)::bigint / 4294967296.0 as pick,
    ('x' || substr(md5(k.id::text), 9, 8))::bit(32)::bigint / 4294967296.0 as pick2,
    (coalesce(ld.service_interest, '') ~* 'lawn' and coalesce(ld.service_interest, '') !~* 'pest|roach|rodent|termite|bee|wasp|flea|ant|wdo|bug') as lawn,
    ${customerSql('k.et::date', 'k.created_at')} as won, ${firstSaleSql('k.et::date', 'k.created_at')} as first_sale
  from linked k left join leads ld on ld.id = k.lead_id order by k.created_at`;

/** The real ad during the run: every phone lead of the synced account that Google charged and did not credit back. `answered` null = no call matched
 * yet. A message or a booking is no call, so it is not in the comparison with a practice ad that only knows calls. Someone
 * who was a customer before the call is a paid call, but no new customer. */
const REAL_SQL = `
  select to_char(${et('x.lead_created_at')}, 'YYYY-MM-DD') as date, extract(hour from ${et('x.lead_created_at')})::int as hour,
    extract(minute from ${et('x.lead_created_at')})::int as minute, case when cl.id is null then null else cl.answered_by = 'human' end as answered,
    ${customerSql(`${et('x.lead_created_at')}::date`, 'x.lead_created_at')}
      and not exists (select 1 from customers cu where cu.id = ld.customer_id and cu.created_at < coalesce(cl.created_at, x.lead_created_at) - interval '5 minutes') as won, ${firstSaleSql(`${et('x.lead_created_at')}::date`, 'x.lead_created_at')} as first_sale, ld.customer_id
  from lsa_leads x left join call_log cl on cl.id = x.call_log_id left join leads ld on ld.id = x.lead_id
  where x.account_id = :account and x.lead_type = 'calls' and x.charged is true and coalesce(x.credit_state, '') <> 'CREDITED' and ${et('x.lead_created_at')}::date between :start::date and :end::date
  order by x.lead_created_at`;

/** Stops on Matt's days, Monday to Thursday, by week. Every stop counts: he is filled first, Adam takes the rest. A visit
 * that still waits for its place, or that is on hold or cancelled in the tracker, takes no place (as in stops-ahead.js).
 * A function, because the hold guard reads its gate at call time. */
const mattSql = () => `
  select to_char(date_trunc('week', s.scheduled_date), 'YYYY-MM-DD') as week,
    count(distinct (s.scheduled_date, coalesce(s.visit_id::text, s.customer_id::text || ' ' || coalesce(s.window_start::text, ''))))::int as booked
  from scheduled_services s
  where s.customer_id is not null and s.status not in (${NO_STOP}) and ${placedOrLegacySql('s')}
    and (s.track_state is null or s.track_state <> 'cancelled')${heldSqlGuard('s')}
    and s.scheduled_date between :from::date and :to::date and extract(isodow from s.scheduled_date) <= 4
  group by 1`;

const toCaller = (row) => ({
  ...row, seconds: Number(row.seconds), pick: Number(row.pick), pick2: Number(row.pick2), firstSale: row.won ? Number(row.first_sale) : 0,
});
const publicCall = ({ date, hour, minute, answered, won }) => ({ date, hour, minute, answered, won });
const daysBetween = (a, b) => Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 86400000);

async function loadCallers(conn, today) {
  const { rows } = await conn.raw(CALLERS_SQL, { since: `${P.addDays(today, -(PAST_DAYS + P.LEVEL_DAYS + 1))}T00:00:00Z` });
  return rows.map(toCaller);
}

const mondayOf = (ymd) => P.addDays(ymd, -((new Date(`${ymd}T12:00:00Z`).getUTCDay() + 6) % 7));

async function loadMattWeeks(conn, today) {
  const first = mondayOf(today) > MATT.start ? mondayOf(today) : MATT.start;
  const weeks = Array.from({ length: MATT.weeksShown }, (_, i) => P.addDays(first, 7 * i));
  const { rows } = await conn.raw(mattSql(), { from: first, to: P.addDays(weeks.at(-1), 6) });
  return weeks.map((week) => {
    const booked = rows.find((r) => r.week === week)?.booked || 0;
    return { week, booked, open: Math.max(0, MATT.places - booked), rideAlong: week < MATT.solo };
  });
}

async function loadCampaign(conn, today) {
  const [campaigns, jobs] = await Promise.all([
    conn('ad_campaigns').where({ platform: 'google_lsa' }).orderBy('created_at').select('id', 'platform', 'status', 'daily_budget_current', 'metadata'),
    // The last sync that worked. Not the campaign's updated_at: an edit on the Ads page moves that without any new cost.
    conn('job_health').whereIn('job_name', ['google-lsa-sync', 'google-lsa-leads']).select('job_name', 'last_success_at'),
  ]);
  // Not a row someone typed in, nor one of an earlier account: the sync keeps those, but brings them no new cost.
  const row = campaigns.find(ownsCampaign);
  if (!row) return null;
  // The day of a job's last good run. The calls come from their own hourly job, so yesterday's are in once that ran today.
  const ranOn = (name) => { const at = jobs.find((j) => j.job_name === name)?.last_success_at; return at ? etDateString(new Date(at)) : null; };
  const meta = typeof row.metadata === 'string' ? JSON.parse(row.metadata) : row.metadata || {};
  const weekBudget = row.daily_budget_current == null ? null : Number(row.daily_budget_current) * 7; // null = Google sent no budget: unknown, not $0
  return {
    id: row.id, account: String(meta.lsa_customer_id), status: row.status, performanceMax: meta.performance_max_present === true, syncedOn: ranOn('google-lsa-sync'), callsIn: ranOn('google-lsa-leads') === today, weekBudget,
    otherBudget: weekBudget != null && today < PLAN.followFrom && Math.round(weekBudget) !== Math.round(PLAN.weekBudget) ? Math.round(weekBudget) : null,
  };
}

// Today and the 14 finished days before it. As with the real ad, the totals stop at yesterday. `open` is the same ad with
// the same callers but without the $300 limit; its calls are only the ones the $300 ad was off for.
function practiceAd(pool, ad, today) {
  const play = (dayBudget) => P.playAd(pool, { ...ad, dayBudget, from: PRACTICE_START, to: today, perDay: CALLS_A_DAY.enough, luck: ORDINARY_PICK });
  const { days, calls } = play(ad.dayBudget);
  const shown = days.slice(-(PLAN.days + 1));
  const recent = (list) => list.filter((c) => c.date >= shown[0].date);
  const totals = (list) => P.totalsOf(recent(list).filter((c) => c.date < today));
  const bought = new Set(calls.map((c) => c.pick));
  const open = play(OPEN_WEEK_BUDGET / 7).calls;
  return {
    kind: 'practice', days: shown.map(({ date, darkAt, spend }) => ({ date, darkAt, spend })), calls: recent(calls).map(publicCall), totals: totals(calls),
    open: { calls: recent(open).filter((c) => !bought.has(c.pick)).map(publicCall), totals: totals(open) },
  };
}

// A new customer who called twice is two paid calls but one customer: only the first call gets the customer and the sale.
function oneCustomerOnce(rows) {
  const seen = new Set();
  return rows.map((row) => {
    if (!row.won) return row;
    if (seen.has(row.customer_id)) return { ...row, won: false };
    seen.add(row.customer_id);
    return row;
  });
}

// Leads are matched every hour, but Google's cost comes at 5:10 and 6:10 AM. So the totals stop at yesterday, and the
// cost of a day is null until a sync ran after that day ended (a failed 5:10 sync: the 5:30 AM email has no cost yet).
async function realAd(conn, campaign, today, end = RUN_END) {
  const [leads, costs] = await Promise.all([
    conn.raw(REAL_SQL, { account: campaign.account, start: PLAN.start, end }),
    conn('ad_performance_daily').where({ campaign_id: campaign.id }).whereBetween('date', [PLAN.start, end]).select(conn.raw("to_char(date, 'YYYY-MM-DD') as date"), 'cost'),
  ]);
  const rows = oneCustomerOnce(leads.rows);
  const cost = new Map(costs.map((c) => [c.date, Number(c.cost)]));
  const days = [];
  for (let date = PLAN.start; date <= today && date <= end; date = P.addDays(date, 1)) days.push({ date, spend: campaign.syncedOn && date < campaign.syncedOn ? cost.get(date) || 0 : null });
  const done = rows.filter((r) => r.date < today);
  return {
    kind: 'real', callsIn: campaign.callsIn, days, calls: rows.map(publicCall),
    costUntil: days.filter((d) => d.spend != null).at(-1)?.date || null,
    totals: {
      calls: done.length, spend: days.reduce((sum, d) => sum + (d.spend || 0), 0), missed: done.filter((r) => r.answered === false).length,
      customers: done.filter((r) => r.won).length, firstSales: done.reduce((sum, r) => sum + (r.won ? Number(r.first_sale) : 0), 0),
    },
  };
}

/** What the panel and the email show. null after LAST_DAY, or when the sync has no Local Services row. */
async function buildLsaSimulation({ now = new Date(), conn = db } = {}) {
  const today = etDateString(now);
  if (today > LAST_DAY) return null;
  const [callers, campaign, matt] = await Promise.all([loadCallers(conn, today), loadCampaign(conn, today), loadMattWeeks(conn, today)]);
  if (!campaign) return null;
  const pool = P.prepare(P.standIns(callers));
  const ad = { dayBudget: PLAN.weekBudget / 7, price: PLAN.price };
  const started = today >= PLAN.start;
  const doneDays = started ? Math.min(daysBetween(PLAN.start, RUN_END) + 1, daysBetween(PLAN.start, today)) : 0;
  const planDays = daysBetween(PLAN.start, PLAN.followFrom);
  const runMoney = (n) => (n < planDays ? PLAN.weekBudget : campaign.weekBudget) / 7;
  // Before the first finished real day: what two weeks may give. After that: what the same number of days may give.
  const range = (perDay, dayBudget = doneDays ? runMoney : ad.dayBudget) => P.pastRange(pool, { ...ad, dayBudget, perDay, from: P.addDays(today, -PAST_DAYS), to: P.addDays(today, -1), length: doneDays || PLAN.days });
  const data = {
    today, plan: { ...PLAN, end: RUN_END, openWeekBudget: OPEN_WEEK_BUDGET }, doneDays, rangeDays: doneDays || PLAN.days, weekBudget: campaign.weekBudget, matt: { places: MATT.places, weeks: matt },
    ad: started ? await realAd(conn, campaign, today) : practiceAd(pool, ad, today),
    // No comparison after the run: the limit may change again, and then it would no longer be the limit of those days. None
    // either while the limit that the days since Jan 18 need is unknown.
    expected: today > EMAIL_LAST_DAY || (doneDays > planDays && campaign.weekBudget == null) ? null : { enough: range(CALLS_A_DAY.enough), few: range(CALLS_A_DAY.few), ...(started ? {} : { open: range(CALLS_A_DAY.enough, OPEN_WEEK_BUDGET / 7) }) },
    performanceMax: campaign.performanceMax, otherBudget: campaign.otherBudget,
  };
  return { ...data, text: panelText(data) };
}

const usd = (n) => `$${Math.round(n).toLocaleString('en-US')}`;
const count = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const monthDay = (ymd) => `${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][Number(ymd.slice(5, 7)) - 1]} ${Number(ymd.slice(8))}`;
const weekday = (ymd) => ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][new Date(`${ymd}T12:00:00Z`).getUTCDay()];
const clock = ({ hour, minute }) => `${hour % 12 || 12}:${String(minute).padStart(2, '0')} ${hour < 12 ? 'AM' : 'PM'}`;
const span = (b) => (b.low === b.high ? String(b.low) : `${b.low} to ${b.high}`);
const ANSWER = { true: 'answered', false: 'missed', null: 'not matched yet' };
const callWords = (c) => `${clock(c)} ${ANSWER[c.answered]}${c.won ? ', became a customer' : ''}`;

// One day in words: its paid calls and when the ad went off.
function dayLine(data, date, name) {
  const day = data.ad.days.find((d) => d.date === date);
  if (!day) return null;
  const calls = data.ad.calls.filter((c) => c.date === date);
  const off = day.darkAt === 'all day' ? '; ad off all day, the money was used' : day.darkAt ? '; then the ad was off until morning' : '';
  const none = date === data.today ? 'no paid call yet' : 'no paid call';
  const lost = (data.ad.open?.calls || []).filter((c) => c.date === date);
  const more = lost.length ? `. Without the limit also ${lost.map(callWords).join('; ')}` : '';
  return `${name}: ${calls.length ? calls.map(callWords).join('; ') : none}${day.spend ? ` (${usd(day.spend)})` : ''}${off}${more}`;
}

const totalWords = (t) => `${count(t.calls, 'paid call')}, ${usd(t.spend)}, ${t.missed} missed, ${count(t.customers, 'new customer')}`;
// The practice ad again, without the $300 limit.
const openLine = ({ ad: { open }, plan }) => (open ? `Without the ${usd(plan.weekBudget)} limit, up to ${usd(plan.openWeekBudget)} a week: ${totalWords(open.totals)}` : null);
const mattLine = ({ places }, { week, booked, open, rideAlong }) => `Week of ${monthDay(week)}${rideAlong ? ' (ride-along)' : ''}: ${booked} of ${places} places booked, ${open} open`;
const limitLine = ({ today, weekBudget }) => (today >= PLAN.followFrom && weekBudget != null ? `The LSA limit is now ${usd(weekBudget)} a week` : null);

// The finished days in one sentence. Google's cost comes a day later than the calls, so the sentence says how far it goes.
function sumLine({ today, doneDays, ad: { kind, callsIn, days, totals, costUntil } }) {
  if (kind === 'real' && !doneDays) return 'The real ad starts today';
  const last = days.filter((d) => d.date < today).at(-1).date;
  const cost = kind === 'practice' || costUntil === last ? usd(totals.spend) : costUntil ? `${usd(totals.spend)} until ${monthDay(costUntil)}` : 'cost not in yet';
  const dates = days[0].date === last ? monthDay(last) : `${monthDay(days[0].date)} to ${monthDay(last)}`;
  const sales = totals.firstSales ? `, ${usd(totals.firstSales)} first-visit sales` : '';
  return `${kind === 'real' ? 'Real ad' : 'Practice'}, ${dates}: ${count(totals.calls, 'paid call')}, ${cost}, ${totals.missed} missed, ${count(totals.customers, 'new customer')}${sales}${kind === 'real' && !callsIn ? '. The newest calls are not in yet' : ''}`;
}

function warningLines({ otherBudget, performanceMax, plan }) {
  return [
    ...(otherBudget != null ? [`Google's budget is now $${otherBudget} a week. The simulation still follows $${Math.round(plan.weekBudget)}`] : []),
    ...(performanceMax ? ['There is a Performance Max campaign in the account. Its calls and cost may not be in these numbers'] : []),
  ];
}

/** The sentences of the panel. Pure. `days` holds one sentence for each day, for a tap and for a screen reader. */
function panelText(data) {
  const days = data.ad.days.map((d) => dayLine(data, d.date, `${weekday(d.date)} ${monthDay(d.date)}`));
  return {
    today: dayLine(data, data.today, `Today, ${monthDay(data.today)}`), days, sum: sumLine(data), open: openLine(data), limit: limitLine(data),
    matt: data.matt.weeks.map((w) => mattLine(data.matt, w)), warnings: warningLines(data),
  };
}

/** The heading of those lines in the email: from the first day of the real ad they are real numbers, not a simulation. */
const emailTitle = (now) => (etDateString(now) < PLAN.start ? 'LSA SIMULATION' : 'LOCAL SERVICES AD SO FAR (REAL)');

/** Yesterday's real ad in one line, for as long as the ad runs. Pure. Nothing when it is paused and yesterday was empty,
 * except in the weeks it should be running: then it says that no money was spent. */
function realAdLine({ status, ad, date }) {
  const { spend } = ad.days.find((d) => d.date === date);
  const calls = ad.calls.filter((c) => c.date === date);
  const name = `Local Services ad, ${weekday(date)} ${monthDay(date)}`;
  const cost = `${name}: ${spend == null ? 'cost not in from Google yet' : `${usd(spend)} spent`}`;
  if (!ad.callsIn) return `${cost}. Its calls are not all in from Google yet.`;
  if (status !== 'active' && !calls.length && spend === 0) return date <= RUN_END ? `${name}: the ad is paused at Google and spent nothing.` : null;
  const unmatched = calls.filter((c) => c.answered == null).length;
  return `${cost}, ${count(calls.length, 'paid call')}, ${calls.filter((c) => c.answered === false).length} missed`
    + `${unmatched ? ` (${unmatched} not matched to our phone log yet)` : ''}, ${count(calls.filter((c) => c.won).length, 'new customer')}.`;
}

/** That line for the Agents block, or none before the first real day ended and none when the account is turned off
 * (GOOGLE_LSA_CUSTOMER_ID=off). Throws on a failed read: never a false $0. */
async function loadRealAdYesterday({ conn = db, now = new Date() } = {}) {
  const today = etDateString(now);
  if (today <= PLAN.start || !customerId()) return [];
  const campaign = await loadCampaign(conn, today);
  if (!campaign) throw Object.assign(new Error('no synced Local Services campaign'), { code: 'no campaign' });
  const date = P.addDays(today, -1);
  const line = realAdLine({ status: campaign.status, date, ad: await realAd(conn, campaign, today, date) });
  return line ? [line] : [];
}

/** Plain lines for the Morning Ops email. Pure. Yesterday's real ad is in the Agents block (realAdLine). */
function formatLsaSimulationLines(data) {
  if (!data || data.today > EMAIL_LAST_DAY) return [];
  const { ad: { kind }, expected, plan, doneDays } = data;
  const yesterday = kind === 'practice' && dayLine(data, P.addDays(data.today, -1), 'Practice yesterday');
  return [
    ...(yesterday ? [yesterday] : []),
    `${sumLine(data)}${kind === 'practice' ? '. No money spent' : ''}`,
    ...(kind === 'practice' ? [openLine(data)] : []),
    ...(doneDays && expected ? [`The practice run expected by now: ${span(expected.enough.calls)} calls if $${plan.price.pest} is enough, ${span(expected.few.calls)} if it is too low`] : []),
    ...(limitLine(data) ? [limitLine(data)] : []),
    `Matt, ${mattLine(data.matt, data.matt.weeks[0]).replace('Week', 'week')}`,
    ...warningLines(data),
  ];
}

/** Fail-soft reader for the email: a problem here never blocks it, and nothing is read after the last day. */
async function loadLsaSimulationLines(conn, now = new Date()) {
  if (etDateString(now) > EMAIL_LAST_DAY) return [];
  try {
    return formatLsaSimulationLines(await buildLsaSimulation({ now, conn }));
  } catch (err) {
    logger.warn(`[lsa-simulation] email lines skipped (${err?.code || err?.name || 'error'})`);
    return [];
  }
}

module.exports = {
  PLAN, RUN_END, PRACTICE_START, EMAIL_LAST_DAY, LAST_DAY, PAST_DAYS, CALLS_A_DAY, ORDINARY_PICK, CALLERS_SQL, REAL_SQL, mattSql,
  toCaller, buildLsaSimulation, formatLsaSimulationLines, loadLsaSimulationLines, emailTitle, realAdLine, loadRealAdYesterday,
};
