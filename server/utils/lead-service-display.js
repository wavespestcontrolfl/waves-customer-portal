/**
 * leadServiceDisplay — one way to NAME the service on a lead.
 *
 * leads.service_interest is written by five paths in five vocabularies
 * (call extraction, the website forms, the quote wizard, the email reader,
 * lead triage), and ~60 readers key off its words, so the stored text is
 * left alone. This turns it into the name staff read on the Leads screen:
 *
 * - a service reads the way the booking catalog names it
 *   ("Recurring Pest Control" → "Quarterly Pest Control Service");
 * - a lead is recurring OR one-time, never both — recurring wins;
 * - no stated frequency means the visit is a Waves Assessment, named with
 *   what it covers: "Waves Assessment (Pest + Lawn)";
 * - a one-time request is never an assessment (assessments are only for
 *   recurring service).
 *
 * Pure and deterministic; the caller passes the live catalog names
 * (catalogNameIndex) so an exact catalog pick, which is what call
 * extraction writes, passes through untouched.
 */

const { counterpartServiceName } = require('../config/service-name-aliases');
const { namesRetiredLawnWork } = require('../services/pricing-engine/retired-sale-catalog');

const ASSESSMENT = 'Waves Assessment';

// What a part is ABOUT. First match wins, so the specific topics sit above
// the family words they contain ("lawn pest control" is lawn, not pest).
// `short` is the name inside the assessment brackets; `fixed` is a catalog
// service that is one job by nature and takes no frequency.
const TOPICS = [
  { key: 'wdo', short: 'WDO', fixed: 'WDO Inspection Service', re: /\bwdo\b|\bwood[\s-]?destroying\b/i },
  { key: 'pre_slab', short: 'Termite', fixed: 'Slab Pre-Treat Termite Service', re: /\bpre[-\s]?(?:slab|pour|construction)\b|\bpreslab\b|\bsoil\s+treatment\b/i },
  { key: 'termite_inspection', short: 'Termite', oneTime: 'Termite Inspection Service', re: /\btermite\s+inspection\b/i },
  { key: 'wood_treatment', short: 'Termite', fixed: 'Bora-Care Wood Treatment Service', re: /\bbora[-\s]?care\b|\bborate\b|\bwood\s+treatment\b/i },
  { key: 'termite', short: 'Termite', recurring: 'Termite Bait Station Service', oneTime: 'Termite Liquid Treatment Service', re: /\btermit/i },
  { key: 'bed_bug', short: 'Bed Bug', fixed: 'Bed Bug Treatment Service', re: /\bbed[\s-]*bugs?\b|\bbedbugs?\b/i },
  { key: 'stinging', short: 'Bee / Wasp', fixed: 'Bee / Wasp Nest Removal Service', re: /\b(?:bee|wasp|hornet)s?\b|\byellow\s?jackets?\b/i, not: /\bspiders?\b/i },
  { key: 'wildlife', short: 'Wildlife', fixed: 'Wildlife Trapping Service', re: /\bwildlife\b|\braccoons?\b|\bsquirrels?\b|\bo?possums?\b|\barmadillos?\b/i },
  { key: 'rodent_exclusion', short: 'Rodent', fixed: 'Rodent Exclusion Service', re: /\brodent\s+exclusion\b/i },
  { key: 'rodent', short: 'Rodent', recurring: 'Quarterly Rodent Bait Station Service', oneTime: 'Rodent Trapping Service', re: /\brodents?\b|\brats?\b|\bmouse\b|\bmice\b|\bbait\s+stations?\b/i },
  { key: 'mosquito', short: 'Mosquito', recurring: 'Monthly Mosquito Control Service', oneTime: 'One-Time Mosquito Control Service', re: /\bmosquito|\bno[-\s]?see[-\s]?ums?\b|\bmidges?\b/i },
  { key: 'flea', short: 'Pest', fixed: 'Flea Control Service', re: /\bfleas?\b|\bticks?\b/i },
  { key: 'palm', short: 'Tree & Shrub', recurring: 'Semiannual Palm Injection Service', oneTime: 'Palm Injection Service', re: /\bpalm\b.*\binjections?\b|\btrunk\s+injections?\b/i },
  { key: 'tree_shrub', short: 'Tree & Shrub', recurring: 'Bi-Monthly Tree & Shrub Care Service', oneTime: 'One-Time Tree & Shrub Care Service', re: /\btrees?\b|\bshrubs?\b|\bornamentals?\b|\bpalms?\b/i },
  { key: 'plugging', short: 'Lawn', fixed: 'Lawn Plugging Service', re: /\baeration\b|\bplugging\b|\bplugs\b/i },
  { key: 'lawn_pest', short: 'Lawn', recurring: 'Monthly Lawn Care Service', oneTime: 'One-Time Lawn Pest Control Service', re: /\blawn\s+(?:pest|insect)\b|\bchinch\b|\bmole\s+crickets?\b/i },
  { key: 'lawn', short: 'Lawn', recurring: 'Monthly Lawn Care Service', oneTime: 'One-Time Lawn Care Service', re: /\blawns?\b|\bturf\b|\bgrass\b|\bfertili[sz]|\bweeds?\b|\bsod\b|\bfungus\b|\bfungal\b|\bfungicide\b/i },
  { key: 'cockroach', short: 'Pest', recurring: 'Quarterly Pest Control Service', oneTime: 'Cockroach Treatment Service', re: /\broach(?:es)?\b|\bcockroach(?:es)?\b|\bpalmetto\s+bugs?\b/i },
  { key: 'pest', short: 'Pest', recurring: 'Quarterly Pest Control Service', oneTime: 'One-Time Pest Control Service', re: /\bpests?\b|\bbugs?\b|\binsects?\b|\bants?\b|\bspiders?\b|\bwasps?\b|\bsilverfish\b|\bearwigs?\b|\bscorpions?\b|\bcentipedes?\b|\bmillipedes?\b/i },
];

