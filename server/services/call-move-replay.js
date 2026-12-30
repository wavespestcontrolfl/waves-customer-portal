'use strict';

/**
 * One-time test of the call move agent on old calls (GATE_CALL_MOVE_REPLAY).
 * Starts once when the server boots with the gate on, reads each old call the
 * way a new one would be read, and saves the answers in call_move_reads with
 * mode 'replay'. It never moves a visit, touches a card or sends a message.
 *
 * It never spends more than BUDGET_USD, counting every earlier replay row: a
 * batch starts only when its dearest outcome still fits. A restart
 * goes on where it stopped: a call already read is not read again.
 */

const llmCost = require('./llm-cost');
const logger = require('./logger');
const { VERSION, runCallMoveAgent } = require('./call-move-agent');
const { whereNotSandboxCall } = require('./voice-agent/relay-protocol');

// The owner approved up to $20 for the test (2026-12-30).
const BUDGET_USD = 20;
// More than any one read can cost: a long call and a full answer on the dearer model.
const MOST_PER_READ_USD = 0.5;
const AT_ONCE = 3;
// Two readers on every call of a batch, kept free before the batch starts.
const MOST_PER_BATCH_USD = AT_ONCE * 2 * MOST_PER_READ_USD;
const MAX_FAILURES_IN_A_ROW = 5;

function readCost(prices, read) {
  if (!read) return 0;
  // A read that timed out, or came back with no count, may still be billed.
  if (!Number.isFinite(read.usage?.input_tokens) || !Number.isFinite(read.usage?.output_tokens)) return MOST_PER_READ_USD;
  const { usd, unpricedCalls } = llmCost.rowCost({ ...read.usage, provider: read.provider, model: read.model, calls: 1, per_call: true }, prices.map);
  return unpricedCalls ? Infinity : usd;
}

async function spentSoFar(conn, prices) {
  const rows = await conn('call_move_reads').where({ mode: 'replay' }).select('first_read', 'second_read');
  return rows.reduce((sum, row) => sum + readCost(prices, row.first_read) + readCost(prices, row.second_read), 0);
}

function oldCalls(conn) {
  return conn('call_log').whereNotNull('customer_id').whereNotNull('transcription')
    .modify((query) => whereNotSandboxCall(query))
    .whereNotExists(conn('call_move_reads').whereRaw('call_move_reads.call_log_id = call_log.id').where({ mode: 'replay', version: VERSION }))
    .orderBy('created_at', 'desc').select('id');
}

async function runCallMoveReplay({ conn, budgetUsd = BUDGET_USD, run = runCallMoveAgent } = {}) {
  const prices = await llmCost.loadPrices(conn);
  const queue = await oldCalls(conn);
  const total = { looked: 0, read: 0, failed: 0, stopped: null };
  if (!prices.map.size) total.stopped = 'no_prices';
  let failuresInARow = 0;
  while (queue.length && !total.stopped) {
    if (await spentSoFar(conn, prices) + MOST_PER_BATCH_USD > budgetUsd) { total.stopped = 'budget'; break; }
    const batch = await conn('call_log').whereIn('id', queue.splice(0, AT_ONCE).map((row) => row.id)).select('*');
    const results = await Promise.all(batch.map((call) => run({ conn, call, mode: 'replay' })
      .catch((err) => { logger.warn(`[call-move-replay] call not read: ${err.message}`); return { action: 'failed' }; })));
    for (const result of results) {
      total.looked += 1;
      if (!result) continue;
      total.read += 1;
      failuresInARow = result.action === 'failed' ? failuresInARow + 1 : 0;
      if (result.action === 'failed') total.failed += 1;
    }
    if (failuresInARow >= MAX_FAILURES_IN_A_ROW) total.stopped = 'too_many_failures';
  }
  logger.info(`[call-move-replay] done: ${JSON.stringify(total)}`);
  return total;
}

/** Called once at server start. Does nothing unless GATE_CALL_MOVE_REPLAY is on. */
function startCallMoveReplay() {
  if (!require('../config/feature-gates').callMoveReplayLive()) return;
  require('../utils/cron-lock').runExclusive('call-move-replay', () => runCallMoveReplay({ conn: require('../models/db') }))
    .catch((err) => logger.error(`[call-move-replay] stopped: ${err.message}`));
}

module.exports = { BUDGET_USD, runCallMoveReplay, startCallMoveReplay };
