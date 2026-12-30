'use strict';

/**
 * Spoken requests that wait until the evening (owner 2026-12-21, GATE_IB_VOICE_WAITING, off).
 *
 * A confirmation card still ends after its own 10 minutes (pending-actions.js). What waits is the REQUEST: until 9 PM
 * Eastern on the day it was said, its undecided card can be asked for again (/show-again), each time a new preview of
 * the records as they are now. Nothing here writes, confirms or keeps a card alive.
 *
 * A change Claude asked for with the owner's key (claude-changes.js) waits the same way, under Agents, Needs you, until
 * the owner decides it (owner 2026-12-28), whatever the spoken switch says.
 */
const db = require('../../models/db');
const { gateEnvValue } = require('../../config/feature-gates');
const { etParts, etDateString, startOfETDay } = require('../../utils/datetime-et');
const PendingActions = require('./pending-actions');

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

/** One row in Agents, Needs you: what the change is, and the fact that tells it apart, from the card's own words (plain-card.js). */
function rowWords(plain, said) {
  if (!plain?.title) return { title: words(said), fact: null };
  const row = (plain.rows || []).find(({ value }) => String(value).length <= MAX_FACT);
  const facts = [plain.quote, [plain.from, plain.to].filter(Boolean).join(' → '), row && `${row.label} ${row.value}`, plain.place, plain.lines?.[0]];
  return { title: plain.title.replace(/\?$/, ''), fact: words(facts.find(Boolean)) || null };
}

/** The requests from someone ('spoken' or 'claude') with a card nobody confirmed or cancelled, newest first. */
async function list(actorId, { from = 'spoken', now = new Date(), conn = db } = {}) {
  if (!live() || (from === 'spoken' && !spokenNow(now))) return [];
  const rows = await conn('ib_pending_actions as card').join('ib_tasks as task', 'task.id', 'card.task_id')
    .where({ 'card.requested_by': String(actorId), 'task.actor_id': String(actorId), 'card.status': 'pending' })
    .where((q) => { WAITS[from](q, now); })
    .orderBy('task.created_at', 'desc').orderBy('card.created_at', 'desc')
    .select('card.*', 'task.created_at as said_at', conn.raw("task.request->>'prompt' as said"));
  // A continued request leaves its replaced cards in the table: they are dropped before the limit counts.
  return PendingActions.taskSteps(rows).slice(0, MAX_ROWS).map((row) => ({
    id: row.id, taskId: row.task_id, said: words(row.said), saidAt: row.said_at, ...rowWords(row.contract?.plain, row.said), tool: row.tool_name,
    label: row.contract?.action_label || null,
    expiresInMs: Math.max(0, new Date(row.expires_at).getTime() - Date.now()),
    row,
  }));
}

module.exports = { live, fromClaude, stillWaiting, requestFor, restockProduct, isRunning, list, WAITS_UNTIL_HOUR };