// Names the call label composer and the quote wizard write that are not
// catalog rows. Checked before the "looks like a catalog name" fallback.
const NOT_CATALOG = new Set([
  'pest control service', 'lawn care service', 'termite service', 'mosquito control service',
  'tree & shrub care service', 'rodent control service', 'wildlife control service',
]);

// Quote-wizard labels (buildPublicQuoteServiceInterest) for a standalone
// one-time job whose text carries no "one-time" word.
const ONE_TIME_LABELS = {
  'lawn pest control': 'One-Time Lawn Pest Control Service',
  'rodent sanitation': 'Rodent Sanitation Service',
  // lead-webhook serviceLabelFor vocabulary
};

// Quote-wizard labels for a recurring program that carry no cadence word.
const RECURRING_LABELS = new Set(['tree & shrub care', 'palm injections']);

// Intake labels with no catalog row of their own; shown as written. The
// quote wizard's German cockroach add-on is one treatment inside a recurring
// pest plan, not the German Roach Cleanout program.
const KEPT_LABELS = new Set(['german cockroach treatment']);

const SHORT_ORDER = ['Pest', 'Lawn', 'Termite', 'Rodent', 'Mosquito', 'Tree & Shrub', 'Bed Bug', 'Bee / Wasp', 'Wildlife', 'WDO'];

const RECURRING_RE = /\b(?:recurring|ongoing|quarterly|monthly|bi[-\s]?monthly|every\s+\d+\s+weeks?|every\s+(?:other\s+)?(?:month|quarter)|semi[-\s]?annual(?:ly)?|annual(?:ly)?|seasonal|year[-\s]round|bait\s+stations?|monitoring|per\s+(?:quarter|month|year)|times?\s+(?:a|per)\s+year)\b/i;
const ONE_TIME_RE = /\bone[-\s]?time\b|\bsingle\s+(?:visit|treatment|service)\b/i;

function clean(value) {
  return value === null || value === undefined ? '' : String(value).replace(/\s+/g, ' ').trim();
}

