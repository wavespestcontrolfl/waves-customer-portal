'use strict';

/**
 * The duplicates email (owner 2026-12-24: "I want an email, like what we do for dispatch audit, so we can monitor it").
 * About 7:15 AM ET, after the agent's run on the office Mac; first the portal writes the ties it proposed, then this says
 * what was settled, what waits for a tap, what the agent got wrong and what is new. It still comes, and says so, when the
 * agent did not run or a check broke. Internal address only, once per Eastern day (ops_email_send_state).
 * Kill switch: DUPLICATES_EMAIL_DISABLED=1. $0: no model call here.
 */

const db = require('../models/db');
const logger = require('./logger');
const sendgrid = require('./sendgrid-mail');
const { isInternalEmailRecipient } = require('../utils/internal-email-recipients');
const { etDateString, addETDays, parseETDateTime, formatETDayDate, formatETTime } = require('../utils/datetime-et');
const { fullName } = require('./admin-alert-names');
const { DUPLICATE_KINDS } = require('./duplicate-bell-kinds');
const { ROLES } = require('./home-people');
const { PERSON_DONE_BY_SQL } = require('./notification-service')._private;
const { latestAgentRun, applyAgentTies } = require('./duplicates-agent');

const MARKER = 'duplicates-agent-email';
const REACHED = `${MARKER}:read-up-to`; // Everything before this has been told.
const TO = 'contact@wavespestcontrol.com';
const FROM = { fromEmail: process.env.SENDGRID_FROM_EMAIL || TO, fromName: process.env.SENDGRID_FROM_NAME || 'Waves Pest Control' };
const switchedOff = () => ['1', 'true', 'on'].includes(String(process.env.DUPLICATES_EMAIL_DISABLED || '').toLowerCase());
const DAILY_THROUGH = '2027-01-08'; // Every day through here; then only with something to report, and every Monday.
const MAX_TAPS = 7;
const QUIET_DAYS = 14;
const KIND_WORDS = {
  'customer-duplicate:': 'Customers', 'neighborhood-duplicate:': 'Neighborhoods', 'visit-billed-twice:': 'Visits billed twice',
  'visit-booked-twice:': 'Visits booked twice', 'home-saved-twice:': 'Homes saved twice', 'code-saved-twice:': 'Access codes saved twice',
};
const FONT = 'font-family:-apple-system,BlinkMacSystemFont,sans-serif;font-size:16px;line-height:1.5;color:#0f172a;';

const portal = (path) => `${(process.env.ADMIN_PORTAL_URL || 'https://portal.wavespestcontrol.com').replace(/\/+$/, '')}${path}`;
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const count = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const customerLink = (id) => `/admin/customers?customerId=${id}`;
const day = (value) => formatETDayDate(new Date(value));

/* What happened */

// When an alert last rang. An alert that comes back keeps its row, so created_at stays old.
const RANG_AT = "COALESCE((metadata->>'rungAt')::timestamptz, created_at)";

// From the last email up to this one's own cutoff, so nothing is told twice and nothing falls between two emails.
const within = (column, { since, upTo }) => (q) => q.where(column, '>', since).where(column, '<=', upTo);

async function tieRows(conn, narrow) {
  const rows = await narrow(conn('home_people as h').join('customers as home', 'home.id', 'h.customer_id').join('customers as person', 'person.id', 'h.person_customer_id')
    .where('h.source', 'agent')).orderBy('h.created_at')
    .select('h.*', 'home.first_name as home_first', 'home.last_name as home_last', 'person.first_name as person_first', 'person.last_name as person_last');
  return rows.map((row) => ({
    ...row, home: fullName({ first_name: row.home_first, last_name: row.home_last }), person: fullName({ first_name: row.person_first, last_name: row.person_last }),
  }));
}

