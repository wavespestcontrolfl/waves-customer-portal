'use strict';

/**
 * Spoken requests that wait until the evening (owner 2026-12-21, GATE_IB_VOICE_WAITING, off).
 *
 * A confirmation card still ends after its own 10 minutes (pending-actions.js). What waits is the REQUEST: until 9 PM
 * Eastern on the day it was said, its undecided card can be asked for again (/show-again), each time a new preview of
 * the records as they are now. Nothing here writes, confirms or keeps a card alive.
 *
 * A change Claude asked for with the owner's key (claude-changes.js, owner 2026-12-28) waits here the same way, for a day
 * from when it was asked, whatever the spoken switch says.
 */
const db = require('../../models/db');
const { gateEnvValue } = require('../../config/feature-gates');
const { etParts, etDateString, startOfETDay } = require('../../utils/datetime-et');
const PendingActions = require('./pending-actions');

const WAITS_UNTIL_HOUR = 21;
const MAX_ROWS = 20;
const MAX_WORDS = 140;

const CLAUDE_WAITS_HOURS = 24;

const live = () => gateEnvValue('GATE_IB_PLATFORM');
const spokenLive = () => gateEnvValue('GATE_IB_VOICE_WAITING');
const fromClaude = (task) => task?.request?.asked_by === 'claude';
const claudeSince = (now) => new Date(now.getTime() - CLAUDE_WAITS_HOURS * 3600 * 1000);

function stillWaiting(task, now = new Date()) {
  if (fromClaude(task)) return new Date(task.created_at) > claudeSince(now);
  return spokenLive() && task?.request?.dictation_used === true && etParts(now).hour < WAITS_UNTIL_HOUR
    && etDateString(new Date(task.created_at)) === etDateString(now);
}

/** The spoken request, or Claude's, that a card belongs to while it waits, or null: then every earlier card rule applies unchanged. */
async function requestFor(row, actorId, now = new Date()) {
  if (!live() || !row?.task_id) return null;
  const task = await db('ib_tasks').where({ id: row.task_id, actor_id: String(actorId) }).where('expires_at', '>', db.fn.now()).first();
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

/** This person's requests that still wait: today's spoken ones until the evening, and Claude's for a day. */
const waitsStill = (now) => (q) => {
  q.where((claude) => claude.whereRaw("task.request->>'asked_by' = 'claude'").where('task.created_at', '>', claudeSince(now)));
  if (spokenLive() && etParts(now).hour < WAITS_UNTIL_HOUR) {
    q.orWhere((spoken) => spoken.whereRaw("task.request->>'dictation_used' = 'true'").where('task.created_at', '>=', startOfETDay(now)));
  }
};

/** The waiting requests with a card nobody confirmed or cancelled, newest first. */
async function list(actorId, now = new Date()) {
  if (!live()) return [];
  const rows = await db('ib_pending_actions as card').join('ib_tasks as task', 'task.id', 'card.task_id')
    .where({ 'card.requested_by': String(actorId), 'task.actor_id': String(actorId), 'card.status': 'pending' })
    .where(waitsStill(now))
    .orderBy('task.created_at', 'desc').orderBy('card.created_at', 'desc')
    .select('card.*', 'task.created_at as said_at', db.raw("task.request->>'prompt' as said"), db.raw("task.request->>'asked_by' = 'claude' as by_claude"));
  // A continued request leaves its replaced cards in the table: they are dropped before the limit counts.
  return PendingActions.taskSteps(rows).slice(0, MAX_ROWS).map((row) => ({
    id: row.id, taskId: row.task_id, said: words(row.said), saidAt: row.said_at, byClaude: row.by_claude === true, tool: row.tool_name,
    label: row.contract?.action_label || null,
    expiresInMs: Math.max(0, new Date(row.expires_at).getTime() - Date.now()),
    row,
  }));
}

module.exports = { live, fromClaude, stillWaiting, requestFor, restockProduct, isRunning, list, WAITS_UNTIL_HOUR };
