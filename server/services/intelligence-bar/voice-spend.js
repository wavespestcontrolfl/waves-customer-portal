'use strict';

// The spend limit for paid voice command calls, checked on the server before each call (owner 2026-12-21: $25 a month
// for all glasses builds). Every glasses lane that pays for a call reserves here first, so they share one limit.
// The reserve is taken under a lock on the month: two commands at once cannot both pass on the last cents.

const db = require('../../models/db');
const llmCost = require('../llm-cost');
const { etDateString } = require('../../utils/datetime-et');

const TABLE = 'voice_command_log';
const MONTHLY_LIMIT_USD = 25;
const round6 = (n) => Math.ceil(n * 1e6) / 1e6;
// A long prompt bills at the model's higher rates.
const usd = (usage, price) => llmCost.costUsd('anthropic', usage, llmCost.ratesForCall(price, llmCost.promptTokens('anthropic', usage)));
const hasCounts = (usage) => usage?.input_tokens != null && usage?.output_tokens != null;

/**
 * Reserve the most this call can cost. { id, price, reserved } or { refused: 'unpriced' | 'limit' }.
 * maxInputTokens and maxOutputTokens must be upper bounds: the reserve is what counts if the call never reports usage.
 */
async function reserve({ lane, model, maxInputTokens, maxOutputTokens, taskId = null, now = new Date() }) {
  const price = llmCost.priceFor((await llmCost.loadPrices(db)).map, model);
  const worst = price && usd({ input_tokens: maxInputTokens, output_tokens: maxOutputTokens }, price);
  if (!(worst > 0)) return { refused: 'unpriced' };
  const reserved = round6(worst);
  const month = etDateString(now).slice(0, 7);
  return db.transaction(async (trx) => {
    await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?))', ['voice-command-spend', month]);
    const row = await trx(TABLE).where({ month }).select(trx.raw('COALESCE(SUM(COALESCE(spent_usd, reserved_usd)), 0) AS total')).first();
    if (Number(row?.total) + reserved > MONTHLY_LIMIT_USD) return { refused: 'limit' };
    const [created] = await trx(TABLE).insert({ lane, model, month, task_id: taskId, reserved_usd: reserved }).returning('id');
    return { id: created.id || created, price, reserved };
  });
}

/** The real cost in place of the reserve. A call that reported no usage keeps its reserve: the sum may read high, never low. */
async function settle(claim, usage) {
  const cost = hasCounts(usage) ? usd(usage, claim.price) : null;
  await db(TABLE).where({ id: claim.id }).update({ spent_usd: cost == null ? claim.reserved : round6(cost) });
}

/** How the command ended: { action, outcome, reason, total_ms }. */
async function finish(id, { action = null, outcome, reason = null, total_ms }) {
  await db(TABLE).where({ id }).update({ action, outcome, reason: reason && String(reason).slice(0, 60), total_ms });
}

module.exports = { reserve, settle, finish, MONTHLY_LIMIT_USD, TABLE };
