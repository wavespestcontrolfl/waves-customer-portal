'use strict';

// The weeds a technician names in the visit note (owner 2026-12-22: lawns are no
// longer scored, so the "Weed spots" suggestion follows the note, not a score).
// The screen sends only these KEYS to the server, never the note's own words.
// Precision over recall: any doubt (absent, asked about, an earlier visit, a
// product name) names nothing, and a missed weed only loses a suggestion (the
// Weed spots entry stays tappable). Torpedograss and goosegrass are left out:
// the Weed spots products are not offered for them.
const WEEDS = [
  ['dollarweed', 'dollarweed', /\bdollar[\s-]?weeds?\b|\bpennyworts?\b/],
  ['crabgrass', 'crabgrass', /\bcrab[\s-]?grass\b/],
  ['sedge', 'sedge', /\b(?:nut[\s-]?)?sedges?\b|\bnut[\s-]?grass\b/],
  ['kyllinga', 'kyllinga', /\bkyllinga\b/],
  ['doveweed', 'doveweed', /\bdove[\s-]?weeds?\b/],
  ['chamberbitter', 'chamberbitter', /\bchamber[\s-]?bitter\b/],
  ['spurge', 'spurge', /\bspurges?\b/],
  ['clover', 'clover', /\bclovers?\b/],
  ['poa', 'annual bluegrass', /\bpoa\b|\bannual bluegrass\b/],
  ['matchweed', 'matchweed', /\bmatch[\s-]?weeds?\b/],
  ['oxalis', 'oxalis', /\boxalis\b|\bwood[\s-]?sorrels?\b/],
  ['florida_pusley', 'Florida pusley', /\bpus(?:ley|ly)\b/],
  ['beggarweed', 'beggarweed', /\bbeggar[\s-]?weeds?\b/],
  ['artillery', 'artillery weed', /\bartillery[\s-]?(?:weeds?|ferns?|plants?)\b/],
  // The plural only: "weed & feed", "weed control" and "weed spray" are products.
  ['weeds', 'weeds', /\bweeds\b/],
];
const LABELS = Object.freeze(Object.fromEntries(WEEDS.map(([key, label]) => [key, label])));
// Any of these anywhere in a sentence and the whole sentence names nothing.
const DOUBT = new RegExp([
  /\b(?:no|not|none|nothing|never|without|zero|gone|cleared|clear|free|dead|died|dying|absent|ruled)\b|n['’]t\b|\b0\b/, // absent
  /\?|\b(?:ask(?:s|ed|ing)?|wants?|wonder(?:s|ed|ing)?|worried)\b/, // a question
  /\b(?:possibl[ey]|maybe|perhaps|might|may|could|if|unsure|suspect\w*|check\w*|watch|monitor|eye)\b|\blooks? like\b/, // not sure
  /\b(?:last|previous|prior|next)\s+(?:visit|time|week|month|year|service)\b/, // another visit
  /\b(?:prevent\w*|pre-?\s?emerge\w*|barrier|killer|control)\b/, // a product
].map((part) => part.source).join('|'));
// The "no" that is about something else and ends there: "Dollarweed by the drive, no bugs". Not "no bugs, weeds or disease".
const OTHER_NO = /\bno\s+(?:signs? of\s+)?(?:chinch bugs?|bugs?|pests?|insects?|ants?|grubs?|fungus|disease|dry spots?|damage|issues?|problems?|concerns?)\s*(?=[.;!\n]|$)/g;
// "Dollarweed? None." and "Clover. Not seen today.": the next sentence takes it back.
const TAKEN_BACK = /^\s*(?:(?:i |we )?(?:found|saw|seen)\s+)?(?:no\s*$|no (?:longer|more|weeds?|signs?)\b|none|not|nothing|gone|cleared|all (?:gone|dead|clear)|did(?:n['’]t| not))\b/;
// Grasses the Weed spots products are not offered for: "Weeds: torpedograss" is not a weed-spot find.
const NOT_OFFERED = /\b(?:goose|torpedo|cogon|guinea|vasey|bermuda|bahia)[\s-]?grass\b|\bbermuda\b|\bbahia\b/;

function namedWeedKeys(note) {
  const text = String(note || '').toLowerCase().replace(OTHER_NO, '');
  const sentences = text.replace(/\?/g, '?.').split(/[.;!\n]+|\bbut\b|\bhowever\b|\bexcept\b/);
  const found = new Set();
  sentences.forEach((sentence, index) => {
    if (DOUBT.test(sentence) || TAKEN_BACK.test(sentences[index + 1] || '')) return;
    for (const [key, , pattern] of WEEDS) if (pattern.test(sentence)) found.add(key);
  });
  // The bare word gives way to a named weed, and names nothing beside a grass left out above.
  if (found.size > 1 || NOT_OFFERED.test(text)) found.delete('weeds');
  return WEEDS.map(([key]) => key).filter((key) => found.has(key));
}

// The known keys of a comma list off the wire; anything else is dropped.
function parseWeedKeys(value) {
  const asked = new Set(String(value || '').split(','));
  return WEEDS.map(([key]) => key).filter((key) => asked.has(key));
}

const weedLabels = (keys) => parseWeedKeys((Array.isArray(keys) ? keys : []).join(',')).map((key) => LABELS[key]);

module.exports = { namedWeedKeys, parseWeedKeys, weedLabels };
