'use strict';

/**
 * "Agents" in the 5:30 AM Morning Ops email (owner 2026-12-25: "ok lets also watch those agents"). About yesterday,
 * Eastern time, and at most MAX_LINES lines:
 *   did not run   a daily agent on DAILY_AGENTS with no good run since it was last due;
 *   undone        what a person took back within 48 hours, only where a record proves it;
 *   the ad        yesterday's real Local Services dollars and calls (ads/lsa-simulation.js), never a practice number;
 *   its agent     where the Local Services agent points that ad and why (ads/lsa-gap-fill.js), while its switch is on;
 *   acted         what each agent did on its own, names first, from the record that agent writes.
 * Read-only, $0. Each part is its own check, so a failed read prints CHECK BROKE and never looks clean.
 * Not here: the alert agent (morning-ops-alert-audit.js grades it), and the web lead quote sender's own missed runs (it
 * writes no job_health row). A sent bill or quote that a person takes back leaves no record of who did it.
 */
const gates = require('../config/feature-gates');
const { etDateString, addETDays, parseETDateTime, formatETDayDate, formatETTime } = require('../utils/datetime-et');
const { fullName, nameOnFileForPhone } = require('./admin-alert-names');
const { NIGHT_WORKER_KEY } = require('./night-worker-lines');
const { loadRealAdYesterday } = require('./ads/lsa-simulation');
const { loadGapFillLines } = require('./ads/lsa-gap-fill');

const MINUTE_MS = 60 * 1000;
const MAX_LINES = 8;
const MAX_NAMES = 3;
const MAX_MISSED = 3;
const LATE_AFTER_MINUTES = 30; // a run due at 4:40 has to be done by 5:10
const LATE_AFTER_MINUTES_ROUND_THE_CLOCK = 60; // an all-day job may lose a tick or two to a restart
const UNDO_WINDOW = "interval '48 hours'";
const FIXED_CUSTOMER = `LEFT JOIN customers c
      ON c.id::text = COALESCE(CASE WHEN a.metadata->>'scope_type' = 'customer' THEN a.metadata->>'scope_id' END, CASE WHEN a.resource_type = 'customer' THEN a.resource_id::text END)`;
const CHECK_KEYS = ['agents_missed', 'agents_undone', 'real_ad', 'lsa_agent', 'agents_acted'];

/**
 * The agents that must run. `at` = due once a day at this Eastern time; `every` = due all day long, in minutes.
 * `on` = its switch: an agent that is off on purpose is never late. `lastRun` = where it leaves its mark when that is not
 * job_health. `lastDay` = its last day. The office Mac runs the ones marked (Mac).
 */
const DAILY_AGENTS = [
  { job: 'night-worker', name: 'Night worker (Mac)', at: '02:30', lastDay: '2026-12-28', lastRun: nightWorkerLastRun },
  // GATE_SHADOW_JUDGE is off because the Mac runs this one: that switch only stops the portal's own copy.
  { job: 'shadow-judge', name: 'Text draft grader (Mac)', at: '03:30' },
  { job: 'data-hygiene-auto-apply', name: 'Record fixer', at: '03:35', on: () => gates.isEnabled('dataHygieneAutoApply') },
  { job: 'auto-dispatch-recurring', name: 'Auto-dispatch', at: '04:10' },
  { job: 'day-replan-nightly', name: 'Day planner', at: '04:40' },
  { job: 'customer-dedupe-auto-merge', name: 'Customer merger', at: '04:40', on: () => gates.isEnabled('customerDedupeAutoMerge') || gates.isEnabled('customerDedupeAutoDismissRed') },
  { job: 'price-scan-weekly', name: 'Price Match store check', at: '06:00', on: () => gates.isEnabled('priceScanWeekly') }, // daily; it kept its old name
  { job: 'duplicates-agent', name: 'Duplicates agent (Mac)', at: '06:50', lastRun: duplicatesAgentLastRun },
  { job: 'duplicates-agent-email', name: 'Duplicates email', at: '07:15' },
  { job: 'draft_invoice_auto_send', name: 'Draft bill sender', at: '10:15', on: () => gates.draftInvoiceAutoSendLive() },
  { job: 'inbox-hygiene', name: 'Inbox cleaner', at: '20:00' },
  { job: 'ads-route-fill', name: 'Ad filler', every: 120 },
  { job: 'call_promise_auto_fulfill', name: 'Call promise sender', every: 60, on: () => gates.callPromiseAutoFulfillLive() },
  { job: 'call_estimate_auto_send', name: 'Call quote sender', every: 15, on: () => gates.callEstimateAutoSendLive() },
  { job: 'moving-auto-send', name: 'New-home quote sender', every: 15, on: () => gates.movingAutoSendLive() },
  { job: 'review-auto-reply', name: 'Review replier', every: 5, on: () => gates.isEnabled('reviewAutoReply') },
];

