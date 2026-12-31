'use strict';

/**
 * A command spoken into the glasses (owner 2026-12-21, GATE_GLASSES_COMMANDS). The Intelligence Bar does the work: the
 * words go through the same function as POST /query, with the same tools, as spoken words, so every change is a card.
 * Owner 2026-12-24: "the glasses should have all the functionality of the intelligence bar, and when we add capability
 * to either, they both get the updates". So no list of abilities here, and nothing that takes a tool away.
 *
 * What is this file's own: a bare "undo" (glasses-undo.js), which sentence is said aloud, how a card may be confirmed, the
 * money of a long answer, and the log. It never logs the words, and returns them only to the iPhone that sent them late
 * (glasses-late-words.js).
 */
const db = require('../models/db');
const logger = require('./logger');
const Spend = require('./intelligence-bar/voice-spend');
const Wallet = require('./intelligence-bar/spoken-wallet');
const { UUID_RE } = require('./intelligence-bar/task-context');
const { etDateString } = require('../utils/datetime-et');
const { barAuthorization } = require('./glasses-pass');
const Late = require('./glasses-late-words');
const { readSos, answerSos } = require('./glasses-sos');
const { glassesPressFinishLive, glassesSosLive } = require('../config/feature-gates');
const Undo = require('./glasses-undo');

const FULL_LANE = 'glasses_full_bar';
const KEPT_FOR_SHORT_PATH_USD = 2;
const ANSWERS_WITHIN = '3 minutes';
const PRESS_WITHIN = '60 seconds'; // the phone gives him 15 seconds after the sentence; this is the server's own limit
const PRESS_ANSWER_MS = 3500; // the phone waits 5 seconds for the answer to a press; finishing a visit can take longer
const LONGEST_SAID = 300;
const CHOICES_SAID = 3;

const SAY = {
  onPhone: "It's on your phone.",
  card: 'It waits on your phone.',
  whichCustomer: 'More than one customer fits. Pick one on your phone.',
  limit: 'That one needs your phone.',
  repeat: 'I have that one already. Look at your phone.',
  late: 'That came too late. Say it again.',
  failed: 'That did not work. Look at your phone.',
  later: "That takes longer. I'll send it to your phone.",
  done: 'Done.',
  working: 'Working on it. Your phone tells you if something goes wrong.',
  notDone: 'That did not go through. Look at your phone.',
  notSure: 'I could not check that. Look at your phone.',
};

/** What is said before pressing twice confirms the card (owner "Yes." 2026-12-28), or null: it waits on the phone. The card's own
 * words decide (plain-card.js `aloud`): a card without them, or a second card beside it, never takes a press. */
const pressWords = (cards) => (cards.length === 1 && takesPress(cards[0].tool) && cards[0].contract?.plain?.aloud) || null;
/** A change marked `press_with_own_gate` (action-policy.json) takes the press whenever its own switch is on, without the one for
 * finishing visits (owner "Don't have it switched off." 2026-12-28, "on my way"): its switch off, there is no such card. */
const takesPress = (tool) => glassesPressFinishLive() || require('./intelligence-bar/action-registry').actions.get(tool)?.press_with_own_gate === true;

// ── What is said aloud ──────────────────────────────────────────────

const orList = (items) => (items.length > 1 ? `${items.slice(0, -1).join('; ')}; or ${items[items.length - 1]}` : items[0]);
/** One question and nothing before it: "I moved the visit. Anything else?" is a claim. */
const ONLY_ASKS = /^(?:which|what|who|whose|when|where|how|do|does|did|is|are|was|should|shall|can|could|would|will)\b[^.!?]*\?$/i;

/** Whether a line of the full bar may be said: every tool behind it worked and is marked for that (action-policy.json,
 * say_aloud). Looking for a tool, offering choices, or a change that still needs something (asks_aloud) looks nothing up:
 * then only a question is said, never a claim. */
function mayBeSaid(payload, line) {
  const { actions, DISCOVERY_TOOL } = require('./intelligence-bar/action-registry');
  const { OFFER_CHOICES_TOOL_NAME } = require('./intelligence-bar/choice-tools');
  const steps = payload.toolActivity.filter((step) => step.tool !== DISCOVERY_TOOL.name);
  const asking = (step) => glassesPressFinishLive() && actions.get(step.tool)?.asks_aloud === true;
  if (!steps.every((step) => asking(step) || (step.status === 'done' && actions.get(step.tool)?.say_aloud === true))) return false;
  return (!steps.some(asking) && steps.some((step) => step.tool !== OFFER_CHOICES_TOOL_NAME)) || ONLY_ASKS.test(line);
}

