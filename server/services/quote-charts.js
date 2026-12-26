/**
 * The charts of the Dashboard tab in Quotes (owner 2026-12-25), all for one period of Eastern days. Read-only.
 * The date each one goes by:
 *   won and lost: the day the estimate was accepted, was declined or ran out;
 *   speed: the day each person first asked, counting from the day the count started (speed-to-lead.js);
 *   the steps: the day the person first asked, however many times they ask;
 *   lost reasons: for an estimate the day it was lost, for a person who never had one the day they first asked
 *     (a lead does not keep the day it was lost);
 *   services: the day the estimate was decided.
 */
const db = require('../models/db');
const { etDateString, etMonthEnd, etMonthStart, parseETDateTime } = require('../utils/datetime-et');
const { addStaffWorkDays } = require('../utils/staff-time-work-date');
const { INTERNAL_TEST_CUSTOMERS, whereNotInternalTestCustomer } = require('./internal-test-customers');
const { groupByPerson } = require('./lead-quote-paths');
const { scopeToProspects } = require('./lead-statuses');
const { bookedWinSql, dispositionFromDeclineReason } = require('./estimate-disposition');
const { lossesAndServiceWins } = require('./estimate-winloss');
const { countableViewAtSql, sentAtSql } = require('./self-serve-estimates');
const { judge, sinceStart, speedSummary, stillWaiting, usualWait } = require('./speed-to-lead');

const PERIODS = ['month', '30d', '90d', '6m', 'year', 'last_year'];

// Seven days each. A period of 30 or 90 days ends on a full week, so the odd days fall at its start: a few days there
// join the first full week, because on their own they would read as a slow one.
function weeklyBuckets(period, today) {
  const days = { '30d': 30, '90d': 90 }[period];
  const from = days ? addStaffWorkDays(today, 1 - days) : etMonthStart(parseETDateTime(`${today}T12:00`));
  const starts = [from];
  let next = days && days % 7 >= 4 ? days % 7 : 7 + ((days || 0) % 7);
  for (; addStaffWorkDays(from, next) <= today; next += 7) starts.push(addStaffWorkDays(from, next));
  return starts.map((start, i) => ({ start, end: starts[i + 1] ? addStaffWorkDays(starts[i + 1], -1) : today }));
}

function monthlyBuckets(period, now) {
  const month = Number(etDateString(now).slice(5, 7));
  const [first, last] = { '6m': [-5, 0], year: [1 - month, 0], last_year: [-11 - month, -month] }[period];
  return Array.from({ length: last - first + 1 }, (_, i) => ({
    start: etMonthStart(now, first + i), end: first + i === 0 ? etDateString(now) : etMonthEnd(now, first + i),
  }));
}

/** The period as `buckets` of ET days, weeks up to 90 days and calendar months past that, and its first and last instants. */
function chartWindow(period, now = new Date()) {
  const weekly = ['month', '30d', '90d'].includes(period);
  const buckets = weekly ? weeklyBuckets(period, etDateString(now)) : monthlyBuckets(period, now);
  return {
    unit: weekly ? 'week' : 'month', buckets, unfinished: ['month', '6m', 'year'].includes(period),
    from: parseETDateTime(`${buckets[0].start}T00:00`), before: parseETDateTime(`${addStaffWorkDays(buckets.at(-1).end, 1)}T00:00`),
  };
}

// Every request up to the end of the window, each with how far its estimate got. The earlier ones tell who asked before.
function requests({ before }) {
  return db('leads').leftJoin('estimates as e', 'leads.estimate_id', 'e.id')
    .whereNull('leads.deleted_at').modify(scopeToProspects)
    .where('leads.first_contact_at', '<', before)
    .whereNotIn(db.raw("LOWER(COALESCE(leads.first_name, '') || ' ' || COALESCE(leads.last_name, ''))"), INTERNAL_TEST_CUSTOMERS)
    .orderBy('leads.first_contact_at')
    .select(
      'leads.id', 'leads.phone', 'leads.email', 'leads.customer_id', 'leads.twilio_call_sid',
      'leads.first_contact_at', 'leads.status', 'leads.lost_reason', 'leads.estimate_id',
      db.raw(`${sentAtSql('e')} IS NOT NULL as was_sent`), db.raw(`${countableViewAtSql('e')} IS NOT NULL as was_opened`),
      db.raw(`(e.status = 'accepted' OR ${bookedWinSql('e')}) as estimate_won`),
    );
}

const since = (from) => (lead) => new Date(lead.first_contact_at) >= from;

// The requests of each person who first asked in the window, oldest first.
function peopleWhoAsked(leads, { from }) {
  return groupByPerson(leads)
    .map((person) => person.leads.sort((a, b) => new Date(a.first_contact_at) - new Date(b.first_contact_at)))
    .filter(([first]) => since(from)(first));
}

// The usual wait of the people who first asked in each bucket.
function waitByBucket(answers, { buckets }) {
  const inBucket = buckets.map(() => []);
  for (const answer of answers) {
    const day = etDateString(new Date(answer.askedAt));
    inBucket[buckets.findIndex(({ end }) => day <= end)].push(answer);
  }
  return inBucket.map((list) => ({ minutes: usualWait(list), people: list.length }));
}

