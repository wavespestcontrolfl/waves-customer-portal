'use strict';

/**
 * Repeating Claude jobs, started by the portal on either of the owner's two Claude accounts (owner 2026-12-30: "We run the
 * portal, and then we use either Claude session"). docs/claude-jobs.md has the set-up and what a session does.
 *
 * Each run is one agent_checks row, so it shows, runs late and is answered like any other check (agent-checks.js). When it is
 * due, the portal asks account 1 to start it. A session takes the run with start_job. If none has in 15 minutes, account 2 is
 * asked; if none has then either, the owner's bell rings. Only one session can take a run.
 *
 * Claude's start call has no repeat protection, so a start is written down before it is sent and never sent twice. Only a
 * start that was written down can take the run, however late it comes.
 * The start says only which job and run it is. What to do is in the repository, so a stolen start key cannot give orders.
 */
const crypto = require('crypto');
const db = require('../models/db');
const logger = require('./logger');
const { startClaudeTask } = require('./llm/claude-task');
const { isFullAccessEmail } = require('./intelligence-bar/ib-access');
const { addETDays, etDateString, parseETDateTime } = require('../utils/datetime-et');

const START_WAIT_MS = 15 * 60 * 1000;
const HOUR_MS = 3600 * 1000;
const ACCOUNTS = [1, 2];
const NOT_STARTED = 'Neither Claude account started this job. Retry, or check that both accounts have usage left.';
const NOT_FINISHED = 'It started but sent no report by its deadline. Open its chat to see where it is.';

// `id` names its page, docs/claude-jobs/<id>.md. `weekday` counts from Sunday, 0; without one the job is daily.
// `time` is Eastern. `hours` is how long it may take, for a daily job less than 24: a run still at work stops the next one.
const JOBS = [
  { id: 'weekly-flaky-tests', title: 'Weekly flaky test fixes', weekday: 6, time: '01:23', hours: 12 },
  { id: 'docs-daily-check', title: 'Docs: daily check', time: '04:45', hours: 6 },
  { id: 'facts-nightly', title: 'Facts: what chats could not find or prove', time: '03:12', hours: 3 },
  { id: 'late-checks', title: 'Late checks: each morning', time: '04:52', hours: 3 },
  { id: 'morning-list', title: 'Morning list: waiting on you', time: '06:38', hours: 2 },
  // After the 5:30 AM email and the 7:45 AM alert agent, so it judges what those two left.
  { id: 'alerts-daily-audit', title: 'Alerts: daily check', time: '08:11', hours: 3 },
  { id: 'weekly-ai-mistakes', title: 'Weekly fixes for repeated AI mistakes', weekday: 0, time: '05:23', hours: 12 },
  { id: 'weekly-agent-health', title: 'Weekly: full agent health check', weekday: 1, time: '05:34', hours: 3 },
  { id: 'weekly-speed', title: 'Weekly: what got slower', weekday: 1, time: '05:52', hours: 3 },
  { id: 'docs-monday-score', title: 'Docs: Monday score', weekday: 1, time: '06:44', hours: 2 },
  { id: 'weekly-unused-code', title: 'Weekly cleanup of unused code', weekday: 2, time: '02:17', hours: 12 },
  { id: 'docs-weekly-area', title: 'Docs: weekly deep check of one area', weekday: 3, time: '03:40', hours: 6 },
  { id: 'weekly-code-sweep', title: 'Weekly code sweep', weekday: 4, time: '02:30', hours: 8 },
  { id: 'weekly-site-sweep', title: 'Weekly site sweep', weekday: 4, time: '03:30', hours: 8 },
  { id: 'weekly-sweep-fixes', title: 'Weekly fixer for sweep findings', weekday: 4, time: '05:12', hours: 12 },
];

function account(number) {
  const task = process.env[`CLAUDE_JOBS_TASK_${number}`];
  const key = process.env[`CLAUDE_JOBS_KEY_${number}`];
  return task && key ? { task, key } : null;
}

