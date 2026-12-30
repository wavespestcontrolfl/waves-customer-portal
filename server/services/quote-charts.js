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
const { etDateString } = require('../utils/datetime-et');
const { chartWindow, inBucket } = require('./chart-window');
const { INTERNAL_TEST_CUSTOMERS, whereNotInternalTestCustomer } = require('./internal-test-customers');
const { groupByPerson } = require('./lead-quote-paths');
const { scopeToProspects } = require('./lead-statuses');
const { bookedWinSql, dispositionFromDeclineReason } = require('./estimate-disposition');
const { lossesAndServiceWins, outcomeOf } = require('./estimate-winloss');
const { countableViewAtSql, sentAtSql } = require('./self-serve-estimates');
const { judge, sinceStart, speedSummary, stillWaiting, usualWait } = require('./speed-to-lead');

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

/**
 * Each estimate decided on the Eastern days from..to, once: { day, won, value }. A draft nobody sent and a request that was
 * no real one are neither won nor lost, as in the lost reasons and the services below. An expired offer whose customer
 * booked another way is a win, without dollars: they may not have paid this price.
 */
async function decidedEstimates(from, to) {
  const expired = 'COALESCE(e.expires_at, e.updated_at, e.created_at)';
  const decidedAt = `(CASE e.status WHEN 'accepted' THEN COALESCE(e.accepted_at, e.created_at) WHEN 'declined' THEN COALESCE(e.declined_at, e.updated_at, e.created_at) ELSE ${expired} END)`;
  const day = `(${decidedAt} AT TIME ZONE 'America/New_York')::date`;
  const rows = await db('estimates as e')
    .whereNull('e.archived_at').whereIn('e.status', ['accepted', 'declined', 'expired'])
    .modify(notInternalTest, 'e')
    .whereRaw(`${day} BETWEEN ?::date AND ?::date`, [from, to])
    .select(
      'e.status', 'e.disposition', 'e.decline_reason', 'e.view_count', 'e.last_viewed_at', 'e.viewed_at', 'e.sent_at',
      db.raw(`to_char(${day}, 'YYYY-MM-DD') as day`), db.raw('(COALESCE(e.monthly_total, 0) * 12 + COALESCE(e.onetime_total, 0))::float as value'),
    );
  return rows.map((row) => ({ row, outcome: outcomeOf(row) }))
    .filter(({ outcome }) => outcome.isWon || !outcome.leavesRates)
    .map(({ row, outcome }) => ({ day: row.day, won: outcome.isWon, value: outcome.bookedOtherWay ? 0 : row.value }));
}

/** How many of them were won and lost, and what they are worth a year. */
function wonAndLost(decided) {
  const of = (won) => decided.filter((row) => row.won === won)
    .reduce((all, row) => ({ count: all.count + 1, value: all.value + row.value }), { count: 0, value: 0 });
  return { won: of(true), lost: of(false) };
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

/** The lost reasons alone, for everything lost between two instants: the same people and codes as the chart. */
async function lostReasonsBetween({ from, before }) {
  const [leads, { losses }] = await Promise.all([
    requests({ before }),
    lossesAndServiceWins({ from, before, narrow: (query) => notInternalTest(query, 'estimates') }),
  ]);
  return lostReasons(losses, peopleWhoAsked(leads, { from }));
}

// The people who first asked in the window, each request with whether one of us answered it.
function peopleAnswered(leads, answers, window) {
  const answered = new Set(answers.filter((a) => a.at != null).flatMap((a) => a.leads.map((lead) => lead.id)));
  return peopleWhoAsked(leads.map((lead) => ({ ...lead, answered: answered.has(lead.id) })), window);
}

/** The steps alone: how many people who first asked between two instants got to each one. */
async function quoteSteps(window) {
  const leads = await requests(window);
  return peopleSteps(peopleAnswered(leads, await judge(leads.filter(since(window.from))), window));
}

async function quoteCharts(period, now = new Date()) {
  const window = chartWindow(period, now);
  const [leads, decided, { losses, byServiceLine }, waiting] = await Promise.all([
    requests(window), decidedEstimates(window.buckets[0].start, window.buckets.at(-1).end),
    lossesAndServiceWins({ from: window.from, before: window.before, narrow: (query) => notInternalTest(query, 'estimates') }),
    stillWaiting({ now }),
  ]);
  const asked = leads.filter(since(window.from));
  const [everyone, counted] = await Promise.all([judge(asked), judge(sinceStart(asked))]);
  const speed = waitByBucket(counted, window);
  const people = peopleAnswered(leads, everyone, window);
  return {
    period, unit: window.unit, unfinished: window.unfinished,
    buckets: window.buckets.map((bucket, i) => ({ ...bucket, ...wonAndLost(inBucket(decided, bucket)), speed: speed[i] })),
    speed: await speedSummary(counted, { now }),
    waiting,
    steps: peopleSteps(people),
    lostReasons: lostReasons(losses, people),
    services: byServiceLine.map(({ key, label, won, total, winRatePct }) => ({ key, label, won, total, winRatePct })),
  };
}

module.exports = { quoteCharts, quoteSteps, lostReasonsBetween, decidedEstimates, wonAndLost };
