/**
 * Daily dollar limit for the automatic "Suggested reply" drafts on inbound
 * texts (estimate-conversion-agent.js#generateLlmReviewDraft).
 *
 * Two counts must both be under the limit:
 *   - Set aside: each draft takes DRAFT_CENTS and each person check CHECK_CENTS from the shared daily counter (one atomic add,
 *     every server) before its first call, and never gives them back. Ledger writes can fail without a word, so money that may
 *     be spent counts as spent. At $3 that is about 14 drafts a day.
 *   - The call ledger's own estimate for today (Eastern), over every lane a draft is charged to, in case drafts cost more than
 *     was set aside. The fact-check and service lanes are shared with other SMS drafting, so it can read high, never low. A
 *     call the price list does not cover counts at UNPRICED_CALL_USD.
 *
 * Fails CLOSED: with the ledger or the price list off, empty or unreadable,
 * nothing is drafted. Never throws.
 */
const db = require('../models/db');
const logger = require('./logger');
const { gateEnvValue, llmCostTrackingLive } = require('../config/feature-gates');
const { etDateString, parseETDateTime } = require('../utils/datetime-et');

const LANES = ['estimate_followup', 'sms_verifier', 'sms_service_identity', 'sms_person_check'];
const DEFAULT_CAP_USD = 3;
const UNPRICED_CALL_USD = 0.1;
const DRAFT_CENTS = 20; // about three drafts and three fact checks
const CHECK_CENTS = 1;
const RESERVE_BUCKET = 'sms-review-draft-cents';

/** Adds cents to the day's shared count (negative only for a request that was refused) and returns the new total. */
async function addReserved(day, cents) {
  const result = await db.raw(
    `INSERT INTO public_llm_daily_usage (bucket, day, count)
     VALUES (?, ?::date, GREATEST(?::int, 0))
     ON CONFLICT (bucket, day)
     DO UPDATE SET count = GREATEST(public_llm_daily_usage.count + ?::int, 0), updated_at = now()
     RETURNING count`,
    [RESERVE_BUCKET, day, cents, cents],
  );
  const total = Number(result?.rows?.[0]?.count ?? NaN);
  if (!Number.isFinite(total)) throw new Error('the reservation returned no row');
  return total;
}

function dailyCapUsd() {
  const raw = String(process.env.SMS_DRAFT_DAILY_CAP_USD ?? '').trim();
  return /^\d+(\.\d+)?$/.test(raw) ? Number(raw) : DEFAULT_CAP_USD;
}

/** Takes `cents` of today's limit for calls about to be made. False: do not make them. */
async function takeSpend(cents, { now = new Date() } = {}) {
  if (!gateEnvValue('GATE_LLM_CALL_LEDGER') || !llmCostTrackingLive()) {
    logger.warn('[sms-draft-spend] no draft: cost tracking is off, so the daily limit cannot be checked');
    return false;
  }
  const day = etDateString(now);
  let taken = false;
  try {
    const total = await addReserved(day, cents);
    taken = true;
    const { byLane, priced } = await require('./llm-cost').laneCosts(parseETDateTime(`${day}T00:00`), now);
    if (!priced) throw new Error('no model prices');
    const spent = LANES.reduce((sum, id) => {
      const lane = byLane.get(id);
      return sum + (lane ? lane.usd + lane.unpricedCalls * UNPRICED_CALL_USD : 0);
    }, 0);
    if (Math.max(total / 100, spent + cents / 100) <= dailyCapUsd()) return true;
    logger.warn(`[sms-draft-spend] no draft: daily limit reached ($${spent.toFixed(2)} spent, $${(total / 100).toFixed(2)} set aside, limit $${dailyCapUsd().toFixed(2)})`);
  } catch (err) {
    logger.warn(`[sms-draft-spend] no draft: today's spend could not be read (${err.message})`);
  }
  if (taken) await addReserved(day, -cents).catch((err) => logger.warn(`[sms-draft-spend] a refused request stays counted until midnight (${err.message})`));
  return false;
}

const takeDraft = (opts) => takeSpend(DRAFT_CENTS, opts);
const takeCheck = (opts) => takeSpend(CHECK_CENTS, opts);

module.exports = { takeDraft, takeCheck, dailyCapUsd };