function nextRun(job, now) {
  for (let ahead = 0; ahead <= 7; ahead += 1) {
    const day = etDateString(addETDays(now, ahead));
    const at = parseETDateTime(`${day}T${job.time}`);
    const rightDay = job.weekday === undefined || new Date(`${day}T12:00:00Z`).getUTCDay() === job.weekday;
    if (rightDay && at > now) return at;
  }
  throw new Error(`no next run for ${job.id}`);
}

// Runs no session has. One the owner dropped is not among them.
const unstarted = (conn = db) => conn('agent_checks').whereIn('job', JOBS.map(({ id }) => id)).whereNull('claimed_at').whereNull('done_at');

// One at a time per job, so a retry and a late start never both go ahead. Read the time after this, not before.
const lockJob = (trx, job) => trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [`claude-job:${job.id}`]);
const working = (conn, job) => conn('agent_checks').where({ job: job.id }).whereNotNull('claimed_at').whereNull('answer').whereNull('done_at');

async function planNext(ownerId, job, now) {
  const runAt = nextRun(job, now);
  await db('agent_checks').insert({
    technician_id: ownerId, job: job.id, what: job.title, chat: job.title, run_at: runAt, due_at: new Date(runAt.getTime() + job.hours * HOUR_MS),
  }).onConflict(db.raw('(job, run_at) WHERE job IS NOT NULL')).ignore();
}

/** Asks one account to start the run. False when Claude said no for certain; no answer counts as asked. */
async function ask(run, number, start) {
  try {
    const status = await startClaudeTask(account(number), `Job: ${run.job}\nRun: ${run.id}\nStart: ${start}`);
    if (status >= 300) logger.warn(`[claude-jobs] ${run.job}: account ${number} answered ${status}`);
    return status < 300 || status >= 500;
  } catch (err) {
    logger.warn(`[claude-jobs] ${run.job}: no answer from account ${number} (${err.name})`);
    return true;
  }
}

/** Closes a run with the portal's own words and rings, unless a session took or answered it meanwhile. */
async function giveUp(run, words, now) {
  const closed = await db('agent_checks').where({ id: run.id, claimed_at: run.claimed_at }).whereNull('answer')
    .update({ answer: words, needs_you: true, answered_at: now });
  if (closed) await require('./intelligence-bar/approvals-bell').ring(run.technician_id, `${run.id}:${now.getTime()}`);
}

async function moveOn(run, now) {
  const number = ACCOUNTS.find((n) => n > run.tries && account(n));
  if (!number) return giveUp(run, NOT_STARTED, now);
  const start = `${number}-${crypto.randomBytes(4).toString('hex')}`;
  const mine = await unstarted().where({ id: run.id, tries: run.tries }).whereNull('answer')
    .update({ tries: number, asked_at: now, starts: db.raw("concat_ws(' ', starts, ?::text)", [start]) });
  if (!mine || await ask(run, number, start)) return null;
  return moveOn({ ...run, tries: number }, now);
}

/** Every 5 minutes (scheduler.js). Starts and plans nothing until account 1 has its key; a run already taken still gets its deadline. */
async function sweep(now = new Date()) {
  const admins = await db('technicians').where({ role: 'admin', active: true }).orderBy('created_at').select('id', 'email');
  const owner = admins.find(({ email }) => isFullAccessEmail(email));
  if (!owner) return;
  const stuck = await db('agent_checks').where({ technician_id: owner.id }).whereNotNull('job').whereNotNull('claimed_at').whereNull('answer').where('due_at', '<=', now).select('*');
  for (const run of stuck) await giveUp(run, NOT_FINISHED, now);
  if (!account(1)) return;
  const due = await unstarted().where({ technician_id: owner.id }).whereNull('answer').where('run_at', '<=', now)
    .where((q) => q.whereNull('asked_at').orWhere('asked_at', '<=', new Date(now.getTime() - START_WAIT_MS))).select('*');
  for (const run of due) await moveOn(run, now);
  for (const job of JOBS) await planNext(owner.id, job, now);
}

