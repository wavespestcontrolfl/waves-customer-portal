'use strict';

/**
 * "Alerts and replies" in the 5:30 AM Morning Ops email (owner 2026-12-24: an audit "like what we do for ad picker,
 * inventory, dispatch", with a morning briefing on performance). It covers yesterday, Eastern time, and shows every day:
 *   replies   who wrote or called, who got an answer from a person, and who still waits, by name;
 *   alerts    how many rang, how many came back after they were closed, how many aged out unread;
 *   agent     the daily alert agent (7:45 AM, office Mac), graded from what happened after, never from its own word;
 *   fix line  the one kind of alert that wasted the most attention in 7 days.
 * Read-only, $0, no new alert and no new email. Each part is its own check, so a failed one prints CHECK BROKE.
 */
const { etDateString, addETDays, parseETDateTime, formatETDayDate, formatETTime } = require('../utils/datetime-et');
const { loadReplies, scoreReplies, samePerson, contactsOf } = require('./morning-ops-reply-audit');
const { RERING } = require('./admin-alert-retention');
const { customersForAlerts } = require('./admin-alert-customer');
const { parseMeta } = require('./admin-alert-relevance');

const HOUR_MS = 3600 * 1000;
const BASELINE_DAYS = 7;
const COMEBACK_MS = 48 * HOUR_MS;
const MAX_NAMES = 5;
const MIN_WASTE = 3;
const QUIET_BY = 'quiet-72h';
const AGENT_JOB = 'alert-agent';
const AGENT_RESOLUTION = 'Alert agent:';
// The agent's first scheduled run. Before it, "did not run" would be a false failure.
const AGENT_FIRST_DAY = '2026-12-25';
const AGENT_GRADE_DAYS = 3;
const CHECK_KEYS = ['alert_agent_audit', 'reply_audit', 'alert_audit'];

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const time = (v) => (v ? new Date(v).getTime() : 0);
const listNames = (names, max = MAX_NAMES) => {
  const all = [...new Set(names.filter(Boolean))];
  return all.length > max ? `${all.slice(0, max).join(', ')} and ${all.length - max} more` : all.join(', ');
};
const startOfDay = (day) => parseETDateTime(`${day}T00:00`).getTime();

/** Yesterday, Eastern: { day, start, end } in ms, plus the start of the 7 days before it and the 7 days ending with it. */
function auditWindow(nowDate) {
  const dayBack = (n) => etDateString(addETDays(nowDate, -n));
  return {
    day: dayBack(1), start: startOfDay(dayBack(1)), end: startOfDay(dayBack(0)),
    weekStart: startOfDay(dayBack(BASELINE_DAYS)), baselineStart: startOfDay(dayBack(BASELINE_DAYS + 1)),
    gradeStart: startOfDay(dayBack(AGENT_GRADE_DAYS)),
  };
}

// ── Replies ──

const WAITING_WORDS = {
  text: ['texted', 'answer the text'], call: ['called', 'call back'], email: ['emailed', 'answer the email'],
  callback: ['was promised a call back', 'call back'], lead: ['asked for a quote', 'call or send the quote'], request: ['sent a request in the portal', 'answer the request'],
};

function formatWait(ms) {
  const minutes = Math.max(1, Math.round(ms / 60000));
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? plural(hours, 'hour') : plural(Math.round(hours / 24), 'day');
}

function replyLines({ asked, answered, settled, missed, typicalWait, waiting }) {
  const wait = typicalWait == null ? '' : ` (typical wait ${formatWait(typicalWait)})`;
  const parts = [`${answered} got one from a person${wait}`, settled ? `${settled} needed no reply in the end` : '', missed.length ? `${missed.length} did not (${listNames(missed, 3)})` : ''];
  const score = asked
    ? `Yesterday ${plural(asked, 'person', 'people')} wrote or called and needed an answer: ${parts.filter(Boolean).join(', ')}.`
    : 'Nobody who wrote or called yesterday needed an answer.';
  if (!waiting.length) return [`${score} Nobody is waiting from the last 7 days.`];
  const more = waiting.length > MAX_NAMES ? `, the ${MAX_NAMES} longest first` : '';
  return [
    `${score} Still waiting from the last 7 days: ${waiting.length}${more}.`,
    ...waiting.slice(0, MAX_NAMES).map((p) => {
      const [did, next] = WAITING_WORDS[p.kind];
      return `${p.name} ${did}, waiting since ${formatETDayDate(new Date(p.since))} ${formatETTime(new Date(p.since))}. Next: ${next}.`;
    }),
  ];
}

