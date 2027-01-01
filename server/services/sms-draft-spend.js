/**
 * Daily dollar limit for the automatic "Suggested reply" drafts on inbound
 * texts (estimate-conversion-agent.js#generateLlmReviewDraft).
 *
 * Each of two counts must stay under the limit by itself. A finished draft is in both, so they are never added together:
 *   - Set aside, in a shared daily counter (one atomic add, every server). A draft takes DRAFT_CENTS before its first call and
 *     keeps FINISHED_DRAFT_CENTS of it when it is done; a person check takes CHECK_CENTS. Ledger writes can fail without a word,
 *     so this count holds the limit alone. A draft cut off by a restart keeps the whole amount.
 *   - The call ledger's own estimate for today (Eastern), over every lane a draft is charged to, plus the drafts this server is
 *     writing now, which the ledger cannot show yet. The fact-check and service lanes are shared with other SMS drafting. A call
 *     the price list does not cover counts at UNPRICED_CALL_USD.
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
const FINISHED_DRAFT_CENTS = 12; // two of each: one draft and its check cost about 5.6 cents (December 2026)
const CHECK_CENTS = 1;
const RESERVE_BUCKET = 'sms-review-draft-cents';

let openCents = 0; // taken on this server and not finished, so the ledger cannot show it yet

/** Adds cents to the day's shared count (negative for a request that was refused or a draft that is done) and returns the new total. */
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
  openCents += cents;
  try {
    const total = await addReserved(day, cents);
    taken = true;
    const { byLane, priced } = await require('./llm-cost').laneCosts(parseETDateTime(`${day}T00:00`), now);
    if (!priced) throw new Error('no model prices');
    const spent = LANES.reduce((sum, id) => {
      const lane = byLane.get(id);
      return sum + (lane ? lane.usd + lane.unpricedCalls * UNPRICED_CALL_USD : 0);
    }, 0);
    if (spent + openCents / 100 <= dailyCapUsd() && total / 100 <= dailyCapUsd()) return true;
    logger.warn(`[sms-draft-spend] no draft: daily limit reached ($${spent.toFixed(2)} spent, $${(total / 100).toFixed(2)} set aside, limit $${dailyCapUsd().toFixed(2)})`);
  } catch (err) {
    logger.warn(`[sms-draft-spend] no draft: today's spend could not be read (${err.message})`);
  }
  openCents -= cents;
  if (taken) await addReserved(day, -cents).catch((err) => logger.warn(`[sms-draft-spend] a refused request stays counted until midnight (${err.message})`));
  return false;
}

/** True: one draft may be written now. Whoever takes it calls finishDraft when it is done, however it ended. */
const takeDraft = (opts) => takeSpend(DRAFT_CENTS, opts);

/** The draft is done: the ledger has its real cost, so only the usual cost stays set aside on the day it began. Never throws. */
async function finishDraft(startedAt) {
  openCents = Math.max(openCents - DRAFT_CENTS, 0);
  await addReserved(etDateString(startedAt), FINISHED_DRAFT_CENTS - DRAFT_CENTS)
    .catch((err) => logger.warn(`[sms-draft-spend] a finished draft keeps its full amount until midnight (${err.message})`));
}
/** A person check is one short call: it is not followed until it ends. */
async function takeCheck(opts) {
  const taken = await takeSpend(CHECK_CENTS, opts);
  if (taken) openCents -= CHECK_CENTS;
  return taken;
}

module.exports = { takeDraft, finishDraft, takeCheck, dailyCapUsd };
