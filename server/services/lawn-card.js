'use strict';

// The technician's lawn card (owner 2026-12-28): Bring, Check, Spray or Spread, Spots and Finish for the month, on the stop, on a visit's
// SOP and in the library. This gives it the month's products and rates, what treats each spot, the equipment, the spots known at this home
// and the day of the next visit; client LawnCard.jsx lays it out. READ ONLY. Every product and rate is the lawn program's own line.
const logger = require('./logger');
const { productThumb } = require('./product-thumbs');
const { LAWN_CARD_GEAR, GEAR, withGearPhotos } = require('./visit-gear');
const { excludeHeld } = require('./visit-hold');
const { spreaderForLine } = require('./spreader-settings');
const { rateSteps, calculatorUses } = require('../config/label-rate-steps');
const { SPOTS, MEALYBUG } = require('../config/lawn-card-spots');
const { CHINCH_STEPS } = require('../config/lawn-chinch-count');
const { approvedStaffEntry, staffEntry } = require('./species-staff-entry');
const { lawnV13Live } = require('../config/feature-gates');
const { etCalendarDayOf } = require('../utils/datetime-et');

const TRACKS = Object.keys(require('../config/lawn-protocol-v13.json'));
const SPOT_WATER = 2; // gallons per 1,000 sq ft, where a line names no other
const CELSIUS_ALONE_WATER = 1; // 2 only in the Certainty mix (owner 2026-12-28, target-rates.js)
const PICTURES = { gun: 'LESCO lawn spray gun', blower: 'Milwaukee M18 leaf blower', sign: 'Waves yard sign' };
const GRASS = { st_augustine: /st\.? augustine/i, bermuda: /bermuda/i, zoysia: /zoysia/i };
const ANY_GRASS = /\bon (?:bermuda|zoysia|st\.? augustine)/i;

// The Pest ID pictures of one approved entry.
const photosOf = (slug) => { const entry = approvedStaffEntry(slug); return entry ? staffEntry(entry).libraryPhotos : []; };

// The card is the v13 program's: another program's lines are not read by it.
const isLawn = ({ programKey }) => lawnV13Live() && TRACKS.includes(programKey);
const nameOf = (raw) => raw.split(' — ')[0].trim();
const usesOf = (raw) => raw.split(' — ').slice(1).join(' — ').split(/;\s*(?![^(]*\))/);
const wordsFor = (when, month) => (typeof when === 'string' ? when : when?.[month]) || null;

const RATE = /([\d.]+)(?: to ([\d.]+))? (fl oz|oz|lb|g) per 1,000 sq ft/;
const WATER = /([\d.]+) gal (?:per 1,000 sq ft|of water)/;
// The rate of one use: its own words, else the label's steps where the product has them (label-rate-steps.js), else none.
function rateOf(raw, words, product) {
  const said = words.match(RATE);
  const steps = rateSteps(product, raw);
  const step = steps?.find(({ start }) => start) || steps?.[0];
  if (!said && !step) return null;
  const [low, high, unit] = said ? [Number(said[1]), Number(said[2]) || null, said[3]] : [step.ratePer1000, null, 'fl oz'];
  return { low, high, unit, gal: unit === 'lb' ? null : Number(raw.match(WATER)?.[1]) || step?.galPer1000 || SPOT_WATER };
}

// Where the line names no rate: the mix sheet's own for that pest, by its `site` there (owner 2026-12-29).
function sheetRate(product, site) {
  const found = site && calculatorUses(product, []).find((use) => use.site === site);
  if (!found) return null;
  const { rateMin: low, rateMax: high, unit, carrierGalPer1000 } = found;
  return { low, high: high > low ? high : null, unit, gal: unit === 'lb' ? null : carrierGalPer1000 || SPOT_WATER };
}

