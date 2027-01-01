// client/src/lib/termite-short-form.js
//
// What the termite treatment short form works out for the technician: the mix
// math, the typed record it sends, and the few facts it reads from the note
// (termite type, evidence, areas treated). The termite inspection's record and
// areas are at the end. The note is read on the phone with plain phrases, never a
// paid AI call, and only what the tech plainly wrote is kept: a denied, doubtful
// or unclear mention stays blank. It goes on the record as said.
import shortForm from '../../../shared/termite-short-form.json';
import { lookupPretreatProduct, soilRunGallons } from './termitePretreatRates';
import { submittedAmount } from './measure-units';
import { hasAmount } from './fast-complete-products';
import { termiteRecordFromVisit } from './typed-findings-rules';
import { isCountedFipronil } from './taurus-yearly-limit';

export const TERMITE_FINDINGS_TYPE = 'termite_treatment';
export const isTermiteShortFormKey = (key) => Object.hasOwn(shortForm.serviceKeys, String(key || ''));
export const TERMITE_INSPECTION_TYPE = 'termite_inspection';

// The work, as the tech taps it. `method` is the typed form's treatment_method,
// `application` the way a product with no way of its own went down
// (trench and rod is a soil treatment, as the termite protocol records it).
// `soilRun` work treats soil along the foundation: feet and depth.
// A liquid injected through drill holes is placed at spots, not foamed.
export const WORK_CHOICES = shortForm.work;
const workOf = (value) => WORK_CHOICES.find((choice) => choice.value === value) || WORK_CHOICES[0];
export const isSoilRun = (work) => !!workOf(work).soilRun;

// The protocol's usual trench, and the treatment depth a new trenching quote starts at (owner 2026-12-23: 1 ft).
const USUAL_TRENCH_IN = '6';
export const USUAL_DEPTH_FT = '1';
/** The trench as dug: 6 × 6 in until the tech changes it. How the soil was opened, never the treatment depth. */
export function trenchSize({ work, trenchWidth, trenchDepth }) {
  if (work !== 'trench') return null;
  return { width: trenchWidth ?? USUAL_TRENCH_IN, depth: trenchDepth ?? USUAL_TRENCH_IN };
}

/** The label's gallons for the feet and depth. */
export const labelGallons = ({ work, feet, depth }) => (isSoilRun(work) ? soilRunGallons(Number(feet), Number(depth)) : null);

// The termite protocol's products (server/config/protocols.json), and the work each is the usual one for.
export const PROTOCOL_PRODUCTS = [
  { pattern: /^navigator sc\b/i, usualFor: ['trench', 'rod'] },
  { pattern: /^termidor sc\b/i, usualFor: [] },
  { pattern: /^termidor foam\b/i, usualFor: ['foam'] },
  { pattern: /^bora-?care\b/i, usualFor: ['wood'] },
];

/**
 * How a product is measured and how strong it goes on: `mix` is a concentrate
 * recorded by the gallons of finished mix (`ozPerGal`), `foam` and `wood` are
 * recorded by the amount used. `strength` is '' when the app does not know it,
 * and the sheet then asks.
 */
export function termiteProductKind(product) {
  const name = String(product?.name || '');
  // A renamed Taurus, Navigator or Termidor SC is known by its EPA number: all three mix the same.
  const rate = lookupPretreatProduct(name) || (isCountedFipronil(product) ? lookupPretreatProduct('Taurus SC') : null);
  if (rate?.kind === 'soil_liquid' && rate.concentrateOzPerGal) {
    return { kind: 'mix', ozPerGal: rate.concentrateOzPerGal, strength: `${Number(rate.concentrationPct)}%` };
  }
  if (rate?.kind === 'wood_treatment') return { kind: 'wood', strength: '1:1 mix' };
  // A ready-to-use foam goes on at the strength in the can, as the catalog lists it.
  if (/\bfoam\b/i.test(name)) return { kind: 'foam', strength: /\d*\.?\d+\s*%/.exec(String(product?.active_ingredient || ''))?.[0] || '' };
  return { kind: 'other', strength: '' };
}

// Taurus, Navigator and Termidor SC labels: 0.06% is the usual soil mix, the stronger two are for severe infestations, problem
// soils or difficult construction (owner 2026-12-24). Spot, void, wood and foam work stays at 0.06%.
export const SOIL_MIXES = shortForm.soilMixes;
export const hasSoilMixes = (row, work) => isSoilRun(work) && isCountedFipronil(row.product);
/** The row at the soil strength the tech picked; any other work or product keeps its usual strength. */
export function withSoilMix(row, work) {
  const mix = hasSoilMixes(row, work) && SOIL_MIXES.find(({ strength }) => strength === row.soilStrength);
  return mix ? { ...row, info: { ...row.info, ...mix } } : row;
}

const round2 = (value) => Math.round(value * 100) / 100;
export const strengthOf = (row) => row.info.strength || String(row.strength || '').trim();
export const epaOf = (row) => String(row.product?.epa_reg_number || row.epa || '').trim();