const rowsOf = (res) => res?.rows || [];
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const nameOf = (row, first = 'first_name', last = 'last_name') => fullName({ first_name: row[first], last_name: row[last] }) || 'no name on file';

/** "Ann Lee, Bo Diaz, Cy Fox +2". Each name once; the count is people, not records. */
function names(list) {
  const all = [...new Set(list)];
  return all.length > MAX_NAMES ? `${all.slice(0, MAX_NAMES).join(', ')} +${all.length - MAX_NAMES}` : all.join(', ');
}

function yesterdayOf(nowDate) {
  const midnight = (daysBack) => parseETDateTime(`${etDateString(addETDays(nowDate, -daysBack))}T00:00`);
  return { start: midnight(1), end: midnight(0) };
}

// ── Did not run ──

async function nightWorkerLastRun(conn) {
  const row = await conn('system_settings').where({ key: NIGHT_WORKER_KEY }).first('value');
  if (!row?.value) return null;
  const { day } = typeof row.value === 'string' ? JSON.parse(row.value) : row.value;
  return day ? parseETDateTime(`${day}T23:59`) : null; // the row says which night, not which minute
}

// It leaves a row even when its model read nothing (run.model says why): that is no good run.
async function duplicatesAgentLastRun(conn, { job }) {
  const row = await conn('notifications').where({ recipient_type: 'admin' }).whereRaw("metadata->>'opsJob' = ? AND metadata->'run'->>'model' = 'ok'", [job])
    .orderBy('created_at', 'desc').first('created_at');
  return row?.created_at || null;
}

/** The moment this agent was last due, with its grace already over. */
function lastDue({ at, every }, nowDate) {
  if (every) return new Date(nowDate.getTime() - (every + LATE_AFTER_MINUTES_ROUND_THE_CLOCK) * MINUTE_MS);
  const dueOn = (daysBack) => parseETDateTime(`${etDateString(addETDays(nowDate, -daysBack))}T${at}`);
  return nowDate.getTime() - dueOn(0).getTime() >= LATE_AFTER_MINUTES * MINUTE_MS ? dueOn(0) : dueOn(1);
}

const isExpected = (agent, due) => (!agent.on || agent.on()) && (!agent.lastDay || etDateString(due) <= agent.lastDay);
const when = (value) => `${formatETDayDate(new Date(value))} ${formatETTime(new Date(value))}`;

function missedLine({ name, every, due, last }) {
  const dueText = every ? 'it runs all day' : `due ${when(due)}`;
  return `DID NOT RUN: ${name}, ${dueText}. ${last ? `Last good run: ${when(last)}` : 'It has no good run on record'}. Ask Claude to look.`;
}

/** Each agent that should have run by now and did not, with its last good run. */
async function missedAgents(conn, nowDate) {
  const expected = DAILY_AGENTS.map((agent) => ({ ...agent, due: lastDue(agent, nowDate) })).filter((agent) => isExpected(agent, agent.due));
  const health = new Map((await conn('job_health').whereIn('job_name', expected.map((a) => a.job)).select('job_name', 'last_success_at'))
    .map((row) => [row.job_name, row.last_success_at]));
  const missed = [];
  for (const agent of expected) {
    const last = agent.lastRun ? await agent.lastRun(conn, agent) : health.get(agent.job);
    if (!last || new Date(last) < agent.due) missed.push({ ...agent, last });
  }
  return missed;
}