// How far each person got, by whichever of their requests got furthest. Someone further along has passed every step before, so a step never holds more people than
// the one above it: a person who booked by phone counts at every step.
const STEPS = [
  ['won', (lead) => lead.status === 'won' || lead.estimate_won],
  ['opened', (lead) => lead.was_opened || lead.status === 'estimate_viewed'],
  ['sent', (lead) => lead.was_sent || lead.status === 'estimate_sent'],
  ['contacted', (lead) => lead.answered],
  ['asked', () => true],
];
function peopleSteps(people) {
  const reached = people.map((leads) => STEPS.findIndex(([, got]) => leads.some(got)));
  return Object.fromEntries(STEPS.map(([step], i) => [step, reached.filter((at) => at <= i).length]).reverse());
}

// Each decided estimate once, on the day it was decided: the same outcomes, dates and value as /dashboard/sales-capture.
// An expired offer whose customer booked another way is a win, without dollars: they may not have paid this price.
async function decidedByBucket({ buckets }) {
  const expired = 'COALESCE(e.expires_at, e.updated_at, e.created_at)';
  const decidedAt = `(CASE e.status WHEN 'accepted' THEN COALESCE(e.accepted_at, e.created_at) WHEN 'declined' THEN COALESCE(e.declined_at, e.updated_at, e.created_at) ELSE ${expired} END)`;
  const day = `(${decidedAt} AT TIME ZONE 'America/New_York')::date`;
  const outcome = `(CASE WHEN e.status = 'accepted' OR ${bookedWinSql('e')} THEN 'won' ELSE 'lost' END)`;
  const rows = await db('estimates as e')
    .whereNull('e.archived_at').whereIn('e.status', ['accepted', 'declined', 'expired'])
    .modify(notInternalTest, 'e')
    .whereRaw(`${day} BETWEEN ?::date AND ?::date`, [buckets[0].start, buckets.at(-1).end])
    .select(
      db.raw(`to_char(${day}, 'YYYY-MM-DD') as day`), db.raw(`${outcome} as outcome`), db.raw('COUNT(*) as count'),
      db.raw(`COALESCE(SUM(COALESCE(e.monthly_total, 0) * 12 + COALESCE(e.onetime_total, 0)) FILTER (WHERE NOT ${bookedWinSql('e')}), 0) as value`),
    )
    .groupByRaw('1, 2');
  return buckets.map(({ start, end }) => {
    const of = (name) => rows.filter((r) => r.outcome === name && r.day >= start && r.day <= end)
      .reduce((all, r) => ({ count: all.count + Number(r.count), value: all.value + Number(r.value) }), { count: 0, value: 0 });
    return { won: of('won'), lost: of('lost') };
  });
}

function notInternalTest(query, table) {
  query.whereNotIn(db.raw(`LOWER(COALESCE(${table}.customer_name, ''))`), INTERNAL_TEST_CUSTOMERS);
  whereNotInternalTestCustomer(query, `${table}.customer_id`);
}

// An estimate and a lead name the same reason in different codes; the lead's is kept, so each reason is one row.
const LEAD_REASONS = {
  declined_price: 'price', declined_competitor: 'competitor', declined_timing: 'not_ready', not_needed: 'no_need', declined_other: 'other',
};
const LEAD_CODES = ['price', 'competitor', 'diy', 'not_ready', 'no_response', 'out_of_area', 'no_need', 'other'];
function leadReason(text) {
  if (!text) return 'none';
  if (LEAD_CODES.includes(text)) return text;
  const code = dispositionFromDeclineReason(text);
  return LEAD_REASONS[code] || code;
}

const isLost = (lead) => ['lost', 'unresponsive'].includes(lead.status);

// Someone who has an estimate is left to the estimate, and someone who asked twice is lost once, when no request of
// theirs is still going. The last reason given is theirs.
function lostReasons(losses, people) {
  const counts = new Map();
  const add = (reason, count) => counts.set(reason, (counts.get(reason) || 0) + count);
  losses.forEach(({ code, count }) => add(LEAD_REASONS[code] || code, count));
  people.filter((leads) => leads.every((lead) => isLost(lead) && !lead.estimate_id))
    .forEach((leads) => add(leadReason(leads.findLast((lead) => lead.lost_reason)?.lost_reason), 1));
  return [...counts].map(([reason, count]) => ({ reason, count })).sort((a, b) => b.count - a.count);
}

async function quoteCharts(period, now = new Date()) {
  const window = chartWindow(period, now);
  const [leads, decided, { losses, byServiceLine }] = await Promise.all([
    requests(window), decidedByBucket(window),
    lossesAndServiceWins({ from: window.from, before: window.before, narrow: (query) => notInternalTest(query, 'estimates') }),
  ]);
  const asked = leads.filter(since(window.from));
  const [everyone, counted, waiting] = await Promise.all([judge(asked), judge(sinceStart(asked)), stillWaiting({ now })]);
  const speed = waitByBucket(counted, window);
  const answered = new Set(everyone.filter((a) => a.at != null).flatMap((a) => a.leads.map((lead) => lead.id)));
  const people = peopleWhoAsked(leads.map((lead) => ({ ...lead, answered: answered.has(lead.id) })), window);
  return {
    period, unit: window.unit, unfinished: window.unfinished,
    buckets: window.buckets.map((bucket, i) => ({ ...bucket, ...decided[i], speed: speed[i] })),
    speed: await speedSummary(counted, { now }),
    waiting,
    steps: peopleSteps(people),
    lostReasons: lostReasons(losses, people),
    services: byServiceLine.map(({ key, label, won, total, winRatePct }) => ({ key, label, won, total, winRatePct })),
  };
}

module.exports = { PERIODS, chartWindow, quoteCharts };
