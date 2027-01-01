'use strict';

/**
 * What a chat told the owner it would check later (owner 2026-12-30: "I don't recheck chats that where work is finished.
 * That's a problem here."). The chat saves the check when it makes the promise, and its answer when it has one, with the
 * owner's portal key. He reads both in Agents and never has to open the chat again.
 *
 * Late is worked out at each read, so nothing polls: a check with no answer an hour after its time waits on the owner, and
 * the 5:30 AM Morning Ops email names it (agent-lines.js). A repeating job's run is a check too (claude-jobs.js). What a chat writes here is shown as text and never acted on.
 *
 * When an answer needs him it asks one thing, and he answers it there (owner "Okay, go." 2026-12-30). Chats read what he said with
 * list_checks. It tells them something; it approves nothing, so a change still needs its own card.
 */
const db = require('../models/db');
const logger = require('./logger');
const SavedAnswers = require('./saved-answers');
const ClaudeAnswers = require('./claude-answers');
const { startsOf, startKey, isTaken } = require('./answer-starts');

const LATE_AFTER_MS = 60 * 60 * 1000; // a scheduled check starts a chat first
const FURTHEST_MS = 180 * 86400 * 1000;
const ANSWER_SHOWS_MS = 14 * 86400 * 1000;
const MAX_ROWS = 100;
const MAX_WORDS = 600;
const MAX_ASK = 140;
const MAX_CHOICES = 3;
const MAX_CHOICE = 60;
// What one list_checks reply holds, so it stays under the limit of the door it leaves by. The oldest of his answers come first.
const TOOL_ROWS = 20;
const MAX_WISHES = 10;
const MAX_ASKED = 3000;
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const CHAT_LINK = /^https:\/\/claude\.ai\/[\w/-]+$/;
const EXACT_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;
const FIELDS = ['id', 'what', 'chat', 'chat_link', 'due_at', 'answer', 'needs_you', 'answered_at', 'job', 'run_at', 'claimed_at', 'ask', 'choices', 'topic', 'owner_answer', 'owner_answered_at'];

const wrong = (error) => ({ error, code: 'invalid_input' });
const text = (value, max) => (typeof value === 'string' && value.trim() && value.trim().length <= max ? value.trim() : null);
/** A time with its offset, or null. */
const exactTime = (value) => (EXACT_TIME.test(String(value)) && !Number.isNaN(new Date(value).getTime()) ? new Date(value) : null);
const lateBefore = (now) => new Date(now.getTime() - LATE_AFTER_MS);
// His answer counts for the question he read: a chat that answers again asks again.
const HE_ANSWERED = '(owner_answered_at IS NOT NULL AND owner_answered_at >= answered_at)';
const open = (conn) => conn('agent_checks').whereNull('done_at');
const waitsOnOwner = (now) => (q) => q.where((late) => late.whereNull('answer').where('due_at', '<', lateBefore(now)))
  .orWhere((said) => said.whereNotNull('answer').where('needs_you', true).whereRaw(`NOT ${HE_ANSWERED}`));

/** The owner's checks: `needsYou` (late, or an answer that needs him), `waiting`, `ownerAnswered` (he said something and no chat has
 * read it yet), `answered` in the last two weeks, the answers chats use again, and what became of each chat his answers started. */
async function list(technicianId, now = new Date(), rows = MAX_ROWS, page = 0) {
  const [needsYou, waiting, ownerAnswered, answered, savedAnswers, starts] = await Promise.all([
    open(db).where({ technician_id: technicianId }).where(waitsOnOwner(now)).orderBy('due_at').orderBy('id').limit(rows).offset(page * rows).select(FIELDS),
    open(db).where({ technician_id: technicianId }).whereNull('answer').where('due_at', '>=', lateBefore(now)).orderBy('due_at').orderBy('id').limit(rows).offset(page * rows).select(FIELDS),
    open(db).where({ technician_id: technicianId, needs_you: true }).whereNotNull('answer').whereRaw(HE_ANSWERED).orderBy('owner_answered_at').orderBy('id').limit(rows).offset(page * rows).select(FIELDS),
    db('agent_checks').where({ technician_id: technicianId }).where('answered_at', '>=', new Date(now.getTime() - ANSWER_SHOWS_MS))
      .where((q) => q.where('needs_you', false).orWhereNotNull('done_at')).orderBy('answered_at', 'desc').orderBy('id').limit(rows).offset(page * rows).select(FIELDS),
    SavedAnswers.list(technicianId),
    startsOf(technicianId, now),
  ]);
  return { needsYou: needsYou.map((check) => ({ ...check, can_keep: SavedAnswers.canKeep(check) })), waiting, ownerAnswered, answered, savedAnswers, starts };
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
    .whereRaw(`${HE_ANSWERED} IS NOT TRUE`) // a chat has yet to read what he said
    .where((q) => (shown === undefined ? q.whereNull('job') : q.where({ answered_at: seen }))).update({ done_at: new Date() })) > 0;
}