async function checkMissed(conn, nowDate) {
  const missed = await missedAgents(conn, nowDate);
  const more = missed.length - MAX_MISSED;
  const lines = missed.slice(0, MAX_MISSED).map(missedLine);
  if (more > 0) lines.push(`Also did not run: ${missed.slice(MAX_MISSED).map((m) => m.name).join(', ')}.`);
  return { meta: { lines, missed: missed.length } };
}

// ── What each agent did on its own ──

async function billsSent(conn, { start, end }) {
  const rows = rowsOf(await conn.raw(`
    SELECT c.first_name, c.last_name
    FROM agent_runs r JOIN invoices i ON r.source_run_id = 'draft-inv:' || i.id LEFT JOIN customers c ON c.id = i.customer_id
    WHERE r.workflow_id = 'draft_invoice_auto_send' AND r.result = 'succeeded' AND r.disposition = 'applied' AND r.created_at >= ? AND r.created_at < ?
    ORDER BY r.created_at`, [start, end]));
  return rows.length && `Emailed ${plural(rows.length, 'forgotten draft bill')}: ${names(rows.map((r) => nameOf(r)))}.`;
}

// attemptedAt is stamped only by the app's own first send, so a quote a person sent is never here, and the text that follows
// a new-home quote the next morning is not a second quote.
async function quotesSent(conn, { start, end }) {
  const rows = rowsOf(await conn.raw(`
    SELECT customer_name AS name, CASE WHEN auto.lane = 'moveAutoSend' THEN 'move' ELSE source END AS source FROM estimates
    CROSS JOIN LATERAL (SELECT key AS lane, value AS send FROM jsonb_each(estimate_data->'automation') WHERE key IN ('autoSend', 'moveAutoSend')) auto
    WHERE sent_at >= ? AND auto.send->>'result' = 'sent' AND (auto.send->>'attemptedAt')::timestamptz >= ? AND (auto.send->>'attemptedAt')::timestamptz < ?
    ORDER BY auto.send->>'attemptedAt'`, [start, start, end]));
  const why = { estimator_engine: 'promised on a call', lead_webhook: 'web lead', move: 'new home' };
  return rows.length && `Sent ${plural(rows.length, 'quote')}: ${names(rows.map((r) => `${r.name || 'no name on file'} (${why[r.source] || r.source})`))}.`;
}

async function reviewsAnswered(conn, { start, end }) {
  const rows = rowsOf(await conn.raw(`
    SELECT g.reviewer_name, g.star_rating FROM activity_log a LEFT JOIN google_reviews g ON g.id::text = a.metadata->>'reviewId'
    WHERE a.action = 'review_auto_replied' AND a.metadata->>'googlePosted' = 'true' AND a.created_at >= ? AND a.created_at < ?
    ORDER BY a.created_at`, [start, end]));
  return rows.length && `Answered ${plural(rows.length, 'Google review')}: ${names(rows.map((r) => `${r.reviewer_name || 'no name'} (${r.star_rating || '?'} stars)`))}.`;
}

// 'sending' is a text whose outcome nobody knows yet: not an answer.
async function textsAnswered(conn, { start, end }) {
  const rows = rowsOf(await conn.raw(`
    SELECT to_phone FROM sms_log
    WHERE message_type = 'cold_text_auto_reply' AND direction = 'outbound' AND status IN ('queued', 'sent', 'delivered')
      AND created_at >= ? AND created_at < ? ORDER BY created_at`, [start, end]));
  const who = [];
  for (const { to_phone: phone } of rows) who.push(await nameOnFileForPhone(conn, phone) || `number ending ${String(phone).slice(-4)}`);
  return rows.length && `Answered ${plural(rows.length, 'text')} from a new number: ${names(who)}.`;
}