/** The owner's Retry on a run nobody started. False when the jobs are off, or another run of the job is due or being worked on. The next planned run stays.
 * `shown` is the answered_at his screen had: a newer failure is retried only once he has seen it. Two retries of one job wait for each other. */
async function retry(technicianId, id, shown) {
  const seen = { answered_at: new Date(shown || NaN) };
  if (!account(1) || Number.isNaN(seen.answered_at.getTime())) return false;
  const run = await unstarted().where({ id, technician_id: technicianId }).whereNotNull('answer').first();
  const job = run && JOBS.find((one) => one.id === run.job);
  if (!job) return false;
  return db.transaction(async (trx) => {
    await lockJob(trx, job);
    const now = new Date(); // read once the lock is held, or a retry that waited could miss the one before it
    const busy = await working(trx, job).first('id') || await unstarted(trx).where({ job: job.id }).whereNull('answer').where('run_at', '<=', now).first('id');
    if (busy) return false;
    return (await unstarted(trx).where({ id, ...seen }).whereNotNull('answer').update({
      answer: null, answered_at: null, needs_you: false, tries: 0, asked_at: null, run_at: now, due_at: new Date(now.getTime() + job.hours * HOUR_MS),
    })) > 0;
  });
}

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const START = /^[12]-[0-9a-f]{8}$/;
const CHAT_LINK = /^https:\/\/claude\.ai\/[\w/-]{1,180}$/;

/** A session takes its run. Asking again with the same start is a yes, so a lost answer costs nothing. */
async function startJob(actor, { run: id, start, chat_link: link }) {
  if (!UUID.test(String(id)) || !START.test(String(start)) || (link && !CHAT_LINK.test(link))) {
    return { error: 'Give run and start exactly as the message that started you has them, and this chat\'s claude.ai address.', code: 'invalid_input' };
  }
  const run = await db('agent_checks').where({ id, technician_id: actor.id }).whereNotNull('job').first();
  const job = run && JOBS.find((one) => one.id === run.job);
  if (!job) return { error: 'There is no run with that id.', code: 'not_found' };
  // With the jobs off nobody new may begin; a session already at work can still ask again and report.
  const took = account(1) && await db.transaction(async (trx) => {
    await lockJob(trx, job);
    if (await working(trx, job).first('id')) return 0;
    const now = new Date();
    return unstarted(trx).where({ id }).whereRaw("? = ANY(string_to_array(starts, ' '))", [start]).update({
      claimed_by: start, claimed_at: now, chat_link: link || null, due_at: new Date(now.getTime() + job.hours * HOUR_MS), answer: null, answered_at: null, needs_you: false,
    });
  });
  const held = took ? null : await db('agent_checks').where({ id }).first('claimed_by', 'answer'); // read again: the same start may have just taken it
  if (!took && !(held?.claimed_by === start && !held.answer)) return { go: false, next: 'Another session is doing this job, or the owner put it away or turned these jobs off. Stop now and do nothing else.' };
  if (took) await require('./intelligence-bar/approvals-bell').settle(actor.id);
  return { go: true, job: job.id, next: `Follow docs/claude-jobs/${job.id}.md. When you are done, save the report with answer_check, this run's id and your start.` };
}

const TOOLS = [
  {
    name: 'start_job',
    description: 'Take a repeating job the portal started this chat for. Use it first, before any work: only one session can have a run, and "go" false means stop. Changes no business record.',
    inputSchema: {
      type: 'object',
      properties: {
        run: { type: 'string', description: 'The Run id in the message that started you.' },
        start: { type: 'string', description: 'The Start code in the same message.' },
        chat_link: { type: 'string', maxLength: 200, description: 'This chat\'s claude.ai address.' },
      },
      required: ['run', 'start'],
      additionalProperties: false,
    },
    run: startJob,
  },
];

module.exports = { JOBS, nextRun, sweep, retry, TOOLS };