// A topic that is only a detail of another one in the same text: the
// broader word is dropped so one request does not read as two services.
const COVERED_BY = {
  termite: ['wdo', 'pre_slab', 'termite_inspection', 'wood_treatment'],
  rodent: ['rodent_exclusion'],
  tree_shrub: ['palm'],
  lawn: ['lawn_pest', 'plugging'],
  pest: ['lawn_pest', 'cockroach'],
};
const TERMITE_WORK_RE = /\btreat(?:ment|ments|ing)?\b|\bbait\b|\btermite\s+(?:control|protection)\b/i;
const RODENT_NAMED_RE = /\brodents?\b|\brats?\b|\bmouse\b|\bmice\b/i;
// A sentence, not a label: the email reader and lead triage write free
// prose ("Quarterly pest control for ants, roaches and spiders"). Reading
// services and cadences out of a sentence guesses, so prose is shown as
// written; only labels are renamed.
const PROSE_RE = /[,;(]|\b(?:and|or|for|with|including|in|on|at|around|near|the|my|our)\b/i;
function isProse(text) {
  return PROSE_RE.test(text) || (text.match(/[A-Za-z0-9]+/g) || []).length > 6;
}
const ASSESS_WORD_RE = /\bconsultation\b|\bassessment\b|\bnot\s+sure\b/i;

function topicsFor(text) {
  const hits = TOPICS.filter((topic) => topic.re.test(text) && !(topic.not && topic.not.test(text)));
  const keys = new Set(hits.map((topic) => topic.key));
  const namesPestControl = /\bpest\s+control\b/i.test(text);
  // Names come out in the order the person said them.
  hits.sort((x, y) => text.search(x.re) - text.search(y.re));
  return hits.filter((topic) => {
    // An inspection covers the word "termite", but termite TREATMENT named
    // beside it is its own job and stays visible.
    const keepsTermiteWork = topic.key === 'termite' && TERMITE_WORK_RE.test(text)
      && !keys.has('pre_slab') && !keys.has('wood_treatment');
    if (!keepsTermiteWork && (COVERED_BY[topic.key] || []).some((key) => keys.has(key))) return false;
    // "lawn treatment for weeds, pests and disease" is a lawn request.
    if (topic.key === 'pest' && !namesPestControl && ['lawn', 'bed_bug', 'stinging'].some((key) => keys.has(key))) return false;
    // "termite bait stations" is termite work; bait stations are rodent
    // wording only when a rodent is named or no termite is.
    if (topic.key === 'rodent' && keys.has('termite') && !RODENT_NAMED_RE.test(text)) return false;
    return true;
  });
}

function catalogMatch(part, catalogNames) {
  const lower = part.toLowerCase();
  if (NOT_CATALOG.has(lower)) return null;
  if (catalogNames) {
    // The quote wizard names the priced line without the catalog's ending.
    // ...and a lead saved before the 2026-08-29 cadence renames carries the
    // old catalog name.
    const renamed = counterpartServiceName(part);
    return catalogNames.get(lower) || catalogNames.get(`${lower} service`)
      || (renamed && catalogNames.get(renamed.toLowerCase())) || null;
  }
  return /\bService(?: \([^)]*\))?$/.test(part) ? part : null;
}

// Lower-cased name → the catalog's own spelling.
function catalogNameIndex(names) {
  return new Map([...(names || [])].map(clean).filter(Boolean).map((name) => [name.toLowerCase(), name]));
}