async function leadEmailsAnswered(conn, { start, end }) {
  const rows = rowsOf(await conn.raw(`
    SELECT COALESCE(NULLIF(TRIM(e.from_name), ''), e.from_address, 'no name') AS name
    FROM audit_log a LEFT JOIN emails e ON e.id = a.resource_id
    WHERE a.action = 'lead_email.auto_reply_sent' AND a.created_at >= ? AND a.created_at < ? ORDER BY a.created_at`, [start, end]));
  return rows.length && `Answered ${plural(rows.length, 'lead email')}: ${names(rows.map((r) => r.name))}.`;
}

// 'auto:' is the nightly job. A merge a person did, or Claude on his word, carries that name instead.
async function customersMerged(conn, { start, end }) {
  const rows = rowsOf(await conn.raw(`
    SELECT c.first_name, c.last_name FROM customer_merge_journal j LEFT JOIN customers c ON c.id = j.winner_customer_id
    WHERE j.performed_by LIKE 'auto:%' AND j.created_at >= ? AND j.created_at < ? ORDER BY j.created_at`, [start, end]));
  return rows.length && `Merged ${plural(rows.length, 'duplicate customer')}: ${names(rows.map((r) => nameOf(r)))}.`;
}

// From the audit row, not the proposal: a fix that a person undid the same day still happened.
const FIX_WORDS = { property_id: 'visit tied to its home', email: 'email tidied', phone: 'phone number tidied' };
async function recordsFixed(conn, { start, end }) {
  const rows = rowsOf(await conn.raw(`
    SELECT a.metadata->>'field' AS field, c.first_name, c.last_name FROM audit_log a ${FIXED_CUSTOMER}
    WHERE a.action = 'data_hygiene.proposal.apply' AND a.metadata->>'reviewed_via' = 'auto' AND a.created_at >= ? AND a.created_at < ? ORDER BY a.created_at`, [start, end]));
  const kinds = [...new Set(rows.map((r) => FIX_WORDS[r.field] || String(r.field).replace(/_/g, ' ')))];
  return rows.length && `Fixed ${plural(rows.length, 'record')} (${kinds.join(', ')}): ${names(rows.map((r) => nameOf(r)))}.`;
}

// The job's own email carries the promise's id in its key. Its claim on the promise is no proof: it stays after a failed send.
async function promisesKept(conn, { start, end }) {
  const rows = rowsOf(await conn.raw(`
    SELECT cc.kind, c.first_name, c.last_name FROM audit_log a
    JOIN call_commitments cc ON cc.id = a.resource_id
    JOIN call_log cl ON cl.id = cc.call_log_id LEFT JOIN customers c ON c.id = cl.customer_id
    WHERE a.action = 'call_promise_auto_fulfill_attempt' AND a.created_at >= ? AND a.created_at < ?
      AND EXISTS (SELECT 1 FROM email_messages e WHERE e.recipient_type = 'customer' AND e.recipient_id = cl.customer_id::text
        AND e.status IN ('sent', 'delivered', 'opened', 'clicked') AND strpos(e.idempotency_key, 'call_promise_' || cc.id) > 0)
    ORDER BY a.created_at`, [start, end]));
  const what = { send_report: 'report', send_appointment_confirmation: 'visit confirmation' };
  return rows.length && `Emailed what we promised on a call: ${names(rows.map((r) => `${nameOf(r)} (${what[r.kind] || r.kind})`))}.`;
}

const ACTED = [billsSent, quotesSent, promisesKept, textsAnswered, leadEmailsAnswered, reviewsAnswered, customersMerged, recordsFixed];

async function checkActed(conn, nowDate) {
  const window = yesterdayOf(nowDate);
  const lines = [];
  for (const read of ACTED) lines.push(await read(conn, window));
  return { meta: { lines: lines.filter(Boolean) } };
}

// ── Undone by a person within 48 hours ──

