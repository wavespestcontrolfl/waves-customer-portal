'use strict';

/**
 * What a chat told the owner it would check later (owner 2026-12-30: "I don't recheck chats that where work is finished.
 * That's a problem here."). The chat saves the check when it makes the promise, and its answer when it has one, with the
 * owner's portal key. He reads both in Agents and never has to open the chat again.
 *
 * Late is worked out at each read, so nothing polls: a check with no answer an hour after its time waits on the owner, and
 * the 5:30 AM Morning Ops email names it (agent-lines.js). A repeating job's run is a check too (claude-jobs.js). What a chat writes here is shown as text and never acted on.
 */
const db = require('../models/db');
const logger = require('./logger');

const LATE_AFTER_MS = 60 * 60 * 1000; // a scheduled check starts a chat first
const FURTHEST_MS = 180 * 86400 * 1000;
const ANSWER_SHOWS_MS = 14 * 86400 * 1000;
const MAX_ROWS = 100;
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const CHAT_LINK = /^https:\/\/claude\.ai\/[\w/-]+$/;
const EXACT_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;
const FIELDS = ['id', 'what', 'chat', 'chat_link', 'due_at', 'answer', 'needs_you', 'answered_at', 'job', 'run_at', 'claimed_at'];

const wrong = (error) => ({ error, code: 'invalid_input' });
const text = (value, max) => (typeof value === 'string' && value.trim() && value.trim().length <= max ? value.trim() : null);
/** A time with its offset, or null. */
const exactTime = (value) => (EXACT_TIME.test(String(value)) && !Number.isNaN(new Date(value).getTime()) ? new Date(value) : null);
const lateBefore = (now) => new Date(now.getTime() - LATE_AFTER_MS);
const open = (conn) => conn('agent_checks').whereNull('done_at');
const waitsOnOwner = (now) => (q) => q.where((late) => late.whereNull('answer').where('due_at', '<', lateBefore(now)))
  .orWhere((said) => said.whereNotNull('answer').where('needs_you', true));

/** The owner's checks: `needsYou` (late, or an answer that needs him), `waiting`, and `answered` in the last two weeks. */
async function list(technicianId, now = new Date()) {
  const [needsYou, waiting, answered] = await Promise.all([
    open(db).where({ technician_id: technicianId }).where(waitsOnOwner(now)).orderBy('due_at').limit(MAX_ROWS).select(FIELDS),
    open(db).where({ technician_id: technicianId }).whereNull('answer').where('due_at', '>=', lateBefore(now)).orderBy('due_at').limit(MAX_ROWS).select(FIELDS),
    db('agent_checks').where({ technician_id: technicianId }).where('answered_at', '>=', new Date(now.getTime() - ANSWER_SHOWS_MS))
      .where((q) => q.where('needs_you', false).orWhereNotNull('done_at')).orderBy('answered_at', 'desc').limit(MAX_ROWS).select(FIELDS),
  ]);
  return { needsYou, waiting, answered };
}

/** Whether any check waits on the owner: the bell in Agents stays on while one does. */
async function anyWaitsOnOwner(technicianId, conn = db, now = new Date()) {
  return Boolean(await open(conn).where({ technician_id: technicianId }).where(waitsOnOwner(now)).first('id'));
}

/** The owner read it: it leaves "Waiting". A repeating job a session is working on stays, or nobody would hear that it stopped.
 * `shown` is the answered_at his screen had (null for none): an answer saved since then stays until he has seen it. A job must say. */
async function putAway(technicianId, id, shown) {
  const seen = shown ? new Date(shown) : null;
  if (seen && Number.isNaN(seen.getTime())) return false;
  return UUID.test(String(id)) && (await open(db).where({ id, technician_id: technicianId })
    .whereRaw('NOT (job IS NOT NULL AND claimed_at IS NOT NULL AND answer IS NULL)')
    .where((q) => (shown === undefined ? q.whereNull('job') : q.where({ answered_at: seen }))).update({ done_at: new Date() })) > 0;
}