function classify(part, catalogNames, kept = new Set()) {
  if (/^(?:waves assessment|inspection)$/i.test(part)) return { kind: 'assessment' };
  if (KEPT_LABELS.has(part.toLowerCase())) return { kind: 'other', name: part, frequency: null };
  // A configured package name is shown as written but keeps the cadence it states.
  if (kept.has(part.toLowerCase())) {
    return { kind: 'other', name: part, frequency: statesRecurring(part) ? 'recurring' : ONE_TIME_RE.test(part) ? 'one_time' : null };
  }
  const oneTimeLabel = ONE_TIME_LABELS[part.toLowerCase()];
  if (oneTimeLabel) return { kind: 'catalog', name: oneTimeLabel, frequency: 'one_time', topic: null };
  const catalogName = catalogMatch(part, catalogNames);
  // The catalog's own name states the cadence even when the stored text
  // (an old catalog name) does not.
  const said = catalogName ? `${part} ${catalogName}` : part;
  const frequency = statesRecurring(said) || RECURRING_LABELS.has(part.toLowerCase()) ? 'recurring' : ONE_TIME_RE.test(said) ? 'one_time' : null;
  if (!catalogName && isProse(part)) return { kind: 'other', name: part, frequency: null };
  // Not offered (owner 2026-12-26): a lawn question for the office, never a lawn plan or another job.
  if (namesRetiredLawnWork(part)) {
    return { kind: 'topic', text: part, topics: TOPICS.filter((topic) => topic.key === 'lawn'), frequency: null, assess: true };
  }
  const topics = topicsFor(part);
  if (catalogName) return { kind: 'catalog', name: catalogName, frequency, topic: topics[0] || null };
  if (!topics.length) return { kind: 'other', name: part, frequency };
  return { kind: 'topic', text: part, topics, frequency, assess: ASSESS_WORD_RE.test(part) };
}

function assessmentLabel(shorts) {
  const unique = [...new Set(shorts)].sort((a, b) => SHORT_ORDER.indexOf(a) - SHORT_ORDER.indexOf(b));
  return unique.length ? `${ASSESSMENT} (${unique.join(' + ')})` : ASSESSMENT;
}

// The cadence the person stated, in the catalog's spelling. Bi-monthly is
// tested before monthly.
const CADENCES = [
  ['Bi-Monthly', /\bbi[-\s]?monthly\b|\bevery\s+(?:other|two|2)\s+months?\b/i],
  ['Every 6 Weeks', /\bevery\s+(?:6|six)\s+weeks?\b/i],
  ['Monthly', /(?<!\bbi[-\s]?)\bmonthly\b|\bevery\s+month\b|\bper\s+month\b/i],
  ['Quarterly', /\bquarterly\b|\bevery\s+quarter\b|\bper\s+quarter\b/i],
  ['Seasonal', /\bseasonal\b/i],
  ['Semiannual', /\bsemi[-\s]?annual(?:ly)?\b|\btwice\s+a\s+year\b|\bevery\s+(?:6|six)\s+months\b/i],
];
const CADENCE_PREFIX_RE = new RegExp(`^(?:${CADENCES.map(([word]) => word).join('|')}) `);

// Every cadence the naming step understands also counts as a recurring
// request, so the two can never disagree.
function statesRecurring(text) {
  return RECURRING_RE.test(text) || CADENCES.some(([, re]) => re.test(text));
}

// The topic's recurring service at the stated cadence when the catalog has
// that row ("Monthly pest control" → Monthly Pest Control Service); the
// topic's default cadence when none, or more than one, is stated or no such
// row exists.
// With the live catalog, a name it does not have (a renamed or retired
// program) is not shown: the part is shown as written instead, unless its
// text is one-time wording on a recurring lead (recurring wins), which
// keeps the default name.
function recurringName(topic, text, catalogNames, statedOneTime = false) {
  if (!catalogNames) return topic.recurring;
  const inText = CADENCES.filter(([, re]) => re.test(text));
  const stated = inText.length === 1 && CADENCE_PREFIX_RE.test(topic.recurring) ? inText[0] : null;
  const wanted = stated ? catalogNames.get(topic.recurring.replace(CADENCE_PREFIX_RE, `${stated[0]} `).toLowerCase()) : null;
  return wanted || catalogNames.get(topic.recurring.toLowerCase()) || (statedOneTime ? topic.recurring : text);
}