async function checkUndone(conn, nowDate) {
  const { start, end } = yesterdayOf(nowDate);
  const merges = rowsOf(await conn.raw(`
    SELECT c.first_name, c.last_name FROM customer_merge_journal j LEFT JOIN customers c ON c.id = j.winner_customer_id
    WHERE j.performed_by LIKE 'auto:%' AND j.undone_at >= ? AND j.undone_at < ? AND j.undone_at < j.created_at + ${UNDO_WINDOW}
    ORDER BY j.undone_at`, [start, end]));
  const reviews = rowsOf(await conn.raw(`
    SELECT DISTINCT g.reviewer_name FROM activity_log a LEFT JOIN google_reviews g ON g.id::text = a.metadata->>'reviewId'
    WHERE a.action IN ('review_replied', 'review_reply_retracted') AND COALESCE(a.metadata->>'source', '') <> 'auto' AND a.created_at >= ? AND a.created_at < ?
      AND EXISTS (SELECT 1 FROM activity_log s WHERE s.action = 'review_auto_replied' AND s.metadata->>'reviewId' = a.metadata->>'reviewId'
        AND s.created_at < a.created_at AND s.created_at > a.created_at - ${UNDO_WINDOW})`, [start, end]));
  const fixes = rowsOf(await conn.raw(`
    SELECT c.first_name, c.last_name FROM audit_log a ${FIXED_CUSTOMER}
    WHERE a.action = 'data_hygiene.proposal.revert' AND a.created_at >= ? AND a.created_at < ?
      AND EXISTS (SELECT 1 FROM audit_log s WHERE s.action = 'data_hygiene.proposal.apply' AND s.metadata->>'reviewed_via' = 'auto'
        AND s.metadata->>'proposal_id' = a.metadata->>'proposal_id' AND s.created_at > a.created_at - ${UNDO_WINDOW})
    ORDER BY a.created_at`, [start, end]));
  const parts = [
    merges.length && `customer merge (${names(merges.map((r) => nameOf(r)))})`,
    reviews.length && `review reply (${names(reviews.map((r) => r.reviewer_name || 'no name'))})`,
    fixes.length && `record fix (${names(fixes.map((r) => nameOf(r)))})`,
  ].filter(Boolean);
  return { meta: { lines: parts.length ? [`A person undid or changed what an agent did: ${parts.join('; ')}.`] : [] } };
}

// ── The section ──

/** The five checks, in the shape of every other Morning Ops check. */
async function runAgentAuditChecks(conn, nowDate, runCheck) {
  return [
    await runCheck('agents_missed', 'Agents that did not run', () => checkMissed(conn, nowDate)),
    await runCheck('agents_undone', 'What a person undid', () => checkUndone(conn, nowDate)),
    await runCheck('real_ad', 'Local Services ad, yesterday', async () => ({ meta: { lines: await loadRealAdYesterday({ conn, now: nowDate }) } })),
    await runCheck('lsa_agent', 'Local Services agent', async () => ({ meta: { lines: await loadGapFillLines({ conn, now: nowDate }) } })),
    await runCheck('agents_acted', 'What agents did on their own', () => checkActed(conn, nowDate)),
  ];
}

/** The section's lines, at most MAX_LINES. A failed check adds nothing here: the email prints it as CHECK BROKE. Pure. */
function agentAuditLines(checks) {
  const [missed, undone, ad, adAgent, acted] = CHECK_KEYS.map((key) => checks.find((c) => c.key === key && c.ok)?.meta);
  const first = [missed, undone, ad, adAgent].flatMap((meta) => meta?.lines || []);
  const did = acted?.lines || [];
  const room = MAX_LINES - 1 - first.length;
  const shown = did.length > room + 1 ? [...did.slice(0, room), `Also: ${did.slice(room).map((l) => l.split(':')[0].toLowerCase()).join('; ')}.`] : did;
  const quiet = acted && !did.length ? ['No agent sent a bill, quote, reply or promised email, merged customers or fixed records yesterday.'] : [];
  const ran = missed?.missed === 0 && first.length + shown.length + quiet.length < MAX_LINES ? ['Every daily agent ran.'] : [];
  return [...first, ...shown, ...quiet, ...ran];
}

module.exports = { DAILY_AGENTS, MAX_LINES, missedAgents, runAgentAuditChecks, agentAuditLines };