// ── Alerts ──

const URGENT_BELL_SQL = `(
  COALESCE(metadata->>'priority', '') = 'urgent'
  OR COALESCE(metadata->>'severity', metadata->'card'->>'severity', '') = 'broken'
  OR category IN ('review_low_rating', 'estimate_stuck', 'missed_call', 'payment', 'billing', 'email_alert')
  OR COALESCE(metadata->>'dedupeKey', '') LIKE 'reservice-booked:%'
  OR COALESCE(metadata->>'dedupeKey', '') LIKE 'bid-desk:new:%'
  OR COALESCE(metadata->>'dedupeKey', '') LIKE 'email-regulatory:%'
  OR COALESCE(metadata->>'dedupeKey', '') LIKE 'api-alert-email-%'
  OR COALESCE(metadata->>'dedupeKey', '') LIKE 'accepted-schedule:%'
)`;

// Every bell alert written, rung again or closed since `from`. Activity-feed rows never ring him, so they are left out.
async function loadAlerts(conn, from, ids = []) {
  const res = await conn.raw(`
    SELECT id, category, title, link, metadata, created_at, read_at, done_at, done_by, resolution, ${URGENT_BELL_SQL} AS urgent
    FROM notifications
    WHERE recipient_type = 'admin' AND COALESCE(metadata->>'feed', '') <> 'activity' AND (created_at >= ? OR done_at >= ? OR metadata->>'rungAt' >= ? OR id::text = ANY(?))
    ORDER BY created_at
  `, [from, from, from.toISOString(), ids]);
  return (res?.rows || []).map((r) => ({ ...r, meta: parseMeta(r.metadata) }));
}

const keyOf = (row) => String(row.meta.dedupeKey || '');
// A new row of these kinds needs a new event (a new form, a new text), so it is news and not a comeback.
const EVENT_PREFIXES = RERING.filter((r) => r.kind === 'event').flatMap((r) => r.prefixes);
const isNewEvent = (row) => EVENT_PREFIXES.some((p) => keyOf(row).startsWith(p));
// Closed because a newer copy took its place, or put on hold until a date: the next one is planned.
const PLANNED_RETURN = /^(replaced|superseded|on track)\b|\bnewer\b/i;
// "Rang" is what the alert rules decided. push_shown_alerts has rows only since 2026-12-24, so banners are not compared.
const rang = (row) => row.meta.level !== 'list' && String(row.meta.quiet || '') !== 'true';

// A standing alert that rings again keeps its created_at and stamps metadata.rungAt (notification-service).
const ringTimes = (row) => [time(row.created_at), time(row.meta.rungAt)];
const lastRing = (row) => Math.max(...ringTimes(row));

function promiseIds(row) {
  if (row.meta.promise !== true && !/commitment|promise/.test(`${keyOf(row)} ${row.meta.triggerKey || ''}`)) return [];
  const ids = Array.isArray(row.meta.itemKeys) ? row.meta.itemKeys : [];
  return [...ids, parseMeta(row.meta.payload).commitmentId].filter(Boolean).map(String);
}

// The same promise, else the same key. A customer's promise alerts share one key, so two different promises are not a comeback.
function sameAlert(a, b) {
  const [x, y] = [promiseIds(a), promiseIds(b)];
  if (x.length && y.length) return x.some((id) => y.includes(id));
  return keyOf(a) !== '' && keyOf(a) === keyOf(b);
}

/** Alerts written again within 48 hours of being closed: [{ row, closed }], once per new row. Pure. */
function cameBack(rows, { start, end }) {
  return rows.filter((r) => lastRing(r) >= start && lastRing(r) < end && !isNewEvent(r)).flatMap((row) => {
    const closed = rows.find((c) => c.id !== row.id && c.done_at && !PLANNED_RETURN.test(c.resolution || '')
      && time(c.done_at) <= lastRing(row) && lastRing(row) - time(c.done_at) < COMEBACK_MS && sameAlert(c, row));
    return closed ? [{ row, closed }] : [];
  });
}

const agedOut = (rows, { start, end }) => rows.filter((r) => r.done_by === QUIET_BY && !r.read_at && time(r.done_at) >= start && time(r.done_at) < end);