/** What the record gets for one row: a mix's ounces come from its gallons. */
export function rowAmount(row) {
  if (row.info.kind !== 'mix') return hasAmount(row) ? submittedAmount(row.totalAmount, row.amountUnit) : null;
  const gallons = Number(row.gallons);
  return gallons > 0 ? { totalAmount: round2(gallons * row.info.ozPerGal), amountUnit: 'fl_oz' } : null;
}

function rowApplication(row, work) {
  if (row.info.kind === 'foam') return 'foam';
  if (row.info.kind === 'wood') return 'wood_spray';
  if (row.info.kind === 'mix' && work === 'foam') return 'spot_treatment';
  return workOf(work).application;
}

function soilFindings(visit) {
  if (!isSoilRun(visit.work)) return {};
  const size = trenchSize(visit);
  return {
    treatment_depth_ft: String(visit.depth),
    ...(size?.width && size.depth ? { trench_size: `${size.width} in wide × ${size.depth} in deep` } : {}),
  };
}

// "0.06%", or "0.06% (Termidor SC); 0.005% (Termidor Foam)" with several products.
function strengthText(rows) {
  if (rows.length === 1) return strengthOf(rows[0]);
  return rows.map((row) => `${strengthOf(row)} (${row.name})`).join('; ');
}

/** The typed termite_treatment record. Anything the tech did not say is left out. */
export function termiteFindings(visit) {
  const { work, rows, feet, notice, heard } = visit;
  const record = termiteRecordFromVisit({
    products: rows.map((row) => ({
      productId: row.productId, name: row.name, ...rowAmount(row),
      ...(row.info.kind === 'mix' ? { rateUnit: 'fl_oz/gal', carrierGallons: row.gallons, carrierGallonsManual: true } : {}),
    })),
    catalog: rows.map((row) => ({ id: row.productId, epa_reg_number: epaOf(row) })),
    tracedFeet: isSoilRun(work) ? feet : null,
  });
  return {
    ...Object.fromEntries(Object.entries(record).map(([key, entry]) => [key, entry.value])),
    treatment_method: workOf(work).method,
    ...soilFindings(visit),
    percent_solution: strengthText(rows),
    posted_notice: notice,
    ...(heard.termite ? { target_termite: heard.termite } : {}),
    ...(heard.evidence.length ? { termite_evidence: heard.evidence.join(', ') } : {}),
    ...(heard.areas.length ? { areas_treated: heard.areas.join(', ') } : {}),
  };
}

export function termiteProducts({ work, rows, feet, heard }) {
  const known = heard.termite && heard.termite !== UNKNOWN_TYPE;
  return rows.map((row) => {
    const applicationMethod = rowApplication(row, work);
    return {
      productId: row.productId,
      applicationMethod,
      ...rowAmount(row),
      ...(row.info.kind === 'mix' ? { rate: row.info.ozPerGal, rateUnit: 'fl_oz/gal' } : {}),
      applicationArea: heard.areas.join(', '),
      targets: known ? [heard.termite] : [],
      ...(applicationMethod === 'soil_drench' ? { areaValue: Number(feet), areaUnit: 'linear_ft' } : {}),
    };
  });
}

// ── the note ────────────────────────────────────────────────────────────────
const UNKNOWN_TYPE = 'Unknown / preventive';
const PREVENTIVE_EVIDENCE = 'Preventive treatment — no activity observed';
const PREVENTIVE = /\bprevent(?:at)?ive\b/i;