/** The first line of a full answer when it is one sentence for the ear, else null. Never a cut sentence. */
function firstSentence(text) {
  const line = String(text || '').trim().split('\n')[0].replace(/[*_`#]/g, '').trim();
  // A table, a list or "Here it is:" is not for the ear. "4:30" is.
  const plain = !/\||^[-•\d]+[.)]?\s|:(?!\d)/.test(line) && /[A-Za-z].*[.!?]$/.test(line);
  return plain && line.length <= LONGEST_SAID ? line : null;
}

function cardAnswer(payload) {
  const cards = payload.pendingActions;
  const [card] = cards;
  const aloud = pressWords(cards);
  const label = card.contract?.plain?.title || card.contract?.action_label;
  const what = payload.voiceFast ? payload.response.replace(/ Nothing changes until you confirm\.$/, '') : label && `${label.replace(/[.?!]$/, '')}.`;
  const say = cards.length > 1 ? `${cards.length} changes wait on your phone.` : [what, SAY.card].filter(Boolean).join(' ');
  return { outcome: 'card', say: aloud || say, ends: aloud ? 'press' : 'phone', cardId: card.id, cardHash: card.contract_hash, action: card.tool };
}

/** The short path's own question, with its choices when there are few enough to hear. */
const shortQuestion = ({ response, choices }) => ({ outcome: 'asked', asksAloud: true,
  say: choices?.length && choices.length <= CHOICES_SAID ? `${response} ${orList(choices)}?` : response });

function fullAnswer(payload) {
  // Without tool steps it is not an answer of the bar's model (a refused page record, a request that runs already).
  if (!Array.isArray(payload.toolActivity)) return { outcome: 'on_phone', say: SAY.onPhone };
  const action = payload.toolActivity[0]?.tool;
  const line = firstSentence(payload.response);
  if (!line || !mayBeSaid(payload, line)) return { outcome: 'on_phone', say: SAY.onPhone, action };
  return { outcome: 'answered', say: line, asksAloud: line.endsWith('?'), action };
}

/** The bar's answer as { outcome, say, ends, asksAloud, ... }. Sentences made by code, or a marked answer's first one. */
function spokenAnswer(payload, status = 200) {
  const answer = answerFor(payload, status);
  // What he did not hear in full is on the phone; a question or an answer he heard ends there.
  return { ends: ['asked', 'answered'].includes(answer.outcome) ? null : 'phone', ...answer };
}

function answerFor(payload, status) {
  if (status >= 400 || !payload || payload.modelFailure) return { outcome: 'failed', say: SAY.failed };
  if (payload.spokenLimit) return { outcome: 'limit', say: SAY.limit };
  if (payload.pendingActions?.length) return cardAnswer(payload);
  if (payload.taskState === 'needs_information') return { outcome: 'on_phone', say: SAY.whichCustomer };
  return payload.voiceFast ? shortQuestion(payload) : fullAnswer(payload);
}

// ── The run ─────────────────────────────────────────────────────────

/** The conversation, when he answers a question he just heard. Every other command starts a new one, a late one always. */
async function conversation(passId, seq, lateFrom) {
  if (lateFrom) return {};
  const last = await db('glasses_commands').where({ pass_id: passId }).where('seq', '<', seq).orderBy('seq', 'desc')
    .first('task_id', 'asked_aloud', db.raw(`created_at > now() - interval '${ANSWERS_WITHIN}' AS recent`));
  if (!last?.asked_aloud || !last.recent) return {};
  const saved = (await db('ib_tasks').where({ id: last.task_id }).first('response'))?.response;
  return saved ? { conversationHistory: asHeard(saved), thread_id: saved.threadId, thread_seq: saved.threadSeq } : {};
}

/** What he said in it, oldest first. The bar can add a line of its own under his words. */
const hisWords = ({ conversationHistory: turns = [] }) => turns.filter(({ role, content }) => role === 'user' && typeof content === 'string').map(({ content }) => content.split('\n')[0]);

/** The saved turns, with the choices he heard after the question, in that order: "the second one" means one of them. */
function asHeard({ conversationHistory: turns = [], ...saved }) {
  const last = turns[turns.length - 1];
  if (!saved.voiceFast || !last) return turns;
  return [...turns.slice(0, -1), { ...last, content: last.content.replace(saved.response, () => shortQuestion(saved).say) }];
}

/** The part of a request the bar reads. `spokenBudget` is asked before the long, dearer path may start; `spokenEarlier` =
 * { at, visitId } of late words: few changes may be proposed (glasses-late-words.js), and the stop he is at now stays out of
 * it; `spokenPhotoAt` = when he took his last photo at this visit, null for none (photo-label-tools.js). */
function barRequest(holder, body, { spokenBudget, spokenEarlier = null, spokenPhotoAt = null } = {}) {
  return { body, headers: { authorization: barAuthorization(holder) }, params: {}, query: {}, get: () => undefined,
    technician: holder.tech, technicianId: holder.tech.id, techRole: holder.tech.role, spokenBudget, spokenEarlier, spokenPhotoAt };
}

/** Runs one of the bar's handlers and returns what it answered: { status, body }. */
function answerOf(handler, req) {
  return new Promise((resolve, reject) => {
    const res = { headersSent: false, statusCode: 200, set: () => res, setHeader: () => res, getHeader: () => undefined,
      status(code) { res.statusCode = code; return res; },
      json(body) { res.headersSent = true; resolve({ status: res.statusCode, body }); return res; } };
    Promise.resolve(handler(req, res, reject)).catch(reject);
  });
}

async function tellLimitReached() {
  await require('./admin-alert-compose').raiseAdminAlert('llm_cost', {
    area: 'System', action: 'use the phone for long glasses questions', why: `this month's $${Spend.MONTHLY_LIMIT_USD} for the glasses is nearly used`, severity: 'needs-you',
    link: '/admin/dispatch', subject: { type: 'check', id: 'glasses-commands-limit' }, doneWhen: 'spend_reviewed', who: 'person',
  }, { detail: 'Long answers from the glasses are off until next month. Short commands (move, book, stock, gate codes) still work, and Ask Waves on the phone is not affected.',
    dedupeKey: `glasses-commands-limit:${etDateString(new Date()).slice(0, 7)}` })
    .catch((err) => logger.warn(`[glasses-commands] limit notice not saved (${err.code || err.name || 'error'})`));
}

