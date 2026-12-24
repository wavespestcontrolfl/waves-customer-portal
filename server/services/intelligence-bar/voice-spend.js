'use strict';

// The spend limit for paid voice command calls, checked on the server before each call (owner 2026-12-21: $25 a month
// for all glasses builds). Every glasses lane that pays for a call reserves here first, so they share one limit.
// The reserve is taken under a lock on the month: two commands at once cannot both pass on the last cents.

const db = require('../../models/db');
const llmCost = require('../llm-cost');
const { etDateString } = require('../../utils/datetime-et');
const Wallet = require('./spoken-wallet');

const TABLE = 'voice_command_log';
const MONTHLY_LIMIT_USD = 25;
const round6 = (n) => Math.ceil(n * 1e6) / 1e6;
// A long prompt bills at the model's higher rates.
const usd = (usage, price) => llmCost.costUsd('anthropic', usage, llmCost.ratesForCall(price, llmCost.promptTokens('anthropic', usage)));
const hasCounts = (usage) => usage?.input_tokens != null && usage?.output_tokens != null;

/**
 * Reserve the most this call can cost. { id, price, reserved } or { refused: 'unpriced' | 'limit' }.
 * maxInputTokens and maxOutputTokens must be upper bounds: the reserve is what counts if the call never reports usage.
 * `cached`: the prompt may be written to the cache, which costs more than plain input.
 */
async function reserve({ lane, model, maxInputTokens, maxOutputTokens, cached = false, keepUsd = 0, taskId = null, now = new Date() }) {
  const price = llmCost.priceFor((await llmCost.loadPrices(db)).map, model);
  const asInput = price && usd({ input_tokens: maxInputTokens, output_tokens: maxOutputTokens }, price);
  const worst = cached && price ? Math.max(asInput, usd({ cache_write_tokens: maxInputTokens, output_tokens: maxOutputTokens }, price)) : asInput;
  if (!(worst > 0)) return { refused: 'unpriced' };
  const claim = await reserveUsd({ lane, model, usd: worst, keepUsd, taskId, now });
  return claim.refused ? { refused: claim.refused } : { id: claim.id, price, reserved: claim.reserved };
}

/** Reserve an amount inside the month's limit: { id, reserved } or { refused: 'limit' }. `keepUsd` stays free for other lanes. */
async function reserveUsd({ lane, model, usd: amount, keepUsd = 0, taskId = null, now = new Date() }) {
  const reserved = round6(amount);
  const month = etDateString(now).slice(0, 7);
  return db.transaction(async (trx) => {
    await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?))', ['voice-command-spend', month]);
    const row = await trx(TABLE).where({ month }).select(trx.raw('COALESCE(SUM(COALESCE(spent_usd, reserved_usd)), 0) AS total')).first();
    if (Number(row?.total) + reserved > MONTHLY_LIMIT_USD - keepUsd) return { refused: 'limit' };
    const [created] = await trx(TABLE).insert({ lane, model, month, task_id: taskId, reserved_usd: reserved }).returning('id');
    return { id: created.id || created, reserved };
  });
}

/** The real cost in place of the reserve. A call that reported no usage keeps its reserve: the sum may read high, never low. */
async function settle(claim, usage) {
  const cost = hasCounts(usage) ? usd(usage, claim.price) : null;
  await db(TABLE).where({ id: claim.id }).update({ spent_usd: cost == null ? claim.reserved : round6(cost) });
}

// ── A long answer: the full bar makes several calls, and its tools may make their own ──

const refuse = (wallet, claim) => { wallet.refused = claim.refused; };

/** Pay ahead for the calls its tools may make; each round of the bar then pays for itself. False = no money for it. */
async function openWallet(wallet, taskId) {
  Object.assign(wallet, { taskId, started: 0, toolCalls: [] });
  const claim = await reserveUsd({ lane: wallet.lane, model: 'tools', usd: Wallet.TOOL_CALLS * Wallet.TOOL_CALL_USD, keepUsd: wallet.keepUsd, taskId });
  if (claim.refused) refuse(wallet, claim); else Object.assign(wallet, { open: true, tools: claim });
  return !claim.refused;
}

/** One round of the bar. Inside a wallet the most it can cost is reserved first; without the money it does not start. */
async function payForRound(params, call) {
  const wallet = Wallet.current();
  if (!wallet) return call();
  // Three characters a token reads high for English; at worst the whole prompt is written to the cache.
  const maxInputTokens = Math.ceil(JSON.stringify([params.system, params.tools, params.messages]).length / 3) + 1000;
  const claim = await reserve({ lane: wallet.lane, model: params.model, maxInputTokens, maxOutputTokens: params.max_tokens, cached: true, keepUsd: wallet.keepUsd, taskId: wallet.taskId });
  if (claim.refused) {
    refuse(wallet, claim);
    throw Object.assign(new Error('The monthly limit for spoken commands is reached'), { code: 'SPOKEN_LIMIT' });
  }
  const message = await call().catch(async (err) => {
    // The provider refused it: nothing is billed. A timeout or a lost line may have been: the reserve stays.
    if (Number.isInteger(err?.status)) await settle(claim, { input_tokens: 0, output_tokens: 0 }).catch(() => {});
    throw err;
  });
  // Not settled = the reserve keeps counting; the answer is paid for and goes on.
  await settle(claim, require('../llm-dispatch-metrics').extractUsage('anthropic', message)).catch(() => {});
  return message;
}

/** The real cost of the calls its tools made. One without a count or a price counts as its whole place. */
async function closeWallet(wallet) {
  if (!wallet.open) return;
  wallet.open = false;
  const { map } = await llmCost.loadPrices(db);
  const known = wallet.toolCalls.map(({ provider, model, usage }) => {
    const price = hasCounts(usage) && llmCost.priceFor(map, model);
    return (price && llmCost.costUsd(provider, usage, llmCost.ratesForCall(price, llmCost.promptTokens(provider, usage)))) ?? Wallet.TOOL_CALL_USD;
  });
  const silent = Math.max(0, wallet.started - known.length) * Wallet.TOOL_CALL_USD;
  await db(TABLE).where({ id: wallet.tools.id }).update({ spent_usd: round6(known.reduce((sum, cost) => sum + (cost || Wallet.TOOL_CALL_USD), silent)) });
}

/** How the command ended: { action, outcome, reason, total_ms }. */
async function finish(id, { action = null, outcome, reason = null, total_ms }) {
  await db(TABLE).where({ id }).update({ action, outcome, reason: reason && String(reason).slice(0, 60), total_ms });
}

module.exports = { reserve, settle, openWallet, payForRound, closeWallet, finish, MONTHLY_LIMIT_USD, TABLE };