const settledSince = async (conn, span) => (await tieRows(conn, (q) => q.whereNull('h.removed_at').modify(within('h.created_at', span)))).map((tie) => ({
  title: `Linked ${tie.person} to the home of ${tie.home}: ${ROLES[tie.role].toLowerCase()}`,
  detail: `They are still two customers. Our notes say: "${tie.quote}"`, link: customerLink(tie.customer_id), action: `Open ${tie.home}`,
}));

// Graded from what people did. A tie a merge ended counts only when the two it called different people were merged together.
const mistakesSince = async (conn, span) => (await tieRows(conn, (q) => q.modify(within('h.removed_at', span))
  .whereRaw("(h.removed_by <> 'merge' OR h.customer_id = h.person_customer_id)"))).map((tie) => (tie.customer_id === tie.person_customer_id
  ? { title: `${tie.home}: merged into one customer`, detail: 'The agent had them as two people. A person fixed it.', link: customerLink(tie.customer_id) }
  : { title: `${tie.person}, at the home of ${tie.home}`, detail: `The agent had put down "${ROLES[tie.role].toLowerCase()}". A person changed it.`, link: customerLink(tie.customer_id) }));

async function recordSoFar(conn) {
  const { rows: [row] } = await conn.raw(`SELECT count(*)::int AS made, count(*) FILTER (WHERE removed_at IS NOT NULL
    AND (removed_by <> 'merge' OR customer_id = person_customer_id))::int AS wrong FROM home_people WHERE source = 'agent'`);
  return row.made ? `So far: ${count(row.made, 'link')} made, ${row.wrong || 'none'} corrected by a person.` : null;
}

// What staff found out at the gates, one line per neighborhood and answer. Never the code itself.
async function gateCodesSince(conn, span) {
  const rows = await conn('gate_code_results as r').join('neighborhood_access as e', 'e.id', 'r.neighborhood_access_id').join('neighborhoods as n', 'n.id', 'e.neighborhood_id')
    .modify(within('r.tried_at', span)).groupBy('n.id', 'n.name', 'r.worked').orderBy(['r.worked', 'n.name'])
    .select('n.id', 'n.name', 'r.worked', conn.raw('count(DISTINCT e.id)::int AS codes'));
  return rows.map((row) => ({ title: `${row.name}: ${count(row.codes, 'code')} ${row.worked ? 'worked' : 'did not work'}`, link: row.worked ? null : `/admin/dispatch?tab=gate-codes&neighborhood=${row.id}`, action: 'Open its codes' }));
}

// Each alert this kind has rung, by pair: when it last rang (one that came back rings again), and whether a person then
// marked it done.
async function rungAlerts(conn, prefix) {
  const { rows } = await conn.raw(`SELECT substr(metadata->>'dedupeKey', ?::int) AS id, max(${RANG_AT}) AS rang_at,
      (array_agg(done_at IS NOT NULL AND ${PERSON_DONE_BY_SQL} ORDER BY ${RANG_AT} DESC))[1] AS done
    FROM notifications WHERE recipient_type = 'admin' AND starts_with(COALESCE(metadata->>'dedupeKey', ''), ?) GROUP BY 1`, [prefix.length + 1, prefix]);
  return new Map(rows.map((row) => [row.id, row]));
}

// Two customers nobody has answered go quiet after two weeks, until one of them calls, writes, asks for a quote or books.
// A call, text or email from us does not count, nor a visit the schedule made by itself.
async function activeSince(conn, ids, since) {
  const { rows } = await conn.raw(`SELECT DISTINCT customer_id AS id FROM (
      SELECT customer_id, created_at FROM call_log WHERE direction = 'inbound'
      UNION ALL SELECT customer_id, last_inbound_at FROM conversations UNION ALL SELECT customer_id, created_at FROM leads
        WHERE deleted_at IS NULL AND lead_type IS DISTINCT FROM 'tech_spot_flag'
      UNION ALL SELECT customer_id, received_at FROM emails WHERE from_address NOT ILIKE '%@wavespestcontrol.com'
      UNION ALL SELECT customer_id, created_at FROM scheduled_services
        WHERE COALESCE(recurring_parent_id, parent_service_id, followup_source_service_id, rides_parent_id) IS NULL
    ) seen WHERE customer_id = ANY(?::uuid[]) AND created_at > ?`, [ids, since]);
  return new Set(rows.map((row) => row.id));
}