/** A technician's bar saves nothing of its own and asks for no money. So the money is set aside here first, and the answer is
 * kept, for the page to open and for his next words to follow. */
async function askTechnicianBar(holder, body, wallet, ask) {
  if (!await Spend.openWallet(wallet, null)) return null; // wallet.refused says why
  const answered = await ask().catch((err) => { // no money for the next round: the cards made before it still wait
    if (!err.notSent) throw err;
    return { status: 200, body: { response: Wallet.whyStopped(err), spokenLimit: true, pendingActions: wallet.cards.map((id) => ({ id })) } };
  });
  if (answered.status >= 400) return answered;
  const taskId = await require('./intelligence-bar/tasks').keep({ actorId: holder.tech.id, sessionId: holder.passId, requestKey: body.request_key,
    request: { prompt: body.prompt, context: 'tech', dictation_used: true }, response: answered.body })
    .catch((err) => logger.warn(`[glasses-commands] answer not kept (${err.code || err.name || 'error'})`)); // he still hears it
  wallet.taskId = taskId; // where the phone finds the cards made before the money ran out
  return { ...answered, body: { ...answered.body, taskId } };
}

/** The words through the bar. A long answer pays for each step before it (voice-spend.js) and ends where the money does. */
async function askBar(holder, body, wallet, spoken) {
  const { queryHandler } = require('../routes/admin-intelligence-bar');
  try {
    const ask = () => answerOf(queryHandler, barRequest(holder, body, { ...spoken, spokenBudget: (taskId) => Spend.openWallet(wallet, taskId) }));
    const answered = await Wallet.within(wallet, () => (holder.tech.role === 'technician' ? askTechnicianBar(holder, body, wallet, ask) : ask()));
    if (!wallet.refused) return answered;
  } catch (err) {
    if (!wallet.refused) throw err;
  } finally {
    await Spend.closeWallet(wallet).catch((err) => logger.warn(`[glasses-commands] cost not settled (${err.code || err.name || 'error'})`));
  }
  if (wallet.refused === 'limit') await tellLimitReached();
  return { status: 200, body: { spokenLimit: true, taskId: wallet.taskId } };
}

const repeatIt = (words, lateFrom) => ({ answer: { say: Late.sayAgain({ words, at: lateFrom }), ends: null, again: true } });

