/**
 * Which card a pest re-service gets, from what the customer told us (owner 2026-12-24: "Resources should be malleable ...
 * worried about spiders ... German cockroaches ... ants ... pretty much all we get callbacks for").
 *
 * A re-service is booked under one catalog key (pest_re_service) whatever the pest, so the general pest card used to answer
 * every one. When the booking's own words name exactly one of the three pests, `cardKeyFor` returns that pest's card key,
 * which protocol-matcher.js claims by key like any catalog service (its reasons start `reservice_`). The visit's real key never changes: billing, reports and
 * the re-service rules keep reading pest_re_service.
 *
 * Otherwise it returns the visit's own key, and the general card stays: no pest named, a second pest of any kind named, a pest ruled out ("no ants"), or
 * "roaches" with no species, since an outdoor palmetto bug is not a German roach job.
 */
const RESERVICE_KEY = 'pest_re_service';

const CARD_KEYS = Object.freeze({
  german_roach: 'pest_re_service_german_roach',
  spiders: 'pest_re_service_spiders',
  ants: 'pest_re_service_ants',
});

// Pharaoh ants must not be sprayed with the ant card's products: they are not the ant card, and naming them beats a plain
// "ants" pick, so they are in OTHER_PESTS too. Fire ants are the ant card's own (owner 2026-12-26): it has their mound drench.
const EXCLUDED_ANT = 'phar[aoh]+(?:\\ss)?';
const PESTS = [
  ['german_roach', /\bgerman\s+(?:cock)?roach(?:es)?\b/g],
  ['spiders', /\bspiders?\b/g],
  ['ants', new RegExp(`(?<!\\b(?:${EXCLUDED_ANT})\\s)\\bants?\\b`, 'g')],
];
// Any of these beside one of the three is a second pest, and the general card stays.
const OTHER_PESTS = [
  new RegExp(`\\b(?:${EXCLUDED_ANT})\\s?ants?\\b`, 'g'),
  /\b(?:american|australian|oriental|asian|smoky\s?brown|brown\s?banded|wood)\s+(?:cock)?roach(?:es)?\b|\b(?:palmetto|water)\s?bugs?\b/g,
  /\b(?:wasps?|bees?|hornets?|yellow\s?jackets?|mud\s?daubers?|fleas?|ticks?|bed\s?bugs?|silverfish|earwigs?|millipedes?|centipedes?|scorpions?|termites?|rodents?|rats?|mice|mouse|mosquito(?:e?s)?|flies|gnats?|moths?|beetles?|weevils?|crickets?|mites?)\b/g,
];
const ANY_ROACH = /\b(?:cock)?roach(?:es)?\b/g;
const RULED_OUT = /\b(?:no|not|never|without|isn t|aren t|wasn t|weren t|don t|didn t|haven t)\b(?:\s+\w+){0,3}\s*$/;

const wordsOf = (value) => String(value || '').toLowerCase().split(/[.;\n]+/)
  .map((sentence) => sentence.replace(/[^a-z0-9]+/g, ' ').trim()).filter(Boolean);

function namesPest(sentences, pattern) {
  return sentences.some((text) => [...text.matchAll(pattern)].some((hit) => !RULED_OUT.test(text.slice(0, hit.index))));
}

function pestChips(value) {
  if (typeof value !== 'string') return Array.isArray(value) ? value : [];
  try { return pestChips(JSON.parse(value) || []); } catch { return []; }
}

// The re-service itself, or a free callback booked under a regular pest key (or none, with a pest name).
function isPestReservice(visit, serviceKey) {
  if (serviceKey === RESERVICE_KEY) return true;
  if (visit.is_callback !== true) return false;
  return serviceKey ? /^(?:pest_general_\w+|one_time_pest_control)$/.test(serviceKey) : /^(?:\w+ )*pest control(?: re-?service| callback)?$/i.test(String(visit.service_type || '').trim());
}

// "Roaches" beside "German roaches" is the same pest; beside ants or spiders it is a second one. So is the picker's
// "Something else" beside another pick; alone, the customer's words say what it is.
function namesSecondPest(sentences, chips, pest) {
  if (chips.length > 1 && chips.includes('other')) return true;
  const others = pest === 'german_roach' ? OTHER_PESTS : [...OTHER_PESTS, ANY_ROACH];
  return others.some((pattern) => namesPest(sentences, pattern));
}

/** `visit`: a scheduled_services row. `serviceKey`: its catalog key (the booking snapshot, else the live row). */
function cardKeyFor(visit, serviceKey) {
  const own = serviceKey || null;
  if (!isPestReservice(visit, serviceKey)) return own;
  const chips = pestChips(visit.customer_request_pests);
  const sentences = [visit.customer_request, visit.notes, ...chips].flatMap(wordsOf);
  const named = PESTS.filter(([, pattern]) => namesPest(sentences, pattern));
  if (named.length !== 1 || namesSecondPest(sentences, chips, named[0][0])) return own;
  return CARD_KEYS[named[0][0]];
}

/** The columns cardKeyFor reads, beside service_type, and the picked roach (roach-kind.js). */
const CARD_COLUMNS = ['customer_request', 'customer_request_pests', 'notes', 'is_callback', 'roach_kind'];

module.exports = { CARD_KEYS, CARD_COLUMNS, cardKeyFor };
