'use strict';

/**
 * Estimates that learn from the owner's price edits (owner 2026-12-30: "build the estimates that learn from my edits").
 *
 * Every AI draft from a call or text that a person sends records, for each service, how far above the calculated price it
 * went out (estimate-learning.js `lineRaises`). Once a week, when he keeps making the same change, one card waits in
 * Approvals (set_learned_price). Nothing changes until he taps it. After a yes, new AI drafts start at that raise, and each
 * of them waits for a person: the note below keeps it out of the automatic send (call-estimate-auto-send.js).
 *
 * A raise is always counted from the calculated price, never from an earlier rule, so a rule cannot grow by itself.
 * Discounts are not learned. GATE_ESTIMATE_LEARNED_PRICES off = no card and no learned raise; the counting goes on.
 */
const db = require('../models/db');
const logger = require('./logger');
const { estimateLearnedPricesLive } = require('../config/feature-gates');
const { extractAppliedRaisesFromEngine, isEstimatePriceRaiseGateOn, storedLinePriceOverridesOf } = require('./pricing-engine/line-price-raises');

const SETTING = 'estimate.learned_prices';
const WINDOW_DAYS = 90;
const MIN_SAME_EDITS = 4;
const MAX_RAISE = 100;
const REASON = 'Learned from your edits';

// The engine's input key for a repeating service, the line it prices, and what staff call it.
const SERVICES = Object.freeze({
  pest: { line: 'pest_control', name: 'pest' },
  lawn: { line: 'lawn_care', name: 'lawn' },
  mosquito: { line: 'mosquito', name: 'mosquito' },
  treeShrub: { line: 'tree_shrub', name: 'tree and shrub' },
  palmInjection: { line: 'palm_injection', name: 'palm injection' },
  rodentBait: { line: 'rodent_bait', name: 'rodent bait' },
});
// An AI draft may call palm injection `palm`.
const lineOf = (key) => SERVICES[key === 'palm' ? 'palmInjection' : key]?.line;
const LINES = Object.values(SERVICES).map(({ line }) => line);
const nameOf = (line) => Object.values(SERVICES).find((service) => service.line === line)?.name || line;
const cents = (value) => Math.round(Number(value) * 100) / 100;

/** What an estimate adds to the calculated price of each repeating service it holds: { lawn_care: 6, pest_control: 0 }. */
function lineRaisesOf(estimateData, serviceKeys) {
  const stored = storedLinePriceOverridesOf(estimateData) || {};
  const held = (serviceKeys || []).map(lineOf).filter(Boolean);
  return Object.fromEntries(held.map((line) => [line, cents(stored[line]?.raiseAmount) || 0]));
}

function parse(value) {
  try { return JSON.parse(value) || {}; } catch { return {}; }
}

/** { rules: { line: { raise, since } }, asked: { line: at } } */
async function readState(conn = db) {
  const row = await conn('system_settings').where({ key: SETTING }).first('value');
  const { rules = {}, asked = {} } = parse(row?.value);
  return { rules, asked };
}

async function changeState(change) {
  return db.transaction(async (trx) => {
    await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [SETTING]);
    const state = await readState(trx);
    const answer = change(state);
    if (answer === false) return false;
    await trx('system_settings').insert({ key: SETTING, value: JSON.stringify(state), category: 'estimates' })
      .onConflict('key').merge({ value: JSON.stringify(state), updated_at: trx.fn.now() });
    return true;
  });
}

const raiseNow = (state, line) => Number(state.rules[line]?.raise) || 0;

/** Saves what the card showed, only while the raise it named as "now" still is. 0 ends the rule. */
function saveRaise(line, { from, to }) {
  return changeState((state) => {
    if (raiseNow(state, line) !== from) return false;
    if (to > 0) state.rules[line] = { raise: to, since: new Date().toISOString() };
    else delete state.rules[line];
    state.asked[line] = new Date().toISOString();
    return true;
  });
}