// A use on this month's lines, or null. A line's use on another grass is not this lawn's.
function useOnLines({ line, product, site, when, how = [], stop = [], tell = [] }, { lines, month, grass }) {
  const mine = (words) => line.test(words) && (!ANY_GRASS.test(words) || GRASS[grass].test(words));
  const raw = lines.find((each) => nameOf(each) === product && usesOf(each).some(mine));
  if (!raw) return null;
  const words = usesOf(raw).find(mine);
  // Large patch has an amount only in the months whose line says its water.
  const held = /large patch/.test(words) && !lines.some((each) => /large patch/.test(each) && WATER.test(each));
  return { product, picture: productThumb(product), when: wordsFor(when, month), rate: held ? null : rateOf(raw, words, product) || sheetRate(product, site), held, how, stop, tell };
}

const has = (lines, name) => lines.some((each) => nameOf(each).startsWith(name));
// While the lawn greens up its weeds are light spots, never the whole lawn, on a one-time visit too.
const LIGHT_SPOTS = /light weed spots/;
// The weed mix is one tank, so it is laid out on the client from these. `addOns`: what a one-time weed visit may add to its mix.
function weedsOf(lines, addOns) {
  const raw = lines.find((each) => nameOf(each) === 'Celsius WG');
  if (!raw) return null;
  const row = (name, rate) => ({ name, picture: productThumb(name), rate, addOn: addOns.includes(name) || undefined });
  const alone = !has(lines, 'Certainty');
  const blindside = lines.find((each) => nameOf(each) === 'Blindside Herbicide');
  const celsius = rateOf(raw, raw, 'Celsius WG');
  return {
    alone,
    mix: [row('Celsius WG', alone ? { ...celsius, gal: CELSIUS_ALONE_WATER } : celsius), ...(alone ? [] : [
      row('Certainty Turf Herbicide', rateOf(lines.find((each) => nameOf(each).startsWith('Certainty')), '0.028 oz per 1,000 sq ft', 'Certainty Turf Herbicide')),
      row('LESCO 90/10 Nonionic Surfactant', { percent: 0.25 }),
    ])],
    how: [LIGHT_SPOTS.test(raw) && 'Light spots only, the lawn is greening up', 'In the morning', /watered turf only/.test(raw) && 'Watered lawns only', !alone && 'No surfactant at 90°F or hotter'].filter(Boolean),
    blindside: blindside ? row('Blindside Herbicide', rateOf(blindside, blindside, 'Blindside Herbicide')) : null,
  };
}

function spotsOf(facts, oneTime) {
  const found = SPOTS.flatMap(({ see, look, uses }) => {
    const mine = uses.map((use) => useOnLines(use, facts)).filter(Boolean);
    return mine.length ? [{ see, look, uses: mine }] : [];
  });
  const mealybug = { ...MEALYBUG, uses: MEALYBUG.uses.map((use) => ({ stop: [], when: null, ...use, picture: productThumb('Zylam Liquid') })) };
  return oneTime && oneTime !== 'pest' ? found : [...found, mealybug];
}

// The whole-lawn products of a month and how they go down. A line with no rate ("Scout visit") is not one.
function wholeOf(primary) {
  return primary.filter((raw) => RATE.test(raw)).map((raw) => {
    const name = nameOf(raw);
    const rate = rateOf(raw, raw, null);
    return { name, way: rate.unit === 'lb' ? 'Spread' : 'Spray', picture: productThumb(name), rate, dial: rate.unit === 'lb' ? spreaderForLine({ productName: name, raw }) : null, stains: /micronutrient|manganese|\biron\b/i.test(name) };
  });
}
/** What a month of the program puts on a grass, with no job behind it: the whole lawn, the weed mix and what treats each spot. */
const monthProducts = ({ grass, month, primary, secondary }) => ({
  whole: wholeOf(primary), weeds: weedsOf(secondary, []), spots: spotsOf({ lines: secondary, month, grass }, null),
});
// A plan can add a bag to a hose month, or a hose product to a spreader month: then both steps are there.
const waysOf = (whole) => ['Spray', 'Spread'].filter((way) => whole.some((row) => row.way === way));

