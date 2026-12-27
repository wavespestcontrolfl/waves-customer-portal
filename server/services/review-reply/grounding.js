/**
 * Public-safe grounding for Google review replies.
 *
 * A reply is PUBLIC. The owner ruling (2026-08-27) is that the review itself
 * is the primary source and customer history may contribute only a small set
 * of DERIVED, public-safe facts with explicit provenance — never raw calls,
 * SMS, private NPS feedback, or technician notes. Nothing in this module
 * reads those tables, so the drafting prompt cannot leak what it never sees;
 * the verifier (drafter.js) is defense in depth, not the privacy boundary.
 *
 * Output shape (everything the drafter and verifier are allowed to know):
 *   {
 *     version, reviewId,
 *     review:  { firstName, rating, text, hasText, wordCount,
 *                mentionedTechNames, topics }            // source: review
 *     account: null | { relationship, tenure, serviceCategories,
 *                       servicesPerformed, city }         // source: account
 *     provenance: { <fact>: 'review' | 'account' }
 *     allow: { names: [...], cities: [...], digits: [...],
 *              servicePhrases: [...] }                   // verifier allowlist
 *   }
 */

const db = require('../../models/db');
const logger = require('../logger');
const { WAVES_LOCATIONS } = require('../../config/locations');
const { etCalendarDayOf } = require('../../utils/datetime-et');
const { mappedServiceLabel } = require('../../utils/service-normalizer');

const GROUNDING_VERSION = 'grounding-v1';

// Public labels only — never product names, rates, or protocol detail.
const SERVICE_CATEGORY_MATCHERS = [
  { label: 'mosquito control', re: /mosquito|no[-_\s]?see[-_\s]?um|midge/i },
  { label: 'termite protection', re: /termite|wdo|bait_station|bond/i },
  { label: 'rodent control', re: /rodent|rat\b|rats\b|mouse|mice|exclusion|trapping/i },
  { label: 'lawn care', re: /lawn|turf|grass|weed|fertil|fungicide|chinch|sod|irrigation/i },
  { label: 'tree and shrub care', re: /tree|shrub|ornamental|palm|hedge|landscape/i },
  { label: 'pest control', re: /pest|bug|roach|ant\b|ants\b|spider|quarterly|bi[-_]?monthly|monthly|flea|tick|wasp|silverfish|earwig|general/i },
];

// Cities we serve — a customer's city is only ever surfaced when it is one
// of these (a typo'd or out-of-area city would otherwise become a public
// claim about where we work).
const SERVED_CITIES = [
  'Sarasota', 'Bradenton', 'Lakewood Ranch', 'Venice', 'Parrish', 'Palmetto',
  'Nokomis', 'Osprey', 'North Port', 'Englewood', 'Ellenton', 'Myakka City',
  'Siesta Key', 'Longboat Key', 'Anna Maria', 'Holmes Beach', 'Bradenton Beach',
  'University Park', 'Port Charlotte', 'Punta Gorda', 'Ruskin', 'Sun City Center',
  'Apollo Beach', 'Wimauma', 'Riverview', 'Laurel',
];

