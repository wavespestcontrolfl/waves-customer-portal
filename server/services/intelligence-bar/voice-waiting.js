'use strict';

/**
 * Spoken requests that wait until the evening (owner 2026-12-21, GATE_IB_VOICE_WAITING, off).
 *
 * A confirmation card still ends after its own 10 minutes (pending-actions.js). What waits is the REQUEST: until 9 PM
 * Eastern on the day it was said, its undecided card can be asked for again (/show-again), each time a new preview of
 * the records as they are now. Nothing here writes, confirms or keeps a card alive.
 *
 * A change Claude asked for with the owner's key (claude-changes.js) waits the same way, under Agents, Waiting, until
 * the owner decides it (owner 2026-12-28), whatever the spoken switch says.
 */
const crypto = require('crypto');
const db = require('../../models/db');
const { gateEnvValue } = require('../../config/feature-gates');
const { etParts, etDateString, startOfETDay, formatETDayDate, formatETTime } = require('../../utils/datetime-et');
const PendingActions = require('./pending-actions');
const { editable } = require('./card-edits');
const ClaudeAnswers = require('../claude-answers');

const WAITS_UNTIL_HOUR = 21;
const MAX_ROWS = 100;
const MAX_WORDS = 140;
const MAX_FACT = 40;

const live = () => gateEnvValue('GATE_IB_PLATFORM');
const spokenLive = () => gateEnvValue('GATE_IB_VOICE_WAITING');
const spokenNow = (now) => spokenLive() && etParts(now).hour < WAITS_UNTIL_HOUR;
const fromClaude = (task) => task?.request?.asked_by === 'claude';

function stillWaiting(task, now = new Date()) {
  if (fromClaude(task)) return true;
  return task?.request?.dictation_used === true && spokenNow(now) && new Date(task.expires_at) > now
    && etDateString(new Date(task.created_at)) === etDateString(now);
}

/** The spoken request, or Claude's, that a card belongs to while it waits, or null: then every earlier card rule applies unchanged. */
async function requestFor(row, actorId, now = new Date()) {
  if (!live() || !row?.task_id) return null;
  const task = await db('ib_tasks').where({ id: row.task_id, actor_id: String(actorId) }).first();
  return stillWaiting(task, now) ? task : null;
}

/** The product of a restock request: that card stores the request, not the product. */
const restockProduct = async (id) => (await db('product_restock_requests').where({ id }).first('product_id'))?.product_id;

/** A model round that is running can still propose this step itself. */
const isRunning = (task) => task.state === 'running' && new Date(task.lease_expires_at).getTime() >= Date.now();

function words(prompt) {
  const said = String(prompt || '').replace(/\s+/g, ' ').trim();
  return said.length > MAX_WORDS ? `${said.slice(0, MAX_WORDS - 1).trimEnd()}…` : said;
}

// Whose requests wait: today's spoken ones, or every one Claude asked for.
const WAITS = {
  spoken: (q, now) => q.whereRaw("task.request->>'dictation_used' = 'true'").where('task.created_at', '>=', startOfETDay(now)),
  claude: (q) => q.whereRaw("task.request->>'asked_by' = 'claude'"),
};

/** One row in Agents, Waiting: what the change is, and the fact that tells it apart, from the card's own words (plain-card.js). */
function rowWords(plain, said) {
  if (!plain?.title) return { title: words(said), fact: null };
  const row = (plain.rows || []).find(({ value }) => String(value).length <= MAX_FACT);
  const facts = [plain.quote, [plain.from, plain.to].filter(Boolean).join(' → '), row && `${row.label} ${row.value}`, plain.place, plain.lines?.[0]];
  return { title: plain.title.replace(/\?$/, ''), fact: words(facts.find(Boolean)) || null };
}

// The button beside the yellow one says what stays, so nobody wonders what "Cancel" cancels.
const KEEPS = { pause_invoice_reminders: 'Keep reminders', stop_invoice_reminders: 'Keep reminders', resume_invoice_reminders: 'Keep them off', unschedule_social_post: 'Let it post',
  create_customer: "Don't add", update_lead_status: 'Keep the status', adjust_stock: 'Keep the count', draft_staff_document: 'No draft', issue_staff_document: "Don't issue", charge_saved_card: "Don't charge" };