// Parts are joined by " + ", but a few catalog names contain one
// ("Lawn + Tree & Shrub Service"); those stay whole.
// Splits on " + ", but keeps whole any catalog or configured name that has
// " + " in it (longest match first, at every position).
function splitParts(text, catalogNames, kept = new Set()) {
  const pieces = text.split(/\s+\+\s+/).map(clean).filter(Boolean);
  const known = (name) => kept.has(name.toLowerCase()) || Boolean(catalogNames?.has(name.toLowerCase()));
  const parts = [];
  for (let i = 0; i < pieces.length;) {
    let end = pieces.length;
    while (end > i + 1 && !known(pieces.slice(i, end).join(' + '))) end -= 1;
    parts.push(pieces.slice(i, end).join(' + '));
    i = end;
  }
  return parts;
}

// Where a part of each kind goes: a name of its own, or into the
// assessment's brackets.
const PLACE = {
  assessment(part, plan, name, toAssessment) {
    if (plan.assess) toAssessment(null);
  },
  other(part, plan, name) {
    name(part.name);
  },
  catalog(part, plan, name, toAssessment) {
    // Beside a booked assessment only the recurring work it will look at
    // (or a termite inspection, which is the visit) joins the brackets; a
    // one-job catalog pick such as Rodent Trapping Service keeps its name.
    const assessed = part.topic && (part.frequency === 'recurring' || part.topic.key === 'termite_inspection');
    if (plan.assessmentBooked && assessed) toAssessment(part.topic.short);
    // Recurring wins for the whole lead: a one-time catalog row beside a
    // recurring request reads as that topic's recurring service.
    else if (plan.recurring && part.frequency === 'one_time' && part.topic?.recurring) name(part.topic.recurring);
    else name(part.name);
  },
  topic(part, plan, name, toAssessment) {
    for (const topic of part.topics) {
      if (part.assess && !plan.oneTime) toAssessment(topic.short);
      else if (topic.fixed) name(topic.fixed);
      // The one-time branch never reaches toAssessment: a one-time request
      // is never an assessment.
      else if (plan.oneTime) name(topic.oneTime || part.text);
      else if (plan.assess || !topic.recurring) toAssessment(topic.short);
      else name(recurringName(topic, part.text, plan.catalogNames, part.frequency === 'one_time'));
    }
  },
};

function nameParts(text, catalogNames, kept) {
  const parts = splitParts(text, catalogNames, kept).map((part) => classify(part, catalogNames, kept));
  const recurring = parts.some((part) => part.frequency === 'recurring');
  const oneTime = !recurring && parts.some((part) => part.frequency === 'one_time');
  // An assessment visit covers the recurring work it was booked to look at.
  // A one-time request is never an assessment.
  const assessmentBooked = !oneTime && parts.some((part) => part.kind === 'assessment');
  const plan = { recurring, oneTime, assessmentBooked, assess: assessmentBooked || (!recurring && !oneTime), catalogNames };

  const out = [];
  const shorts = [];
  let assessmentAt = -1;
  const toAssessment = (short) => {
    if (assessmentAt < 0) { assessmentAt = out.length; out.push(null); }
    if (short) shorts.push(short);
  };
  for (const part of parts) PLACE[part.kind](part, plan, (label) => out.push(label), toAssessment);
  if (assessmentAt >= 0) out[assessmentAt] = assessmentLabel(shorts);
  return [...new Set(out.filter(Boolean))].join(' + ') || null;
}

// asWritten: admin-configured package names with no catalog row (the roach
// package names the quote wizard stores), shown as written, plus sign
// included, wherever they appear.
function leadServiceDisplay(serviceInterest, { catalogNames = null, asWritten = [] } = {}) {
  const text = clean(serviceInterest);
  if (!text) return null;
  // Only a name about roaches counts: a configured name like "Lawn Care"
  // must not stop ordinary lawn leads from being named.
  const kept = new Set(asWritten.map(clean).filter((label) => topicsFor(label).some((topic) => topic.key === 'cockroach'))
    .map((label) => label.toLowerCase()));
  return nameParts(text, catalogNames, kept);
}

module.exports = { leadServiceDisplay, catalogNameIndex };
