const fs = require('fs');
const path = require('path');
const logger = require('./logger');
const { retiredSaleServiceKeys } = require('./pricing-engine/retired-sale-catalog');
const { isMistingSystemService } = require('../utils/mosquito-misting-system');

const ROOT = path.resolve(__dirname, '..', '..');
const MAX_SEARCH_TERMS = 10;
const MAX_SNIPPET_CHARS = 520;

const SERVICE_KEYWORDS = {
  pest_control: ['pest', 'roach', 'ant', 'spider', 'perimeter', 'interior', 'exterior', 'waveguard'],
  lawn_care: ['lawn', 'turf', 'weed', 'fertilizer', 'fungus', 'chinch', 'st augustine', 'bermuda', 'zoysia'],
  mosquito: ['mosquito', 'mosquitoes', 'barrier', 'breeding', 'standing water'],
  tree_shrub: ['tree', 'shrub', 'ornamental', 'landscape', 'disease', 'mites', 'scale'],
  termite_bait: ['termite', 'bait', 'monitoring', 'station', 'wdo'],
  termite: ['termite', 'bait', 'monitoring', 'station', 'wdo'],
  bed_weed_control: ['weed', 'landscape', 'bed', 'pre-emergent'],
  palm_injection: ['palm', 'injection', 'lethal bronzing', 'nutrition', 'borer'],
  rodent_bait: ['rodent', 'rat', 'mouse', 'bait station', 'monitoring'],
  one_time_lawn: ['lawn', 'fungicide', 'weed', 'fertilization', 'follow-up'],
  one_time_mosquito: ['mosquito', 'event', 'one-time', 'barrier'],
};

const SERVICE_LABEL_PATTERNS = [
  ['bed_weed_control', /\bbed[\s_-]weed[\s_-]control\b/i], // first: "weed" alone reads as lawn work
  ['pest_control', /\bpest|roach|ant|spider|perimeter\b/i],
  ['lawn_care', /\blawn|turf|weed|fertil|fungus|chinch|grass\b/i],
  ['mosquito', /\bmosquito|midge|no[-\s]?see[-\s]?um\b/i],
  ['tree_shrub', /\btree|shrub|ornamental|landscape plant\b/i],
  ['termite_bait', /\btermite|wdo|bait\b/i],
  ['palm_injection', /\bpalm|injection|lethal bronzing\b/i],
  ['rodent_bait', /\brodent|rat|mouse|bait station\b/i],
];

// AW-04 fix (2026-09-25, Ask Waves audit): this used to be a fixed list of
// repo files PLUS an open-ended scan of every .md/.mdx file under wiki/ and
// docs/ (discoverMarkdownFiles, removed). Both directories are internal
// engineering/business trees — staff dispatch and routing rules, technician
// assignment profiles, job-priority scoring, pricing-engine margin policy,
// per-visit material/labor cost protocol data (server/config/protocols.json)
// — and any matching line was inserted verbatim into the customer-facing
// estimate assistant's model prompt: buildAssistantUserContent in
// estimate-assistant.js serializes the whole context object, including
// context.supportContext.repositoryFiles, straight into the LLM input. A
// customer question about material/labor cost pulled internal margin
// targets and technician-assignment notes into that prompt.
//
// This is now an ALLOWLIST, not a denylist, so a new internal wiki/docs page
// is invisible to the public estimate assistant by default. Add a path here
// only after confirming the file is written for customers — no cost,
// margin, staffing, or dispatch content. The misting protocol below meets
// that bar: it is a pure safety/procedure document that explicitly states
// "Pricing is owner-pending; nothing here sets a price." Everything else
// customer-safe already comes from the structured, reviewed sources above
// this loader (knowledge_base / knowledge_entries with TRUSTED_STATUSES,
// the service library, and label-verified products_catalog rows) — those
// get their OWN customer-safe gates below (KNOWLEDGE_BASE_CUSTOMER_SAFE_CATEGORIES
// + INTERNAL_CONTENT_MARKER_PATTERN), not this repo-file list.
const MISTING_PROTOCOL_FILE = 'wiki/protocols/mosquito-misting-systems.md';
const CUSTOMER_SAFE_REPO_FILES = [MISTING_PROTOCOL_FILE];

// Defense in depth ON TOP OF the allowlists in this file — never the boundary
// itself. Drops a snippet that contains internal cost/margin or
// staff-routing language even though its source is allowlisted, so a future
// edit to an allowlisted file/category (or an allowlist mistake) can't leak
// that material into the model prompt silently. Applied to every DB-backed
// support source below, not just the repo-file list.
const INTERNAL_CONTENT_MARKER_PATTERN = /\b(?:margins?|contribution\s*margin|cost\s*targets?|COGS|mark\s*-?ups?|labor\s*(?:cost|rate)s?|material\s*costs?|dispatch(?:ing)?|route\s*density|best\s*price|wholesale|job\s*scor(?:e|ing)|call\s+adam|escalat\w*|notify\s+the\s+office)\b|\$\s?\d/i;

// AW-04 fix (2026-09-25): searchKnowledgeBase below used to accept ANY active,
// non-blocked knowledge_base row that matched a search term — and this
// loader's search terms always include 'WaveGuard' (see
// searchTermsFromContext's requiredContextTerms), so the founder-knowledge
// seed (20260415000013_seed_founder_knowledge.js, category
// 'business-strategy': WaveGuard tier/decoy/margin strategy, route-density
// economics) was eligible for nearly every public estimate question. The
// knowledge_base.category column is admin free text — Claudeopedia's
// create()/normalizeCategory() (knowledge-base.js) slugifies whatever string
// an admin passes, there is no audience/visibility column on this table — so
// this is a closed ALLOWLIST, not a denylist. Production categories checked
// read-only on 2026-09-25: 'chemicals' rows carry wholesale supplier prices,
// 'protocols' holds staff routing rules and the job-scoring formula,
// 'product'/'seasonal' are internal outcome analytics, 'pricing',
// 'business-strategy', 'operations', 'credentials' and 'integrations' are
// internal, and even 'agronomics' mixes customer facts with internal system
// notes (the FAWN row describes the blog engine and station IDs). No
// category is customer-safe as a whole, so the allowlist is EMPTY (fail
// closed, same as knowledge_entries below): customer-facing facts come from
// label-verified products_catalog rows and the service library. Add a
// category here only once its every row is written for customers.
// The list itself lives in services/knowledge/customer-safe-categories.js,
// shared with WikiQA's customer-facing callers.
const { KNOWLEDGE_BASE_CUSTOMER_SAFE_CATEGORIES } = require('./knowledge/customer-safe-categories');

// AW-04 fix (round 2 follow-up, Codex P1): searchAgronomicWiki below queries
// knowledge_entries with only the content-accuracy gate (TRUSTED_STATUSES) —
// review_status is a "was this checked for accuracy" gate, not an audience
// boundary (see the comment on TRUSTED_STATUSES usage below), so every
// trusted row was eligible for the public estimate assistant. Checked against
// the actual writers of this table (2026-09-25): the ONLY code that inserts
// into knowledge_entries is agronomic-wiki.js's generatePage(), called with
// exactly four categories — 'product', 'condition', 'track', and 'seasonal'
// (updateProductPage/updateConditionPage/updateTrackPage/updateSeasonalPage).
// generatePage's own system prompt frames EVERY one of those categories the
// same way, unconditionally: "Frame every finding as internal field
// intelligence, never as label authority... Field intelligence from Waves
// treatment outcomes — not label guidance." That is staff-facing analytics
// language for all four, not customer copy — knowledge-bridge.js's own
// syncToClaudeopedia mirrors them into knowledge_base titled "Outcome Data:
// …" for the SAME reason. So unlike knowledge_base (whose original migration
// documented real customer-facing categories — services/pests/turf/
// compliance — even before every one had a production row), this table has
// no documented or observed customer-safe category today: the allowlist
// below is intentionally empty. Fails closed the same way an unknown
// category would: nothing in knowledge_entries reaches the public estimate
// assistant until a genuinely customer-facing entry type/category exists for
// this table and is added here.
const KNOWLEDGE_ENTRIES_CUSTOMER_SAFE_CATEGORIES = [];

