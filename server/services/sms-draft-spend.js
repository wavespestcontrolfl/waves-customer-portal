/**
 * Daily dollar limit for the automatic "Suggested reply" drafts on inbound
 * texts (estimate-conversion-agent.js#generateLlmReviewDraft).
 *
 * Spend is the call ledger's own estimate for today (Eastern), over every lane
 * a draft is charged to. The fact-check and service lanes are shared with other
 * SMS drafting, so the total can read high, never low. A call the price list
 * does not cover counts at UNPRICED_CALL_USD. Each draft first sets aside
 * RESERVE_CENTS in the shared daily counter (one atomic add, every server) and
 * only then reads the ledger, so drafts starting together on any server see
 * each other. A finished draft gives its cents back; one cut off by a restart
 * keeps them until midnight, which can only lower the limit.
 *
 * Ledger writes can fail without a word, so a shared daily count of drafts
 * (DRAFT_COUNT_CAP) is the backstop, across restarts and servers.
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
const RESERVE_CENTS = 20; // about three drafts and three checks
const RESERVE_BUCKET = 'sms-review-draft-cents';
const DRAFT_COUNT_CAP = { bucket: 'sms-review-draft', defaultMax: 60, failClosed: true };

/** Adds cents to the day's shared reservation (negative gives them back) and returns the new total. */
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

/** A release function when one more draft fits under today's limit, else null. */
async function reserveDraft({ now = new Date() } = {}) {
  if (!gateEnvValue('GATE_LLM_CALL_LEDGER') || !llmCostTrackingLive()) {
    logger.warn('[sms-draft-spend] no draft: cost tracking is off, so the daily limit cannot be checked');
    return null;
  }
  const day = etDateString(now);
  let held = false;
  const release = async () => {
    if (!held) return;
    held = false;
    await addReserved(day, -RESERVE_CENTS).catch((err) => logger.warn(`[sms-draft-spend] a reservation stays until midnight (${err.message})`));
  };
  try {
    const reserved = await addReserved(day, RESERVE_CENTS); // before the ledger read: see the header
    held = true;
    const midnight = parseETDateTime(`${day}T00:00`);
    const { byLane, priced } = await require('./llm-cost').laneCosts(midnight, now);
    if (!priced) throw new Error('no model prices');
    const spent = LANES.reduce((sum, id) => {
      const lane = byLane.get(id);
      return sum + (lane ? lane.usd + lane.unpricedCalls * UNPRICED_CALL_USD : 0);
    }, 0);
    const { consumeSharedDailyCap } = require('../middleware/public-llm-shared-cap');
    if (spent + reserved / 100 <= dailyCapUsd()
      && (await consumeSharedDailyCap(DRAFT_COUNT_CAP)).allowed) return release;
    logger.warn(`[sms-draft-spend] no draft: daily limit reached ($${spent.toFixed(2)} of $${dailyCapUsd().toFixed(2)}, $${(reserved / 100).toFixed(2)} set aside)`);
  } catch (err) {
    logger.warn(`[sms-draft-spend] no draft: today's spend could not be read (${err.message})`);
  }
  await release();
  return null;
}

module.exports = { reserveDraft, dailyCapUsd };