/** Late words that did not run: he hears them, and says them once more. */
async function sayAgain({ seq, words, lateFrom, startedAt, taskId = null }) {
  await db('glasses_commands').where({ seq }).update({ outcome: 'say_again', task_id: taskId, total_ms: Date.now() - startedAt });
  return repeatIt(words, lateFrom);
}

/** The same id once more: it runs nothing. When the answer "say it again" was lost on its way, he gets it now. */
async function hadAlready(holder, { id, words, lateFrom }) {
  const first = await db('glasses_commands').where({ pass_id: holder.passId, request_id: id }).first('outcome');
  return lateFrom && first?.outcome === 'say_again' ? repeatIt(words, lateFrom) : { answer: { say: Late.fromEarlier(lateFrom, SAY.repeat), ends: 'phone' } };
}

/** Whether late words came to nothing: they asked for a change that may not run late, or they need an answer from him. The
 * cards that were made on the way are taken back. */
async function cameTooLate(holder, earlier, { asksAloud }, cards = []) {
  if (!earlier.at || !(earlier.refused || asksAloud)) return false;
  for (const { id } of cards) await require('./intelligence-bar/pending-actions').cancelPendingAction(id, holder.tech.id);
  return true;
}

/** One command: { answer, seq, asksAloud }, `answer` = what the phone gets. A call for help also says what its notification
 * reads. `lateFrom` = when he said it, for one that had no signal: it answers no question asked since, and only a few
 * things may run (glasses-late-words.js). */
async function run(holder, { id, words, visitId, photoAt, lateFrom, place }) {
  const sos = glassesSosLive() ? readSos(words) : null; // before any model and any limit
  if (sos && !lateFrom) return answerSos(holder, sos, { id, words, visitId, place });
  const startedAt = Date.now();
  const [row] = await db('glasses_commands').insert({ pass_id: holder.passId, request_id: id }).onConflict(['pass_id', 'request_id']).ignore().returning('seq');
  if (!row) return hadAlready(holder, { id, words, lateFrom });
  if (!Late.mayRun({ words, visitId, at: lateFrom })) return sayAgain({ seq: row.seq, words, lateFrom, startedAt });
  if (Undo.asked(words)) {
    const undone = await Undo.answer(holder);
    await db('glasses_commands').where({ seq: row.seq }).update({ ...logged(undone), total_ms: Date.now() - startedAt });
    return { seq: row.seq, asksAloud: false, answer: { say: undone.say, ends: undone.ends } };
  }
  const earlier = { at: lateFrom, visitId };
  let answered = { status: 500, body: {} };
  let talk = {};
  const wallet = { lane: FULL_LANE, keepUsd: KEPT_FOR_SHORT_PATH_USD, cards: [] };
  try {
    talk = await conversation(holder.passId, row.seq, lateFrom);
    answered = await askBar(holder, { prompt: words, context: 'schedule', session_id: holder.passId, request_key: id,
      // Always, whatever the phone sends: this mark puts a card on every change (owner-direct.js, DICTATED WORDS).
      dictation_used: true,
      pageData: { route: '/admin/schedule', ...(visitId ? { appointment_id: visitId } : {}) }, ...talk }, wallet, { spokenEarlier: earlier, spokenPhotoAt: photoAt });
  } catch (err) {
    logger.error(`[glasses-commands] command failed (${err.code || err.name || 'error'})`);
  }
  const answer = await require('./glasses-answers').answerAloud(holder, answered, words, hisWords(talk))
    .catch((err) => logger.warn(`[glasses-commands] no sentence made (${err.code || err.name || 'error'})`)) || spokenAnswer(answered.body, answered.status);
  const taskId = answered.body.taskId || wallet.taskId;
  if (await cameTooLate(holder, earlier, answer, answered.body.pendingActions)) return sayAgain({ seq: row.seq, words, lateFrom, startedAt, taskId });
  await db('glasses_commands').where({ seq: row.seq }).update({ ...logged(answer), task_id: taskId, total_ms: Date.now() - startedAt });
  return { seq: row.seq, asksAloud: answer.asksAloud === true,
    answer: { say: Late.fromEarlier(lateFrom, answer.say), ends: answer.ends, ...(answer.cardId ? { cardId: answer.cardId, cardHash: answer.cardHash } : {}) } };
}