// Many at once ring as one counted alert (attention-bells.js): when it last rang, and what is in it while it is open.
async function groupAlert(conn, kind) {
  const row = await conn('notifications').where({ recipient_type: 'admin' }).whereRaw("metadata->>'dedupeKey' = ?", [`attention-group:${kind.prefix.slice(0, -1)}`])
    .orderByRaw(`${RANG_AT} DESC`).first('done_at', 'metadata', conn.raw(`${RANG_AT} AS rang_at`));
  return { rang_at: row?.rang_at, ids: new Set(row && !row.done_at ? row.metadata.itemKeys : []) };
}

async function readKind(conn, kind, { since, upTo, now }) {
  const [items, rung, group] = [await kind.load(), await rungAlerts(conn, kind.prefix), await groupAlert(conn, kind)];
  const isNew = (alert) => alert.rang_at > since && alert.rang_at <= upTo;
  const quietBefore = addETDays(now, -QUIET_DAYS);
  const old = items.filter((item) => rung.get(item.id)?.rang_at < quietBefore);
  const oldIds = old.flatMap((item) => item.metadata.duplicateCustomerIds || []);
  const active = await activeSince(conn, oldIds, quietBefore);
  const isQuiet = (item) => old.includes(item) && kind.prefix === 'customer-duplicate:' && !item.metadata.duplicateCustomerIds.some((id) => active.has(id));
  const taps = items.filter((item) => rung.has(item.id) && !rung.get(item.id).done && !isQuiet(item));
  return {
    words: KIND_WORDS[kind.prefix], fresh: [...rung.values()].filter(isNew).length, grouped: isNew(group),
    taps: taps.map((item) => ({ title: `${item.spec.action[0].toUpperCase()}${item.spec.action.slice(1)}`, detail: `${item.spec.why} Waiting since ${day(rung.get(item.id).rang_at)}.`, link: item.spec.link, at: rung.get(item.id).rang_at })),
    waiting: items.length - taps.length, onPage: kind.prefix === 'customer-duplicate:',
    inGroup: items.filter((item) => group.ids.has(item.id) && !rung.has(item.id)).length, group: kind.group,
    // A pair that had gone quiet and is back is worth an email by itself.
    woke: (await activeSince(conn, oldIds, since)).size > 0,
  };
}

/* The email */

// A part that fails says so. It never reads as "nothing found".
async function part(broken, name, work) {
  try {
    return await work();
  } catch (err) {
    logger.error(`[duplicates-email] ${name} failed (${err.code || err.name})`);
    broken.push(name);
    return null;
  }
}

async function loadEmail(conn, now, since) {
  const broken = [];
  const run = await part(broken, 'The agent\'s run', () => latestAgentRun(parseETDateTime(`${etDateString(now)}T00:00`), conn));
  const written = run && await part(broken, 'Saving its links', () => applyAgentTies(run, conn));
  // The database's clock stamps the rows, so it sets the cutoff too (1 ms on: a Date drops the microseconds).
  const { rows: [clock] } = await conn.raw('SELECT clock_timestamp() AS at');
  const span = { since, upTo: new Date(Math.max(now, clock.at.getTime() + 1)) };
  const settled = await part(broken, 'What it settled', () => settledSince(conn, span));
  const mistakes = await part(broken, 'Its mistakes', () => mistakesSince(conn, span));
  const soFar = await part(broken, 'Its record so far', () => recordSoFar(conn));
  const codes = await part(broken, 'Gate codes tried', () => gateCodesSince(conn, span));
  const kinds = [];
  for (const kind of DUPLICATE_KINDS) {
    const read = await part(broken, KIND_WORDS[kind.prefix], () => readKind(conn, kind, { ...span, now }));
    if (read) kinds.push(read);
  }
  // A part that broke is read again tomorrow from the same point, even if the other parts then say a thing twice.
  const readUpTo = broken.length ? since : span.upTo;
  if (written?.failed) broken.push(`Saving ${count(written.failed, 'link')}`);
  return { now, readUpTo, run, settled: settled || [], mistakes: mistakes || [], codes: codes || [], soFar, kinds, broken };
}