const EXTERNAL_REFERENCES = {
  general: [
    {
      title: 'EPA pesticide label lookup',
      url: 'https://ordspub.epa.gov/ords/pesticides/f?p=PPLS:1',
      relevance: 'Product label, EPA registration, and label direction verification.',
    },
    {
      title: 'FDACS pest control program',
      url: 'https://www.fdacs.gov/Business-Services/Pest-Control',
      relevance: 'Florida pest control licensing and regulatory context.',
    },
    {
      title: 'UF/IFAS EDIS publications',
      url: 'https://edis.ifas.ufl.edu/',
      relevance: 'Florida extension research for pest biology, turf, fertilizer, and landscape care.',
    },
  ],
  lawn_care: [
    {
      title: 'Florida-Friendly Landscaping fertilizer resources',
      url: 'https://ffl.ifas.ufl.edu/resources/',
      relevance: 'Florida turf and fertilizer guidance, including local ordinance context.',
    },
    {
      title: 'FAWN current weather observations',
      url: 'https://fawn.ifas.ufl.edu/',
      relevance: 'Florida weather context for treatment timing and turf stress.',
    },
  ],
  mosquito: [
    {
      title: 'EPA mosquito control',
      url: 'https://www.epa.gov/mosquitocontrol',
      relevance: 'Mosquito control and pesticide safety overview.',
    },
  ],
  pest_control: [
    {
      title: 'EPA pesticides and pests',
      url: 'https://www.epa.gov/pesticides',
      relevance: 'Federal pesticide registration and safe-use reference.',
    },
  ],
  termite_bait: [
    {
      title: 'FDACS pest control forms and records',
      url: 'https://www.fdacs.gov/Business-Services/Pest-Control/Pest-Control-Forms',
      relevance: 'Florida termite/WDO documentation context.',
    },
  ],
};

