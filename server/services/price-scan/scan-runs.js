// What the last price checks got from each store: how many prices, or why none (owner 2026-12-30).
const dbModule = require('../../models/db');
const logger = require('../logger');
const { addETDaysAtWallClock, etDateString } = require('../../utils/datetime-et');

const TABLE = 'price_scan_runs';
const SHOWN_DAYS = 7; // a store nobody has read for a week is not "checked"

/** Saves one run's per-store tally (weekly-scan.js tallyBreakdown). Never throws: a run is not lost over its own record. */
async function recordRun(stores, { conn = dbModule, source = 'server', now = new Date() } = {}) {
  try {
    if (!Object.keys(stores || {}).length) return false;
    await conn(TABLE).insert({ source, ran_at: now, stores: JSON.stringify(stores) });
    return true;
  } catch (err) {
    logger.error(`[price-scan] what each store gave could not be saved: ${err.message}`);
    return false;
  }
}

// The reason most of a store's products gave no price; the first one said wins a tie.
const mainReason = (skipped) => Object.entries(skipped || {}).sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;

/**
 * Each store's newest answer, most prices first: { store, prices, reason, on }. The server and the Mac can both read a store
 * on one day; the one that got prices is that day's answer.
 */
async function latestStores({ conn = dbModule, now = new Date() } = {}) {
  const runs = await conn(TABLE).where('ran_at', '>', addETDaysAtWallClock(now, -SHOWN_DAYS)).orderBy('ran_at', 'desc').select('ran_at', 'stores');
  const answers = runs.flatMap(({ ran_at: ranAt, stores }) => Object.entries(stores).map(([store, { verified, otherPacks = 0, skipped }]) => {
    const prices = verified + otherPacks; // every pack size the store priced is kept (keep-prices.js)
    return { store, prices, reason: prices ? null : mainReason(skipped), on: etDateString(new Date(ranAt)) };
  }));
  const best = new Map();
  for (const answer of answers) {
    const held = best.get(answer.store);
    if (!held || (held.on === answer.on && !held.prices && answer.prices)) best.set(answer.store, answer);
  }
  return [...best.values()].sort((a, b) => b.prices - a.prices || a.store.localeCompare(b.store));
}

module.exports = { recordRun, latestStores };