// Topics the reviewer raised, detected from THEIR words only. These steer
// which sentence the reply acknowledges; the drafter may reference a topic
// only because the reviewer wrote about it.
const TOPIC_MATCHERS = [
  { key: 'technician', re: /\b(technician|tech|guy|gentleman|young man|crew|team member|employee)\b/i },
  { key: 'responsiveness', re: /\b(quick|quickly|fast|prompt|promptly|same[-\s]day|next[-\s]day|on time|responsive|right away|showed up|came out)\b/i },
  { key: 'communication', re: /\b(explain|explained|answered|communicat|walked (me|us) through|informative|knowledgeable|professional|courteous|polite|friendly)\b/i },
  { key: 'results', re: /\b(gone|no more|haven'?t seen|disappeared|under control|took care of|solved|fixed|worked|results|difference)\b/i },
  { key: 'loyalty', re: /\b(years?|for a long time|always|every time|loyal|since|again and again|keep using|continue)\b/i },
  { key: 'price', re: /\b(price|priced|pricing|affordable|reasonable|value|cost|cheap|expensive|worth)\b/i },
  { key: 'recommend', re: /\b(recommend|recommended|highly recommend)\b/i },
  { key: 'lawn', re: /\b(lawn|grass|turf|yard|weeds?|fertiliz\w*)\b/i },
  { key: 'mosquito', re: /\b(mosquito|mosquitoes|no[-\s]?see[-\s]?ums?)\b/i },
  { key: 'termite', re: /\b(termites?|wdo|swarm\w*)\b/i },
  { key: 'rodent', re: /\b(rodents?|rats?|mice|mouse|attic)\b/i },
  { key: 'pest', re: /\b(pests?|bugs?|roach\w*|ants?|spiders?|wasps?|fleas?|ticks?|silverfish|palmetto bugs?)\b/i },
];

// Provider sentinels for authorless reviews ("A Google User", "Anonymous")
// and generic handles — one token each; a display name made only of these
// names nobody. Shared with the surname matcher in review-click-correlation.
const PROVIDER_SENTINEL_TOKEN_RE = /^(a|an|the|google|user|local|guide|anonymous|anon|unknown|guest|customer|reviewer|someone)$/i;

function reviewerFirstName(reviewerName) {
  const raw = String(reviewerName || '').trim();
  if (!raw) return null;
  // Keep Unicode letters (José, Zoë); strip only punctuation/digits. A name
  // that is not representable as letters yields no greeting rather than a
  // truncated one.
  const first = raw.split(/\s+/)[0].replace(/[^\p{L}'\-]/gu, '');
  // "A Google User", single initials, ALL-CAPS handles, and non-alphabetic
  // handles get no greeting-by-name.
  if (first.length < 2 || first.length > 14) return null;
  // Provider sentinels for authorless reviews ("Anonymous") and generic
  // handles get the generic greeting, never "Hi Anonymous,".
  if (PROVIDER_SENTINEL_TOKEN_RE.test(first)) return null;
  if (first === first.toUpperCase() && first.length > 3) return null;
  return first[0].toUpperCase() + first.slice(1);
}

function detectTopics(text) {
  if (!text) return [];
  return TOPIC_MATCHERS.filter((t) => t.re.test(text)).map((t) => t.key);
}

function escapeRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Technician first names the REVIEWER wrote. Only these may appear in the
// reply (owner ruling: technician names only when present in the review).
// First names that are also ordinary words ("We will use Waves again" is not
// a mention of Will). For these, an occurrence counts only when it is
// written as a name: capitalized AND not at the start of a sentence.
const COMMON_WORD_NAMES = new Set(['will', 'may', 'hope', 'grace', 'bill', 'mark', 'rob', 'sunny', 'chase', 'ray', 'art', 'guy', 'jack', 'pat', 'rich', 'rose', 'van', 'dawn', 'autumn', 'summer', 'penny', 'holly', 'jay', 'drew', 'chuck', 'frank', 'don', 'sue', 'lance', 'gene', 'wade', 'cliff', 'cole', 'reed', 'rusty', 'sandy', 'lily', 'faith', 'joy', 'august', 'june', 'april', 'may', 'sky', 'star', 'storm', 'chance', 'bud', 'buck', 'hunter', 'miles', 'wayne', 'earl', 'duke', 'king', 'major', 'pierce', 'ward', 'warren', 'grant', 'clay', 'flint', 'ridge', 'rock', 'stone', 'forest', 'river', 'brook', 'lane', 'dale', 'glen', 'hill', 'wood', 'ash', 'basil', 'sage', 'olive', 'ruby', 'amber', 'crystal', 'pearl', 'ivy', 'violet', 'daisy', 'iris', 'heather', 'jasmine', 'fern', 'robin', 'raven', 'wren', 'jade', 'sable', 'ginger', 'candy', 'honey', 'cookie', 'destiny', 'harmony', 'melody', 'liberty', 'justice', 'patience', 'charity', 'mercy', 'temperance', 'victor', 'christian', 'norman', 'german', 'roman', 'frances', 'bob', 'dick', 'tom', 'jimmy', 'johnny', 'sonny', 'randy', 'woody', 'dusty', 'misty', 'windy', 'rainy', 'stormy']);
function mentionedTechNames(text, techFirstNames) {
  if (!text) return [];
  const found = [];
  for (const name of techFirstNames) {
    if (name.length < 3) continue;
    const re = new RegExp(`(^|[^\\p{L}'-])(${escapeRe(name)})(?![\\p{L}'-])`, 'giu');
    let m; let hit = false;
    while ((m = re.exec(text)) !== null) {
      if (!COMMON_WORD_NAMES.has(name.toLowerCase())) { hit = true; break; }
      const word = m[2];
      const capitalized = word[0] === word[0].toUpperCase() && word[0] !== word[0].toLowerCase();
      const before = text.slice(0, m.index + m[1].length).replace(/\s+$/, '');
      const after = text.slice(m.index + m[1].length + word.length);
      const sentenceInitial = before === '' || /[.!?]$/.test(before);
      // Date-like usage is not a name (codex r38): "came in May", "since
      // June 3rd", "May 2026", "early August" — a preposition / date
      // qualifier before, or a day / year after.
      const dateBefore = /\b(?:in|on|by|since|until|till|during|of|from|through|around|early|late|mid|last|this|next|every|each|end\s+of|beginning\s+of|start\s+of|middle\s+of)$/i.test(before);
      const dateAfter = /^\s*(?:\d{1,2}(?:st|nd|rd|th)?\b|(?:19|20)\d{2}\b|,\s*(?:19|20)\d{2}\b)/.test(after);
      if (capitalized && !sentenceInitial && !dateBefore && !dateAfter) { hit = true; break; }
    }
    if (hit) found.push(name);
  }
  return found;
}

function serviceCategoriesFrom(serviceTypes) {
  const labels = new Set();
  for (const st of serviceTypes) {
    for (const m of SERVICE_CATEGORY_MATCHERS) {
      if (m.re.test(String(st || ''))) { labels.add(m.label); break; }
    }
  }
  return [...labels];
}

// Public-safe named services actually performed, derived from completed
// scheduled_services.service_type — never a product/brand name, a count, or
// a date (those stay out of the pack entirely; see servicesPerformedFrom).
// Product/brand words a service_type must never surface under (an internal
// label like "Pre-Slab Termidor" names a product, not a public service).
// 2026-09-25 P1 fix: the canonical normalizer's own SERVICE_TYPE_MAP
// (server/utils/service-normalizer.js) emits brand names for some mapped
// types too — "Bora-Care Wood Treatment Service", "Arborjet Treatment" —
// so every product/brand token found there (and in the termite-bait family)
// is covered here, not just the ones a raw label could carry unmapped.
const SERVICE_PRODUCT_WORD_RE = /termidor|talstar|talak|crosscheck|taurus|bifen|fipronil|advion|alpine|demand|essentria|bora-?care|arborjet|sentricon|altriset|trelona|premise|waves assessment|appointment/i;

// Shared word-normalization (mirrors drafter.js's normalizeWords — kept as a
// small local copy rather than a cross-module import so grounding.js keeps
// its own minimal surface).
function normalizeWords(s) {
  return String(s || '').toLowerCase().replace(/[^\p{L}\p{N}'\s]/gu, ' ').split(/\s+/).filter(Boolean);
}

// First letter of each whitespace-delimited word capitalized, everything
// else left exactly as given — a no-op for data that already arrives in
// Title Case (the normal shape of service_type), but fixes a stray
// all-lowercase entry without clobbering an embedded acronym (WDO).
function titleCase(s) {
  return s.split(' ').map((w) => (w ? w[0].toUpperCase() + w.slice(1) : w)).join(' ');
}

const PUBLIC_FAMILY_BY_TYPE = Object.freeze({
  'Quarterly Pest Control': 'Pest Control',
  'General Pest Control': 'Pest Control',
  'Pest Control Service': 'Pest Control',
  'Pest Control': 'Pest Control',
  'German Roach Treatment': 'Cockroach Treatment',
  'Cockroach Treatment Service': 'Cockroach Treatment',
  'Bed Bug Treatment Service': 'Bed Bug Treatment',
  'Ant Treatment': 'Ant Treatment',
  'Flea & Tick Treatment': 'Flea & Tick Treatment',
  'Stinging Insect Removal': 'Stinging Insect Service',
  'Tent Fumigation': 'Fumigation',
  'Rodent Wire Mesh Exclusion Service': 'Rodent Control',
  'Rodent Exclusion': 'Rodent Control',
  'Rodent Control': 'Rodent Control',
  'Mole Control': 'Mole Control',
  'WDO Inspection': 'Inspection',
  'Termite Inspection': 'Inspection',
  Inspection: 'Inspection',
  'Bora-Care Wood Treatment Service': 'Termite Control',
  'Termite Treatment': 'Termite Control',
  'Termite Bait Monitoring': 'Termite Control',
  'Termite Service': 'Termite Control',
  'Lawn Care Visit': 'Lawn Care',
  'Lawn Care': 'Lawn Care',
  'Lawn Fertilization': 'Lawn Care',
  'Weed Control': 'Lawn Care',
  'Lawn Aeration': 'Lawn Care',
  'Sod Installation': 'Lawn Care',
  'Seasonal Mosquito Control Service': 'Mosquito Control',
  'Monthly Mosquito Control Service': 'Mosquito Control',
  'Mosquito Barrier Treatment': 'Mosquito Control',
  'Tree & Shrub Care': 'Tree & Shrub Care',
  'Palm Injection': 'Tree & Shrub Care',
  'Arborjet Treatment': 'Tree & Shrub Care',
});
// Every name servicesPerformed can carry ("Stinging Insect Service" loses its suffix there).
const PUBLIC_SERVICE_NAMES = [...new Set(Object.values(PUBLIC_FAMILY_BY_TYPE).map((n) => n.replace(/ Service$/, '')))];

// One completed service_type → a public-safe display name, or null when it
// carries no safe public name (too short, names a product/brand, or matches
// no known service family).
//
// servicesPerformed is drawn ONLY from mappedServiceLabel's finite set of
// FIXED public labels (server/utils/service-normalizer.js's SERVICE_TYPE_MAP
// `type` strings) — never normalizeServiceType's catalog or foam branches
// (2026-09-25 round-5 P1 fix). Both of those can return arbitrary text: the
// catalog cache is populated from historical scheduled_services labels, so a
// hand-edited free-text label ("Dog In Home Call Before Arrival") can enter
// it and pass through verbatim, and the foam branch returns any larger
// string merely CONTAINING a foam token ("Foam Drill Customer Complained
// Reservice"). A fixed label the map itself wrote can never leak free text.
function normalizeServiceName(serviceType) {
  const raw = String(serviceType || '').trim();
  if (!raw) return null;
  // "Waves Pest Control Appointment (Service)" is the catalog's generic
  // unknown-service placeholder; the map would collapse it to "Pest
  // Control" before the label check below could see "appointment" (round-10
  // P1). Only the placeholder word is checked on the raw label — brand names
  // there still genericize through the map ("Pre-Slab Termidor").
  if (/\bappointment\b/i.test(raw)) return null;
  const mapped = mappedServiceLabel(raw);
  // Public copy names only the service FAMILY, never the specific variant
  // (Codex #4713 r6/r8/r11: lawn vs tree & shrub fertilization, inspection
  // vs removal, bait installation vs monitoring — each a within-family
  // mislabel the loose legacy map made). A family name is true for every
  // label that maps into it; anything outside the table is dropped.
  const label = mapped ? PUBLIC_FAMILY_BY_TYPE[mapped] : null;
  if (!label) return null;
  if (SERVICE_PRODUCT_WORD_RE.test(label)) return null;
  // Strip a trailing generic suffix ("… Service", "… Visit", "… Appointment
  // Service") before a trailing parenthesised qualifier ("(Quarterly)").
  let s = label.replace(/\s+(?:Appointment\s+Service|Visit|Service)$/i, '').trim();
  s = s.replace(/\s*\([^)]*\)\s*$/, '').trim();
  s = s.replace(/\s+/g, ' ').trim();
  if (!s) return null;
  s = titleCase(s);
  if (s.length < 4) return null;
  // Belt-and-suspenders (2026-09-25 P1 fix): mappedServiceLabel only ever
  // returns one of SERVICE_TYPE_MAP's own fixed `type` strings, none of
  // which carry a digit, "$", a duration word, or a " - " / " – " separator
  // today — but if a future map entry ever did, this still fails closed
  // rather than surface it.
  if (/\d|\$|\b(?:hours?|hrs?|mins?|minutes?|days?|weeks?)\b|\s[-–]\s/i.test(s)) return null;
  return s;
}

// Most-recent-first, deduped case-insensitively, capped at 4 — a short,
// public-safe list of WHAT we have done, never when or how many times. A
// normalized-name tiebreak (localeCompare) after the date-desc key keeps the
// cap-at-4 selection deterministic when two rows share a scheduled_date,
// regardless of the order the DB happens to return them in.
function servicesPerformedFrom(visits) {
  const dateKey = (v) => String(v.scheduled_date == null ? '' : (v.scheduled_date instanceof Date ? v.scheduled_date.toISOString() : v.scheduled_date)).slice(0, 10);
  const nameKey = (v) => normalizeServiceName(v.service_type) || '';
  const sorted = [...visits].sort((a, b) => {
    const byDate = dateKey(b).localeCompare(dateKey(a));
    return byDate !== 0 ? byDate : nameKey(a).localeCompare(nameKey(b));
  });
  const seen = new Set();
  const out = [];
  for (const v of sorted) {
    const name = normalizeServiceName(v.service_type);
    if (!name) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(name);
    if (out.length >= 4) break;
  }
  return out;
}

// Tenure in ET CALENDAR days: member_since is a Postgres DATE (never a UTC
// instant) and created_at is an instant that must be read on the ET wall
// clock — etCalendarDayOf handles both shapes.
function tenureBucket(sinceDate, now = new Date()) {
  if (!sinceDate) return null;
  let sinceDay; let nowDay;
  try { sinceDay = etCalendarDayOf(sinceDate); nowDay = etCalendarDayOf(now); } catch { return null; }
  const toUtcMidnight = (d) => { const [y, m, dd] = String(d).split('-').map(Number); return Date.UTC(y, m - 1, dd); };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(sinceDay) || !/^\d{4}-\d{2}-\d{2}$/.test(nowDay)) return null;
  const days = (toUtcMidnight(nowDay) - toUtcMidnight(sinceDay)) / 86400000;
  if (Number.isNaN(days)) return null;
  if (days < 90) return 'new';
  if (days < 365) return 'established';
  // Two FULL calendar years: only then may a reply say "years".
  const twoYearsOn = `${Number(sinceDay.slice(0, 4)) + 2}${sinceDay.slice(4)}`;
  return nowDay >= twoYearsOn ? 'multi_year' : 'long_term';
}

function servedCity(city) {
  const c = String(city || '').trim();
  if (!c) return null;
  const hit = SERVED_CITIES.find((s) => s.toLowerCase() === c.toLowerCase());
  return hit || null;
}

async function loadActiveTechFirstNames(conn = db) {
  try {
    // technicians has `name` (full), not first_name — the first token is the
    // name a reviewer would write. Exclude non-dispatchable office/test rows
    // (such as Test Tech) so ordinary words never leak into review grounding.
    const rows = await conn('technicians')
      .where({ active: true, field_dispatchable: true })
      .select('name');
    return [...new Set(rows.map((r) => String(r.name || '').trim().split(/\s+/)[0]).filter(Boolean))];
  } catch (err) {
    logger.warn(`[review-grounding] technicians read failed: ${err.message}`);
    return [];
  }
}

// The customer whose account facts a review may be grounded on. A click
// auto-link (GATE_REVIEW_CLICK_AUTOLINK, link_source = 'click_auto') is
// probabilistic evidence awaiting human confirmation — it can name the wrong
// person, so a public reply must not carry that account's city / tenure /
// services. Manual attribution restamps 'manual' and lifts this.
function groundingCustomerId(review) {
  if (!review || !review.customer_id) return null;
  if (review.link_source === 'click_auto') return null;
  return review.customer_id;
}

// Derived account facts. Reads ONLY: customers (city, member_since) and
// completed scheduled_services (service_type, scheduled_date). No notes, no
// findings, no comms, no money.
async function loadAccountFacts(customerId, conn = db) {
  if (!customerId) return null;
  // member_since::text keeps the DATE a calendar date (a JS Date would be
  // UTC midnight = the previous ET evening).
  const customer = await conn('customers').where({ id: customerId }).first('id', 'city', conn.raw('member_since::text as member_since'));
  if (!customer) return null;
  const visits = await conn('scheduled_services')
    .where({ customer_id: customerId, status: 'completed' })
    .select('service_type', 'scheduled_date');
  // Distinct VISIT DATES, not rows: a multi-service first appointment is
  // several completed rows but one visit ("recurring" would be a lie).
  const visitDays = [...new Set(visits.map((v) => String(v.scheduled_date == null ? '' : (v.scheduled_date instanceof Date ? v.scheduled_date.toISOString() : v.scheduled_date)).slice(0, 10)).filter(Boolean))].sort();
  const completed = visitDays.length || (visits.length ? 1 : 0);
  const relationship = completed === 0 ? null : completed === 1 ? 'first_visit' : 'recurring';
  // Tenure starts when the customer CONVERTED (member_since), else at their
  // first completed visit. customers.created_at is lead intake — an old
  // lead who just converted is NOT a long-term customer, and "thanks for
  // being with us for years" would be a fabrication.
  const tenureSince = customer.member_since || visitDays[0] || null;
  return {
    relationship,
    tenure: tenureBucket(tenureSince),
    serviceCategories: serviceCategoriesFrom(visits.map((v) => v.service_type)),
    servicesPerformed: servicesPerformedFrom(visits),
    city: servedCity(customer.city),
  };
}

// Stable hash of the derived account facts — the runner compares it before
// publishing so a city correction / new completed visit made while a draft
// was in flight (same customer_id) invalidates the draft.
function accountFingerprint(account) {
  const a = account || null;
  // multi_year hashes as long_term: a draft stored before that bucket existed
  // must not read as "the account changed" (the verifier judges its wording).
  const tenure = a?.tenure === 'multi_year' ? 'long_term' : a?.tenure;
  const key = a ? `${a.relationship || ''}|${tenure || ''}|${[...(a.serviceCategories || [])].sort().join(',')}|${[...(a.servicesPerformed || [])].sort().join(',')}|${a.city || ''}` : 'none';
  return require('crypto').createHash('sha1').update(key).digest('hex');
}

// Grounding is optional: a failed account read degrades to review-only.
async function accountFactsOrNull(review, conn) {
  const customerId = groundingCustomerId(review);
  if (!customerId) return null;
  try {
    return await loadAccountFacts(customerId, conn);
  } catch (err) {
    logger.warn(`[review-grounding] account facts failed for review ${review.id}: ${err.message}`);
    return null;
  }
}

/**
 * Build the grounding pack for one google_reviews row.
 * @param {object} review google_reviews row
 * @param {{conn?: object, techFirstNames?: string[], account?: object|null}} [opts] account: use these facts, read none
 */
async function buildReplyGrounding(review, { conn = db, techFirstNames = null, account: givenAccount } = {}) {
  const text = String(review.review_text || '').trim();
  const techNames = techFirstNames || await loadActiveTechFirstNames(conn);
  const loc = WAVES_LOCATIONS.find((l) => l.id === review.location_id) || WAVES_LOCATIONS[0];
  const firstName = reviewerFirstName(review.reviewer_name);
  const mentioned = mentionedTechNames(text, techNames);
  const rating = Number(review.star_rating) || 0;

  const account = givenAccount === undefined ? await accountFactsOrNull(review, conn) : givenAccount;

  const provenance = {
    firstName: 'review', rating: 'review', text: 'review', mentionedTechNames: 'review', topics: 'review',
  };
  if (account) {
    for (const k of ['relationship', 'tenure', 'serviceCategories', 'servicesPerformed', 'city']) provenance[k] = 'account';
  }

  const locationWords = [loc.name, loc.area || '', 'Southwest Florida', 'Florida', 'SWFL']
    .flatMap((s) => String(s).split(/\s*\/\s*/))
    .map((s) => s.trim())
    .filter(Boolean);

  return {
    version: GROUNDING_VERSION,
    reviewId: review.id,
    locationId: loc.id,
    locationName: loc.name,
    reviewerName: review.reviewer_name || null,
    customerId: review.customer_id || null,
    linkSource: review.link_source || null,
    review: {
      firstName,
      rating,
      text,
      hasText: text.length > 0,
      wordCount: text ? text.split(/\s+/).length : 0,
      mentionedTechNames: mentioned,
      topics: detectTopics(text),
    },
    account,
    provenance,
    allow: {
      // Names the reply may contain: the reviewer's first name and any tech
      // name the reviewer wrote. Every other active tech name is forbidden.
      names: [firstName, ...mentioned].filter(Boolean),
      forbiddenNames: techNames.filter((n) => !mentioned.includes(n) && n.length >= 3 && n !== firstName),
      cities: [...new Set([...locationWords, ...(account?.city ? [account.city] : [])])],
      // Digit strings the reply may contain: only what the reviewer typed.
      digits: (text.match(/\d+/g) || []),
      // Lowercased, normalized WHOLE-PHRASE names of the account's
      // servicesPerformed ("cockroach treatment", "quarterly pest control")
      // — sourced vocabulary for the verifier's service/experience claim
      // checks, but only as a complete phrase (2026-09-25 P1 fix): the
      // account having "Cockroach Treatment" does not license composing
      // "treatment" with an unrelated pest the reviewer named ("ant
      // treatment" must still need its own provenance).
      servicePhrases: [...new Set((account?.servicesPerformed || []).map((s) => normalizeWords(s).join(' ')).filter(Boolean))],
    },
  };
}

module.exports = {
  groundingCustomerId,
  GROUNDING_VERSION,
  SERVED_CITIES,
  PUBLIC_SERVICE_NAMES,
  buildReplyGrounding,
  loadActiveTechFirstNames,
  loadAccountFacts,
  accountFingerprint,
  PROVIDER_SENTINEL_TOKEN_RE,
  // exported for tests
  reviewerFirstName,
  detectTopics,
  mentionedTechNames,
  serviceCategoriesFrom,
  servicesPerformedFrom,
  normalizeServiceName,
  tenureBucket,
  servedCity,
};