/** The late ones for the Morning Ops email, or null. */
async function lateSection(conn, now) {
  try {
    const rows = await open(conn).whereNull('answer').where('due_at', '<', lateBefore(now)).orderBy('due_at').limit(6).select('what', 'chat');
    return rows.length ? { title: 'NO ANSWER YET', lines: rows.map(({ what, chat }) => `${what} (${chat})`), need: 'missed' } : null;
  } catch (err) {
    logger.warn(`[agent-checks] not read: ${err?.code || err?.name || 'error'}`);
    return { title: 'NO ANSWER YET', lines: ['The checks chats promised could not be read.'], need: 'broken' };
  }
}

async function promise(actor, { what, due_at: dueAt, chat, chat_link: link }) {
  const row = { what: text(what, 200), chat: text(chat, 80), chat_link: link || null };
  if (!row.what || !row.chat) return wrong('Say what you will check (200 characters) and the name of this chat (80).');
  if (link && !(CHAT_LINK.test(link) && link.length <= 200)) return wrong('chat_link must be this chat\'s claude.ai address.');
  const due = exactTime(dueAt);
  const ahead = due ? due.getTime() - Date.now() : NaN;
  if (!(ahead > 0 && ahead <= FURTHEST_MS)) return wrong('due_at must be a time ahead of now, within 180 days, with its offset, such as 2027-01-05T06:45:00-05:00.');
  const [saved] = await db('agent_checks').insert({ ...row, technician_id: actor.id, due_at: due }).returning('id');
  return { saved: true, id: saved.id, next: 'Put this id in the scheduled task that does the check, so its answer can be saved with answer_check.' };
}

async function answer(actor, { id, answer: said, needs_you: needsYou, start }) {
  const words = text(said, 600);
  if (!UUID.test(String(id)) || !words || typeof needsYou !== 'boolean') return wrong('Give the id promise_check gave, the answer (600 characters) and needs_you as true or false.');
  // A repeating job's report comes only from the session that has the run.
  const saved = await db('agent_checks').where({ id, technician_id: actor.id })
    .where((q) => q.whereNull('job').orWhere('claimed_by', String(start || '')))
    .update({ answer: words, needs_you: needsYou, answered_at: new Date(), done_at: null });
  if (!saved) return { error: 'There is no check with that id that you can answer. Use list_checks. A repeating job\'s run also needs the start that took it.', code: 'not_found' };
  // Loaded here: the bell reads this file to know what still waits.
  const bell = require('./intelligence-bar/approvals-bell');
  await (needsYou ? bell.ring(actor.id, `${id}:${Date.now()}`) : bell.settle(actor.id));
  return { saved: true, next: 'The owner reads it in the portal under Agents.' };
}

const input = (properties, required) => ({ type: 'object', properties, required, additionalProperties: false });
const TOOLS = [
  {
    name: 'promise_check',
    description: 'Save a check you told the owner you will do later ("I will look tomorrow and tell you"). Use it each time you schedule one. He sees it in the portal under Agents and does not reopen chats. Tells nobody else and changes no record.',
    inputSchema: input({
      what: { type: 'string', maxLength: 200, description: 'What you will check, as a plain question he would ask, such as "Did Tuesday\'s route save?"' },
      due_at: { type: 'string', description: 'When, with its offset, such as 2027-01-05T06:45:00-05:00.' },
      chat: { type: 'string', maxLength: 80, description: 'The name of this chat.' },
      chat_link: { type: 'string', maxLength: 200, description: 'This chat\'s claude.ai address.' },
    }, ['what', 'due_at', 'chat']),
    run: promise,
  },
  {
    name: 'answer_check',
    description: 'Save what you found for a check from promise_check. The owner reads this and not the chat, so it must be the whole answer in plain words.',
    inputSchema: input({
      id: { type: 'string', description: 'The id promise_check gave.' },
      answer: { type: 'string', maxLength: 600, description: 'What you found. Say what you did not check too.' },
      needs_you: { type: 'boolean', description: 'true only when he must decide or do something.' },
      start: { type: 'string', maxLength: 20, description: 'Only for a repeating job: the Start code you gave start_job.' },
    }, ['id', 'answer', 'needs_you']),
    run: answer,
  },
  {
    name: 'list_checks',
    description: 'The checks chats promised the owner: late or needing him, still ahead, and answered in the last two weeks, each with its id.',
    inputSchema: input({}, []),
    run: (actor) => list(actor.id),
  },
];

module.exports = { exactTime, list, anyWaitsOnOwner, putAway, lateSection, TOOLS };
