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
// A long prompt bills at the model's higher rates. The bar keeps its prompt in the cache for an hour, which costs twice the
// plain input; a price list can hold only the cheaper five-minute rate.
const hourInCache = (rates) => (rates.cacheWrite == null ? rates : { ...rates, cacheWrite: Math.max(rates.cacheWrite, 2 * rates.input) });
const ratesFor = (price, promptTokens) => price && hourInCache(llmCost.ratesForCall(price, promptTokens));
const usd = (usage, price) => llmCost.costUsd('anthropic', usage, ratesFor(price, llmCost.promptTokens('anthropic', usage)));
// No token is shorter than one byte, so the bytes of a request are the most tokens it can hold.
const mostTokens = (request) => Buffer.byteLength(typeof request === 'string' ? request : JSON.stringify(request));
const hasCounts = (usage) => usage?.input_tokens != null && usage?.output_tokens != null;

/** The most a call can cost, or null without a price for it. */
function mostFor(price, { provider = 'anthropic', maxInputTokens, maxOutputTokens, cached = false }) {
  const kinds = cached ? ['input_tokens', 'cache_write_tokens'] : ['input_tokens'];
  const costs = kinds.map((kind) => llmCost.costUsd(provider, { [kind]: maxInputTokens, output_tokens: maxOutputTokens }, ratesFor(price, maxInputTokens)));
  return costs.includes(null) ? null : Math.max(...costs);
}

/**
 * Reserve the most this call can cost. { id, price, reserved } or { refused: 'unpriced' | 'limit' }.
 * maxInputTokens and maxOutputTokens must be upper bounds: the reserve is what counts if the call never reports usage.
 * `cached`: the prompt may be written to the cache, which costs more than plain input.
 */
async function reserve({ lane, model, maxInputTokens, maxOutputTokens, cached = false, keepUsd = 0, taskId = null, now = new Date() }) {
  const price = llmCost.priceFor((await llmCost.loadPrices(db)).map, model);
  const worst = mostFor(price, { maxInputTokens, maxOutputTokens, cached });
  if (!(worst > 0)) return { refused: 'unpriced' };
  const claim = await reserveUsd({ lane, model, usd: worst, keepUsd, taskId, now });
  return claim.refused ? { refused: claim.refused } : { id: claim.id, price, reserved: claim.reserved };
}

const monthOf = (now) => etDateString(now).slice(0, 7);

/** Reserve an amount inside the month's limit: { id, reserved } or { refused: 'limit' }. `keepUsd` stays free for other lanes. */
async function reserveUsd({ lane, model, usd: amount, keepUsd = 0, taskId = null, now = new Date() }) {
  const reserved = round6(amount);
  const month = monthOf(now);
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

const giveBack = (claim) => db(TABLE).where({ id: claim.id }).update({ spent_usd: 0 });
const refuse = (wallet, claim) => { wallet.refused = claim.refused; };

/** Pay one dollar ahead for calls from deeper down; every other call then pays for itself. False = no money for it. */
async function openWallet(wallet, taskId) {
  if (wallet.state) return false; // once: a wallet that was closed stays closed
  Object.assign(wallet, { taskId, left: Wallet.PAID_AHEAD_USD, state: 'opening' });
  const { map } = await llmCost.loadPrices(db);
  const month = monthOf(new Date());
  // The dollar counts in this month: after midnight on its last day no more is spent from it.
  wallet.mostFor = ({ provider, model, request, maxTokens }) => (monthOf(new Date()) !== month ? null : mostFor(llmCost.priceFor(map, model), { provider, maxInputTokens: mostTokens(request), maxOutputTokens: maxTokens, cached: provider === 'anthropic' }));
  const claim = await reserveUsd({ lane: wallet.lane, model: 'paid ahead', usd: wallet.left, keepUsd: wallet.keepUsd, taskId });
  const opened = !claim.refused && wallet.state === 'opening';
  if (claim.refused) refuse(wallet, claim);
  else if (!opened) await giveBack(claim); // it ended while the money was being set aside
  Object.assign(wallet, opened ? { state: 'open', ahead: claim } : { state: 'closed' });
  return opened;
}

/** One model call of the bar or of its own tools. Inside a wallet the most it can cost is reserved first; without the money it is not made. */
async function payForCall(params, call) {
  const wallet = Wallet.current();
  if (!wallet) return call();
  if (wallet.state !== 'open') throw Wallet.unpaid('This spoken command is not open');
  if (Wallet.searchesWeb(params)) throw Wallet.unpaid('A web search has no known price before it runs');
  const claim = await reserve({ lane: wallet.lane, model: params.model, maxInputTokens: mostTokens(params), maxOutputTokens: params.max_tokens, cached: true, keepUsd: wallet.keepUsd, taskId: wallet.taskId })
    .catch((err) => { throw Object.assign(err, { notSent: true }); }); // our database, not the provider
  if (claim.refused) {
    refuse(wallet, claim);
    throw Wallet.unpaid('The monthly limit for spoken commands is reached', 'SPOKEN_LIMIT');
  }
  if (wallet.state !== 'open') { // it ended while the reserve was being made
    await giveBack(claim).catch(() => {}); // not given back = it keeps counting
    throw Wallet.unpaid('This spoken command has ended');
  }
  // One try only: the reserve covers one, and each try can be billed.
  const message = await call({ maxRetries: 0 }).catch(async (err) => {
    // Refused outright = nothing was billed. Anything else may follow an attempt that was: the reserve stays.
    if (llmCost.REFUSED_STATUSES.includes(String(err?.status))) await giveBack(claim).catch(() => {});
    throw err;
  });
  // Not settled = the reserve keeps counting; the answer is paid for and goes on.
  await settle(claim, require('../llm-dispatch-metrics').extractUsage('anthropic', message)).catch(() => {});
  return message;
}

/** What was taken from the dollar paid ahead, at its highest price; the rest is free again. */
async function closeWallet(wallet) {
  const { state } = wallet;
  wallet.state = 'closed';
  if (state !== 'open') return; // nothing was set aside, or openWallet gives it back
  await db(TABLE).where({ id: wallet.ahead.id }).update({ spent_usd: round6(Wallet.PAID_AHEAD_USD - wallet.left) });
}

/** How the command ended: { action, outcome, reason, total_ms }. */
async function finish(id, { action = null, outcome, reason = null, total_ms }) {
  await db(TABLE).where({ id }).update({ action, outcome, reason: reason && String(reason).slice(0, 60), total_ms });
}

module.exports = { reserve, settle, openWallet, payForCall, closeWallet, finish, MONTHLY_LIMIT_USD, TABLE };