/** This answer goes to a phone that still waits. Only a question he hears may be answered by the next command. */
async function willBeHeard({ seq, asksAloud }) {
  if (asksAloud) await db('glasses_commands').where({ seq }).update({ asked_aloud: true });
}

const logged = ({ outcome, action = null, ends, cardId = null, cardHash = null }) => ({ outcome, action, ends, card_id: cardId, card_hash: cardHash,
  press_until: ends === 'press' ? db.raw(`now() + interval '${PRESS_WITHIN}'`) : null });

// ── Press twice = yes ───────────────────────────────────────────────

/** Yes to the newest command's card, once, in time, and only when this server marked it `press`. The phone decides none of it. */
async function press(holder, { cardId, cardHash }) {
  const [row] = await db('glasses_commands as c').where({ 'c.pass_id': holder.passId, 'c.card_id': cardId, 'c.card_hash': cardHash, 'c.ends': 'press' })
    .whereNull('c.pressed_at').where('c.press_until', '>', db.fn.now())
    .whereNotExists(db('glasses_commands as newer').where({ 'newer.pass_id': holder.passId }).whereRaw('newer.seq > c.seq').select(db.raw('1')))
    .update({ pressed_at: db.fn.now() }).returning(['seq', 'request_id', 'action']);
  if (!row || !takesPress(row.action)) return { done: false, say: SAY.notDone };
  const work = confirm(holder, row.seq, { cardId, cardHash });
  const late = new Promise((resolve) => { setTimeout(resolve, PRESS_ANSWER_MS).unref(); });
  const answer = await Promise.race([work, late]);
  if (answer) return answer;
  // He is told now, and hears of it again only when something went wrong.
  void work.then(({ done, say }) => done || tellPhone(holder, row.request_id, { body: say.replace(/ Look at your phone\.$/, ''), silent: false }))
    .catch((err) => logger.warn(`[glasses-commands] the phone was not told (${err.code || err.name || 'error'})`));
  return { done: true, say: SAY.working };
}

/** The card's change itself, and what is said about it. Never throws once it ran. */
async function confirm(holder, seq, { cardId, cardHash }) {
  let result = null;
  try {
    const { commitPendingAction } = require('../routes/admin-intelligence-bar');
    // No staff sign-in goes along: a card that needs one is never a `press` card.
    result = await commitPendingAction({ ...barRequest(holder, {}), headers: {} }, { id: cardId, contractHash: cardHash });
  } catch (err) {
    logger.error(`[glasses-commands] confirm failed (${err.code || err.name || 'error'})`);
  }
  const outcome = result?.body?.outcome || (result ? 'refused' : 'outcome_unknown');
  await db('glasses_commands').where({ seq }).update({ press_outcome: outcome })
    .catch((err) => logger.warn(`[glasses-commands] outcome not saved (${err.code || err.name || 'error'})`));
  const { aloud: trouble, said } = { said: SAY.done, ...result?.body?.result }; // `aloud`: it went through, but he has to look
  const say = { completed: trouble || said, outcome_unknown: SAY.notSure }[outcome] || SAY.notDone;
  return { done: outcome === 'completed' && !trouble, say };
}

// ── The answer came after the phone stopped waiting ─────────────────

/** One notification, quiet unless something went wrong, on the iPhone that asked, under the sign-in of its pass. It names nobody and opens this command
 * (`requestId`), also when he has said another one since. The page's own sign-in lasts 12 hours, the pass a week: here the pass must stand, also now that the answer is ready. */
async function tellPhone(holder, requestId, { body = 'Your answer is ready.', silent = true } = {}) {
  const apns = require('./apns');
  const rows = await require('./tech-visit-notifications').namedDeviceRows(holder.tech.id, db, 'true')
    .whereRaw("ps.subscription_data::jsonb->>'session_sid' = ?", [holder.sid])
    .whereExists(db('glasses_passes').where({ id: holder.passId, session_sid: holder.sid }).whereNull('ended_at').where('expires_at', '>', db.fn.now()).select(db.raw('1')));
  for (const row of rows) {
    const { topic, environment } = typeof row.subscription_data === 'string' ? JSON.parse(row.subscription_data) : row.subscription_data;
    await apns.send(row.device_token, { title: 'Waves', body, url: `/admin/schedule?spoken=${requestId}`, silent, tag: 'glasses-answer' },
      { topic, production: environment === 'production' });
  }
}

module.exports = { UUID_RE, SAY, answerOf, run, willBeHeard, press, tellPhone, spokenAnswer, FULL_LANE };
