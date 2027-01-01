// client/src/lib/mosquito-short-form.js
//
// What the mosquito short form works out for the technician: the barrier tank from
// the size of the yard, what it reads from the note (places sprayed, where water
// was, what the tech recommends), and the record it sends. The note is read on the
// phone with plain phrases, never a paid AI call, by the rules of the other short
// forms (termite-short-form.js): a denied, doubtful or planned mention stays blank.
import shortForm from '../../../shared/mosquito-short-form.json';
import { submittedAmount } from './measure-units';
import { hasAmount } from './fast-complete-products';
import { floor2, gallonsRecord } from './amount-gallons';
import { GALLON_CHOICES, gallonsOf } from './lawn-weed-gallons';
import { ownPartOf } from './shared-note';
import { OTHER_DAY, REPORTED, clausesOf, namesStated, placeClauses, reportLines, sentencesOf } from './termite-short-form';

export const MOSQUITO_SHORT_FORM = 'mosquito';
export const MOSQUITO_EVENT_TYPE = 'mosquito_event';
/** The monthly and seasonal plans (no typed form) and the one-time spray (typed mosquito_event). */
export const isMosquitoShortFormProfile = (profile) => shortForm.serviceKeys.includes(String(profile?.serviceKey || ''))
  && [undefined, null, '', MOSQUITO_EVENT_TYPE].includes(profile.findingsType);

// ── the products ────────────────────────────────────────────────────────────
// Down, so the planned water never carries more than the label's share for the yard.
const floor1 = (value) => Math.floor(value * 10 + 1e-9) / 10;
// Ounces keep hundredths: 0.75 fl oz a gallon must never read 0.8.
const round2 = (value) => Math.round(value * 100) / 100;
const sameName = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();

/**
 * This visit's barrier mix. A plan's visits take turns (server mosquito-rotation.js), the one-time spray is always `start`,
 * and a callback starts with no spray: its card has the tech look first.
 */
export const mosquitoMixFor = (mix) => shortForm.mixes[mix === 'callback' ? 'none' : mix || 'start'];

// The barrier tank's products share one tap on the gallons (PestProductLines); the dunk is counted.
// 3.7 is a full tank of the Invatech, which sprays every mosquito visit (owner 2026-12-26).
const FULL_TANK = 3.7;
const TANK_GALLONS = [...GALLON_CHOICES.filter(([gallons]) => gallons < FULL_TANK), [FULL_TANK, '3.7']];
const TANK_LINE = { kind: 'tank', gallonChoices: TANK_GALLONS, active: true, sharedTank: true, tapGallons: true, dimension: 'liquid', amountUnit: 'fl_oz' };
const DUNK_LINE = { kind: 'dunk', active: false, dimension: 'count', amountUnit: 'each', totalAmount: '1', rateNote: '1 per 100 sq ft of water' };

/** The mix's products the catalog holds: what goes in the barrier tank starts on, at the yard's gallons; the dunk starts off. */
export const protocolRows = (products, mix, yardSqft = null) => mosquitoMixFor(mix).products.flatMap(({ name, flOzPerGallon }) => {
  const product = products.find((item) => sameName(item.name, name));
  if (!product) return [];
  const line = flOzPerGallon ? { ...TANK_LINE, mixRate: String(flOzPerGallon), ...plannedTank(flOzPerGallon, tankGallons(yardSqft, mix)) } : DUNK_LINE;
  return [{ product, productId: product.id, name: product.name, ...line }];
});

const plannedTank = (mixRate, gallons) => ({ plannedGallons: gallons, totalAmount: gallons ? String(floor2(gallons * mixRate)) : '' });

/** What another yard size changes: the planned gallons, and the amounts still worked out from them. */
export function yardPatches(rows, yardSqft, mix) {
  const gallons = tankGallons(yardSqft, mix);
  return Object.fromEntries(rows.filter((row) => row.kind === 'tank').map((row) => [
    row.productId, gallonsOf(row) || row.amountTyped || row.workedGallons || row.ownMix ? { plannedGallons: gallons } : plannedTank(Number(row.mixRate), gallons),
  ]));
}

/** The barrier tank for this many sprayed square feet, in gallons, or null when the size is not known or nothing is sprayed. */
export const tankGallons = (yardSqft, mix) => (Number(yardSqft) > 0 && mosquitoMixFor(mix).sqftPerGallon ? floor1(Number(yardSqft) / mosquitoMixFor(mix).sqftPerGallon) || null : null);

/** What the record gets for one row, or null while its amount is missing. */
export function rowAmount(row) {
  if (!hasAmount(row)) return null;
  if (row.kind === 'tank') return { totalAmount: Math.max(0.01, round2(Number(row.totalAmount))), amountUnit: 'fl_oz' };
  return row.kind === 'dunk' ? { totalAmount: Number(row.totalAmount), amountUnit: 'each' } : submittedAmount(row.totalAmount, row.amountUnit);
}

