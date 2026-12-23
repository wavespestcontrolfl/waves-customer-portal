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
  ['weeds', 'weeds', /\b(?:broad[\s-]?lea(?:f|ves)\s+)?weeds?\b/],
];
const LABELS = Object.freeze(Object.fromEntries(WEEDS.map(([key, label]) => [key, label])));
const DOUBT = new RegExp([
  /\b(?:no|not|none|never|without|zero|gone|cleared|dead|died|dying|free|clear of)\b|n['’]t\b/, // absent
  /\b(?:ask(?:s|ed|ing)?|wants?|wonder(?:s|ed|ing)?|worried)\b/, // the customer's question
  /\b(?:last|previous|prior|next)\s+(?:visit|time|week|month|year|service)\b/, // another visit
  /\b(?:prevent\w*|pre-?\s?emerge\w*|barrier)\b|\bweed\s*-?\s*(?:control|spray|killer|eat|whack|wack|trimm|mix|treatment|product)/, // a product or tool
].map((part) => part.source).join('|'));
// A doubt covers the rest of its sentence, so "No dollarweed, crabgrass or sedge" and
// "Last visit: clover" name nothing; "but" starts over.
const SENTENCE_END = /[.;!?\n]+|\bbut\b|\bhowever\b|\bexcept\b/;
// "Asked about dollarweed, none found": the next clause takes it back.
const TAKEN_BACK = /^\s*(?:none|not|nothing|gone|cleared|no longer|no sign|all (?:gone|dead|clear)|did(?:n['’]t| not))\b/;
// Grasses the Weed spots products are not offered for: "Weeds: torpedograss" is not a weed-spot find.
const NOT_OFFERED = /\b(?:goose|torpedo|cogon|guinea|vasey|bermuda|bahia)[\s-]?grass\b|\bbermuda\b|\bbahia\b/;

function namedWeedKeys(note) {
  const text = String(note || '').toLowerCase();
  const found = new Set();
  for (const sentence of text.split(SENTENCE_END)) {
    const clauses = sentence.split(/[,:]+/);
    const doubtAt = clauses.findIndex((clause) => DOUBT.test(clause));
    const sure = clauses.slice(0, doubtAt === -1 ? clauses.length : doubtAt);
    sure.forEach((clause, index) => {
      if (TAKEN_BACK.test(clauses[index + 1] || '')) return;
      for (const [key, , pattern] of WEEDS) if (pattern.test(clause)) found.add(key);
    });
  }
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
