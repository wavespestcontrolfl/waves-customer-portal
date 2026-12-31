'use strict';

/**
 * Which of our trades a bid asks for, read from the words already on file. PURE: no database, no clock, NO LLM.
 * A label only: it never files, declines, hides or orders a bid.
 */
const { notOurWork } = require('./rules');

// Our own names in a subject ("Invite for Waves Pest Control") say nothing about the work.
const OUR_NAMES = /\bwaves\s+pest\s+control\b|\bpalmetto\s+exterminators?\b/gi;
const TREE_CARE = /\b(?:trees?|palms?|shrubs?)\s+(?:care|spray\w*|fertiliz\w*|inject\w*|treatments?|health)\b/i;
const TRADES = [
  ['termite', /\b(?:termites?|termiticides?|wdo)\b/i],
  ['pest', /\b(?:pests?|mosquito(?:es)?|rodents?|rats?|exterminat\w*|fumigat\w*|insects?|bed[\s-]*bugs?|fire[\s-]+ants?|ipm)\b/i],
  ['lawn', /\b(?:lawns?|(?<!artificial\s|synthetic\s)turf|weeds?|herbicides?|mole[\s-]+crickets?|chinch|grubs?)\b/i],
  // "Oak Tree Apartments" names a place: a tree counts only beside the care it needs.
  ['tree_shrub', new RegExp(`\\b(?:shrubs?|ornamentals?)\\b|${TREE_CARE.source}`, 'i')],
];
const FERTILIZER = /\b(?:fertiliz\w*|micro[\s-]*nutrients?)\b/i;
// Work named outright that is not ours. Aerial mosquito spraying needs aircraft (owner, 2026-11-18).
const OTHER_WORK = /\b(?:access\s+control|(?:hurricane|storm)\s+repairs?|concrete|electrical|plumbing|roofing|hvac|drywall|paving|painting|flooring|fencing)\b/i;
const AERIAL_SPRAYING = /\b(?:mosquito\s+aerial|aerial\s+(?:mosquito|adulticid))\w*/i;

// The trades one text names, or ['other'] when all it names is upkeep or aerial spraying.
function namedTrades(text) {
  if (notOurWork(text) && !TREE_CARE.test(text)) return ['other'];
  const rest = text.replace(AERIAL_SPRAYING, ' ');
  const found = TRADES.filter(([, words]) => words.test(rest)).map(([trade]) => trade);
  if (FERTILIZER.test(rest) && !found.includes('lawn') && !found.includes('tree_shrub')) found.push('lawn');
  return found.length === 0 && rest !== text ? ['other'] : found;
}

/**
 * @returns {string[]} any of 'termite', 'pest', 'lawn', 'tree_shrub'; or ['other'] when the words name only work we do
 * not do; or [] when they do not say. The package is the part we are asked to price, so it is read before the
 * project's name; the email subject is read only when neither names a trade.
 */
function tradesOf({ package_name: packageName, project_title: title, first_subject: subject } = {}) {
  const [pkg, project, mail] = [packageName, title, subject].map((value) => String(value || '').replace(OUR_NAMES, ' '));
  for (const text of [pkg, project]) {
    const found = namedTrades(text);
    if (found.length) return found;
    if (OTHER_WORK.test(text)) return ['other'];
  }
  return namedTrades(mail);
}

module.exports = { tradesOf };