function agentLine(run) {
  if (!run) return 'The agent did not run this morning, so nothing new was settled. The office Mac may be off.';
  if (run.model !== 'ok') return `The agent ran at ${formatETTime(new Date(run.ranAt))} but read nothing: ${run.model}.`;
  return `The agent checked ${count(run.readPairs, 'possible duplicate')} at ${formatETTime(new Date(run.ranAt))}${run.write ? '' : '. Writing is off, so it only watched'}.`;
}

// The first line: what is wrong comes before what is new.
function verdictOf({ run, broken, settled, asks, several }) {
  const wrong = [run ? null : 'the agent did not run', run && run.model !== 'ok' ? 'the agent read nothing' : null, broken.length ? `${count(broken.length, 'check')} could not run` : null];
  const news = [asks ? `${asks} need${asks === 1 ? 's' : ''} your answer` : null, several ? 'several new possible duplicates' : null, settled.length ? `${settled.length} done for you` : null];
  return [...wrong, ...news].filter(Boolean).join(', ') || 'all fine';
}

function composeDuplicatesEmail({ now, run, settled, mistakes, codes, soFar, kinds, broken }) {
  const taps = kinds.flatMap((kind) => kind.taps).sort((a, b) => a.at - b.at);
  const waiting = kinds.find((kind) => kind.onPage)?.waiting || 0;
  // The other kinds wait elsewhere, each behind its own link.
  const elsewhere = kinds.filter((kind) => !kind.onPage && kind.inGroup).map(({ inGroup, group }) => ({ title: group.action(inGroup), link: group.link, inGroup }));
  const verdict = verdictOf({ run, broken, settled, asks: elsewhere.reduce((sum, { inGroup }) => sum + inGroup, taps.length), several: kinds.some((kind) => kind.onPage && kind.grouped) });
  const fresh = kinds.filter((kind) => kind.fresh || kind.grouped);
  const sections = [
    { heading: 'Could not check', items: broken.map((title) => ({ title })), note: broken.length ? 'It tries again tomorrow. Tell Claude if this shows up twice.' : null },
    { heading: `Needs your answer${taps.length > MAX_TAPS ? ` (${MAX_TAPS} of ${taps.length}, oldest first)` : ''}`, items: [...taps.slice(0, MAX_TAPS), ...elsewhere],
      note: waiting ? `${waiting} more ${waiting === 1 ? 'waits' : 'wait'} on the Duplicates page.` : null },
    { heading: 'Done for you', items: settled, note: settled.length ? 'Wrong? Open it, find the name under People at this home, and pick Not at this home.' : null },
    { heading: mistakes.length ? 'Corrected by a person' : 'Its record', items: mistakes, note: soFar },
    { heading: 'Gate codes tried by staff', items: codes, note: null },
    { heading: 'New possible duplicates', items: fresh.map((kind) => ({ title: `${kind.words}: ${[kind.fresh || null, kind.grouped ? 'several, in one alert' : null].filter(Boolean).join(', and ')}` })), note: fresh.length || broken.length ? null : 'Nothing new was entered twice.' },
  ].filter(({ items, note }) => items.length || note);
  const top = `${verdict[0].toUpperCase()}${verdict.slice(1)}.`;
  return {
    subject: `Duplicates ${day(now)}: ${verdict}`,
    text: [top, agentLine(run), ...sections.flatMap(({ heading, items, note }) => ['', heading, ...items.map(itemText), ...(note ? [note] : [])]), '', `See all possible duplicates: ${portal('/admin/customers/duplicates')}`].join('\n'),
    html: [`<div style="max-width:600px;${FONT}"><p style="font-size:18px;margin:0 0 8px;"><strong>${esc(top)}</strong></p><p style="margin:0;color:#475569;">${esc(agentLine(run))}</p>`,
      ...sections.map(({ heading, items, note }) => `<h3 style="margin:24px 0 12px;padding-top:16px;border-top:1px solid #cbd5e1;font-size:20px;">${esc(heading)}</h3>${items.map(itemHtml).join('')}${note ? `<p style="margin:0;color:#475569;">${esc(note)}</p>` : ''}`),
      `<p style="margin:20px 0 0;"><a href="${esc(portal('/admin/customers/duplicates'))}" style="color:#065A8C;">See all possible duplicates</a></p></div>`].join('\n'),
    worthSending: run?.model !== 'ok' || [broken, settled, mistakes, codes, fresh].some((list) => list.length) || kinds.some((kind) => kind.woke),
  };
}

