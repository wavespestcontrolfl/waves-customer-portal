// Which price-match asks are new, and which are worth making. Pure rules plus one read of past drafts.
//
// One product is asked about once. A draft that is waiting, sent, or dismissed in the last ASKED_DAYS covers its
// products until the saving grows by MATERIAL_GAIN: a small price move or a corrected shipping note is not a new ask
// (drafts 17, 18 and 19 asked for the same five items).
const { lineFor } = require('./mark-email');
const { addETDaysAtWallClock } = require('../../utils/datetime-et');

const ASKED_DAYS = 90;
const MATERIAL_GAIN = 0.03; // of the price: 3 cents more off each dollar
const ROUNDING = 1e-9;
const SAME_PRICE = 0.01;
const TOP_LINES = 5;
const TOP_MIN_YEARLY = 50;
const MARK_ANYTIME_YEARLY = 100; // worth asking Mark about without the month's wait (price-match-draft.js)

const cents = (n) => Math.round(Number(n) * 100) / 100;
const productKey = (match) => String(match?.product || '').trim().toLowerCase();
// One seller's answer about one product.
const answerKey = (product, vendor) => `${productKey({ product })}|${String(vendor || '').trim().toLowerCase()}`;
const savingsOf = (match) => lineFor(match).savingsPct || 0;

// A draft's `matches` (jsonb -> array, but accept a string too).
function parseMatches(m) {
  if (Array.isArray(m)) return m;
  if (typeof m === 'string') { try { return JSON.parse(m); } catch { return []; } }
  return [];
}

const covers = (past) => (match) => past.some((p) => productKey(p) === productKey(match)
  && savingsOf(match) < savingsOf(p) + MATERIAL_GAIN - ROUNDING);

/** The open list ({ id, matches }) and every match already asked, being sent, or turned down in the last ASKED_DAYS. */
async function loadPastAsks(db, { now = new Date() } = {}) {
  const since = addETDaysAtWallClock(now, -ASKED_DAYS);
  const rows = await db('price_match_drafts').whereIn('status', ['pending', 'sending', 'sent', 'dismissed'])
    .select('id', 'status', 'matches', 'sent_at', 'dismissed_at');
  const recent = (row) => row.status === 'sending' || new Date(row.sent_at || row.dismissed_at) >= since;
  return {
    open: rows.filter((r) => r.status === 'pending').map((r) => ({ id: r.id, matches: parseMatches(r.matches) })),
    settled: rows.filter((r) => r.status !== 'pending' && recent(r)).flatMap((r) => parseMatches(r.matches)),
  };
}

const isWorthAsking = (m) => m.yearlySaving == null || m.yearlySaving >= TOP_MIN_YEARLY; // a list from before the sums has none

// Whether an open ask still says what this run found: same seller, the same prices, the same side of both limits.
function stillTrue(ask, matches) {
  const now = matches.find((m) => answerKey(m.product, m.competitor?.vendor) === answerKey(ask.product, ask.competitor?.vendor));
  if (!now) return false;
  const [was, is] = [lineFor(ask), lineFor(now)];
  const moved = (a, b) => !(Math.abs(a - b) <= Math.abs(a) * SAME_PRICE);
  if (moved(was.siteLanded, is.siteLanded) || moved(was.compLanded, is.compLanded) || was.siteQty !== is.siteQty || was.compQty !== is.compQty) return false;
  if (ask.yearlySaving == null) return false; // from before the sums: take this run's, with its worth
  return [TOP_MIN_YEARLY, MARK_ANYTIME_YEARLY].every((limit) => (now.yearlySaving >= limit) === (ask.yearlySaving >= limit));
}

/**
 * This run's list. `matches` carry yearlySaving; `answered` holds the answerKey of every seller that really answered,
 * so an open ask leaves the list only when its own seller was read again and is no longer cheaper.
 * @returns {{ duplicates: number, top: object[], rest: object[], retire: boolean }} top is empty when the open list can
 *   stay as it is; with `retire` nothing on it holds any more.
 */
function planAsks(matches, { open, settled }, answered) {
  const waiting = open.flatMap((draft) => draft.matches);
  const wasAnswered = (m) => answered.has(answerKey(m.product, m.competitor?.vendor));
  const unasked = matches.filter((m) => !covers(settled)(m));
  const isNew = (m) => unasked.includes(m) && !covers(waiting)(m);
  // One quote a product: the better of this run's and one still waiting on a seller that did not answer.
  const byProduct = new Map();
  for (const m of [...unasked, ...waiting.filter((w) => !wasAnswered(w) && !covers(settled)(w))]) {
    const other = byProduct.get(productKey(m));
    if (!other || savingsOf(m) > savingsOf(other)) byProduct.set(productKey(m), m);
  }
  const ranked = [...byProduct.values()].sort((a, b) => (b.yearlySaving || 0) - (a.yearlySaving || 0));
  const top = ranked.filter(isWorthAsking).slice(0, TOP_LINES);
  const duplicates = matches.filter((m) => !isNew(m)).length;
  // An open ask that was sent or turned down on another list, or is no longer true: the list must not be sent as it stands.
  const outdated = waiting.some((w) => covers(settled)(w) || (wasAnswered(w) && !stillTrue(w, matches)));
  // Several open lists (drafts 19 to 21, from before there was one) become one, even with nothing new on it.
  if (!top.some(isNew) && open.length < 2 && !outdated) return { duplicates, top: [], rest: [], retire: false };
  return { duplicates, top, rest: ranked.filter((m) => !top.includes(m)), retire: outdated && !top.length };
}

/** What a match is worth a year: its saving on what we spend on the product in 12 months. */
const withYearlySaving = (match, spend) => ({ ...match, yearlySaving: cents(savingsOf(match) * (Number(spend) || 0)) });

module.exports = { MARK_ANYTIME_YEARLY, loadPastAsks, planAsks, withYearlySaving, answerKey, parseMatches };
