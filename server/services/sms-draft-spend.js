/**
 * Daily dollar limit for the automatic "Suggested reply" drafts on inbound
 * texts (estimate-conversion-agent.js#generateLlmReviewDraft).
 *
 * Each of two counts must stay under the limit by itself. A finished draft is in both, so they are never added together:
 *   - Set aside, in a shared daily counter (one atomic add, every server). A draft takes DRAFT_CENTS before its first call and
 *     keeps FINISHED_DRAFT_CENTS of it when it is done; a person check takes CHECK_CENTS. Ledger writes can fail without a word,
 *     so this count holds the limit alone. A draft cut off by a restart keeps the whole amount.
 *   - The call ledger's own estimate for today (Eastern), over every lane a draft is charged to, plus the calls not
 *     finished yet on any server, which the ledger cannot show. The fact-check and service lanes are shared with other SMS drafting. A call
 *     the price list does not cover counts at UNPRICED_CALL_USD.
 *
 * Fails CLOSED: with the ledger or the price list off, empty or unreadable,
 * nothing is drafted. Never throws.
 */
const db = require('../models/db');
const logger = require('./logger');
const { gateEnvValue, llmCostTrackingLive } = require('../config/feature-gates');
const { etDateString, parseETDateTime, addETDays } = require('../utils/datetime-et');

const LANES = ['estimate_followup', 'sms_verifier', 'sms_service_identity', 'sms_person_check'];
const DEFAULT_CAP_USD = 3;
const UNPRICED_CALL_USD = 0.1;
const DRAFT_CENTS = 20; // about three drafts and three fact checks
const FINISHED_DRAFT_CENTS = 12; // two of each: one draft and its check cost about 5.6 cents (December 2026)
const CHECK_CENTS = 1;
const SET_ASIDE = 'sms-review-draft-cents';
const OPEN = 'sms-review-draft-open-cents'; // the calls not finished yet, on any server: the ledger cannot show them

/** Adds to both shared counts of the day in one statement (negative gives back) and returns their new totals, in cents. */
async function addCents(day, setAside, open) {
  const result = await db.raw(
    `INSERT INTO public_llm_daily_usage AS usage (bucket, day, count)
     VALUES (?, ?::date, ?::int), (?, ?::date, ?::int)
     ON CONFLICT (bucket, day)
     DO UPDATE SET count = GREATEST(usage.count + EXCLUDED.count, 0), updated_at = now()
     RETURNING bucket, count`,
    [SET_ASIDE, day, setAside, OPEN, day, open],
  );
  const total = (bucket) => Number(result?.rows?.find((row) => row.bucket === bucket)?.count ?? NaN);
  const totals = { setAside: total(SET_ASIDE), open: total(OPEN) };
  if (!Number.isFinite(totals.setAside + totals.open)) throw new Error('the reservation returned no row');
  return totals;
}

function dailyCapUsd() {
  const raw = String(process.env.SMS_DRAFT_DAILY_CAP_USD ?? '').trim();
  return /^\d+(\.\d+)?$/.test(raw) ? Number(raw) : DEFAULT_CAP_USD;
}

/** Takes `cents` of today's limit for calls about to be made, and returns the day it took them from. False: do not make the calls. */
async function takeSpend(cents, { now = new Date() } = {}) {
  if (!gateEnvValue('GATE_LLM_CALL_LEDGER') || !llmCostTrackingLive()) {
    logger.warn('[sms-draft-spend] no draft: cost tracking is off, so the daily limit cannot be checked');
    return false;
  }
  const day = etDateString(now);
  let taken = false;
  try {
    const { setAside, open } = await addCents(day, cents, cents);
    taken = true;
    // To the end of the day, not to `now`: a call saved while the cents above were being taken counts.
    const midnight = (date) => parseETDateTime(`${etDateString(date)}T00:00`);
    const { byLane, priced } = await require('./llm-cost').laneCosts(midnight(now), midnight(addETDays(now, 1)));
    if (!priced) throw new Error('no model prices');
    const spent = LANES.reduce((sum, id) => {
      const lane = byLane.get(id);
      return sum + (lane ? lane.usd + lane.unpricedCalls * UNPRICED_CALL_USD : 0);
    }, 0);
    if (spent + open / 100 <= dailyCapUsd() && setAside / 100 <= dailyCapUsd()) return day;
    logger.warn(`[sms-draft-spend] no draft: daily limit reached ($${spent.toFixed(2)} spent, $${(setAside / 100).toFixed(2)} set aside, limit $${dailyCapUsd().toFixed(2)})`);
  } catch (err) {
    logger.warn(`[sms-draft-spend] no draft: today's spend could not be read (${err.message})`);
  }
  if (taken) await addCents(day, -cents, -cents).catch((err) => logger.warn(`[sms-draft-spend] a refused request stays counted until midnight (${err.message})`));
  return false;
}

/**
 * The calls are done, so the ledger has their real cost: only the usual cost stays set aside, on the day it was taken from. Never throws;
 * if it cannot be saved, or the server stops first, the whole amount counts until midnight.
 */
async function finishSpend(day, cents, usual) {
  if (!day) return; // nothing was taken
  await require('./llm-dispatch-metrics').ledgerWritesDone(); // the cost is saved behind the answer: it must show before the cents are given back
  await addCents(day, usual - cents, -cents)
    .catch((err) => logger.warn(`[sms-draft-spend] a finished request keeps its full amount until midnight (${err.message})`));
}

// Whoever takes one finishes it with the day it got, however it ended.
const takeDraft = (opts) => takeSpend(DRAFT_CENTS, opts);
const finishDraft = (day) => finishSpend(day, DRAFT_CENTS, FINISHED_DRAFT_CENTS);
const takeCheck = (opts) => takeSpend(CHECK_CENTS, opts);
const finishCheck = (day) => finishSpend(day, CHECK_CENTS, CHECK_CENTS);

module.exports = { takeDraft, finishDraft, takeCheck, finishCheck, dailyCapUsd };