const LARVICIDE = /\bdunks?\b|\bbits\b|\bbriquets?\b|\blarvicid\w*\b|\baltosid\b|\bbti\b/i;
const STATION = /\bin2care\b|\bstations?\b/i;
// How a product went down: a barrier spray, in the water, or in a station.
function workOf(row) {
  if (row.kind === 'dunk' || LARVICIDE.test(row.name)) return 'water';
  return STATION.test(row.name) ? 'station' : 'barrier';
}
/** A dunk, briquet or station is counted; the catalog often has no unit for one. */
export const isCounted = (product) => LARVICIDE.test(product.name) || STATION.test(product.name);
const METHOD = { barrier: 'foliar_spray', water: 'spot_treatment', station: 'station_check' };

// ── the note ────────────────────────────────────────────────────────────────
// [the one-time form's zone, the plan's area, phrase]: null where one has no such place.
const PLACES = [
  ['Front yard', 'Yard vegetation', /\bfront\s?(?:yard|lawn)\b/i],
  ['Backyard', 'Yard vegetation', /\b(?:back|rear)\s?(?:yard|lawn)\b/i],
  ['Side yards', 'Yard vegetation', /\bside\s?yards?\b|\bsides?\s+of\s+the\s+(?:house|home|yard)\b/i],
  ['Shrubs & ornamentals', 'Shrubs / landscape beds', /\bshrubs?\b|\bshrubbery\b|\bhedges?\b|\bbushes\b|\bbush\b|\bornamentals?\b|\blandscap(?:e|ing)\b|\b(?:plant|flower)?\s?beds?\b/i],
  ['Fence lines', 'Fence line / yard edge', /\bfence\s?-?(?:lines?)?\b|\bfences\b/i],
  ['Shaded vegetation', 'Yard vegetation', /\bshad(?:ed|y)\b|\bshade\b|\bfoliage\b|\bvegetation\b|\btree\s?lines?\b/i],
  ['Under decks', 'Under deck / patio', /\b(?:under|beneath)\s+(?:the\s+)?(?:\w+\s+)?decks?\b/i],
  ['Pool cage perimeter', 'Lanai / pool cage', /\bpool\s+cage\b/i],
  ['Lanai exterior', 'Lanai / pool cage', /\blanai\b/i],
  ['Patio / outdoor furniture areas', 'Under deck / patio', /\bpatio\b/i],
  ['Entryways', null, /\bentry\s?ways?\b|\bfront\s+(?:door|entry)\b/i],
  ['A/C pad', null, /\ba\/?c\s+(?:pad|unit)\b/i],
  ['Drainage areas', 'Gutters / drains', /\bdrainage\s+areas?\b|\bswales?\b/i],
  [null, 'Property perimeter', /\bperimeter\b/i],
];
const PLACE_PHRASES = PLACES.map(([zone, area, phrase]) => [`${zone || ''}|${area || ''}`, phrase]);
const SPRAYED = /\b(?:sprayed|treated|misted|fogged|applied|hit)\b/i;

