/**
 * Lawn report "Since your last visit" copy.
 *
 * The customer render of the treatment memory (P12): what the last visit applied, and which
 * of the topics that visit said it would watch are still on the list today. Nothing here
 * compares scores between visits (owner 2026-12-22: reports carry no score or trend).
 *
 * Selection, not writing (owner ruling 2026-10-01): every sentence here is a
 * fixed string picked by a closed key (a product kind, a watch topic). No model,
 * no number, no date and no timing word is ever composed; the visit date rides
 * beside the lines as data and the client prints it in the label.
 * checkLawnModelCopy is the second layer over the applied line: a line it
 * rejects is left out, so an edit to this table that breaks a guard removes the
 * line instead of publishing it.
 *
 * What it never says:
 *   - a better / same / worse verdict on a watched topic: that comes only from
 *     a same-spot recheck record (owner ruling 2026-09-29), which nothing
 *     writes yet. "Still on our watch list" restates today's own finding.
 *
 * Pure: no I/O, no clock, no gate.
 */
const { checkLawnModelCopy } = require('./lawn-copy-guards');

const MAX_APPLIED_NOUNS = 3;

// What a product kind is called in the applied line. Keys are the closed set
// the memory freezes (lawn-visit-memory TAG_BY_KIND).
const APPLIED_NOUN = {
  herbicide: 'weed control',
  pre_emergent: 'weed prevention',
  fungicide: 'fungus protection',
  insecticide: 'insect control',
  fertilizer: 'fertilizer',
  supplement: 'color support',
  other: 'a lawn treatment',
};

// A prior check's key (lawn-visit-memory CHECK_CATEGORIES) as a watch topic.
const WATCH_TOPIC = {
  weeds: 'weeds',
  damage: 'stressed areas',
  mowing: 'mowing height',
  water: 'watering',
  coverage: 'sprinkler coverage',
};
// The watering banner owns these two topics whenever it is on the page (the
// lead's WATERING_WORDS rule, lawn-report-lead.js).
const BANNER_OWNED_TOPICS = new Set(['water', 'coverage']);
const WATCH_STATUSES = new Set(['watch', 'needs_attention']);

function joinList(items) {
  if (items.length <= 1) return items.join('');
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

function appliedLine(sinceLast) {
  const nouns = [];
  for (const product of Array.isArray(sinceLast?.applied) ? sinceLast.applied : []) {
    const noun = Object.prototype.hasOwnProperty.call(APPLIED_NOUN, product?.kind) ? APPLIED_NOUN[product.kind] : null;
    if (noun && !nouns.includes(noun)) nouns.push(noun);
  }
  // "a lawn treatment" beside a named treatment adds nothing.
  const named = nouns.filter((noun) => noun !== APPLIED_NOUN.other);
  const list = (named.length ? named : nouns).slice(0, MAX_APPLIED_NOUNS);
  return list.length ? `Last visit we applied ${joinList(list)}.` : null;
}

function watchLine(sinceLast, insights, bannerPresent) {
  const today = new Set((Array.isArray(insights) ? insights : [])
    .filter((card) => card && WATCH_STATUSES.has(card.status))
    .map((card) => card.category));
  const topics = [];
  for (const check of Array.isArray(sinceLast?.checks) ? sinceLast.checks : []) {
    const key = check?.key;
    if (!Object.prototype.hasOwnProperty.call(WATCH_TOPIC, key) || !today.has(key)) continue;
    if (bannerPresent && BANNER_OWNED_TOPICS.has(key)) continue;
    if (!topics.includes(WATCH_TOPIC[key])) topics.push(WATCH_TOPIC[key]);
  }
  return topics.length ? `Still on our watch list: ${joinList(topics)}.` : null;
}

/**
 * @param {object} input
 * @param {object|null} input.sinceLast reportV2.sinceLast (P12): { priorDate, applied[], checks[] }
 * @param {object[]} [input.insights] this visit's insight cards (category, status)
 * @param {boolean} [input.bannerPresent] the watering banner carries lines
 * @returns {{ priorDate: string, lines: string[] }|null} null when there is nothing to say
 */
function buildSinceLastCopy({ sinceLast, insights = [], bannerPresent = false } = {}) {
  if (!sinceLast || typeof sinceLast !== 'object') return null;
  const priorDate = /^\d{4}-\d{2}-\d{2}$/.test(String(sinceLast.priorDate || '')) ? sinceLast.priorDate : null;
  if (!priorDate) return null;
  const applied = appliedLine(sinceLast);
  const lines = [
    applied && checkLawnModelCopy(applied, {}).ok ? applied : null,
    watchLine(sinceLast, insights, bannerPresent),
  ].filter(Boolean);
  return lines.length ? { priorDate, lines } : null;
}

module.exports = {
  buildSinceLastCopy,
  APPLIED_NOUN,
  WATCH_TOPIC,
};
