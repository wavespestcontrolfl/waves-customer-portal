/**
 * How a review reply may name a service and how long someone has been a
 * customer (owner 2026-12-26: "thanks for choosing us for the Pest Control"
 * read like a form, and a 14-month customer was thanked for "years").
 * Pure rules, shared by the prompt and the verifier in drafter.js.
 */
const { PUBLIC_SERVICE_NAMES } = require('./grounding');

// Names that do not read right after "for": "thanks for choosing us for
// inspection". They are never offered to the model.
const LEFT_OUT = new Set(['inspection', 'stinging insect']);

// "Tree & Shrub Care" → "tree and shrub care"; null = leave the service out.
function spokenService(name) {
  const said = String(name || '').toLowerCase().replace(/\s*&\s*/g, ' and ').trim();
  return !said || LEFT_OUT.has(said) ? null : said;
}

const spokenServices = (names) => (names || []).map(spokenService).filter(Boolean);

const publicServicePhrases = () => PUBLIC_SERVICE_NAMES.map((n) => n.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim());

const CHOSE_US_FOR_THE_RE = /\b(?:choosing|choose|chose|picking|picked) us for the\s+$/i;

/**
 * The first service name in `body` that is not written the way a person says
 * it, or null. `spans` are the [start, end) ranges of public service names.
 * Capitals are allowed only on a sentence's first word and in the company
 * name; the words the reviewer capitalized are no exception.
 */
function serviceWordingViolation(body, spans) {
  for (const [start, end] of spans) {
    const before = body.slice(0, start);
    const name = body.slice(start, end);
    if (/\bwaves\s+$/i.test(before)) continue;
    const opensSentence = /(?:^|[.!?\n])\s*$/.test(before);
    if (/[A-Z]/.test(opensSentence ? name.slice(1) : name)) return name;
    if (CHOSE_US_FOR_THE_RE.test(before)) return `the ${name}`;
    if (LEFT_OUT.has(name.toLowerCase()) && /\b(?:for|with)\s+$/i.test(before)) return name;
  }
  return null;
}

// Two full years (grounding.js multi_year) license "years" and "loyal".
// Between one and two years nothing beyond "thanks for staying with us".
const YEARS_TERMS = ['years', 'year', 'loyal', 'loyalty', 'long-time', 'longtime', 'since', 'over the years', 'through the years', 'all these years'];
const tenureTerms = (tenure) => (tenure === 'multi_year' ? YEARS_TERMS : []);

// Continuing-relationship wrappers ("continuing to count on us", "still trust
// us", "sticking with us") are licensed only by a recurring account (codex
// r45); "another year" also needs the two years.
function continuingTermAllowed(term, account) {
  if (account?.relationship !== 'recurring') return false;
  if (term === 'another year') return account.tenure === 'multi_year';
  return /^(?:continu\w*|keeps? \w+|still \w+|stick\w* with|stuck with|renew\w*|another (?:season|visit))$/.test(term);
}

const TENURE_LINES = {
  new: 'Tenure: new customer',
  established: 'Tenure: less than a year',
  long_term: 'Tenure: more than one year, less than two. At most "thanks for staying with us"; never "years", "loyal" or "long-time" unless the reviewer wrote it.',
  multi_year: 'Tenure: more than two years (never state a number)',
};

module.exports = {
  publicServicePhrases, spokenService, spokenServices, serviceWordingViolation, tenureTerms, continuingTermAllowed, TENURE_LINES,
};