const TERMITE_TYPES = [
  ['Formosan subterranean termites', /\bformosans?\b/i],
  ['Subterranean termites', /\bsubterraneans?\b/i],
  ['Drywood termites', /\bdry\s?woods?\b/i],
];
const EVIDENCE = [
  ['Live termites observed', /\blive\s+termites?\b/i],
  ['Active shelter tubes', /\b(?:active|live)\s+(?:mud\s+|shelter\s+)?(?:tubes?|tubing)\b/i],
  ['Inactive shelter tubes', /\b(?:inactive|old|dead|dry|abandoned)\s+(?:mud\s+|shelter\s+)?(?:tubes?|tubing)\b/i],
  ['Wood damage observed', /\b(?:wood|termite)\s+damage\b|\bdamaged\s+(?:wood|studs?|framing|trim|baseboards?)\b/i],
  ['Swarmers / discarded wings', /\bswarmers?\b|\bdiscarded\s+wings\b/i],
  ['Frass / pellets', /\bfrass\b|\bpellets\b/i],
  ['Previous treatment evidence', /\b(?:previous|prior|old)\s+(?:termite\s+)?(?:treatment|drill\s+holes?)\b/i],
];
const AREAS = [
  ['Foundation perimeter', /\bfoundation\b|\b(?:around|whole|entire)\s+(?:the\s+)?(?:whole\s+|entire\s+)?(?:house|home|structure|building)\b/i],
  ['Exterior perimeter', /\bexterior\s+perimeter\b/i],
  ['Garage / slab edge', /\bgarage\b|\bslab\s+edge\b/i],
  ['Interior slab penetrations', /\bslab\s+penetrations?\b/i],
  ['Plumbing penetrations', /\bplumbing\b|\bbath\s+traps?\b/i],
  ['Expansion joints', /\bexpansion\s+joints?\b/i],
  ['Wall void', /\bwall\s+voids?\b/i],
  ['Attic framing', /\battic\b/i],
  ['Crawlspace', /\bcrawl\s?space\b/i],
  ['Exposed wood framing', /\b(?:exposed|bare)\s+(?:wood|framing)\b/i],
];
export const DENIED_BEFORE = /\b(?:no|not|none|never|without|didn['’]?t|haven['’]?t|hasn['’]?t|hadn['’]?t|don['’]?t|doesn['’]?t|isn['’]?t|wasn['’]?t|weren['’]?t|couldn['’]?t|can['’]?t|cannot|unable|possibl[ey]|maybe|might|may|unsure|could|if|except|skipped|instead)\b/i;
// Work advised, planned or done on another day is not this visit's.
export const OTHER_DAY = /\b(?:recommend\w*|suggest\w*|advis\w*|should|will|would|going\s+to|gonna|plan(?:s|ned|ning)?|needs?|needed|wants?|asked|schedul\w*|quot\w*|next(?!\s+to\b)|later|to\s+be|previous(?:ly)?|prior|last|ago|already|yesterday|tomorrow|earlier|(?:mon|tues|wednes|thurs|fri|satur|sun)day|january|february|april|june|july|august|september|october|november|december|(?:in|since)\s+(?:march|may))\b/i;
const LOOKED_FOR = /\b(?:check\w*|look\w*|watch\w*|monitor\w*|inspect\w*|explain\w*|discuss\w*|report\w*|concern\w*)\b/i;
const DENIED_AFTER = /\b(?:not|ruled\s+out|weren['’]?t|wasn['’]?t|couldn['’]?t|can['’]?t|skipped|next\s+(?:visit|time))\b/i;
// Past tense only: "treating the attic" may be advice.
const TREATED = /\b(?:treated|trenched|rodded|drilled|foamed|injected|sprayed|applied)\b/i;
const OBSERVED = /\b(?:saw|seen|found|noted|noticed|tubes?|tubing|damaged?|swarmers?|frass|pellets|live|activity|evidence)\b/i;

// How the work went in, when the note says so (owner 2026-12-24: described there, not asked).
const WORK_DONE = [
  ['trench', /\btrench(?:ed)?\b/i],
  ['rod', /\brodded\b/i],
  ['drill', /\bdrilled\b/i],
  ['foam', /\bfoamed\b|\b(?:injected|applied)\s+(?:the\s+)?(?:termidor\s+)?foam\b/i],
  ['spot', /\bspot[\s-]*treat(?:ed|ments?)\b/i],
  ['wood', /\bwood[\s-]*treat(?:ed|ments?)\b|\b(?:treated|sprayed)\s+(?:all\s+)?(?:the\s+)?(?:(?:bare|exposed|raw|attic)\s+)*(?:wood|framing|studs?|rafters?|trusses|joists?)\b/i],
];

export const sentencesOf = (note) => String(note || '').split(/[.;!?\n]+(?=\s|$)/);
// A clause that opens with its own verb starts a new statement, so an earlier "no" does not reach it.
// So does "only": "no live termites, old damage only" found old damage.
const NEW_STATEMENT = /^\s*(?:(?:and|then|also|i|we)\s+)*(?:treated|trenched|rodded|drilled|foamed|injected|sprayed|applied|saw|found|noted|noticed|prevent|only|just)|\bonly\s*$/i;

// "No live termites, frass, or wood damage" denies all three: a denial carries
// along the commas until "but" or a new statement. A doubtful one stays blank.
export function clausesOf(sentence) {
  return sentence.split(/\bbut\b|\bhowever\b|\bthough\b/i).flatMap((part) => {
    let denied = false;
    return part.split(',').map((clause) => {
      const carried = denied && !NEW_STATEMENT.test(clause);
      denied = carried || DENIED_BEFORE.test(clause);
      return carried ? `no ${clause}` : clause;
    });
  });
}

// A phrase the clause states plainly about today: found, and not denied, doubtful,
// advised, only looked for, or from another day.
function states(clause, phrase) {
  const match = phrase.exec(clause);
  if (!match) return false;
  const before = clause.slice(0, match.index);
  const after = clause.slice(match.index + match[0].length);
  // "Live termites and will return" is still about today.
  const about = `${before} ${after.split(/\b(?:and|then|so)\b/i)[0]}`;
  return ![DENIED_BEFORE.test(before), DENIED_AFTER.test(after), OTHER_DAY.test(about), LOOKED_FOR.test(before)].includes(true);
}
export const namesStated = (clauses, list) => list.filter(([, phrase]) => clauses.some((clause) => states(clause, phrase))).map(([name]) => name);

// Another place in a list ("treated the attic, the garage and back crawlspace"):
// nothing but the place and small words. Any other action is not a list item.
const LIST_WORDS = /\b(?:the|a|an|or|also|both|all|of|in|on|at|to|around|along|front|back|rear|sides?|left|right|north|south|east|west|interior|exterior|perimeter|framing|areas?)\b/gi;
const isPlaceOnly = (part, areas) => !/\w/.test(areas.reduce((rest, [, phrase]) => rest.replace(phrase, ' '), part).replace(LIST_WORDS, ' '));

// The parts of the note that say where the tech did one thing: a part with its own
// `did` verb and no `other` one, or a bare place listed after one. Seeing, advising
// or planning is not treating, so "Trenched the house, inspected the attic" leaves
// the attic out of the areas treated.
export function placeClauses(note, { did, other = null, areas }) {
  return sentencesOf(note).flatMap((sentence) => {
    let listing = false;
    return clausesOf(sentence).flatMap((clause) => clause.split(/\b(?:and|then|after|before|while|when|where)\b/i)).filter((part) => {
      const done = did.test(part) && !OTHER_DAY.test(part);
      const counts = done ? !other?.test(part) : listing && isPlaceOnly(part, areas);
      listing = done ? !DENIED_BEFORE.test(part) : counts;
      return counts;
    });
  });
}

function termiteTypeIn(note, clauses) {
  const stated = namesStated(clauses, TERMITE_TYPES);
  // "Formosan subterranean" names one type, not two.
  const types = stated.filter((name) => name !== 'Subterranean termites' || !stated.includes('Formosan subterranean termites'));
  if (types.length === 1) return types[0];
  // Two types, or one mentioned only to deny or doubt it, is the tech's to settle.
  const mentioned = TERMITE_TYPES.some(([, phrase]) => phrase.test(note));
  return !mentioned && clauses.some((clause) => states(clause, PREVENTIVE)) ? UNKNOWN_TYPE : '';
}

// One way stated is the way it was done; none or several leaves the booked work.
const onlyOne = (names) => (names.length === 1 ? names[0] : '');

/** `{ termite, evidence, areas, work }` as the note plainly states them; `off` holds what the tech tapped off. */
export function readTermiteNote(note) {
  const text = String(note || '');
  const clauses = sentencesOf(text).flatMap(clausesOf);
  const evidence = namesStated(clauses, EVIDENCE);
  if (!evidence.length && PREVENTIVE.test(text) && /\bno\s+(?:live\s+|active\s+|signs?\s+of\s+)?(?:termites?|activity)\b/i.test(text)) evidence.push(PREVENTIVE_EVIDENCE);
  const termite = termiteTypeIn(text, clauses);
  return {
    termite,
    evidence,
    work: onlyOne(namesStated(clauses, WORK_DONE)),
    areas: namesStated(placeClauses(text, { did: TREATED, other: OBSERVED, areas: AREAS }), AREAS),
  };
}

// ── the note several visits share ───────────────────────────────────────────
// At a stop of several services (owner 2027-01-01) one note is about all of them. "Foamed the wall void for ants" is the pest
// visit's: read as this one's, it would change how the treatment was done and with it what the record requires.
const ELSEWHERE = /\b(?:pests?|ants?|(?:cock)?roach(?:es)?|spiders?|wasps?|bees?|hornets?|fleas?|ticks?|flies|gnats?|beetles?|silverfish|crickets?|earwigs?|millipedes?|centipedes?|bugs?|moles?|rodents?|rats?|mice|mouse|traps?|trapp(?:ed|ing)|mosquito\w*|larvicide|dunks?|stations?|trelona|bait\w*|lawn|turf|grass|weeds?|sedge|fertili[sz]\w*|trees?|shrubs?|palms?|hedges?|irrigation|sprinklers?|drain(?:s|age)?|plumbers?|builders?|contractors?|electricians?|company)\b/i;
const isElsewhere = (part) => ELSEWHERE.test(part.replace(/\bbath\s+traps?\b/i, ''));
const TERMITE_WORK = /\b(?:termites?|subterraneans?|formosans?|drywoods?|frass|(?:mud|shelter)\s+(?:tubes?|tubing)|trench(?:ed|ing)?|rodded)\b/i;
// What any visit does: this one's only where the same part names it.
const ANY_VISIT = /\b(?:treated|sprayed|applied|dusted|swept)\b/i;
export const QUALIFIERS = new RegExp(`${DENIED_BEFORE.source}|${OTHER_DAY.source}`, 'gi');

/** Of a stop's note, what is about the termite treatment. What is taken out leaves its "no" and "next week", so those still count. */
export function treatmentPartOf(note) {
  const isOwn = (part) => TERMITE_WORK.test(part) && !isElsewhere(part);
  const ownOrQualifiers = (part) => (isElsewhere(part) || (ANY_VISIT.test(part) && !isOwn(part)) ? ` ${(part.match(QUALIFIERS) || []).join(' ')} ` : part);
  return sentencesOf(note).map((sentence) => {
    const parts = sentence.split(/(,|\b(?:and|but|then|while|after|before|however|though)\b)/i);
    return parts.some(isOwn) ? parts.map(ownOrQualifiers).join('') : '';
  }).filter(Boolean).join('. ');
}
export const readStopTermiteNote = (note) => readTermiteNote(treatmentPartOf(note));

// Work that is only ever this visit's, or that says it was for termites. Treating "for termites" and seeing them are left out:
// a bait station or a pest visit says the same.
const TREATMENT_DONE = [
  ['soil', /\b(?:trenched|rodded)\b/i],
  ['void', /\b(?:foamed|drilled|injected|spot[\s-]*treated)\b(?:(?!\b(?:and|but|then|while|no|not|without|or|if|saw|seen|found|check\w*|look\w*)\b)[^,])*\b(?:termites?|subterraneans?|formosans?|drywoods?)\b/i],
  ['said', /\b(?:did|completed|finished|performed)\s+(?:(?:the|a|full|liquid|foam|spot)\s+)*termite\s+(?:(?:liquid|foam|spot|soil)\s+)?(?:treatment|trenching)\b(?!\s+(?:inspection|warranty|renewal|check|quote|estimate))/i],
  ['said', /\btermite\s+(?:(?:liquid|foam|spot|soil)\s+)?(?:treatment|trenching)\s+(?:(?:is|was|all)\s+)*(?:done|completed?|finished)\b/i],
];
// "The house was trenched", "customer trenched the yard": not plainly this visit's work.
const BY_OTHERS = /\b(?:was|were|been|had|be|is|are|customers?|homeowners?|owners?|tenants?|neighbou?rs?|they|he|she)\s+(?:trenched|rodded|foamed|drilled|injected|spot[\s-]*treated)\b/i;

/** Whether the note plainly says the termite treatment was done today. In doubt, no: this is a regulated record, and a tap on its page still finishes it. */
export function saysTermitesTreated(note) {
  const clauses = sentencesOf(treatmentPartOf(note)).flatMap(clausesOf);
  return namesStated(clauses.filter((clause) => !BY_OTHERS.test(clause)), TREATMENT_DONE).length > 0;
}

// ── the inspection ──────────────────────────────────────────────────────────
const NOTHING_FOUND = 'No activity';
const OLD_DAMAGE = 'Old / inactive damage';
const ACTIVE = 'Active infestation';
export const foundTermites = (result) => !!result && result !== NOTHING_FOUND;
const INSPECTION_TERMITES = [
  ['Formosan', /\bformosans?\b/i],
  ['Eastern subterranean', /\bsubterraneans?\b/i],
  ['Drywood', /\bdry\s?woods?\b/i],
  ['Dampwood', /\bdamp\s?woods?\b/i],
];

// Past tense only: "check the attic" may be advice.
const INSPECTED = /\b(?:checked|inspected|walked|looked|examined|probed|searched|crawled|went(?=\s+(?:through|around|over)\b))\b/i;
const INSPECTED_AREAS = [
  ['Outside of the home', /\b(?:exterior|outside|outdoors)(?:\s+(?:perimeter|walls?))?\b|\bperimeter\b|\baround\s+(?:the\s+)?(?:whole\s+|entire\s+)?(?:house|home|building)\b/i],
  ['Foundation / slab edge', /\bfoundation(?:\s+walls?)?\b|\bslab(?:\s+edges?)?\b|\bstem\s+walls?\b/i],
  ['Garage', /\bgarage(?:\s+walls?)?\b/i],
  // "Inside the garage" is the garage.
  ['Inside of the home', /\b(?:interior|inside|indoors)\b(?!\s+(?:of\s+)?(?:the\s+)?(?:garage|attic|crawl|cabinet))(?:\s+walls?\b)?|\bbaseboards?\b/i],
  ['Plumbing', /\b(?:under\s+(?:the\s+|all\s+(?:the\s+)?)?)?(?:sinks?|plumbing|bath\s+traps?|water\s+heater)\b|\bbathrooms?\b/i],
  ['Attic', /\battic\b/i],
  ['Crawlspace', /\bcrawl\s?space\b/i],
  ['Lanai / patio', /\blanai\b|\bpatio\b|\bporch\b/i],
  ['Eaves / soffits', /\beaves?\b|\bsoffits?\b/i],
];

// The customer's report never shows the note itself, so the sentences that say what
// was found and what the tech recommends are quoted, word for word, into the fields
// the report does show. Dictation often runs them together: "tubes on the wall
// recommend treating it" is split where the advice starts.
// A sentence with any "not" or "if" before the verb stays whole, and so does "to recommend":
// cutting its opening could turn the advice around.
const ADVICE_START = /(?=\b(?:recommend|suggest|advise)(?:ing)?\b)/i;
const QUALIFIED = /n['’]?t\b|\b(?:nothing|nobody|neither|nor|hardly|rarely|unless|until|when|before|after|stop\w*|declin\w*|refus\w*|instead|to\s*$)/i;
function splitAdvice(sentence) {
  const [before, ...advice] = sentence.split(ADVICE_START);
  return DENIED_BEFORE.test(before) || QUALIFIED.test(before) ? [sentence] : [before, advice.join('')];
}
export const ADVICE = /\b(?:recommend\w*|suggest\w*|advis\w*|should)\b/i;
const SEEN = /\b(?:termites?|swarmers?|wings|tubes?|tubing|frass|pellets|damaged?|activity|infestations?|galler(?:y|ies))\b/i;
// Words the server's customer-copy screen (customerCopyViolations) refuses on a report. A
// line with one is left off, and the sheet names the word so the tech can reword it.
const REFUSED_WORDS = /\b(?:infestations?|dangerous|toxic|poison(?:ous)?|safe(?:ly)?|solved|eliminated|eradicated|exterminated|guarantee[ds]?|clear(?:ed)?|resolved|gone|proof|epa)\b/i;
// Never quoted: what people said, how to get in, prices and times.
const NOT_FOR_REPORT = /\b(?:customers?|homeowners?|owners?|tenants?|clients?|neighbou?rs?|said|says|told|asked|codes?|gate|lock\s?box|keypad|combo|combination|pin|pass(?:word|code|phrase)|keys?|alarm|minutes?|hours?)\b|\d{4,}|\$/i;

const asSentence = (text) => `${text[0].toUpperCase()}${text.slice(1)}.`;
/** `isSeen(sentence)` picks what the report quotes as found; advice is found the same way for every form. */
export function reportLines(note, isSeen = (part) => SEEN.test(part)) {
  const parts = sentencesOf(note).flatMap(splitAdvice)
    .map((part) => part.trim().replace(/^(?:(?:and|so|then)\s+)+|[\s,]+(?:(?:and|so|then|i|we)(?:['’]d|\s+would)?\s*)*$/gi, '').trim())
    .filter((part) => part && !NOT_FOR_REPORT.test(part));
  const quote = (matches) => [...new Set(parts.filter((part) => matches(part) && !REFUSED_WORDS.test(part)).map(asSentence))];
  const refused = parts.filter((part) => isSeen(part) || ADVICE.test(part)).map((part) => REFUSED_WORDS.exec(part)?.[0].toLowerCase()).find(Boolean) || '';
  return { found: quote((part) => isSeen(part) && !ADVICE.test(part)), advice: quote((part) => ADVICE.test(part)), refused };
}

// What was found, only as the note plainly says it. A sign with no age ("tubes on the wall"), or any
// doubt about one, leaves it blank, and the sheet asks for it.
const OLD_SIGN = /\b(?:inactive|old|older|dead|dry|abandoned|previous|prior|past)\s+(?:(?:mud|shelter|termite|wood|drywood|subterranean|formosan)\s+)*(?:tubes?|tubing|damage|activity|galler(?:y|ies)|frass|pellets|wings)\b/i;
const LIVE_SIGN = /\b(?:active|live)\s+(?:(?:mud|shelter|drywood|dampwood|eastern|subterranean|formosan)\s+)*(?:termites?|swarmers?|tubes?|tubing|activity|infestations?)\b/i;
const NONE_SEEN = /\bno\s+(?:(?:live|active|visible|current|new|other|signs?|evidence|of|any|drywood|subterranean|formosan)\s+)*(?:termites?|activity|evidence|signs?)\b|\b(?:found|saw)\s+nothing\b|\bnothing\s+(?:found|seen)\b|\b(?:didn['’]?t|did\s+not)\s+(?:find|see)\s+(?:any\s+)?(?:(?:signs?|evidence)\s+of\s+)?(?:termites?|activity|anything)\b/i;
const DOUBT = /\b(?:possibl[ey]|maybe|might|may|could\s+be|unsure|not\s+sure|suspect\w*|looks?\s+like|probabl[ey])\b/i;
// "Termite inspection" names the visit, not a termite.
const VISIT_ITSELF = /\btermites?\s+(?:inspections?|notice|letter|report|check)\b/gi;

// "No drywood termites, live subterranean in the garage": a dated sign after a denial that is not plainly
// one of the denied list ("no live termites, old damage, or frass") could be a find, so the note leaves it open.
const DATED_SIGN = new RegExp(`${OLD_SIGN.source}|${LIVE_SIGN.source}`, 'i');
const OR_LIST = /(?:^|,)\s*n?or\b/i;
function maybeFound(sentence) {
  return sentence.split(/\bbut\b|\bhowever\b|\bthough\b/i).some((part) => {
    const [first, ...rest] = part.split(/,|\band\b/i);
    return DENIED_BEFORE.test(first) && !OR_LIST.test(part)
      && rest.some((piece) => DATED_SIGN.test(piece) && !DENIED_BEFORE.test(piece) && !NEW_STATEMENT.test(piece));
  });
}

// "Except the garage" belongs to what the sentence said last before it: a denial ("no live termites except
// in the garage") or the look ("checked everywhere except the attic").
const EXCEPTION = /\b(?:except\w*|excluding|other\s+than|apart\s+from|aside\s+from|besides)\b|\b(?:everywhere|everything|anywhere|areas)\s+but\b|\bbut\s+not\s+(?:in\s+)?the\b/i;
const lastAt = (text, phrase) => Math.max(-1, ...[...text.matchAll(new RegExp(phrase.source, 'gi'))].map((match) => match.index));
function exceptionTo(sentence) {
  const at = sentence.search(EXCEPTION);
  if (at < 0) return '';
  const before = sentence.slice(0, at);
  const [looked, denied] = [lastAt(before, INSPECTED), lastAt(before, NONE_SEEN)];
  if (looked === denied) return '';
  return looked > denied ? 'look' : 'denial';
}

// What someone else said they saw is not the tech's finding: it goes, up to where the tech's own words start
// ("customer said live termites, but I found none").
export const REPORTED = /\b(?:said|says|mentioned|report(?:s|ed)|thinks|claim(?:s|ed))\b|\b(?:customers?|homeowners?|owners?|tenants?|clients?|neighbou?rs?|they)\s+(?:\w+\s+)?(?:had|has|have|dumped|tipped|emptied|drained|flipped|poured|found|saw|sees?|told|heard|complain\w*|worried)\b/i;
const OWN_FINDING = /\b(?:i|we|found|saw|seen)\b/i;
function ownWords(sentence) {
  if (!REPORTED.test(sentence)) return sentence;
  const pieces = sentence.split(/,|\bbut\b/i);
  const theirs = pieces.findIndex((piece) => REPORTED.test(piece));
  if (theirs < 0) return '';
  const own = pieces.findIndex((piece, at) => at > theirs && OWN_FINDING.test(piece) && !REPORTED.test(piece));
  return [...pieces.slice(0, theirs), ...(own < 0 ? [] : pieces.slice(own))].join(',');
}
const ownNote = (note) => sentencesOf(note).map(ownWords).join('. ');

// Denied on either side: "no old damage" and "old damage was not found" both found none.
function saysOldSign(clause) {
  const match = OLD_SIGN.exec(clause);
  return Boolean(match) && !DENIED_BEFORE.test(clause.slice(0, match.index)) && !DENIED_AFTER.test(clause.slice(match.index + match[0].length));
}

function resultIn(note) {
  // Advice run together with a find ("live termites in the wall, recommend treatment") is cut off, not the find.
  const sentences = sentencesOf(note.replace(VISIT_ITSELF, 'visit')).map((sentence) => sentence.split(ADVICE_START)[0]).filter((sentence) => !ADVICE.test(sentence));
  if (sentences.some((sentence) => DOUBT.test(sentence) && SEEN.test(sentence))) return '';
  const clauses = sentences.flatMap(clausesOf);
  const says = (phrase) => clauses.some((clause) => states(clause, phrase));
  if (says(LIVE_SIGN)) return ACTIVE;
  if (sentences.some((sentence) => maybeFound(sentence) || exceptionTo(sentence) === 'denial')) return '';
  // "Old damage" goes, so a sign left over is one the note gives no age.
  const undated = clauses.some((clause) => states(clause.replace(new RegExp(OLD_SIGN, 'gi'), ' '), SEEN));
  if (undated) return '';
  // "Old termite damage" reads as another day to `states`, so its own check is only for a denial.
  if (clauses.some(saysOldSign)) return OLD_DAMAGE;
  return sentences.some((sentence) => NONE_SEEN.test(sentence) && !OTHER_DAY.test(sentence)) ? NOTHING_FOUND : '';
}

// What could not be checked, in the tech's words; "None" only when the note says everywhere was.
const UNCHECKED = /\b(?:couldn['’]?t|could\s+not|can['’]?t|cannot|unable\s+to|didn['’]?t|did\s+not|wasn['’]?t\s+able\s+to)\s+(?:be\s+)?(?:check\w*|inspect\w*|access\w*|reach\w*|get|enter|look|open)\b|\b(?:inaccessible|not\s+accessible|no\s+access|not\s+(?:checked|inspected))\b/i;
const CHECKED_ALL = /\b(?:checked|inspected|looked|walked|went)\s+(?:everywhere|everything|all\s+(?:accessible\s+)?areas)\b|\b(?:everywhere|everything|all\s+(?:accessible\s+)?areas)\s+(?:was\s+|were\s+)?(?:checked|inspected|accessible)\b/i;
// "Attic excluded because insulation blocked it", never "no areas were excluded".
const LEFT_OUT = /\b(?:excluded|skipped|blocked|obstructed)\b/i;
const leftOut = (sentence) => sentence.split(/,|\band\b/i).some((piece) => LEFT_OUT.test(piece) && !DENIED_BEFORE.test(piece.slice(0, piece.search(LEFT_OUT))));
// An earlier visit's words: "could not inspect the attic last visit" is not today's limit.
const EARLIER_VISIT = /(?<!\bsince\s+(?:the\s+|my\s+|our\s+)?)\b(?:last|previous|prior)\s+(?:visit|time|inspection|appointment)\b|(?<!\bsince\s+)\byesterday\b/i;
const onEarlierVisit = (sentence) => EARLIER_VISIT.test(sentence) && !/\b(?:today|this\s+time|still|again)\b/i.test(sentence);
const saysUnchecked = (part) => UNCHECKED.test(part) || leftOut(part) || exceptionTo(part) === 'look';
// Only a "not" about the look itself counts: "no live termites found, checked everywhere" checked everywhere.
function saysCheckedAll(sentence) {
  const [said] = ownWords(sentence).split(ADVICE_START);
  if (OTHER_DAY.test(said)) return false;
  return said.replace(new RegExp(NONE_SEEN, 'gi'), ' ').split(/,|\b(?:and|but|then)\b/i).some((piece) => CHECKED_ALL.test(piece) && !DENIED_BEFORE.test(piece));
}

function uncheckedIn(note) {
  const parts = sentencesOf(note).map((part) => part.trim()).filter((part) => saysUnchecked(part) && !onEarlierVisit(part));
  const refusedBy = (part) => (NOT_FOR_REPORT.exec(part) || REFUSED_WORDS.exec(part))?.[0].toLowerCase();
  const uncheckedRefused = parts.map(refusedBy).find(Boolean) || '';
  if (parts.length) return { notChecked: uncheckedRefused ? '' : parts.map(asSentence).join(' '), uncheckedRefused };
  const all = sentencesOf(note).some(saysCheckedAll);
  return { notChecked: all ? 'None' : '', uncheckedRefused: '' };
}


/** What the note plainly says: where the tech looked, what was found, and the lines the report quotes. */
export function readInspectionNote(note) {
  const text = String(note || '');
  const own = ownNote(text);
  const parts = placeClauses(own, { did: INSPECTED, areas: INSPECTED_AREAS });
  // The verb is spent on naming the part, so "looked in the garage" is a place, not a search for something.
  const clauses = parts.map((part) => part.replace(INSPECTED, ' '));
  const { found, advice, refused } = reportLines(text);
  const result = resultIn(own);
  const { notChecked, uncheckedRefused } = uncheckedIn(text);
  // "Formosan subterranean" names one type; two types are the tech's to settle.
  const types = namesStated(sentencesOf(own).flatMap(clausesOf), INSPECTION_TERMITES);
  const named = types.filter((name) => name !== 'Eastern subterranean' || !types.includes('Formosan'));
  return {
    areas: namesStated(clauses, INSPECTED_AREAS),
    // A line about what couldn't be checked has its own place on the report.
    found: found.filter((line) => !UNCHECKED.test(line) && !onEarlierVisit(line)), advice, refused,
    result,
    termite: named.length === 1 ? named[0] : '',
    notChecked, uncheckedRefused,
  };
}

// On a stop's shared note: behind a hedge or under a station is a place, not that visit's work.
export const PLACED_BY = /\b(?:behind|under|near|beside|past|around|along|next\s+to|blocked\s+by)\s+(?:the\s+|an?\s+)?(?:\w+\s+)?(?:trees?|shrubs?|palms?|hedges?|irrigation|sprinklers?|stations?|traps?|drains?|lawn|grass)\b/gi;
const TERMITE_WORD = /\b(?:termites?|subterraneans?|formosans?|drywoods?|dampwoods?)\b/i;
const OF_STATIONS = /\b(?:stations?|bait\w*|trelona)\b/i;
const TERMITE_SIGN = /\b(?:swarmers?|wings|tubes?|tubing|frass|pellets|damaged?|galler(?:y|ies))\b/i;
// "Live termites in the tree stump" is this visit's; termites in a bait station are that one's.
function isOthers(part) {
  const said = part.replace(PLACED_BY, ' ');
  return isElsewhere(said) && (!TERMITE_WORD.test(said) || OF_STATIONS.test(said));
}
// A place not reached was not inspected, whatever for. A station or a tree not reached is another visit's.
const notReached = (sentence) => saysUnchecked(sentence)
  && !isOthers(sentence.slice(Math.max(0, sentence.search(UNCHECKED))).split(/,|\b(?:for|because|due)\b/i)[0]);

// Whose visit the words are about, once this part is read: `mine` true, false, or null while the note has not said.
function subjectAfter(part, mine) {
  if (isOthers(part)) return false;
  if (TERMITE_WORD.test(part)) return true;
  return ANY_VISIT.test(part) && !TERMITE_SIGN.test(part) ? false : mine;
}
// A sign of termites, or advice, is kept whoever's it may be. "No activity" and "checked everywhere" count only after words about termites.
function keptPart(part, mine) {
  if (isOthers(part)) return ` ${(part.match(QUALIFIERS) || []).join(' ')} `;
  return TERMITE_SIGN.test(part) || ADVICE.test(part) || mine || (mine === null && !NONE_SEEN.test(part)) ? part : ' ';
}
const tidied = (text) => text.replace(/\s+/g, ' ').replace(/(?:\s*,)+/g, ',').replace(/^[\s,]*(?:\b(?:and|but|then)\b[\s,]*)*|(?:[\s,]*\b(?:and|but|then)\b)*[\s,]*$/gi, '');

/** Of a stop's note, what is about the termite inspection. In doubt it is left out, and the sheet asks: this goes on a state record. */
export function inspectionPartOf(note) {
  let mine = null;
  return sentencesOf(note).map((sentence) => {
    const whole = notReached(sentence);
    const kept = sentence.split(/(,|\b(?:and|but|then)\b)/i).map((part, at) => {
      if (at % 2) return part;
      mine = subjectAfter(part, mine);
      return keptPart(part, mine);
    });
    return whole ? sentence : tidied(kept.join(''));
  }).filter((sentence) => /\w/.test(sentence)).join('. ');
}
export const readStopInspectionNote = (note) => readInspectionNote(inspectionPartOf(note));

/** The typed termite_inspection record. `heard` is readInspectionNote's. */
export function inspectionFindings({ notice, heard }) {
  const { areas, advice, result, termite, notChecked } = heard;
  const extent = foundTermites(result) ? heard.found.join(' ') : '';
  return {
    ...(areas.length ? { areas_inspected: areas.join(', ') } : {}),
    areas_not_inspected: notChecked,
    termite_type: foundTermites(result) ? termite || 'Unknown' : 'None observed',
    activity_status: result,
    ...(extent ? { infestation_extent: extent } : {}),
    ...(advice.length ? { treatment_recommendation: advice.join(' ') } : {}),
    inspection_notice_affixed: notice,
  };
}