function cleanText(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function unique(values) {
  const seen = new Set();
  return values.filter((value) => {
    const key = cleanText(value).toLowerCase();
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function serviceKeyFromText(value) {
  const text = cleanText(value);
  for (const [key, pattern] of SERVICE_LABEL_PATTERNS) {
    if (pattern.test(text)) return key;
  }
  return null;
}

// Family detection for free-text customer QUESTIONS. SERVICE_LABEL_PATTERNS
// stays deliberately loose for classifying service labels, but its unanchored
// alternates ("ant", "bait") substring-match inside question words ("plants"
// contains "ant") — and scoping label facts into the wrong family quotes the
// wrong product's safety guidance. These patterns require whole words.
const SERVICE_FAMILY_QUESTION_PATTERNS = [
  ['pest_control', /\b(?:pests?|roach(?:es)?|cockroach(?:es)?|ants?|spiders?|perimeter|fleas?|ticks?|bees?|wasps?|hornets?|scorpions?|earwigs?|silverfish|bed\s?bugs?)\b/i],
  ['lawn_care', /\b(?:lawns?|turf|weeds?|fertil\w*|fungus|chinch|grass)\b/i],
  ['mosquito', /\b(?:mosquito(?:es)?|midges?|no[-\s]?see[-\s]?ums?)\b/i],
  ['tree_shrub', /\b(?:trees?|shrubs?|ornamentals?|landscape\s+plant(?:ing)?s?)\b/i],
  ['termite_bait', /\b(?:termites?|wdo)\b/i],
  ['palm_injection', /\b(?:palms?|lethal bronzing)\b/i],
  ['rodent_bait', /\b(?:rodents?|rats?|mice|mouse)\b/i],
];

// Customers say "bug spray" for pest control — but a bug/insect word that
// directly follows another family's qualifier ("chinch bug", "lawn insects")
// describes THAT family's insects, and adding pest_control there would scope
// perimeter-pest label facts into a lawn answer. The qualifier can also
// FOLLOW the insect word as the treatment's target area ("insect treatment
// on landscape plants", "bug spray on my shrubs") — those are that plant
// family's insects too. An INDEPENDENT bug mention ("the lawn and bug
// spray") still counts as pest control.
const PEST_GENERIC_INSECT_PATTERN = /\b(?:bugs?|insects?)\b/i;
const QUALIFIED_INSECT_PATTERN = /\b(?:chinch|lawn|turf|grass|trees?|shrubs?|ornamental|palms?|mosquito|landscape\s+plant(?:ing)?s?)\s+(?:bugs?|insects?)\b|\b(?:bugs?|insects?)\s+(?:treat\w*|spray\w*|control\w*|appl\w*)?\s*(?:on|for|near|around)\s+(?:the\s+|my\s+|our\s+)?(?:trees?|shrubs?|ornamentals?|palms?|lawns?|turf|grass|landscape\s+plant(?:ing)?s?)\b/gi;

// interior/exterior/inside/outside read as pest control ONLY when tied to a
// treatment ("exterior spray", "treat the outside") — plain location words
// ("my outside plants") say nothing about which service is being asked
// about, and mis-scoping them starves the real family's label facts.
// Perimeter-SERVICE wording ("exterior spray", "inside treatment") names the
// pest lane outright; treat-word-then-location wording ("spray outside")
// only says WHERE treatment happens, so it reads as pest control only when
// the question names no other family — "the mosquito barrier spray outside"
// stays mosquito no matter how many words sit between family and verb.
const PEST_PERIMETER_SERVICE_PATTERN = /\b(?:interiors?|exteriors?|inside|outside)\s+(?:treat\w*|appl\w*|spray\w*|service|barrier|pest\w*)\b/i;
const PEST_PERIMETER_LOCATION_PATTERN = /\b(?:spray\w*|treat\w*|apply\w*|service)\s+(?:the\s+|my\s+|our\s+)?(?:interiors?|exteriors?|inside|outside)\b/i;

// "Safe for the lawn" / "will it hurt my shrubs" name the RECIPIENT of a
// treatment, not the treatment family the customer is asking about — strip
// these phrases before family matching so "is the mosquito spray safe for
// the lawn?" scopes to mosquito, not mosquito + lawn. The trailing negative
// lookahead protects TARGET phrasing: "for the lawn treatment/care/program"
// qualifies the treatment being asked about and must keep its family.
// The repeat group consumes COORDINATED recipient lists ("for lawns and
// shrubs", "near the trees or palms") so a later area noun can't survive the
// strip and read as a target family.
// palms?(?:\s+trees?)?: "palm tree" is ONE recipient noun — matching only
// "palm" would leave "tree" behind to read as a tree/shrub target.
const AFFECTED_AREA_PATTERN = /\b(?:for|on|onto|near|around|hurt|harms?|damage|kills?|burn|stains?)\s+(?:the\s+|my\s+|our\s+)?(?:lawns?|turf|grass|yards?|trees?|shrubs?|(?:landscape\s+)?plant(?:ing)?s?|palms?(?:\s+trees?)?)(?:\s*(?:,|and|or|&)\s*(?:the\s+|my\s+|our\s+)?(?:lawns?|turf|grass|yards?|trees?|shrubs?|(?:landscape\s+)?plant(?:ing)?s?|palms?(?:\s+trees?)?))*\b(?!\s+(?:treat\w*|appl\w*|spray\w*|service|care|program|plan))/gi;

// "Water the lawn", "re-enter the lawn", "mow the grass": the area is the
// recipient of the customer's ACTIVITY, not the treatment family being asked
// about — on a pest-only estimate these must not scope to lawn_care and
// starve the pest product's reviewed guidance.
const RECIPIENT_ACTIVITY_PATTERN = /\b(?:water(?:ing|ed|s)?|irrigat\w*|mow\w*|walk\w*|play\w*|re-?enter\w*|enter\w*)\s+(?:on\s+|onto\s+|in\s+)?(?:the\s+|my\s+|our\s+)?(?:lawns?|turf|grass|yards?|trees?|shrubs?|(?:landscape\s+)?plant(?:ing)?s?|palms?(?:\s+trees?)?)\b(?!\s+(?:treat\w*|appl\w*|spray\w*|service|care|program|plan))/gi;

// A recipient list that STARTS with people/pets ("safe for my dog and
// lawn?", "will it hurt the kids or the shrubs?") is recipients all the way
// through — an area noun after the conjunction is one more recipient, not
// the treatment family being asked about. AFFECTED_AREA_PATTERN cannot see
// these lists (its match must start at an area noun, and the conjunction
// carries no for/on/near trigger of its own), so the mixed list is consumed
// whole before area matching runs. The trailing lookahead keeps target
// phrasing: "for my dog and the lawn treatment" backtracks to strip only
// "for my dog", leaving the lawn family in place.
const LIVING_RECIPIENT_NOUNS = '(?:pets?|dogs?|cats?|pupp(?:y|ies)|kittens?|kids?|child|children|toddlers?|bab(?:y|ies)|infants?|famil(?:y|ies)|people|everyone|guests?|animals?|birds?|chickens?|fish|koi)';
const LIVING_RECIPIENT_LIST_PATTERN = new RegExp(
  '\\b(?:for|on|onto|near|around|hurt|harms?|damage|kills?|burn|stains?)\\s+(?:the\\s+|my\\s+|our\\s+)?'
  + LIVING_RECIPIENT_NOUNS
  + '(?:\\s*(?:,|and|or|&)\\s*(?:the\\s+|my\\s+|our\\s+)?'
  + `(?:${LIVING_RECIPIENT_NOUNS}|lawns?|turf|grass|yards?|trees?|shrubs?|(?:landscape\\s+)?plant(?:ing)?s?|palms?(?:\\s+trees?)?))*`
  + '\\b(?!\\s+(?:treat\\w*|appl\\w*|spray\\w*|service|care|program|plan))',
  'gi',
);

// Canonical service_key prefixes → family, checked BEFORE the loose label
// matcher: "rodent_bait_quarterly" must classify as rodent_bait, not hit the
// termite pattern's bare "bait" alternate. Order matters — the specific
// compound keys (pest_rodent, pest_termite) come before the bare pest rule.
const SERVICE_KEY_FAMILY_PREFIXES = [
  // pest_rodent_* / pest_termite_* are COMBINED services (one visit covers
  // the perimeter pest treatment AND the station program — see the
  // combined_service_cutover migration), so they carry BOTH families; the
  // specialty lane leads so single-family consumers keep their prior
  // classification.
  [['rodent_bait', 'pest_control'], /^pest_rodent/],
  [['termite_bait', 'pest_control'], /^pest_termite/],
  [['rodent_bait'], /^rodent/],
  [['termite_bait'], /^termite/],
  // palm(?!etto): pest_initial_palmetto_knockdown is a ROACH job — the
  // suffix scan below must not hand its "palmetto_knockdown" suffix to the
  // palm-injection lane.
  [['palm_injection'], /^palm(?!etto)/],
  [['mosquito'], /^(?:mosquito|one_time_mosquito)/],
  [['tree_shrub'], /^(?:tree|shrub)/],
  [['lawn_care'], /^(?:lawn|one_time_lawn|fire_ant)/],
  [['pest_control'], /^(?:pest|cockroach|german_roach|bed_bug|flea_tick|bee_wasp|mud_dauber|one_time_pest)/],
];

// Combo keys ("lawn_tree_shrub_combo" is live in the service library) embed
// several families in one canonical key — every underscore-boundary suffix
// is tested so each embedded family matches its anchored prefix pattern,
// and a combo estimate keeps ALL its families for scoping instead of
// collapsing to the first one.
function serviceFamiliesFromKey(serviceKey) {
  const key = cleanText(serviceKey || '').toLowerCase();
  if (!key) return [];
  const suffixes = [key];
  for (let i = 0; i < key.length; i += 1) {
    if (key[i] === '_') suffixes.push(key.slice(i + 1));
  }
  const families = [];
  for (const suffix of suffixes) {
    for (const [familyList, pattern] of SERVICE_KEY_FAMILY_PREFIXES) {
      if (pattern.test(suffix)) {
        for (const family of familyList) {
          if (!families.includes(family)) families.push(family);
        }
        break;
      }
    }
  }
  return families;
}

function serviceFamilyFromKey(serviceKey) {
  return serviceFamiliesFromKey(serviceKey)[0] || null;
}

// ALL families a question names, not just the first — a bundle question like
// "are the lawn and mosquito treatments safe?" targets two families and the
// assistant must scope label facts to every one of them.
function serviceFamiliesFromText(value) {
  const text = cleanText(value);
  if (!text) return [];
  // Affected-area phrases name recipients, not target families — but a
  // treatment VERB right before the preposition ("what do you spray on the
  // lawn?") makes the area the treatment target, so those phrases survive.
  // "safe" between the verb and the preposition ("the mosquito spray safe
  // for the lawn") keeps recipient semantics. Mixed people/pet + area lists
  // go first: a leading living recipient fixes the whole list as recipients,
  // with no treatment-target reading to preserve.
  const targeted = text.replace(LIVING_RECIPIENT_LIST_PATTERN, ' ').replace(AFFECTED_AREA_PATTERN, (match, offset, whole) => {
    // Harm-verb phrases ("hurt my shrubs") are ALWAYS recipients.
    if (/^(?:hurt|harms?|damage|kills?|burn|stains?)\b/i.test(match)) return ' ';
    const before = whole.slice(Math.max(0, offset - 40), offset);
    const verbContext = /\b(?:spray\w*|appl\w*|use|used|uses|using|put|putting|treat\w*)\s+(?:(?!safe\b)\w+\s+)?$/i.test(before);
    // A treat word itself qualified by a family ("the MOSQUITO spray on the
    // lawn") is a noun phrase, not the customer asking what gets sprayed
    // where — the area after it is a recipient. Generic bug/insect words
    // are NOT family qualifiers here: "insect treatment on landscape
    // plants" targets the plants' family.
    const familyQualifiedNoun = /\b(?:mosquito(?:es)?|lawns?|turf|grass|weeds?|trees?|shrubs?|ornamentals?|palms?|termites?|rodents?|pests?|roach(?:es)?|cockroach(?:es)?|landscape\s+plant(?:ing)?s?)\s+(?:\w+\s+)?(?:spray\w*|treat\w*|appl\w*|service)\s+(?:(?!safe\b)\w+\s+)?$/i.test(before);
    // An UNQUALIFIED category noun before the area ("the insecticide on
    // landscape plants") also targets it — the area is the only family
    // signal, and stripping it would let category scoping span every
    // on-estimate row of that category. A family-qualified category ("the
    // lawn insecticide on my shrubs") already names its family, so the area
    // after it stays a recipient.
    const categoryNounContext = /\b(?:herbicides?|insecticides?|fungicides?|termiticides?|rodenticides?|adjuvants?|igrs?|pgrs?)\s+(?:(?!safe\b)\w+\s+)?$/i.test(before);
    const familyQualifiedCategory = /\b(?:mosquito(?:es)?|lawns?|turf|grass|weeds?|trees?|shrubs?|ornamentals?|palms?|termites?|rodents?|pests?|roach(?:es)?|cockroach(?:es)?|landscape\s+plant(?:ing)?s?)\s+(?:\w+\s+)?(?:herbicides?|insecticides?|fungicides?|termiticides?|rodenticides?|adjuvants?|igrs?|pgrs?)\s+(?:(?!safe\b)\w+\s+)?$/i.test(before);
    return (verbContext && !familyQualifiedNoun) || (categoryNounContext && !familyQualifiedCategory)
      ? match
      : ' ';
  }).replace(RECIPIENT_ACTIVITY_PATTERN, ' ');
  const families = SERVICE_FAMILY_QUESTION_PATTERNS
    .filter(([, pattern]) => pattern.test(targeted))
    .map(([key]) => key);
  if (!families.includes('pest_control') && (
    PEST_PERIMETER_SERVICE_PATTERN.test(targeted)
    || (!families.length && PEST_PERIMETER_LOCATION_PATTERN.test(targeted))
  )) {
    families.push('pest_control');
  }
  // Strip family-qualified insect phrases, so only INDEPENDENT bug/insect
  // wording reads as pest control — "the lawn and bug spray" adds
  // pest_control, "the chinch bug treatment" does not.
  const unqualified = targeted.replace(QUALIFIED_INSECT_PATTERN, ' ');
  if (!families.includes('pest_control') && PEST_GENERIC_INSECT_PATTERN.test(unqualified)) {
    families.push('pest_control');
  }
  return families;
}

function serviceKeysFromContext(context = {}, question = '') {
  const keys = [];
  const serviceRows = [
    ...(Array.isArray(context.services) ? context.services : []),
    ...(Array.isArray(context.recurringServices) ? context.recurringServices : []),
    ...(Array.isArray(context.oneTime?.items) ? context.oneTime.items : []),
  ];

  for (const row of serviceRows) {
    // The canonical row.service key wins over label text — "Rodent Bait
    // Stations" would otherwise hit the loose termite pattern's bare "bait"
    // alternate before the rodent pattern. Combo keys contribute EVERY
    // embedded family.
    const families = serviceFamiliesFromKey(row.service || row.key);
    if (families.length) {
      keys.push(...families);
      continue;
    }
    const key = serviceKeyFromText([row.label, row.detail, row.summary].filter(Boolean).join(' '));
    if (key) keys.push(key);
  }

  // Question-derived keys use the whole-word family matcher — the loose
  // label patterns substring-match free text ("plants" contains "ant"),
  // which would load the wrong family's products into the support context
  // before scoping ever runs. Labels themselves stay on the loose matcher.
  const questionFamilies = serviceFamiliesFromText(question);
  if (questionFamilies.length) keys.unshift(...questionFamilies);
  return unique(keys);
}

function searchTermsFromContext(context = {}, question = '') {
  const services = [
    ...(Array.isArray(context.services) ? context.services : []),
    ...(Array.isArray(context.recurringServices) ? context.recurringServices : []),
  ];
  const serviceLabels = services
    .flatMap((row) => [row.label, row.detail])
    .filter(Boolean);
  const keys = serviceKeysFromContext(context, question);
  const serviceTerms = keys.flatMap((key) => SERVICE_KEYWORDS[key] || []);
  const questionTerms = cleanText(question)
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((term) => term.length >= 4 && !['what', 'when', 'this', 'that', 'does', 'with', 'from', 'have', 'price', 'cost'].includes(term));

  const requiredContextTerms = unique([
    cleanText(context.waveGuardTier),
    'WaveGuard',
    'Southwest Florida',
  ]);
  const searchableTerms = unique([
    ...serviceLabels,
    ...serviceTerms,
    ...questionTerms,
  ]);
  const searchableBudget = Math.max(0, MAX_SEARCH_TERMS - requiredContextTerms.length);

  return unique([
    ...searchableTerms.slice(0, searchableBudget),
    ...requiredContextTerms,
  ]).slice(0, MAX_SEARCH_TERMS);
}

function trimSnippet(value) {
  const text = cleanText(value);
  if (text.length <= MAX_SNIPPET_CHARS) return text;
  return `${text.slice(0, MAX_SNIPPET_CHARS - 1).trim()}...`;
}

function rowSnippet(row = {}) {
  return trimSnippet(row.summary || row.content || row.body || '');
}

async function searchKnowledgeBase(db, terms) {
  if (!db || !terms.length) return [];
  try {
    const rows = await db('knowledge_base')
      .where(function activeKnowledge() {
        this.where({ active: true }).orWhereNull('active');
      })
      // Claudeopedia's AI audit marks an outdated article status 'flagged'
      // without touching `active` — flagged articles stay out of public
      // prompts (production 2026-09-25: 119 active, 176 flagged).
      .where(function notFlagged() {
        this.where('status', 'active').orWhereNull('status');
      })
      // Wiki-sync MIRRORS inherit the wiki's review gate: a KB row that
      // mirrors an untrusted (red/blocked) wiki page must not reach the
      // customer-facing estimate context through this branch either.
      // Curated articles that are merely LINKED to a wiki page (createLink
      // also sets wiki_entry_id) are not mirrors and stay visible.
      .whereNot(function untrustedWikiMirror() {
        this.where('source', 'wiki-sync').whereIn(
          'wiki_entry_id',
          db('knowledge_entries').select('id').whereNotIn('review_status', require('./agronomic-wiki').TRUSTED_STATUSES),
        );
      })
      .where(function relevantKnowledge() {
        for (const term of terms) {
          const like = `%${term}%`;
          this.orWhere('title', 'ilike', like)
            .orWhere('summary', 'ilike', like)
            .orWhere('content', 'ilike', like)
            .orWhereRaw('tags::text ILIKE ?', [like])
            .orWhere('category', 'ilike', like);
        }
      })
      // AW-04 fix (round 3, Codex P2): this used to run as a JS `.filter()`
      // AFTER `.limit(6)` — six disallowed-category rows matching the search
      // terms above could fill the entire cap and crowd out a seventh row
      // that IS allowlisted but never even reached the JS loop. Applying the
      // allowlist in the same query the LIMIT applies to means only
      // allowlisted rows can ever occupy a cap slot. A NULL/missing category
      // still fails closed here the same way it did in JS: `lower(NULL) =
      // ANY(...)` is NULL, not true.
      .whereRaw('lower(category) = ANY(?::text[])', [KNOWLEDGE_BASE_CUSTOMER_SAFE_CATEGORIES])
      .select('path', 'title', 'summary', 'category', 'content')
      .limit(6);

    return rows.map((row) => ({
      source: 'knowledge_base',
      path: row.path,
      title: row.title,
      category: row.category || null,
      snippet: rowSnippet(row),
    })).filter((row) => row.snippet || row.title)
      // Defense in depth — see INTERNAL_CONTENT_MARKER_PATTERN above.
      .filter((row) => !INTERNAL_CONTENT_MARKER_PATTERN.test(`${row.title || ''} ${row.category || ''} ${row.snippet || ''}`));
  } catch (err) {
    logger.warn(`[estimate-ai-context] knowledge_base lookup skipped: ${err.message}`);
    return [];
  }
}

async function searchAgronomicWiki(db, terms) {
  if (!db || !terms.length) return [];
  try {
    const rows = await db('knowledge_entries')
      // Estimate AI answers are customer-facing — only trusted pages
      // (review_status auto/approved) may feed them.
      .whereIn('review_status', require('./agronomic-wiki').TRUSTED_STATUSES)
      .where(function freshWiki() {
        this.where({ stale_flag: false }).orWhereNull('stale_flag');
      })
      .where(function relevantWiki() {
        for (const term of terms) {
          const like = `%${term}%`;
          this.orWhere('title', 'ilike', like)
            .orWhere('summary', 'ilike', like)
            .orWhere('content', 'ilike', like)
            .orWhereRaw('tags::text ILIKE ?', [like])
            .orWhere('category', 'ilike', like);
        }
      })
      // AW-04 fix (round 2 follow-up, Codex P1) — see
      // KNOWLEDGE_ENTRIES_CUSTOMER_SAFE_CATEGORIES above: TRUSTED_STATUSES is
      // a content-accuracy gate, not an audience boundary, so every trusted
      // page (all of them internal field-intelligence today) was reachable
      // here. Applied in the query the LIMIT below runs against — see the
      // AW-04 round 3 fix on searchKnowledgeBase's own allowlist above for
      // why a post-limit JS filter would let disallowed rows crowd out an
      // allowed one.
      .whereRaw('lower(category) = ANY(?::text[])', [KNOWLEDGE_ENTRIES_CUSTOMER_SAFE_CATEGORIES])
      .select('slug', 'title', 'summary', 'category', 'content', 'confidence', 'data_point_count')
      .limit(5);

    return rows.map((row) => ({
      source: 'agronomic_wiki',
      path: row.slug,
      title: row.title,
      category: row.category || null,
      confidence: row.confidence || null,
      dataPointCount: row.data_point_count || 0,
      snippet: rowSnippet(row),
    })).filter((row) => row.snippet || row.title)
      // Defense in depth — see INTERNAL_CONTENT_MARKER_PATTERN above. This
      // table's own review_status gate (TRUSTED_STATUSES) is a content-accuracy
      // review, not an audience boundary, so this catches a reviewed page that
      // drifts into internal cost/staffing language.
      .filter((row) => !INTERNAL_CONTENT_MARKER_PATTERN.test(`${row.title || ''} ${row.category || ''} ${row.snippet || ''}`));
  } catch (err) {
    logger.warn(`[estimate-ai-context] knowledge_entries lookup skipped: ${err.message}`);
    return [];
  }
}

function parseJsonList(value) {
  if (Array.isArray(value)) return value.map(cleanText).filter(Boolean);
  if (value && typeof value === 'object') return Object.values(value).map(cleanText).filter(Boolean);
  if (typeof value !== 'string') return [];
  try {
    const parsed = JSON.parse(value);
    return parseJsonList(parsed);
  } catch {
    return value.split(',').map(cleanText).filter(Boolean);
  }
}

async function searchServiceLibrary(db, terms) {
  if (!db || !terms.length) return [];
  try {
    const rows = await db('services')
      .where(function activeServices() {
        this.where({ is_active: true }).orWhereNull('is_active');
      })
      // Same audience boundary as the anonymous service catalog
      // (public-mcp.js listServices): staff-only services stay out.
      .where({ customer_visible: true })
      // Retired-for-sale rows stay active only for grandfathered plans; a
      // general sales-support lookup must never present them as offered.
      .whereNotIn('service_key', [...retiredSaleServiceKeys()])
      .where(function relevantServices() {
        for (const term of terms) {
          const like = `%${term}%`;
          this.orWhere('service_key', 'ilike', like)
            .orWhere('name', 'ilike', like)
            .orWhere('short_name', 'ilike', like)
            .orWhere('description', 'ilike', like)
            .orWhere('category', 'ilike', like)
            .orWhereRaw('default_products::text ILIKE ?', [like]);
        }
      })
      .select('service_key', 'name', 'description', 'category', 'frequency', 'visits_per_year', 'default_products')
      .limit(6);

    return rows.map((row) => {
      const products = parseJsonList(row.default_products);
      // The free-text description is admin-authored catalog copy (it can
      // carry internal mechanics — "this row exists so the visit can be
      // scheduled" — or plan benefits that don't apply to this estimate) and
      // is never sent to the public model. Only structured facts go: name,
      // category, cadence, and the product linkage below (Codex r6 on #4836).
      const parts = [
        row.frequency ? `Frequency: ${row.frequency}` : '',
        row.visits_per_year ? `Visits per year: ${row.visits_per_year}` : '',
      ].filter(Boolean);
      const rawSnippet = trimSnippet(parts.join(' '));
      // AW-04 fix (round 2 follow-up, Codex P1): this used to drop the WHOLE
      // row when its free-text description matched INTERNAL_CONTENT_MARKER_PATTERN
      // (e.g. a stray "$" figure) — but that also dropped _productNames, the
      // real service→product linkage loadEstimateAiSupportContext uses below
      // to fetch and attribute label-verified catalog facts (default
      // products like Tekko Pro IGR / Maxforce / Alpine on the initial roach
      // knockdown services). A description with internal-sounding text must
      // never reach the model prompt, but the row's structural identity
      // (name/service_key/category) and its product linkage are not free
      // text and are safe to keep either way — only the free-text snippet is
      // redacted.
      const unsafeSnippet = INTERNAL_CONTENT_MARKER_PATTERN.test(rawSnippet);
      return {
        source: 'admin_service_library',
        path: row.service_key,
        title: row.name || row.service_key,
        category: row.category || null,
        _productNames: products,
        snippet: unsafeSnippet ? '' : rawSnippet,
      };
    }).filter((row) => row.snippet || row.title);
  } catch (err) {
    logger.warn(`[estimate-ai-context] services lookup skipped: ${err.message}`);
    return [];
  }
}

// Name tokens too generic to identify a product — a product named "Lawn
// Fertilizer Pro" must not name-match every lawn question.
const GENERIC_NAME_TOKENS = new Set([
  'lawn', 'turf', 'weed', 'pest', 'mosquito', 'insect', 'herbicide', 'insecticide',
  'fungicide', 'fertilizer', 'granular', 'liquid', 'control', 'spray', 'concentrate',
  'professional', 'select', 'ultra', 'super', 'plus', 'max', 'pro',
  // Service-family nouns that appear inside product names ("Advion COCKROACH
  // Gel"): a family question ("is the cockroach treatment safe?") must stay
  // family-scoped, not stamp whichever product carries the family word.
  'cockroach', 'cockroaches', 'roach', 'roaches', 'termite', 'termites',
  'rodent', 'rodents', 'spider', 'spiders', 'shrub', 'shrubs', 'tree', 'trees',
  'palm', 'palms', 'grass', 'yard', 'bait', 'station', 'stations',
]);

// Everyday English words that appear in product names — a single one of
// these matching a question word is coincidence ("drive on the lawn"), not
// the customer naming the product.
const AMBIGUOUS_NAME_TOKENS = new Set([
  'drive', 'power', 'green', 'clean', 'clear', 'total', 'super', 'prime', 'force',
  'guard', 'speed', 'quick', 'rapid', 'solid', 'storm', 'magic', 'blast', 'shield',
  'water', 'first', 'early', 'final', 'sweet', 'fresh', 'plain', 'smart', 'crown',
]);

// Does the question name this product? Compared as normalized whole tokens
// (distinctive ones only: >=5 chars or containing a digit). The row carries
// the MATCHED tokens — every one is a word the customer already typed, so
// the product name itself never enters the support context; customer copy
// tells them to call for the exact product. The tokens let scoping tell
// distinct naming signals apart ("SpeedZone and RoundUp" is two products,
// not one), which a bare boolean cannot.
function questionNameTokensFor(name, questionWords) {
  if (!questionWords.length) return [];
  const tokens = cleanText(name || '')
    .toLowerCase()
    .split(/\s+/)
    .map((token) => token.replace(/[^a-z0-9]+/g, ''))
    .filter((token) => (token.length >= 5 || /\d/.test(token))
      && token.length >= 2
      && !GENERIC_NAME_TOKENS.has(token));
  // Hyphenated names normalize to one token ("Three-Way" → "threeway") that
  // no single question word can equal — adjacent question words are also
  // compared JOINED ("three way" → "threeway"), so a punctuated name still
  // matches words the customer actually typed.
  const questionBigrams = questionWords.slice(1).map((word, index) => `${questionWords[index]}${word}`);
  const comparableQuestionTokens = new Set([...questionWords, ...questionBigrams]);
  const matched = tokens.filter((token) => comparableQuestionTokens.has(token));
  if (!matched.length) return [];
  // A common English word isn't a product mention — "Drive XLR8" must not
  // be "named" by "is it safe to DRIVE on the lawn?". But short DISTINCTIVE
  // names ("Tekko") are real mentions, so the block list is the ambiguous
  // everyday words, not a length cutoff.
  const names = matched.length >= 2
    || matched.some((token) => /\d/.test(token) || !AMBIGUOUS_NAME_TOKENS.has(token));
  return names ? matched : [];
}

function questionNamesProduct(name, questionWords) {
  return questionNameTokensFor(name, questionWords).length > 0;
}

// Returns {rows, truncated}: truncated=true when the query filled the row
// cap, meaning more matching products exist than were loaded — completeness
// claims ("every product is rainfast within N minutes") must not be made
// from a truncated slice.
const PRODUCT_CATALOG_COLUMNS = ['name', 'category', 'formulation', 'active_ingredient', 'moa_group', 'default_rate', 'default_unit', 'epa_reg_number', 'label_verified_by', 'label_verified_at', 'label_version',
  'signal_word', 'ppe_text', 'rei_hours', 'rainfast_minutes', 'reentry_summary', 'reentry_text', 'irrigation_notes'];

async function searchProductCatalog(db, terms, productNames = [], productFamiliesByName = {}, question = '') {
  // Known product names outrank generic search terms for the cap slots: a
  // linked product that can't even be LOOKED UP is provably missing from the
  // working set, so dropping any candidate here must also fail completeness
  // claims (truncated), same as the row caps below.
  const lookupCandidates = unique([...productNames, ...terms]);
  const lookupTerms = lookupCandidates.slice(0, 40);
  const lookupTruncated = lookupCandidates.length > lookupTerms.length;
  if (!db || !lookupTerms.length) return { rows: [], truncated: false };
  const questionWords = cleanText(question)
    .toLowerCase()
    .split(/\s+/)
    .map((word) => word.replace(/[^a-z0-9]+/g, ''))
    .filter(Boolean);
  const distinctiveQuestionWords = questionWords
    .filter((word) => (word.length >= 5 || /\d/.test(word)) && !GENERIC_NAME_TOKENS.has(word));
  // Attribute a catalog row to service families via the service library's
  // default_products linkage (real data, not a guessed category map), so the
  // assistant can scope family-specific safety questions to the right product.
  // Besides whole-string containment, aliases match TOKEN-WISE: the service
  // library may list "Advion Gel" while the catalog row is "Advion Cockroach
  // Gel" — an alias whose distinctive tokens all appear in the name still
  // attributes. Alias descriptors can live OUTSIDE the name: "0-0-7
  // Granular" names "LESCO Stonewall 0-0-7" whose granular form is in the
  // formulation column, so tokens also match formulation/category, and a
  // word whose characters are all punctuation-split singles ("0-0-7") is
  // compared by normalized containment ("007") like the named-product query.
  const tokensOf = (value) => cleanText(value || '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length >= 2);
  const normalizedAlnum = (value) => cleanText(value || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const aliasMatchPlan = (alias) => {
    const words = cleanText(alias || '').toLowerCase().split(/\s+/).filter(Boolean);
    const tokens = [];
    const normalizedWords = [];
    for (const word of words) {
      const subTokens = word.split(/[^a-z0-9]+/).filter((token) => token.length >= 2);
      if (subTokens.length) {
        tokens.push(...subTokens);
      } else {
        const normalized = word.replace(/[^a-z0-9]/g, '');
        // Only digit-bearing residues ("007") are distinctive enough to
        // compare by containment; alpha shards would over-match.
        if (normalized.length >= 2 && /\d/.test(normalized)) normalizedWords.push(normalized);
      }
    }
    const anchored = tokens.some((token) => token.length >= 4 || /\d/.test(token)) || normalizedWords.length > 0;
    return { tokens, normalizedWords, anchored };
  };
  const familyEntries = Object.entries(productFamiliesByName)
    .filter(([name]) => name.length >= 4);
  const familiesForProduct = (row) => {
    const key = cleanText(row.name || '').toLowerCase();
    if (!key) return [];
    const rowTokens = new Set(tokensOf([row.name, row.formulation, row.category].filter(Boolean).join(' ')));
    const rowNormalized = [row.name, row.active_ingredient].map(normalizedAlnum).filter(Boolean);
    return unique(familyEntries
      .filter(([productName]) => {
        if (key.includes(productName) || productName.includes(key)) return true;
        const plan = aliasMatchPlan(productName);
        if (!plan.anchored || (!plan.tokens.length && !plan.normalizedWords.length)) return false;
        return plan.tokens.every((token) => rowTokens.has(token))
          && plan.normalizedWords.every((word) => rowNormalized.some((value) => value.includes(word)));
      })
      .flatMap(([, families]) => families));
  };
  try {
    const broadRows = await db('products_catalog')
      .where(function activeProducts() {
        this.where({ active: true }).orWhereNull('active');
      })
      .where(function relevantProducts() {
        for (const term of lookupTerms) {
          const like = `%${term}%`;
          this.orWhere('name', 'ilike', like)
            .orWhere('category', 'ilike', like)
            .orWhere('active_ingredient', 'ilike', like)
            .orWhere('moa_group', 'ilike', like);
        }
      })
      .select(...PRODUCT_CATALOG_COLUMNS)
      .limit(24);

    // A product the customer NAMED must be fetched no matter how many rows
    // the broad service terms match — otherwise the off-estimate fail-close
    // never sees it and the fallback answers from the estimate's own facts.
    // This dedicated query runs BEFORE any cap can displace it.
    // Question words are normalized to bare alphanumerics ("2,4-D" → "24d"),
    // so the columns are normalized the same way before comparing — a raw
    // ilike could never match the stored punctuated spelling.
    const namedRows = distinctiveQuestionWords.length
      ? await db('products_catalog')
        .where(function activeProducts() {
          this.where({ active: true }).orWhereNull('active');
        })
        .where(function namedProducts() {
          for (const word of distinctiveQuestionWords.slice(0, 6)) {
            const like = `%${word}%`;
            this.orWhereRaw("regexp_replace(lower(coalesce(name, '')), '[^a-z0-9]', '', 'g') like ?", [like])
              .orWhereRaw("regexp_replace(lower(coalesce(active_ingredient, '')), '[^a-z0-9]', '', 'g') like ?", [like]);
          }
        })
        .select(...PRODUCT_CATALOG_COLUMNS)
        .limit(8)
      : [];

    // The estimate's own LINKED products (service-library defaults +
    // protocol names) must survive the broad cap the same way question-
    // named products do: the broad query is an unordered OR, and 24 generic
    // term matches can fill its cap before the linked rows — leaving
    // scoping with no attributed rows and letting unattributed rows answer.
    const linkedLookupNames = unique(productNames).slice(0, 24);
    const linkedNamesTruncated = unique(productNames).length > linkedLookupNames.length;
    const linkedRows = linkedLookupNames.length
      ? await db('products_catalog')
        .where(function activeProducts() {
          this.where({ active: true }).orWhereNull('active');
        })
        .where(function linkedProducts() {
          for (const name of linkedLookupNames) {
            this.orWhere('name', 'ilike', `%${name}%`);
            // The library/protocol alias can be a token SUBSET of the
            // catalog name ("Advion Gel" → "Advion Cockroach Gel").
            // familiesForProduct attributes those token-wise, so the fetch
            // must match the same way — a contiguous ilike never loads the
            // row and the linked product silently drops out of the working
            // set. Each token may live in the name OR a descriptor column
            // ("0-0-7 Granular" → formulation 'granular'), digit-bearing
            // punctuation-only words compare by normalized containment
            // ("0-0-7" → '007' in 'LESCO Stonewall 0-0-7'), and the same
            // distinctive-token anchor keeps everyday short tokens from
            // fetching by themselves — all mirrored by aliasMatchPlan for
            // attribution.
            const plan = aliasMatchPlan(name);
            if (plan.anchored && (plan.tokens.length || plan.normalizedWords.length)) {
              this.orWhere(function tokenAliasProducts() {
                for (const token of plan.tokens) {
                  const bound = `\\m${token}\\M`;
                  this.andWhereRaw("(name ~* ? OR coalesce(formulation, '') ~* ? OR coalesce(category, '') ~* ?)", [bound, bound, bound]);
                }
                for (const word of plan.normalizedWords) {
                  const like = `%${word}%`;
                  this.andWhereRaw("(regexp_replace(lower(coalesce(name, '')), '[^a-z0-9]', '', 'g') like ? OR regexp_replace(lower(coalesce(active_ingredient, '')), '[^a-z0-9]', '', 'g') like ?)", [like, like]);
                }
              });
            }
          }
        })
        .select(...PRODUCT_CATALOG_COLUMNS)
        .limit(24)
      : [];

    const seenNames = new Set();
    const rows = [...namedRows, ...linkedRows, ...broadRows].filter((row) => {
      const key = cleanText(row.name || '').toLowerCase()
        || cleanText(`${row.active_ingredient || ''}|${row.category || ''}`).toLowerCase();
      if (seenNames.has(key)) return false;
      seenNames.add(key);
      return true;
    });

    // Pull question-word matches to the front before slicing down to the
    // working set of 8. Same normalization as the named query — "2,4-D"
    // must rank up for the question word "24d".
    const matchesQuestionWord = (row) => distinctiveQuestionWords.some((word) => (
      normalizedAlnum(row.name).includes(word)
      || normalizedAlnum(row.active_ingredient).includes(word)
    ));
    const prioritized = distinctiveQuestionWords.length
      ? [...rows.filter(matchesQuestionWord), ...rows.filter((row) => !matchesQuestionWord(row))]
      : rows;
    const kept = prioritized.slice(0, 8);

    const shaped = kept.map((row) => {
      // Label-verified safety facts (signal word, re-entry, rainfast,
      // irrigation timing) let Ask Waves answer "is it pet safe?" from the
      // product's own reviewed label instead of generic knowledge. Fail
      // closed: only label-verified rows may drive customer safety claims.
      // A real verification stamp is label_verified_by (admin review) or
      // label_verified_at (the inventory readiness gate, admin-inventory
      // lawnFactReadiness; also what the seeded label-facts lane stamps).
      // label_version alone does NOT count — the inventory workflow lets it
      // be edited independently of verification, so a source-version-only
      // draft row must not drive customer safety claims.
      // rei_hours = 0 is the owner-confirmed residential value ("until
      // sprays have dried"), NOT a zero-hour claim; null = unknown.
      const labelVerified = !!(row.label_verified_by || row.label_verified_at);
      const reentryText = labelVerified
        ? trimSnippet(row.reentry_summary || row.reentry_text || '')
          || (row.rei_hours == null ? '' : (Number(row.rei_hours) === 0
            ? 'Re-enter once sprays have dried'
            : `Re-entry after about ${Number(row.rei_hours)} hour${Number(row.rei_hours) === 1 ? '' : 's'}`))
        : '';
      const safetyParts = labelVerified ? [
        row.signal_word ? `Label signal word: ${row.signal_word}` : '',
        reentryText ? `Re-entry: ${reentryText}` : '',
        Number(row.rainfast_minutes) > 0 ? `Rainfast in about ${Number(row.rainfast_minutes)} minutes` : '',
        row.irrigation_notes ? `Rain/irrigation timing: ${trimSnippet(row.irrigation_notes)}` : '',
        row.ppe_text ? `Applicator PPE (worn by the technician): ${trimSnippet(row.ppe_text)}` : '',
      ] : [];
      const parts = [
        row.category,
        row.active_ingredient ? `Active ingredient: ${row.active_ingredient}` : '',
        row.moa_group ? `MOA: ${row.moa_group}` : '',
        row.epa_reg_number ? `EPA Reg. No. ${row.epa_reg_number}` : '',
        labelVerified ? 'Label verified in admin catalog' : '',
        ...safetyParts,
      ].filter(Boolean);
      return {
        source: 'admin_product_catalog',
        path: row.active_ingredient || row.category || 'product_catalog',
        title: row.active_ingredient ? `${row.category || 'Product'} active ingredient` : (row.category || 'Product catalog entry'),
        category: row.category || null,
        activeIngredient: row.active_ingredient || null,
        epaRegNumber: row.epa_reg_number || null,
        labelVerified,
        signalWord: labelVerified ? (row.signal_word || null) : null,
        reentry: reentryText || null,
        rainfastMinutes: labelVerified && Number(row.rainfast_minutes) > 0 ? Number(row.rainfast_minutes) : null,
        irrigationNotes: labelVerified ? (trimSnippet(row.irrigation_notes || '') || null) : null,
        serviceKeys: familiesForProduct(row),
        questionNameMatch: questionNamesProduct(row.name, questionWords),
        // The matched tokens are the customer's own question words — safe to
        // carry, and they let scoping tell distinct naming signals apart.
        questionNameTokens: questionNameTokensFor(row.name, questionWords),
        snippet: trimSnippet(parts.join(' - ')),
      };
    }).filter((row) => row.snippet || row.title);
    // Truncated when rows were actually dropped (raw > working set), when
    // the named-product or linked-product query filled its own cap — a
    // merge built from a capped fetch is not provably complete — OR when a
    // lookup candidate never even reached a query. Completeness claims must
    // not be made from any of those.
    return {
      rows: shaped,
      truncated: rows.length > 8 || namedRows.length >= 8 || linkedRows.length >= 24
        || lookupTruncated || linkedNamesTruncated,
    };
  } catch (err) {
    logger.warn(`[estimate-ai-context] products_catalog lookup skipped: ${err.message}`);
    return { rows: [], truncated: false };
  }
}

function scoreLine(line, terms) {
  const lower = line.toLowerCase();
  return terms.reduce((score, term) => score + (lower.includes(term.toLowerCase()) ? 1 : 0), 0);
}

function snippetFromFile(relativePath, terms) {
  const fullPath = path.join(ROOT, relativePath);
  if (!fullPath.startsWith(ROOT) || !fs.existsSync(fullPath)) return null;
  let text = '';
  try {
    text = fs.readFileSync(fullPath, 'utf8');
  } catch {
    return null;
  }
  const lines = text.split(/\r?\n/);
  let bestIndex = -1;
  let bestScore = 0;
  lines.forEach((line, index) => {
    const score = scoreLine(line, terms);
    if (score > bestScore) {
      bestScore = score;
      bestIndex = index;
    }
  });
  if (bestIndex < 0) return null;
  const start = Math.max(0, bestIndex - 2);
  const end = Math.min(lines.length, bestIndex + 5);
  return {
    source: 'repo_file',
    path: relativePath,
    line: bestIndex + 1,
    title: relativePath,
    snippet: trimSnippet(lines.slice(start, end).join(' ')),
  };
}

function loadRepoContext(terms, question = '') {
  if (!terms.length) return [];
  // The raw question is checked too, not just `terms` — searchTermsFromContext
  // tokenizes free-text question words individually ("misting" and "system"
  // land as two separate single-word terms), so the two-word "misting
  // system" phrase would never appear intact in `terms` unless a service
  // LABEL already carries it verbatim.
  const mistingRequested = isMistingSystemService({ text: question })
    || terms.some((term) => isMistingSystemService({ text: term }));

  // The misting protocol is the one allowlisted file gated behind its own
  // topic check: scored like any other file it would also match plain
  // "mosquito"/"barrier" terms shared with the BARRIER program, so it is
  // only even considered when the question (or a service label in context)
  // is actually about the misting SYSTEM — bare "misting" (the barrier
  // program's own "21-day misting" cycle-length wording) must NOT pull it
  // in for an ordinary barrier customer's question.
  const results = CUSTOMER_SAFE_REPO_FILES
    .filter((file) => file !== MISTING_PROTOCOL_FILE || mistingRequested)
    .map((file) => snippetFromFile(file, terms))
    .filter(Boolean)
    // Defense in depth (see INTERNAL_CONTENT_MARKER_PATTERN above) — the
    // allowlist is the real boundary; this only catches an allowlisted file
    // whose content later drifts into internal cost/staffing territory.
    .filter((row) => !INTERNAL_CONTENT_MARKER_PATTERN.test(`${row.path || ''} ${row.snippet || ''}`));

  return results.slice(0, 5);
}

function externalReferencesFor(serviceKeys) {
  const refs = [
    ...(EXTERNAL_REFERENCES.general || []),
    ...serviceKeys.flatMap((key) => EXTERNAL_REFERENCES[key] || []),
  ];
  const seen = new Set();
  return refs.filter((ref) => {
    const key = ref.url;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).slice(0, 8);
}

// The service library's default_products is not the only real product-to-
// service linkage: the lawn operating-layer protocols carry their own product
// list (lawn_protocol_products — e.g. SpeedZone on the Bermuda/Zoysia/Bahia
// tracks) that the cleaned-up lawn defaults never mention. A named protocol
// product left unattributed reads as off-estimate downstream and its reviewed
// label facts are dropped, so those names attribute to lawn_care here.
// Protocol names can carry tank-mix partners ("SpeedZone Southern + NIS") —
// each "+"-separated segment registers so the base product still matches its
// catalog row.
async function loadProtocolProductFamilies(db) {
  if (!db) return {};
  try {
    // The bermuda removal rows are not part of any lawn's program by default: left out.
    const query = require('./lawn-bermuda-removal').withoutBermudaRemovalRows(db('lawn_protocol_products').select('product_name'));
    // GATE_LAWN_V13: every grass runs the one program, so the staged bahia rows are not a product linkage.
    const { lawnV13AnyGrassTrack, BAHIA_TRACK, LAWN_V13_VERSION } = require('./lawn-program');
    if (lawnV13AnyGrassTrack()) {
      query.whereNotIn('lawn_protocol_window_id', db('lawn_protocol_windows as lpw')
        .join('lawn_protocols as lp', 'lp.id', 'lpw.lawn_protocol_id')
        .where({ 'lp.grass_track': BAHIA_TRACK, 'lp.version': LAWN_V13_VERSION })
        .select('lpw.id'));
    }
    const rows = await query.limit(1000);
    const out = {};
    for (const row of rows) {
      for (const segment of cleanText(row.product_name || '').split(/\s*\+\s*/)) {
        const key = segment.toLowerCase().trim();
        if (key.length >= 4) out[key] = ['lawn_care'];
      }
    }
    return out;
  } catch (err) {
    logger.warn(`[estimate-ai-context] lawn_protocol_products lookup skipped: ${err.message}`);
    return {};
  }
}

async function loadEstimateAiSupportContext({ db, question, context } = {}) {
  const serviceKeys = serviceKeysFromContext(context, question);
  const searchTerms = searchTermsFromContext(context, question);

  const [knowledgeBase, agronomicWiki, serviceLibrary, protocolProductFamilies] = await Promise.all([
    searchKnowledgeBase(db, searchTerms),
    searchAgronomicWiki(db, searchTerms),
    searchServiceLibrary(db, searchTerms),
    loadProtocolProductFamilies(db),
  ]);
  const serviceProductNames = serviceLibrary.flatMap((row) => row._productNames || []);
  // Map each service-library default product to the service family (via the
  // shared label patterns) so catalog rows can carry serviceKeys attribution.
  const productFamiliesByName = {};
  for (const [name, families] of Object.entries(protocolProductFamilies)) {
    productFamiliesByName[name] = unique([...(productFamiliesByName[name] || []), ...families]);
  }
  for (const row of serviceLibrary) {
    // Exact service_key prefixes win over the loose text matcher — see
    // SERVICE_KEY_FAMILY_PREFIXES (rodent_bait vs the termite "bait" trap).
    // Combo keys attribute their products to EVERY embedded family.
    const families = serviceFamiliesFromKey(row.path);
    if (!families.length) {
      const fallback = serviceKeyFromText([row.path, row.title, row.category].filter(Boolean).join(' '));
      if (fallback) families.push(fallback);
    }
    if (!families.length) continue;
    for (const name of row._productNames || []) {
      const key = cleanText(name).toLowerCase();
      if (!key) continue;
      productFamiliesByName[key] = unique([...(productFamiliesByName[key] || []), ...families]);
    }
  }
  // Attribution alone is not enough for protocol-only products: the catalog
  // FETCH must also look their names up, or a generic lawn safety/rainfast
  // question never loads the row for a product the protocol actually uses
  // (SpeedZone Southern + NIS on B/Z/B) and completeness claims get made
  // from the smaller default-product set. Scoped to lawn QUESTIONS (named
  // lawn family, or untargeted) on lawn estimates — every protocol product
  // attributes to lawn_care, and serviceKeys alone includes lawn_care on any
  // mixed estimate, so a pest-specific question there would let dozens of
  // lawn names displace the asked family's rows in the capped working set
  // and then be filtered out by scoping anyway.
  const questionFamilies = serviceFamiliesFromText(question);
  const protocolProductNames = serviceKeys.includes('lawn_care')
    && (!questionFamilies.length || questionFamilies.includes('lawn_care'))
    ? Object.keys(protocolProductFamilies)
    : [];
  const productCatalogResult = await searchProductCatalog(
    db,
    searchTerms,
    unique([...serviceProductNames, ...protocolProductNames]),
    productFamiliesByName,
    question,
  );
  const publicServiceLibrary = serviceLibrary.map(({ _productNames, ...row }) => row);

  return {
    serviceKeys,
    searchTerms,
    knowledgeBase,
    agronomicWiki,
    serviceLibrary: publicServiceLibrary,
    productCatalog: productCatalogResult.rows,
    productCatalogTruncated: productCatalogResult.truncated,
    repositoryFiles: loadRepoContext(searchTerms, question),
    externalSources: externalReferencesFor(serviceKeys),
  };
}

function loadPublicEstimateSupportSources({ question, context } = {}) {
  const serviceKeys = serviceKeysFromContext(context, question);
  return externalReferencesFor(serviceKeys);
}

module.exports = {
  loadEstimateAiSupportContext,
  loadPublicEstimateSupportSources,
  serviceKeysFromContext,
  serviceFamiliesFromText,
  searchTermsFromContext,
  searchServiceLibrary,
  // Exported for direct allowlist-mechanism testing only — production code
  // never mutates this array. See its definition for why it is empty today.
  KNOWLEDGE_ENTRIES_CUSTOMER_SAFE_CATEGORIES,
  KNOWLEDGE_BASE_CUSTOMER_SAFE_CATEGORIES,
  // Exported for direct testing of the GATE_LAWN_V13 bahia exclusion only.
  loadProtocolProductFamilies,
};