// Spot sprayers come on every visit of the program (owner 2026-12-28). A one-time visit brings what its treatment uses.
const leftHome = (oneTime, weeds, spots) => (oneTime ? [!weeds && 'weed_backpack', !spots.length && 'bg_sprayer', !weeds && !spots.length && 'flowzone_battery'] : []);
function gearOf(ways, weeds, spots, oneTime) {
  const left = leftHome(oneTime, weeds, spots);
  const keys = LAWN_CARD_GEAR.filter((key) => !left.includes(key) && (key !== 'push_spreader' || ways.includes('Spread')) && (!['lawn_rig', 'lawn_gun_tip'].includes(key) || ways.includes('Spray'))
    && (key !== 'hand_spreader' || spots.some(({ uses }) => uses.some(({ product }) => product === 'Advion Insect Granule'))));
  return Object.fromEntries(withGearPhotos(keys.map((key) => ({ key, name: GEAR[key].name }))).map(({ key, name, photo, steps }) => [key, { name, photo, steps }]));
}

/** The card with no job behind it. `known` is what a visit adds: { seen, nextDay }, and on a one-time visit { oneTime, addOns, weedMixOnLawn }: its
 *  treatment, what it may add to its weed mix, and that the mix goes over the whole lawn from the truck, or on spots (LawnMixSheet.jsx). */
function lawnCard({ grass, month, primary, secondary }, { seen = {}, nextDay = null, oneTime = null, addOns = [], weedMixOnLawn = false } = {}) {
  const whole = wholeOf(primary);
  const spots = spotsOf({ lines: secondary, month, grass }, oneTime);
  const weeds = weedsOf(secondary, addOns);
  if (weeds && weedMixOnLawn) weeds.onLawn = true;
  const ways = weeds?.onLawn ? ['Spray'] : waysOf(whole);
  return {
    // What "This step is wrong" can name (sop-step-reports.js).
    parts: ['Bring', 'Check', ...ways, weeds && 'Spots: Weeds', ...spots.map(({ see }) => `Spots: ${see}`), 'Finish'].filter(Boolean),
    month, ways, whole, weeds, spots, seen, nextDay,
    chinch: spots.some(({ see }) => see === 'Chinch bugs') ? { steps: CHINCH_STEPS, photos: photosOf('chinch-bug'), bigEyed: photosOf('big-eyed-bug') } : null,
    gear: gearOf(ways, weeds, spots, oneTime),
    pictures: Object.fromEntries(Object.entries(PICTURES).map(([key, name]) => [key, productThumb(name)])),
  };
}

// A spot's name for what the records call it: a trouble area's type, or a product's target.
const RECORDED = [['Weeds', /weed/i], ['Chinch bugs', /chinch/i], ['Take-all', /take[\s_-]*all/i], ['Dry spots', /dry[\s_-]*spot/i],
  ...SPOTS.map(({ see }) => [see, new RegExp(see, 'i')]), ['Large patch', /brown[\s_-]*patch|rhizoctonia/i], ['Caterpillars', /armyworm|webworm/i], ['Sedge and kyllinga', /sedge|kyllinga/i]];
const spotNamed = (words) => RECORDED.find(([, test]) => test.test(words || ''))?.[0];