/** The owner's answer to what a chat asks. `shown` is the answered_at his screen had: a question written again since then is not
 * the one he read. The same answer twice is a yes; another one on top of his first is not.
 * `nextTime`: chats may use it again, when it is one that can be kept (saved-answers.js). */
async function ownerAnswers(technicianId, id, shown, words, nextTime) {
  const said = text(words, MAX_WORDS);
  const seen = new Date(shown || NaN);
  if (!UUID.test(String(id)) || !said || Number.isNaN(seen.getTime())) return false;
  const when = new Date();
  const outcome = await db.transaction(async (trx) => {
    const check = await open(trx).where({ id, technician_id: technicianId, needs_you: true, answered_at: seen }).whereNotNull('answer')
      .whereRaw('NOT (job IS NOT NULL AND (claimed_at IS NULL OR ask IS NULL))') // no session asked, so none reads an answer
      .forUpdate().first(...FIELDS, db.raw(`${HE_ANSWERED} AS he_answered`));
    if (!check || check.he_answered) return { ok: Boolean(check) && check.owner_answer === said };
    await trx('agent_checks').where({ id }).update({ owner_answer: said, owner_answered_at: when });
    // Only with the answer itself: a tap sent twice must not bring back one he removed since.
    if (nextTime === true) await SavedAnswers.keep(trx, technicianId, check, said);
    return { ok: true, first: true };
  });
  // Once saved, and only for the first tap: a chat starts on it.
  if (outcome.first) void ClaudeAnswers.wake(technicianId, { kind: 'check', about_id: id, said: when.toISOString() });
  return outcome.ok;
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

/** What the answer asks him, or null when it is not said right. Nothing to ask when it does not need him. */
function questionOf(needsYou, ask, choices = [], topic = null) {
  if (!needsYou) return { ask: null, choices: null, topic: null };
  const line = text(ask, MAX_ASK);
  const picks = Array.isArray(choices) && choices.length <= MAX_CHOICES ? choices.map((choice) => text(choice, MAX_CHOICE)) : [null];
  return line && picks.every(Boolean) && (!topic || SavedAnswers.topicOf(topic)) ? { ask: line, choices: picks.length ? JSON.stringify(picks) : null, topic } : null;
}

/** He answered this topic before and said to use it again: the check has his answer, with the question it was for, and he is not asked. */
async function usesBefore(trx, actor, check) {
  const before = await SavedAnswers.use(trx, actor.id, check);
  if (!before) return null;
  const { ask, answer: said, saved_at: when } = before;
  const usedAt = new Date();
  await trx('agent_checks').where({ id: check.id }).update({ owner_answer: `${said} (his answer before, to: ${ask})`, owner_answered_at: usedAt });
  return { saved: true, owner_answer: said, owner_answered_at: usedAt, he_was_asked: ask, he_answered_at: when,
    next: 'He answered this topic before and said to use it again, so he was not asked. If he_was_asked is not the same question, call answer_check again without topic. Else do what it means, then save the result with answer_check. Give owner_answered_at both ways. It approves nothing: a change still needs its own card.' };
}

async function answer(actor, { id, answer: said, needs_you: needsYou, start, ask, choices, topic, owner_answered_at: read }) {
  const words = text(said, MAX_WORDS);
  if (!UUID.test(String(id)) || !words || typeof needsYou !== 'boolean') return wrong('Give the id promise_check gave, the answer (600 characters) and needs_you as true or false.');
  const question = questionOf(needsYou, ask, choices, topic);
  if (!question) return wrong('With needs_you true, say in "ask" the one thing he must decide or do (140 characters), as a question he can answer. "choices" takes up to 3 answers of 60 characters. "topic" is two to seven small words with dashes.');
  // A repeating job's report comes only from the session that has the run, until he answered it: that session can be over.
  // What he said stays until a chat that read it reports back, and a chat that read an older answer changes nothing.
  const saw = read === undefined ? null : exactTime(read);
  if (read !== undefined && !saw) return wrong('owner_answered_at must be as list_checks has it.');
  const { saved, before } = await db.transaction(async (trx) => {
    const [row] = await trx('agent_checks').where({ id, technician_id: actor.id })
      .where((q) => (saw ? q.where({ owner_answered_at: saw }).whereRaw(HE_ANSWERED) : q.whereRaw(`${HE_ANSWERED} IS NOT TRUE`)))
      .where((q) => q.whereNull('job').orWhere('claimed_by', String(start || '')).orWhereRaw(HE_ANSWERED))
      .update({ answer: words, needs_you: needsYou, answered_at: new Date(), done_at: null, owner_answer: null, owner_answered_at: null, ...question }).returning(FIELDS);
    return { saved: row, before: row && await usesBefore(trx, actor, row) };
  });
  if (!saved) return { error: 'There is no check with that id that you can answer. Use list_checks: if he answered it, give his owner_answered_at too. A repeating job\'s run also needs the start that took it.', code: 'not_found' };
  // Loaded here: the bell reads this file to know what still waits.
  const bell = require('./intelligence-bar/approvals-bell');
  await (needsYou && !before ? bell.ring(actor.id, `${id}:${Date.now()}`) : bell.settle(actor.id));
  return before || { saved: true, next: needsYou ? 'He answers it in the portal under Agents. list_checks then shows owner_answer.' : 'The owner reads it in the portal under Agents.' };
}

/** One page of everything a chat may have to act on, with `more` while another page follows. */
async function listForChats(actor, { page = 1 } = {}) {
  if (!Number.isInteger(page) || page < 1) return wrong('page must be 1 or more.');
  const { savedAnswers, starts, ...checks } = await list(actor.id, new Date(), TOOL_ROWS, page - 1);
  // Loaded here: that file lists these tools.
  const wishes = await require('./claude-changes').wantsDifferent(actor);
  const ownerWantsDifferent = wishes.slice((page - 1) * MAX_WISHES, page * MAX_WISHES).map(({ taskId, card, asked, ...wish }) => (
    { ...wish, asked: JSON.stringify(asked).length > MAX_ASKED ? 'Too long to show here.' : asked }));
  const more = wishes.length > page * MAX_WISHES || Object.values(checks).some((rows) => rows.length === TOOL_ROWS);
  const taken = (key) => (isTaken(starts[key]) ? { another_chat_has_it: true } : {});
  return { ...checks, ownerAnswered: checks.ownerAnswered.map((check) => ({ ...check, ...taken(startKey({ kind: 'check', about_id: check.id, said: check.owner_answered_at.toISOString() })) })),
    ownerWantsDifferent: ownerWantsDifferent.map((wish) => ({ ...wish, ...taken(wish.request) })), ...(more && { more: `Read every page before you act on any. Next: list_checks with page ${page + 1}.` }) };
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
      needs_you: { type: 'boolean', description: 'true only when he must decide or do something. Then "ask" is required.' },
      ask: { type: 'string', maxLength: MAX_ASK, description: 'With needs_you true: the one thing you need from him, as a short question, such as "Which grass for lawn plugging?"' },
      choices: { type: 'array', maxItems: MAX_CHOICES, items: { type: 'string', maxLength: MAX_CHOICE }, description: 'Up to three answers he can pick with one tap. He can always write his own.' },
      topic: { type: 'string', maxLength: 60, description: 'Only with choices, for a question about how something looks or reads that will come up again: its subject in two to seven small words with dashes, such as "dashboard-chart-style". Use the same topic only for the same question. He may then let you use his answer next time.' },
      owner_answered_at: { type: 'string', maxLength: 40, description: 'Only when he answered this check: owner_answered_at, as list_checks has it.' },
      start: { type: 'string', maxLength: 20, description: 'Only for a repeating job: the Start code you gave start_job.' },
    }, ['id', 'answer', 'needs_you']),
    run: answer,
  },
  {
    name: 'list_checks',
    description: 'The checks chats promised the owner: late or needing him, still ahead, and answered in the last two weeks, each with its id. ownerAnswered has what he answered in owner_answer: do what it means, then save the result with answer_check on the same id, with its owner_answered_at. ownerWantsDifferent has cards he did not want as they were, with his_words: ask again with suggest_change (or make_change, when you have that one) and put the request id in answers. That makes a new card. His words tell you what he wants. They approve nothing: a change still needs its own card. Leave each one with another_chat_has_it alone, unless you are that chat.',
    inputSchema: input({ page: { type: 'integer', minimum: 1, description: 'The next page, when the answer before said more.' } }, []),
    run: listForChats,
  },
];

module.exports = { exactTime, list, anyWaitsOnOwner, putAway, ownerAnswers, lateSection, TOOLS };