const KIND_WORDS = {
  'sms-commitment-customer': 'text follow-up reminders', 'email-commitment-thread': 'email follow-up reminders', 'email-commitment': 'email follow-up reminders',
  promise_chaser: 'reminders of a promised call back', 'purchase-receipt': 'purchase receipts', 'autopay-hold-timeout': 'declined card alerts',
  'live-call-next-step': 'next steps after a call', 'outbound-comms-catcher': 'text and email problem alerts', ops: 'alerts from the dated reminder jobs', 'ops-crons': 'reports from the nightly checks',
};
function kindWords(row) {
  const kind = keyOf(row).split(':')[0];
  return KIND_WORDS[kind] || `${(row.category || 'other').replace(/_/g, ' ')} alerts`;
}

/** The kind that came back or aged out unread most often in the 7 days, or null. Pure. */
function mostWasted(rows, { weekStart, end }) {
  const tally = new Map();
  const add = (row, field) => {
    const kind = kindWords(row);
    const t = tally.get(kind) || { kind, back: 0, aged: 0 };
    t[field] += 1;
    tally.set(kind, t);
  };
  cameBack(rows, { start: weekStart, end }).forEach(({ row }) => add(row, 'back'));
  agedOut(rows, { start: weekStart, end }).forEach((row) => add(row, 'aged'));
  const top = [...tally.values()].sort((a, b) => (b.back + b.aged) - (a.back + a.aged))[0];
  return top && top.back + top.aged >= MIN_WASTE ? top : null;
}

function alertLine(rows, window, names) {
  const inRange = (from, to) => rows.filter((r) => rang(r) && ringTimes(r).some((t) => t >= from && t < to)).length;
  const count = inRange(window.start, window.end);
  const average = Math.round(inRange(window.baselineStart, window.start) / BASELINE_DAYS);
  const back = cameBack(rows, window);
  const aged = agedOut(rows, window);
  const who = (list) => listNames(list.map((r) => names.get(String(r.id))?.name));
  const about = (list) => (who(list) ? ` (${who(list)})` : '');
  const urgent = aged.filter((r) => r.urgent).length;
  return [
    `${plural(count, 'alert')} rang yesterday, against ${average} on a normal day.`,
    back.length ? `${back.length} came back after being closed${about(back.map((b) => b.row))}.` : 'None came back after being closed.',
    aged.length ? `${aged.length} closed after 3 days with nobody opening them${urgent ? `, ${urgent} of them urgent` : ''}${about(aged)}.` : 'None aged out unread.',
  ].join(' ');
}

async function checkAlerts(conn, window) {
  const rows = await loadAlerts(conn, new Date(window.baselineStart - COMEBACK_MS));
  const named = [...cameBack(rows, window).map((b) => b.row), ...agedOut(rows, window)];
  const names = await customersForAlerts(conn, named);
  const top = mostWasted(rows, window);
  const parts = top && [top.back ? `${top.back} came back after being closed` : '', top.aged ? `${top.aged} aged out unread` : ''].filter(Boolean).join(' and ');
  return { meta: { lines: [alertLine(rows, window, names), ...(top ? [`Fix first: ${top.kind}. In 7 days ${parts}.`] : [])] } };
}

// ── The alert agent ──

// What a run did, by id: metadata.run on its list row = { closedIds, people: [{ name, customerId, leadId, phone, email }] }.
const runOf = (list) => {
  const run = parseMeta(list.metadata).run;
  return run && Array.isArray(run.closedIds) && Array.isArray(run.people) ? run : null;
};

/**
 * The titles of the alerts the agent closed wrongly, judged by what happened next. Pure. Wrong = the alert no longer says
 * "Alert agent:" (a Reopen or a fresh ring clears it), or the same alert or subject rang again within 48 hours.
 */
function wrongCloses(rows, runs) {
  // Two alerts that each name a promise are judged by the promise alone: one customer can have several.
  const sameSubject = (a, b) => !(promiseIds(a).length && promiseIds(b).length) && a.category === b.category && a.meta.subject?.id && String(a.meta.subject.id) === String(b.meta.subject?.id);
  const ids = new Set(runs.flatMap((run) => run.closedIds.map(String)));
  return rows.filter((c) => ids.has(String(c.id))).filter((c) => !String(c.resolution || '').startsWith(AGENT_RESOLUTION)
    || rows.some((r) => r.id !== c.id && lastRing(r) >= time(c.done_at) && lastRing(r) - time(c.done_at) < COMEBACK_MS
      && (sameAlert(c, r) || sameSubject(c, r)))).map((c) => c.title);
}