/**
 * The raise on each counted draft that held this service, newest first. Only drafts made since he was last asked: a no, or a
 * yes, is not asked again on the same edits.
 */
async function raisesSent(line, { since = null, conn = db } = {}) {
  const rows = await conn('estimate_learning_events as event').join('estimates', 'estimates.id', 'event.estimate_id')
    .where('event.event_type', 'sent')
    .whereRaw("event.edit_summary -> 'lineRaises' -> ? IS NOT NULL", [line])
    .whereRaw('estimates.created_at > GREATEST(now() - make_interval(days => ?), ?::timestamptz)', [WINDOW_DAYS, since])
    .orderBy('estimates.created_at', 'desc')
    .select(conn.raw("(event.edit_summary -> 'lineRaises' ->> ?)::numeric as raise", [line]));
  return rows.map(({ raise }) => Number(raise));
}

function middle(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const half = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[half] : (sorted[half - 1] + sorted[half]) / 2;
}

/** The raise his edits point to, in whole dollars, or null: at least four the same way, and more than half of them all. */
function raiseToOffer(raises, now) {
  for (const same of [raises.filter((raise) => raise >= now + 1), raises.filter((raise) => raise <= now - 1)]) {
    if (same.length < MIN_SAME_EDITS || same.length * 2 <= raises.length) continue;
    const to = Math.min(MAX_RAISE, Math.floor(middle(same)));
    return to === now ? null : to;
  }
  return null;
}

/** For the card: how many of the drafts he sent went out above the calculated price, and by how much. */
function editsInWords(raises) {
  const raised = raises.filter((raise) => raise > 0);
  if (!raises.length) return 'None counted yet';
  if (!raised.length) return `Not raised on any of ${raises.length}`;
  const [low, high] = [Math.min(...raised), Math.max(...raised)];
  return `Raised on ${raised.length} of ${raises.length}, by ${low === high ? dollars(low) : `${dollars(low)} to ${dollars(high)}`}`;
}
const dollars = (value) => `$${Number.isInteger(value) ? value : value.toFixed(2)}`;

const live = () => estimateLearnedPricesLive() && isEstimatePriceRaiseGateOn();

/** The approved raises, for one new AI draft. A failed read prices the draft as calculated. */
async function approvedRaises() {
  if (!live()) return {};
  try {
    const { rules } = await readState();
    return Object.fromEntries(Object.entries(rules).filter(([line, { raise }]) => LINES.includes(line) && raise > 0).map(([line, { raise }]) => [line, raise]));
  } catch (err) {
    logger.warn(`[learned-prices] the approved raises could not be read (code=${err.code || err.name})`);
    return {};
  }
}

/** The part of the engine's input that carries them: homes only, and only for services on this draft. */
function learnedOverrides(raises, intent) {
  if (!raises || intent?.is_commercial === true) return {};
  const held = Object.keys(intent?.services || {}).map(lineOf).filter((line) => raises[line] > 0);
  return held.length ? { linePriceOverrides: Object.fromEntries(held.map((line) => [line, { raiseAmount: raises[line], reason: REASON }])) } : {};
}

/** A draft that starts at a learned price waits for a person: the reason alone keeps it out of the automatic send. */
function holdForLearnedPrice(classification, engineResult) {
  const raised = extractAppliedRaisesFromEngine(engineResult).filter(({ reason }) => reason === REASON);
  if (!raised.length || classification.lane === 'red') return classification;
  const notes = raised.map(({ service, raiseAmount }) => `${nameOf(service)} starts ${dollars(raiseAmount)} higher per visit, learned from your edits`);
  return { ...classification, lane: 'yellow', reasons: [...(classification.reasons || []), ...notes] };
}

module.exports = {
  LINES, MAX_RAISE, REASON, live, nameOf, dollars, lineRaisesOf, readState, changeState, raiseNow, saveRaise, raisesSent,
  raiseToOffer, editsInWords, approvedRaises, learnedOverrides, holdForLearnedPrice,
};