const itemText = ({ title, detail, link, action = 'Open' }) => [`- ${title}`, detail ? `  ${detail}` : null, link ? `  ${action}: ${portal(link)}` : null].filter(Boolean).join('\n');
const itemHtml = ({ title, detail, link, action = 'Open' }) => `<p style="margin:0 0 12px;"><strong>${esc(title)}</strong>${detail ? `<br><span style="color:#475569;">${esc(detail)}</span>` : ''}${link ? `<br><a href="${esc(portal(link))}" style="color:#065A8C;display:inline-block;padding:8px 0;">${esc(action)}</a>` : ''}</p>`;

const isMonday = (now) => new Date(`${etDateString(now)}T12:00:00Z`).getUTCDay() === 1;

// Why today's email stays unsent, or null.
function heldBack(email, now, mailer) {
  if (switchedOff()) return 'disabled';
  if (etDateString(now) > DAILY_THROUGH && !email.worthSending && !isMonday(now)) return 'nothing_to_report';
  return isInternalEmailRecipient(TO) && mailer.isConfigured() ? null : 'cannot_send';
}

async function runDuplicatesEmail({ now = new Date(), conn = db, mailer = sendgrid } = {}) {
  const today = etDateString(now);
  const marker = await conn('ops_email_send_state').where({ email_key: MARKER }).first('last_sent_at');
  if (marker?.last_sent_at && etDateString(new Date(marker.last_sent_at)) === today) return { skipped: 'already_sent' };
  // Since the last email, so a day it did not come is not lost; the first one looks back a day.
  const reached = await conn('ops_email_send_state').where({ email_key: REACHED }).first('last_sent_at');
  const facts = await loadEmail(conn, now, reached?.last_sent_at || addETDays(now, -1));
  const email = composeDuplicatesEmail(facts);
  const skipped = heldBack(email, now, mailer);
  if (skipped) return { skipped, ...email };
  await mailer.sendOne({ ...FROM, to: TO, subject: email.subject, html: email.html, text: email.text, categories: ['ops', MARKER], suppressErrorLog: true })
    // The provider's own words can hold an address, and the job log keeps this message.
    .catch((err) => { throw new Error(`send failed (${err.code || err.status || err.name})`); });
  await conn('ops_email_send_state').insert([{ email_key: MARKER, last_sent_at: now, updated_at: now }, { email_key: REACHED, last_sent_at: facts.readUpTo, updated_at: now }])
    .onConflict('email_key').merge(['last_sent_at', 'updated_at']);
  logger.info(`[duplicates-email] sent (${today})`);
  return { sent: true, ...email };
}

module.exports = { runDuplicatesEmail, composeDuplicatesEmail };