const noFor = (tool) => KEEPS[tool] || (/^(send|compose|reply|schedule_sms)/.test(tool) ? "Don't send" : 'Leave as is');

const moment = (at) => `${formatETDayDate(at)}, ${formatETTime(at)}`;
/** When a request stops mattering: its post goes out, or the time its chat gave, whichever is first. */
function deadline(plain, request, now = new Date()) {
  const [first] = [['Posts', plain?.due], ['By', request?.due_at]].map(([word, time]) => ({ word, at: new Date(time || NaN) }))
    .filter(({ at }) => !Number.isNaN(at.getTime())).sort((a, b) => a.at - b.at);
  if (!first) return null;
  const { word, at } = first;
  return { due: at.toISOString(), fact: at < now ? `Its time passed: ${moment(at)}` : `${word} ${moment(at)}` };
}

/** One of Claude's requests: the question its card asks, the fact that matters most (its deadline, then who or where), why it was asked, and the word for no. */
function claudeWords({ contract, tool_name: tool, params, request, said }, now) {
  const plain = contract?.plain;
  const why = words(said);
  const by = deadline(plain, request, now);
  const row = (plain?.rows || []).find(({ value }) => String(value).length <= MAX_FACT);
  const facts = [by?.fact, [plain?.from, plain?.to].filter(Boolean).join(' → '), plain?.place, plain?.quote, row && `${row.label} ${row.value}`, why];
  return { note: request.note, title: plain?.title || why, fact: words(facts.find(Boolean)) || null, why, no: noFor(tool), due: by?.due || null, edit: editable(tool, params) };
}

/** The requests from someone ('spoken' or 'claude') with a card nobody confirmed or cancelled, newest first. */
async function list(actorId, { from = 'spoken', now = new Date(), conn = db, limit = MAX_ROWS } = {}) {
  if (!live() || (from === 'spoken' && !spokenNow(now))) return [];
  const rows = await conn('ib_pending_actions as card').join('ib_tasks as task', 'task.id', 'card.task_id')
    .where({ 'card.requested_by': String(actorId), 'task.actor_id': String(actorId), 'card.status': 'pending' })
    .where((q) => { WAITS[from](q, now); })
    .orderBy('task.created_at', 'desc').orderBy('card.created_at', 'desc')
    .select('card.*', 'task.created_at as said_at', 'task.request', conn.raw("task.request->>'prompt' as said"));
  // A continued request leaves its replaced cards in the table: they are dropped before the limit counts.
  const waiting = PendingActions.taskSteps(rows).map((row) => ({
    id: row.id, taskId: row.task_id, said: words(row.said), saidAt: row.said_at, tool: row.tool_name,
    ...(from === 'claude' ? claudeWords(row, now) : rowWords(row.contract?.plain, row.said)),
    label: row.contract?.action_label || null,
    expiresInMs: Math.max(0, new Date(row.expires_at).getTime() - Date.now()),
    row,
  }));
  // What has a deadline comes first, the nearest on top, before the limit counts. What waits for a chat has its own limit.
  waiting.sort((a, b) => (a.due || '9').localeCompare(b.due || '9'));
  return [...waiting.filter(({ note }) => !note).slice(0, limit), ...waiting.filter(({ note }) => note).slice(0, limit)];
}

const FINISHED_MS = 14 * 86400 * 1000;
const MAX_FINISHED = 30;
const ENDED_OTHERWISE = { partially_completed: 'Partly done. Look at the record.', provider_accepted: 'Sent. It is not known if it was delivered.' };
/** What Claude did without asking (claude-done.js). Undo never reaches the ad reports: their stage only moves forward. */
function doneWords({ undone_at: undone, tool_name: tool, contract }) {
  const isLead = tool === 'update_lead_status';
  if (undone) return isLead ? 'You undid this. That does not change the ad reports.' : 'You undid this.';
  if (!isLead) return 'Draft saved';
  return `${contract?.plain?.from} → ${contract?.plain?.to}. Undo does not change the ad reports.`;
}