const WATER_SOURCES = [
  ['Plant saucers', /\bsaucers?\b/i],
  ['Buckets', /\bbuckets?\b/i],
  ['Toys', /\btoys?\b/i],
  ['Tarps', /\btarps?\b/i],
  ['Bird baths', /\bbird\s?baths?\b/i],
  ['Pet bowls', /\b(?:pet|dog|cat|water)\s+bowls?\b/i],
  ['Clogged gutters', /\bgutters?\b/i],
  ['French drains', /\bfrench\s+drains?\b/i],
  ['Pooling water', /\bpooling\b|\bpuddles?\b/i],
  ['Wheelbarrow', /\bwheel\s?barrows?\b/i],
  ['Boat / kayak', /\bboats?\b|\bkayaks?\b|\bcanoes?\b/i],
  ['Trash can lids', /\b(?:trash|garbage)\s?(?:cans?|bins?|lids?)\b/i],
  ['Bromeliads', /\bbromeliads?\b/i],
  ['Tree holes', /\btree\s+holes?\b/i],
  ['Low spots in lawn', /\blow\s+(?:spots?|areas?)\b/i],
  ['Drainage boxes', /\b(?:drainage|drain|catch)\s+(?:box(?:es)?|basins?)\b/i],
];
// A bucket counts as a source only where the note is about water: from the words that
// say so, to the end of that statement.
const ABOUT_WATER = /\b(?:dumped|tipped|emptied|drained|flipped|poured|water|larva[el]?|wigglers?|dunks?)\b/i;
// A part that opens with work done, or with a denial or a plan, starts a new statement.
const NEW_STATEMENT = /^\s*(?:(?:also|i|we)\s+)*(?:dumped|tipped|emptied|drained|flipped|poured|found|saw|sprayed|treated|misted|fogged|applied|checked|inspected|looked|moved|cleaned|put|told|talked|spoke|no|not|didn['’]?t|couldn['’]?t|can['’]?t|will|should|need|recommend|suggest)\b/i;
function statementsOf(sentence) {
  const parts = clausesOf(sentence).flatMap((clause) => clause.split(/\b(?:and|then)\b/i));
  return parts.reduce((list, part) => (list.length && !NEW_STATEMENT.test(part) ? [...list.slice(0, -1), [...list.at(-1), part]] : [...list, [part]]), []);
}
const waterStatements = (note) => sentencesOf(note).flatMap(statementsOf).filter((parts) => !REPORTED.test(parts.join(', ')));
// The whole statement is judged at once, so "no", "will" or "should" anywhere in it covers
// every item it lists: the tech is not shown what was read, so a doubtful one stays out.
function waterSources(note) {
  const named = waterStatements(note).flatMap((parts) => {
    const from = parts.findIndex((part) => ABOUT_WATER.test(part));
    if (from < 0) return [];
    const aboutWater = parts.slice(from).join(', ');
    return namesStated([parts.join(', ')], WATER_SOURCES.filter(([, phrase]) => phrase.test(aboutWater)));
  });
  return WATER_SOURCES.map(([name]) => name).filter((name) => named.includes(name));
}

// Standing water is not asked (owner 2026-12-24): the record holds only what the note says. '' when it says nothing plain.
const DUMPED = [['dumped', /\b(?:dumped|tipped|emptied|drained|flipped|poured)\b/i]];
const NO_WATER = /\bno\s+standing\s+water\b/i;
// "No standing water" is today's finding only in a sentence that plainly says so: not as a goal, a condition, advice, history or hearsay.
const NOT_A_FINDING = /\b(?:so|keep\w*|kept|make|making|ensur\w*|avoid\w*|prevent\w*|tell|told|if|when|until|unless|once|yesterday|weeks?|months?|usually|normally)\b/i;
const saysNoWater = (sentence) => NO_WATER.test(sentence) && ![OTHER_DAY, REPORTED, NOT_A_FINDING].some((phrase) => phrase.test(sentence));
const NAMES_WATER = [/\bwater\b|\blarva[el]?\b|\bwigglers?\b/i, ...WATER_SOURCES.map(([, phrase]) => phrase)];
const POINTS_BACK = /\b(?:it|them|those|that|these)\b/i;
// "Dumped it" speaks of the water named just before; a tank or sprayer emptied at the truck is not the customer's water.
const OWN_GEAR = /\b(?:sprayers?|tanks?|backpacks?|hoses?|misters?|blowers?|rigs?)\b/i;
function dumpedIn(statements) {
  const namesWater = (text) => !!text && !OWN_GEAR.test(text) && NAMES_WATER.some((phrase) => phrase.test(text));
  return statements.some((text, i) => !OWN_GEAR.test(text) && namesStated([text], DUMPED).length > 0
    && (namesWater(text) || (POINTS_BACK.test(text) && namesWater(statements[i - 1]))));
}
const STANDING_WATER = [['found', /\bstanding\s+water\b|\blarva[el]?\b|\bwigglers?\b/i]];
function waterIn(note, sources) {
  const statements = waterStatements(note).map((parts) => parts.join(', '));
  const found = sources.length > 0 || namesStated(statements, STANDING_WATER).length > 0;
  if (found) return dumpedIn(statements) ? 'dumped' : 'found';
  return sentencesOf(note).some(saysNoWater) ? 'none' : '';
}

/** What the note plainly says. `zones` are the one-time form's places and `areas` the plan's. */
export function readMosquitoNote(note) {
  const places = namesStated(placeClauses(note, { did: SPRAYED, areas: PLACE_PHRASES }), PLACE_PHRASES).map((name) => name.split('|'));
  const named = (index) => [...new Set(places.map((place) => place[index]).filter(Boolean))];
  const { advice, refused } = reportLines(note, () => false);
  const sources = waterSources(note);
  return { zones: named(0), areas: named(1), sources, water: waterIn(note, sources), advice, refused };
}

// On a stop's shared note: "sprayed the lanai for ants" is the pest visit's, and its places are not where mosquitoes were treated.
const OTHER_VISITS = /\b(?:pests?|ants?|(?:cock)?roach(?:es)?|spiders?|webs?|wasps?|bees?|hornets?|fleas?|ticks?|flies|silverfish|earwigs?|millipedes?|termites?|rodents?|rats?|mice|mouse|traps?|bait\w*|weeds?|sedge|fungus|fertili[sz]\w*|trenched|rodded|white\s?fl(?:y|ies)|aphids?|mealy\s?bugs?|scale|mites?|chinch\s?bugs?|grubs?)\b/i;
const MOSQUITO_VISIT = /\bmosquito(?:e?s)?\b/i;
// Water dumped, or anything that names no place, puts nothing in the wrong place.
const isHarmless = (words) => ABOUT_WATER.test(words) || !PLACE_PHRASES.some(([, phrase]) => phrase.test(words));
/** readMosquitoNote for a note that is also about the stop's other visits: what is about them is left out. */
export const readMosquitoStopNote = (note) => readMosquitoNote(ownPartOf(note, { own: MOSQUITO_VISIT, others: OTHER_VISITS, keeps: isHarmless }));

// ── the record ──────────────────────────────────────────────────────────────
const TARGETS = ['Mosquitoes'];
const SOURCE_AREA = 'Standing-water source';
const TYPED_WATER = { none: 'No', dumped: 'Yes', found: 'Yes' };
const PLAN_WATER = {
  none: 'No standing-water source found',
  dumped: 'Removable standing water found',
};
const PLAN_WORK = { barrier: 'Directed barrier treatment', water: 'Larvicide applied to labeled water source', station: 'Mosquito stations installed or serviced' };
const PLAN_DUMPED = 'Standing water removed where practical';
const PLAN_NOTHING = 'Inspection and source assessment only';
const EVENT_WORK = { barrier: 'Barrier treatment', water: 'Larvicide applied' };
const joined = (values) => values.join(', ');

// A tank product's strength, the gallons it went out in, and the yard's size only while the amount is the one worked out from it.
// Gallons worked out from the yard are a plan; only the ones the technician tapped were measured.
function tankRecord(row, yardSqft) {
  if (row.kind !== 'tank') return {};
  const each = { amount: Number(row.mixRate), unit: 'fl_oz' };
  const isPlan = !gallonsOf(row) && !row.amountTyped && !row.workedGallons && !row.ownMix;
  return {
    ...(row.amountTyped || row.ownMix ? {} : { rate: Number(row.mixRate), rateUnit: 'fl_oz/gal' }),
    ...gallonsRecord(row, each),
    ...(yardSqft && isPlan ? { areaValue: yardSqft, areaUnit: 'sqft' } : {}),
  };
}

function productRecords({ rows, yardSqft, places, sourceArea }) {
  return rows.map((row) => {
    const work = workOf(row);
    return {
      productId: row.productId,
      applicationMethod: METHOD[work],
      ...rowAmount(row),
      ...tankRecord(row, yardSqft),
      applicationArea: work === 'water' ? sourceArea : joined(places),
      targets: TARGETS,
    };
  });
}

/**
 * The /complete fields. The one-time spray is a typed mosquito_event; a plan visit
 * records the mosquito lane's own findings, work and places, as the full form does.
 * Nothing the tech did not say is added.
 */
export function mosquitoRecord({ typed, rows, yardSqft, heard }) {
  const work = [...new Set(rows.map(workOf))];
  // "No standing water" beside a larvicide contradicts itself, so neither is claimed.
  const water = heard.water === 'none' && work.includes('water') ? '' : heard.water;
  const dumped = water === 'dumped';
  const products = productRecords({ rows, yardSqft, places: typed ? heard.zones : heard.areas, sourceArea: typed ? '' : SOURCE_AREA });
  if (typed) {
    const treated = [...work.map((key) => EVENT_WORK[key]).filter(Boolean), ...(dumped ? ['Source reduction'] : [])];
    const values = {
      standing_water: TYPED_WATER[water],
      treatment_completed: joined(treated) || (rows.length ? '' : 'Inspection only'),
      treatment_zones: joined(heard.zones),
      breeding_sources: joined(heard.sources),
      source_reduction: dumped ? 'Emptied standing water' : '',
    };
    return {
      products,
      recommendations: heard.advice,
      // The app copied the recommendations from the note, so the server screens them as customer copy.
      structuredFindings: { type: MOSQUITO_EVENT_TYPE, values: Object.fromEntries(Object.entries(values).filter(([, value]) => value)), quoted: ['recommendations'] },
    };
  }
  const actions = [...work.map((key) => PLAN_WORK[key]), ...(dumped ? [PLAN_DUMPED] : [])];
  return {
    products,
    recommendations: heard.advice,
    structuredObservations: [PLAN_WATER[water]].filter(Boolean),
    protocolActionsCompleted: actions.length ? actions : [PLAN_NOTHING],
    areasServiced: work.includes('barrier') ? heard.areas : [],
  };
}
