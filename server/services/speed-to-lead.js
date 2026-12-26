/**
 * Speed to lead (owner 2026-12-26): how soon each person who asked heard back from one of us. The one figure the Quotes
 * dashboard, the lead reports and the Intelligence Bar show. An answer is what lead-reach-stats.js finds in the call, text,
 * email and estimate records, never leads.response_time_minutes, which a status change or an automatic text also stamps.
 *
 * One person counts once in a period, from their first request in it, and everyone counts: a share is of all the people.
 * People who asked before SPEED_TO_LEAD_FRESH_START are left out. A call from a personal phone is in no record.
 * Two clocks: real time, and time the office is open (the calendar the new-lead alarm keeps, lead-quote-sla-alarms.js).
 * Read-only.
 */
const db = require('../models/db');
const { addETDays, etDateString, parseETDateTime } = require('../utils/datetime-et');
const { CARRY_DAYS, SPEED_TO_LEAD_FRESH_START } = require('../utils/speed-to-lead-fresh-start');
const { groupByPerson } = require('./lead-quote-paths');
const { loadPersonAnswers, reachCohort } = require('./lead-reach-stats');
const { excludeInternalTestLeads } = require('./lead-waiting-queue');
const { OPEN_LEAD_STATUSES, scopeToProspects } = require('./lead-statuses');

const MINUTE_MS = 60 * 1000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const COLUMNS = ['id', 'first_name', 'last_name', 'status', 'phone', 'email', 'customer_id', 'estimate_id', 'first_contact_at', 'twilio_call_sid', 'converted_at'];
// In the order shown; each person is in exactly one.
const BUCKETS = ['live', 'five', 'hour', 'day', 'later', 'booked', 'none', 'unclear'];

const openAt = (date, time) => parseETDateTime(`${date}T${time}`).getTime();

// Each open day from the one `from` is in: { date, opens, closes }, up to `until`.
function openDays(from, until, calendar) {
  const days = [];
  for (let at = new Date(from); etDateString(at) <= etDateString(new Date(until)); at = addETDays(at, 1)) {
    const date = etDateString(at);
    if (!calendar.closed.has(date)) days.push({ date, opens: openAt(date, calendar.start), closes: openAt(date, calendar.end) });
  }
  return days;
}

/** Minutes the office was open between two instants, and whether the answer came by the close of the first open day. */
function officeWait(askedAt, answeredAt, calendar) {
  const days = openDays(askedAt, answeredAt, calendar).filter(({ closes }) => closes > askedAt);
  const minutes = days.reduce((sum, { opens, closes }) => sum + Math.max(0, Math.min(closes, answeredAt) - Math.max(opens, askedAt)), 0) / MINUTE_MS;
  return { minutes, sameDay: !days.length || answeredAt <= days[0].closes };
}

function bucketOf(answer, { minutes, sameDay } = realWait(answer)) {
  if (answer.live) return 'live';
  if (answer.booked) return 'booked';
  if (answer.unclear) return 'unclear';
  if (answer.at == null) return 'none';
  if (minutes <= 5) return 'five';
  if (minutes <= 60) return 'hour';
  return sameDay ? 'day' : 'later';
}

const realWait = ({ askedAt, minutes, at }) => ({ minutes, sameDay: etDateString(new Date(askedAt)) === etDateString(new Date(at)) });
const tally = (keys) => Object.fromEntries(BUCKETS.map((bucket) => [bucket, keys.filter((key) => key === bucket).length]));

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return Math.round(sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2);
}
/** The usual wait of the people who were answered and did not get us on the line as they called. */
const usualWait = (answers) => median(answers.filter((a) => a.at != null && !a.live).map((a) => a.minutes));

/** The leads the count starts with: asked on or after the start date. */
const sinceStart = (leads) => leads.filter((lead) => !SPEED_TO_LEAD_FRESH_START || new Date(lead.first_contact_at) >= SPEED_TO_LEAD_FRESH_START);

const peopleOf = (leads) => groupByPerson(reachCohort(leads)).map((person) => person.leads.sort((a, b) => new Date(a.first_contact_at) - new Date(b.first_contact_at)));

/** Each person's first answer, for leads already read (scopeToProspects, no test records; COLUMNS): lead-reach-stats.js
 * answerOf, with `leads`, their requests oldest first, and `booked`: no answer on record, yet they became a customer. */
