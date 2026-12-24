// Which price-match asks are new, and which are worth making. Pure rules plus one read of past drafts.
//
// One product is asked about once. A draft that is waiting, sent, or dismissed in the last ASKED_DAYS covers its
// products until the saving grows by MATERIAL_GAIN: a small price move or a corrected shipping note is not a new ask
// (drafts 17, 18 and 19 asked for the same five items).
const { lineFor } = require('./mark-email');
const { addETDays } = require('../../utils/datetime-et');

const ASKED_DAYS = 90;
const MATERIAL_GAIN = 0.03; // of the price: 3 cents more off each dollar
const TOP_LINES = 5;
const TOP_MIN_YEARLY = 50;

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
  && savingsOf(match) < savingsOf(p) + MATERIAL_GAIN);

/** The open list ({ id, matches }) and every match already asked, being sent, or turned down in the last ASKED_DAYS. */
async function loadPastAsks(db, { now = new Date() } = {}) {
  const since = addETDays(now, -ASKED_DAYS);
  const rows = await db('price_match_drafts').whereIn('status', ['pending', 'sending', 'sent', 'dismissed'])
    .select('id', 'status', 'matches', 'sent_at', 'dismissed_at');
  const recent = (row) => row.status === 'sending' || new Date(row.sent_at || row.dismissed_at) >= since;
  return {
    open: rows.filter((r) => r.status === 'pending').map((r) => ({ id: r.id, matches: parseMatches(r.matches) })),
    settled: rows.filter((r) => r.status !== 'pending' && recent(r)).flatMap((r) => parseMatches(r.matches)),
  };
}

/**
 * This run's list. `matches` carry yearlySaving; `answered` holds the answerKey of every seller that really answered,
 * so an open ask leaves the list only when its own seller was read again and is no longer cheaper.
 * @returns {{ duplicates: number, top: object[], rest: object[] }} top is empty when the open list can stay as it is.
 */
function planAsks(matches, { open, settled }, answered) {
  const waiting = open.flatMap((draft) => draft.matches);
  const unasked = matches.filter((m) => !covers(settled)(m));
  const isNew = (m) => unasked.includes(m) && !covers(waiting)(m);
  const found = new Set(matches.map(productKey));
  const kept = new Map(waiting.filter((m) => !found.has(productKey(m)) && !answered.has(answerKey(m.product, m.competitor?.vendor)) && !covers(settled)(m))
    .map((m) => [productKey(m), m]));
  const ranked = [...unasked, ...kept.values()].sort((a, b) => (b.yearlySaving || 0) - (a.yearlySaving || 0));
  const top = ranked.filter((m) => m.yearlySaving >= TOP_MIN_YEARLY).slice(0, TOP_LINES);
  const duplicates = matches.filter((m) => !isNew(m)).length;
  // Several open lists (drafts 19 to 21, from before there was one) become one, even with nothing new on it.
  if (!top.some(isNew) && open.length < 2) return { duplicates, top: [], rest: [] };
  return { duplicates, top, rest: ranked.filter((m) => !top.includes(m)) };
}

/** What a match is worth a year: its saving on what we spend on the product in 12 months. */
const withYearlySaving = (match, spend) => ({ ...match, yearlySaving: cents(savingsOf(match) * (Number(spend) || 0)) });

module.exports = { loadPastAsks, planAsks, withYearlySaving, answerKey, parseMatches };