/** How many of the people it named heard from one of us after the list went out. Pure. */
function contactedLine(people, listedAt, answers) {
  if (!people.length) return 'It named nobody.';
  const contacted = people.filter((p) => answers.some((a) => a.at > listedAt && samePerson(a, p))).length;
  const unknown = people.filter((p) => !p.customerId && !p.phone && !p.emails.length).length;
  return `Of ${plural(people.length, 'person', 'people')} it named, ${contacted} heard from one of us since${unknown ? ` (${unknown} had no phone or email to check)` : ''}.`;
}

async function checkAgent(conn, window, replies) {
  if (window.day < AGENT_FIRST_DAY) {
    const next = etDateString(new Date(window.end)) === AGENT_FIRST_DAY;
    return { meta: { lines: [`The alert agent starts ${formatETDayDate(parseETDateTime(`${AGENT_FIRST_DAY}T12:00`))}. First graded run: ${next ? 'tomorrow' : 'the day after'}.`] } };
  }
  const lists = await conn('notifications').where({ recipient_type: 'admin' }).whereRaw("metadata->>'opsJob' = ?", [AGENT_JOB])
    .where('created_at', '>=', new Date(window.gradeStart)).where('created_at', '<', new Date(window.end))
    .orderBy('created_at', 'desc').select('id', 'metadata', 'created_at');
  const list = lists.find((l) => time(l.created_at) >= window.start);
  if (!list) return { meta: { first: true, lines: ['The alert agent left no list yesterday, so it probably did not run.'] } };
  const run = runOf(list);
  if (!run) return { meta: { first: true, lines: ['The alert agent ran yesterday, but its list cannot be graded: it does not say what it closed or whom it named.'] } };
  const runs = lists.map(runOf).filter(Boolean);
  const wrong = wrongCloses(await loadAlerts(conn, new Date(window.gradeStart), runs.flatMap((r) => r.closedIds.map(String))), runs);
  const checked = runs.some((r) => r.closedIds.length) ? ` None of its closes in the last ${AGENT_GRADE_DAYS} days was wrong.` : '';
  const wrongText = wrong.length ? ` ${plural(wrong.length, 'wrong close')} in the last ${AGENT_GRADE_DAYS} days: ${listNames(wrong, 2)}.` : checked;
  const { answers } = await replies;
  return { meta: { lines: [`The alert agent ran yesterday and closed ${plural(run.closedIds.length, 'alert')}.${wrongText} ${contactedLine(await contactsOf(conn, run.people), time(list.created_at), answers)}`] } };
}

/** The three checks, in the shape of every other Morning Ops check. */
async function runAlertAuditChecks(conn, nowDate, runCheck) {
  const window = auditWindow(nowDate);
  const replies = loadReplies(conn, { from: new Date(window.weekStart), now: nowDate });
  replies.catch(() => {}); // each check that awaits it reports the failure itself
  return [
    await runCheck('reply_audit', 'People waiting on a reply', async () => ({ meta: { lines: replyLines(scoreReplies((await replies).people, window)) } })),
    await runCheck('alert_audit', 'Alerts that came back or aged out', () => checkAlerts(conn, window)),
    await runCheck('alert_agent_audit', 'Daily alert agent', () => checkAgent(conn, window, replies)),
  ];
}

/** The section's lines: replies, alerts, the agent, then the fix line. An agent that did not run goes first. */
function alertAuditLines(checks) {
  const [agent, replies, alerts] = CHECK_KEYS.map((key) => checks.find((c) => c.key === key)?.meta || {});
  const [alertSummary, ...fix] = alerts.lines || [];
  const agentLines = agent.lines || [];
  return [
    ...(agent.first ? agentLines : []), ...(replies.lines || []), ...(alertSummary ? [alertSummary] : []),
    ...(agent.first ? [] : agentLines), ...fix,
  ];
}

module.exports = {
  runAlertAuditChecks,
  alertAuditLines,
  _private: { auditWindow, replyLines, loadAlerts, cameBack, agedOut, mostWasted, alertLine, wrongCloses, contactedLine, checkAgent, checkAlerts },
};