async function judge(leads, { conn = db } = {}) {
  const people = peopleOf(leads);
  const answers = (await loadPersonAnswers(people, { conn })).map((answer, i) => ({ ...answer, leads: people[i] }));
  const bookedAt = await lastBooking(conn, answers.filter((a) => a.at == null));
  return answers.map((a) => ({
    ...a, booked: a.at == null && a.leads.some((lead) => lead.status === 'won' || bookedAt.get(String(lead.customer_id)) >= a.askedAt),
  }));
}

/** { since, people, real, office, usualMinutes }: how many of `answers` fall in each bucket on each clock. */
async function speedSummary(answers, { conn = db, now = new Date() } = {}) {
  const from = answers.length ? new Date(Math.min(...answers.map((a) => a.askedAt))) : now;
  const calendar = await require('./lead-quote-sla-alarms').loadOfficeCalendar(conn, from, now);
  return {
    since: SPEED_TO_LEAD_FRESH_START ? etDateString(SPEED_TO_LEAD_FRESH_START) : null,
    people: answers.length,
    real: tally(answers.map((a) => bucketOf(a, realWait(a)))),
    office: tally(answers.map((a) => bucketOf(a, officeWait(a.askedAt, a.at, calendar)))),
    usualMinutes: usualWait(answers),
  };
}

const leadsQuery = (conn) => excludeInternalTestLeads(conn('leads').whereNull('deleted_at').modify(scopeToProspects), conn).select(COLUMNS);

/** The answers of everyone who asked between two instants (or since the start). */
async function answersBetween(from, before = new Date(), { conn = db } = {}) {
  const leads = await leadsQuery(conn).where('first_contact_at', '>=', from).where('first_contact_at', '<=', before);
  return judge(sinceStart(leads), { conn });
}

const isOpen = (lead) => OPEN_LEAD_STATUSES.includes(lead.status) && !lead.converted_at;

/** Who still waits, longest first, with the requests that wait: asked since the start or in the week before it. Someone we
 * answered or closed before who asks again waits from the new request. */
async function unansweredPeople({ conn = db, now = new Date() } = {}) {
  const start = SPEED_TO_LEAD_FRESH_START ? SPEED_TO_LEAD_FRESH_START.getTime() : now.getTime() - 30 * DAY_MS;
  const people = peopleOf(await leadsQuery(conn).where('first_contact_at', '>=', new Date(start - CARRY_DAYS * DAY_MS)));
  const answers = await loadPersonAnswers(people, { conn, each: true });
  const waiting = people.map((leads, i) => {
    const sinceClosed = leads.findLastIndex((lead) => !isOpen(lead)) + 1;
    const from = answers[i].findIndex((answer, k) => k >= sinceClosed && answer.at == null);
    return from >= 0 && { ...answers[i][from], leads: leads.slice(from), name: leads.map((lead) => [lead.first_name, lead.last_name].filter(Boolean).join(' ')).find(Boolean) || 'No name given' };
  }).filter(Boolean);
  const bookedAt = await lastBooking(conn, waiting);
  return waiting.filter((a) => !a.leads.some((lead) => bookedAt.get(String(lead.customer_id)) >= a.askedAt)).sort((a, b) => a.askedAt - b.askedAt);
}

/** The same people for the Quotes dashboard: { leadId, askedAt, name }. */
async function stillWaiting(options) {
  return (await unansweredPeople(options)).map(({ name, askedAt, leads }) => ({ leadId: leads.at(-1).id, askedAt: new Date(askedAt).toISOString(), name }));
}

// When each customer last booked. A visit of a series is dated by when the series was booked, and a follow-up of another
// visit is no booking of its own, as in lead-booked-close.js: a plan adding its next visit hides nobody.
async function lastBooking(conn, unanswered) {
  const ids = [...new Set(unanswered.flatMap((a) => a.leads.map((lead) => lead.customer_id)).filter(Boolean))];
  if (!ids.length) return new Map();
  const { VISIT_NEVER_RAN_STATUSES } = require('./invoice-helpers');
  const rows = await conn('scheduled_services as ss').leftJoin('scheduled_services as origin', 'origin.id', 'ss.recurring_parent_id')
    .whereIn('ss.customer_id', ids).whereNotIn('ss.status', VISIT_NEVER_RAN_STATUSES)
    .whereNull('ss.parent_service_id').whereNull('ss.followup_source_service_id')
    .groupBy('ss.customer_id').select('ss.customer_id', conn.raw('MAX(COALESCE(origin.created_at, ss.created_at)) as at'));
  return new Map(rows.map((row) => [String(row.customer_id), new Date(row.at).getTime()]));
}

module.exports = { BUCKETS, answersBetween, bucketOf, judge, officeWait, sinceStart, speedSummary, stillWaiting, unansweredPeople, usualWait };