/** How one of Claude's requests ended, in the owner's words. */
function ending(row) {
  if (row.result?.already_true) return row.result.already_true;
  const plain = row.contract?.plain;
  // His no, or a newer request in its place: the card does not record which.
  if (row.status === 'cancelled') return 'Canceled. Nothing changed.';
  const { success, outcome } = PendingActions.actionReceipt(row);
  if (!success) return outcome === 'outcome_unknown' ? 'It is not known if this happened. Look at the record.' : plain?.not_done || 'It did not go through.';
  if (ENDED_OTHERWISE[outcome]) return ENDED_OTHERWISE[outcome];
  return row.request.direct || row.params?._ib_owner_direct === true ? 'Claude did this' : `You tapped ${plain?.button || 'yes'}`;
}

/** Claude's requests that ended in the last two weeks, newest first. One the records already showed as done can be put back,
 * so all of those are here. */
async function finished(actorId, now = new Date()) {
  if (!live()) return [];
  const rows = await db('ib_pending_actions as card').join('ib_tasks as task', 'task.id', 'card.task_id').leftJoin('claude_done as done', 'done.action_id', 'card.id')
    .where({ 'card.requested_by': String(actorId), 'task.actor_id': String(actorId) }).whereIn('card.status', ['confirmed', 'cancelled'])
    .where('card.updated_at', '>=', new Date(now.getTime() - FINISHED_MS)).where((q) => { WAITS.claude(q); })
    .orderBy('card.updated_at', 'desc').select('card.*', 'task.request', 'done.id as done_id', 'done.undone_at');
  let shown = 0;
  // A product picker only led to the card after it. What Claude did alone has its own list.
  return PendingActions.taskSteps(rows).filter((row) => !row.result?.chosen_product_id).filter((row) => row.result?.already_true || row.done_id || (shown += 1) <= MAX_FINISHED).map((row) => ({
    id: row.id, title: String(row.contract?.plain?.title || row.summary || '').replace(/\?$/, ''), fact: row.done_id ? doneWords(row) : row.result?.ended || ending(row), at: row.updated_at,
    reopens: Boolean(row.result?.already_true), done: row.done_id && { id: row.done_id, undone: Boolean(row.undone_at) },
  }));
}

const MAX_NOTE = 600;
/** The owner wants something else than this card: his words stay on the request until a chat asks again. The card is not decided. */
async function noteDifferent(actorId, id, said) {
  const text = typeof said === 'string' ? said.trim() : '';
  if (!text || text.length > MAX_NOTE) return false;
  const noted = crypto.randomUUID();
  const { ok, task } = await db.transaction(async (trx) => {
    // A product picker on his screen can have led to another card. One changed on another screen since is not the one he read.
    const card = await trx('ib_pending_actions').where({ requested_by: String(actorId), status: 'pending' })
      .whereIn('task_id', trx('ib_pending_actions').where({ id, requested_by: String(actorId) })
        .whereRaw("(status = 'pending' OR result->>'chosen_product_id' IS NOT NULL)").select('task_id')).forUpdate().first('task_id');
    if (!card) return { ok: false };
    // The same words sent twice are one request, so they start one chat.
    if (await trx('ib_tasks').where({ id: card.task_id }).whereRaw("request->'note'->>'words' = ?", [text]).first('id')) return { ok: true };
    const kept = await trx('ib_tasks').where({ id: card.task_id, actor_id: String(actorId) }).whereRaw("request->>'asked_by' = 'claude'")
      .update({ request: trx.raw('request || ?::jsonb', [JSON.stringify({ note: { id: noted, words: text, at: new Date().toISOString() } })]) });
    return { ok: Boolean(kept), task: kept ? card.task_id : null };
  });
  // A chat starts for his words only once they are saved.
  if (task) void ClaudeAnswers.wake(actorId, { kind: 'card', about_id: task, said: noted });
  return ok;
}

/** What he said to each card he wants different. `request` names the words too: words he wrote since are another request. */
async function wantsDifferent(actorId, conn = db) {
  return (await list(actorId, { from: 'claude', limit: Infinity, conn })).filter(({ note }) => note)
    .map(({ id, taskId, title, tool, note, row }) => ({ request: note.id, card: { id }, taskId, title, change: tool, asked: row.request.edited || row.request.asked || null, his_words: note.words, said_at: note.at, due_at: new Date(row.request.due_at || 0) > new Date() ? row.request.due_at : undefined }));
}

/** Whether a waiting card for this kind of change has his words or his edit on it, or came in the place of one that had his words. */
const heSaid = async (actorId, change, conn = db) => (await list(actorId, { from: 'claude', limit: Infinity, conn })).some(({ tool, note, row }) => tool === change && (note || row.request.edited || row.request.in_its_place));

