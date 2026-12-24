/**
 * Which card a pest re-service gets, from what the customer told us (owner 2026-12-24: "Resources should be malleable ...
 * worried about spiders ... German cockroaches ... ants ... pretty much all we get callbacks for").
 *
 * A re-service is booked under one catalog key (pest_re_service) whatever the pest, so the general pest card used to answer
 * every one. When the booking's own words name exactly one of the three pests, `cardKeyFor` returns that pest's card key,
 * which protocol-matcher.js claims by key like any catalog service (its reasons start `reservice_`). The visit's real key never changes: billing, reports and
 * the re-service rules keep reading pest_re_service.
 *
 * Otherwise it returns the visit's own key, and the general card stays: no pest named, two of them named, a pest ruled out ("no ants"), or "roaches" with
 * no species, since an outdoor palmetto bug is not a German roach job.
 */
const RESERVICE_KEY = 'pest_re_service';

const CARD_KEYS = Object.freeze({
  german_roach: 'pest_re_service_german_roach',
  spiders: 'pest_re_service_spiders',
  ants: 'pest_re_service_ants',
});

// Fire ants are yard work and Pharaoh ants must not be sprayed with the ant card's products: neither is the ant card.
const PESTS = [
  ['german_roach', /\bgerman\s+(?:cock)?roach(?:es)?\b/g],
  ['spiders', /\bspiders?\b/g],
  ['ants', /(?<!\b(?:fire|pharaoh|pharoah)\s)\bants?\b/g],
];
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

/** `visit`: a scheduled_services row. `serviceKey`: its catalog key (the booking snapshot, else the live row). */
function cardKeyFor(visit, serviceKey) {
  const own = serviceKey || null;
  if (!isPestReservice(visit, serviceKey)) return own;
  const sentences = [visit.customer_request, visit.notes, ...pestChips(visit.customer_request_pests)].flatMap(wordsOf);
  const named = PESTS.filter(([, pattern]) => namesPest(sentences, pattern));
  return named.length === 1 ? CARD_KEYS[named[0][0]] : own;
}

/** The columns cardKeyFor reads, beside service_type. */
const CARD_COLUMNS = ['customer_request', 'customer_request_pests', 'notes', 'is_callback'];

module.exports = { CARD_KEYS, CARD_COLUMNS, cardKeyFor };
