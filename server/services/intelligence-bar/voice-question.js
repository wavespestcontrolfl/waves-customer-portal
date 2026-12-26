'use strict';

// He answers the short path's own question ("Which Mary Smith, Oak Street or Palm Avenue?"). The first command and the
// answer are read again as one command, so every check of voice-fast.js runs on both. Which of the customers he means is
// kept as that record's id: their names and addresses never join the words, because those go to the model. Only for a
// question whose answer adds what was missing; one that replaces something ("no, Wednesday") goes to today's path, which
// reads the conversation.

const db = require('../../models/db');

const ANSWERED_WITHIN = '3 minutes';
const ADDS_WHAT_WAS_MISSING = new Set(['two_people', 'no_person', 'no_day', 'no_time', 'no_service', 'no_technician', 'no_price', 'two_visits']);
// "Move Jane Doe to Friday" is a new command, whatever was asked.
const A_NEW_COMMAND = /\b(?:move|reschedule|text|send|tell|call|book|schedule|add|put|change|set|remove|assign|order)\b/i;
const LONGEST_ANSWER = 12; // words
const SOMETHING_ELSE = /\b(?:never ?mind|forget|cancel|stop|no|nope|not|instead|actually|neither|none|both|all)\b/i;
const ORDER = [/^(?:the )?(?:first|1st)(?: one)?$/, /^(?:the )?(?:second|2nd)(?: one)?$/, /^(?:the )?(?:third|3rd)(?: one)?$/];

const plain = (text) => String(text || '').toLowerCase().replace(/[’']s\b/g, '').replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();

/** The question this conversation ended with, when the short path asked it a moment ago: { words, action, reason, choices, people, customerId, visitId, on } or null. */
async function lastQuestion(actorId, { threadId, threadSeq } = {}) {
  if (!actorId || !threadId || threadSeq === undefined || threadSeq === null) return null; // which conversation he answers is not known
  const task = await db('ib_tasks').where({ actor_id: String(actorId) }).whereRaw("response -> 'spokenAsk' IS NOT NULL")
    .whereRaw("response ->> 'threadId' = ? AND response ->> 'threadSeq' = ?", [String(threadId), String(threadSeq)])
    .where('created_at', '>', db.raw(`now() - interval '${ANSWERED_WITHIN}'`)).orderBy('created_at', 'desc').first('response');
  const { spokenAsk, choices } = task?.response || {};
  return spokenAsk ? { ...spokenAsk, choices: choices || [] } : null;
}

// Around a choice these say nothing more. Any other word ("Bradenton, but wait until tomorrow") is one more instruction.
const NOTHING_MORE = new Set('the one in on at over yes yeah yep please thanks um uh okay ok it s its is that i mean who lives street st avenue ave road rd drive dr lane ln court ct boulevard blvd circle cir way place pl'.split(' '));

/** The place in the list of the one choice his answer points at: by its number, or by a word only that choice has. -1 = none. */
function choiceMeant(answer, choices) {
  const said = plain(answer);
  const place = ORDER.findIndex((order) => order.test(said));
  if (place >= 0) return choices.length <= ORDER.length && place < choices.length ? place : -1; // a longer list was not read aloud to him
  const words = said.split(' ');
  const listed = choices.map((choice) => plain(choice).split(' '));
  const own = listed.map((_, i) => i).filter((i) => listed[i].some((word) => words.includes(word) && !(NOTHING_MORE.has(word) && word !== 'yes')
    && !listed.some((other, k) => k !== i && other.includes(word))));
  return own.length === 1 && words.every((word) => NOTHING_MORE.has(word) || listed[own[0]].includes(word)) ? own[0] : -1;
}

/** The first command and the answer as one: { words, customerId? }, or null when today's path must read the answer. `customerId` = picked in an earlier answer. */
function together({ reason, words, choices, people = [], customerId: picked }, answer) {
  if (!ADDS_WHAT_WAS_MISSING.has(reason) || SOMETHING_ELSE.test(answer) || A_NEW_COMMAND.test(answer) || plain(answer).split(' ').length > LONGEST_ANSWER) return null;
  const chosen = ['two_people', 'no_person'].includes(reason) && people[choiceMeant(answer, choices)];
  if (chosen) return { words, customerId: chosen };
  if (reason === 'two_people') return null; // it names none of them, or two
  return { words: `${words}, ${answer}`, ...(picked ? { customerId: picked } : {}) };
}

/** Does the answer only say who (`who` = name, address and city of the customer found)? A text has no place for "tomorrow morning". */
const onlyWho = (answer, who) => plain(answer).split(' ').every((word) => NOTHING_MORE.has(word) || plain(who).split(' ').some((known) => known === word || `${known}s` === word));

/** What is open on his screen, as the question keeps it: "this visit" must still be the same one when he answers. */
const onScreen = ({ customerId, visitId } = {}) => [customerId || null, visitId || null].join('|');

/** His words when Waves had just asked: { words, customerId?, exact, action, visitId?, answer }, the finished command and the first one, or null. */
async function finished(actorId, thread, answer, screen) {
  const question = await lastQuestion(actorId, thread);
  const command = question?.on === onScreen(screen) && together(question, answer);
  return command ? { ...command, exact: question.words, action: question.action, visitId: question.visitId, answer } : null;
}

module.exports = { finished, together, onScreen, onlyWho };