/** Ends one of his waiting cards by itself. `unless` is read after the card is locked, so words he wrote or a card he put back
 * at the same moment count. True when it ended. */
async function endCard(actorId, card, result, unless, bindings = []) {
  return db.transaction(async (trx) => {
    const row = await trx('ib_pending_actions').where({ ...card, requested_by: String(actorId), status: 'pending' }).forUpdate().first('id', 'task_id');
    if (!row || await trx('ib_tasks').where({ id: row.task_id }).whereRaw(unless, bindings).first('id')) return false;
    await trx('ib_pending_actions').where({ id: row.id }).update({ status: 'cancelled', result: JSON.stringify(result), updated_at: trx.fn.now() });
    return true;
  });
}

const DIFFERENT = 'You asked for something different.';
/** The records already show what his words asked, so the card they were about ends, unless he wrote other words since. */
const askedAgain = (actorId, { request, taskId }) => endCard(actorId, { task_id: taskId }, { ended: `${DIFFERENT} It is done.` }, "request->'note'->>'id' IS DISTINCT FROM ?", [request]);

/** Ends the card he wanted different, now that `mine` stands: the card a chat just made (`own`), or one like it that waits already.
 * An own one goes away instead, and his card waits as it did, when `mine` says the very same ('same'), or when he or another chat got there first ('late'). Null when it stands. */
async function replaceWith(actorId, wish, { id: mine, own }) {
  return db.transaction(async (trx) => {
    const rows = await trx('ib_pending_actions').whereIn('id', [wish.card.id, mine]).where({ requested_by: String(actorId) }).orderBy('id').forUpdate()
      .select('id', 'task_id', 'status', 'contract_hash', trx.raw('created_at::text AS made_at, updated_at::text AS ended_at'));
    const old = rows.find(({ id }) => id === wish.card.id);
    const made = rows.find(({ id }) => id === mine);
    if (!old || !made) return 'late';
    const his = (id) => trx('ib_pending_actions').where({ id });
    // Making a card can end an older one like it, in one transaction: then both carry the same time.
    const byMine = old.status === 'cancelled' && old.ended_at === made.made_at;
    const same = made.contract_hash === old.contract_hash;
    const read = await trx('ib_tasks').where({ id: wish.taskId }).whereRaw("request->'note'->>'id' = ?", [wish.request]).first('id');
    // Canceled on another screen already: nothing came in the place of his card.
    if (!same && read && made.status !== 'cancelled' && (byMine || old.status === 'pending')) {
      await his(old.id).update({ status: 'cancelled', result: JSON.stringify({ ended: `${DIFFERENT} Claude made a new card.` }), updated_at: trx.fn.now() });
      await trx('ib_tasks').where({ id: made.task_id }).update({ request: trx.raw(`request || '{"in_its_place": true}'::jsonb`) });
      return null;
    }
    if (own) await his(mine).where({ status: 'pending' }).del();
    if (own && byMine) await his(old.id).update({ status: 'pending', expires_at: trx.fn.now(), updated_at: trx.fn.now() });
    return same ? 'same' : 'late';
  });
}

/** Puts back a request that cleared itself. It then waits until the owner decides it, whatever the records say. */
async function reopen(actorId, id) {
  return db.transaction(async (trx) => {
    const [card] = await trx('ib_pending_actions').where({ id, requested_by: String(actorId), status: 'cancelled' }).whereNotNull('task_id')
      .whereRaw("result->>'already_true' IS NOT NULL").update({ status: 'pending', result: null, expires_at: trx.fn.now(), updated_at: trx.fn.now(),
        // It opens again from what was asked: a post asked for by its words stays the post it was.
        params: trx.raw("params || jsonb_strip_nulls(jsonb_build_object('post_id', contract->'plain'->'post_id'))") }).returning('task_id');
    if (!card) return false;
    await trx('ib_tasks').where({ id: card.task_id }).update({ request: trx.raw(`request || '{"keep_open": true}'::jsonb`) });
    return true;
  });
}

module.exports = { live, deadline, fromClaude, stillWaiting, requestFor, restockProduct, isRunning, list, finished, noteDifferent, wantsDifferent, heSaid, askedAgain, replaceWith, endCard, reopen, WAITS_UNTIL_HOUR };