// { Weeds: 'Front, on file', 'Large patch': 'Last visit' }: the areas on file, then what the last visit here treated.
async function spotsKnown(conn, visit) {
  const areas = require('./lawn-trouble-areas');
  const propertyId = await areas.propertyOf(conn, visit) || visit.property_id;
  if (!propertyId) return {};
  const before = etCalendarDayOf(visit.scheduled_date);
  const [active, patches, treated] = await Promise.all([
    areas.loadActive(conn, propertyId), areas.loadActiveLargePatch(conn, propertyId),
    conn('property_application_history').where({ property_id: propertyId }).whereNull('retracted_at').where('application_date', '<', before)
      .whereNotNull('target_pest').orderBy('application_date', 'desc').limit(30).select('target_pest', 'application_date'),
  ]);
  const places = new Map();
  const add = (see, place) => { if (see) places.set(see, [...new Set([...(places.get(see) || []), place])]); };
  active.forEach(({ typeLabel, placeLabel }) => add(spotNamed(typeLabel), placeLabel));
  patches.forEach(({ placeLabel }) => add('Large patch', placeLabel));
  const seen = Object.fromEntries([...places].map(([see, list]) => [see, `${list.join(', ')}, on file`]));
  const last = treated.length && etCalendarDayOf(treated[0].application_date);
  treated.filter((row) => etCalendarDayOf(row.application_date) === last).forEach((row) => { const see = spotNamed(row.target_pest); if (see) seen[see] ||= 'Last visit'; });
  return seen;
}

async function nextDayOf(conn, visit) {
  const next = await excludeHeld(conn('scheduled_services')).where({ customer_id: visit.customer_id, service_id: visit.service_id, property_id: visit.property_id })
    .where('scheduled_date', '>', visit.scheduled_date).whereIn('status', ['pending', 'confirmed']).orderBy('scheduled_date').first(conn.raw('scheduled_date::text as day'));
  return next?.day || null;
}

// What this home adds. Not read: the card still has the month's work.
async function visitFacts(conn, visitId) {
  try {
    const visit = await conn('scheduled_services').where({ id: visitId }).first('id', 'customer_id', 'property_id', 'service_id', 'scheduled_date');
    const [seen, nextDay] = await Promise.all([spotsKnown(conn, visit), nextDayOf(conn, visit)]);
    return { seen, nextDay };
  } catch (err) {
    logger.warn(`[lawn-card] visit ${visitId} not read: ${err.message}`);
    return {};
  }
}

/** Puts the card on the lawn procedure of a stop, from that stop's own plan lines. An added service keeps its own steps. */
async function attachLawnCard(entries, visitId, conn) {
  const entry = entries.find(({ procedure, isAddon }) => !isAddon && procedure && isLawn(procedure) && procedure.visitMonth);
  if (!entry) return;
  // The product going down leads its line: an approved swap is not the one the program names.
  const words = ({ raw, product }) => [product.name, ...raw.split(' — ').slice(1)].join(' — ');
  // Bermuda removal is its own job, in Products. A one-time visit's weed mix has a Spray step of its own, with all of its products.
  const isWhole = ({ role, visitMix }) => role === 'base' && !visitMix;
  const linesOf = (base) => entry.lines.filter((line) => line.raw && !line.bermudaStep && isWhole(line) === base).map((line) => (base ? words(line) : line.raw));
  entry.procedure.lawn = lawnCard({ grass: entry.procedure.programKey, month: entry.procedure.visitMonth, primary: linesOf(true), secondary: linesOf(false) },
    { ...await visitFacts(conn, visitId), oneTime: entry.oneTimeLawn?.treatment, addOns: entry.lines.filter(({ visitAddOn }) => visitAddOn).map(({ raw }) => nameOf(raw)),
      weedMixOnLawn: entry.lines.some(({ visitMix, raw }) => visitMix && !LIGHT_SPOTS.test(raw)) });
}

/** An SOP with the card in place of its steps: the visit's own, or the month's in the library. */
async function withLawnCard(sop, conn, visitId = null) {
  if (!sop?.available || !isLawn(sop.service) || !sop.service.month) return sop;
  const { programKey: grass, month } = sop.service;
  return { ...sop, lawn: lawnCard({ grass, month, primary: sop.primaryLines, secondary: sop.secondaryLines }, visitId ? await visitFacts(conn, visitId) : {}) };
}

module.exports = { attachLawnCard, withLawnCard, monthProducts };
