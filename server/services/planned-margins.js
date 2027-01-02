/**
 * Pricing > Margins, what a visit of every service SHOULD keep, from the goals only. Read-only. margin-rows.js puts it beside what the visits made.
 *
 * Should is the live quote price of the sample home, the target minutes, the planned drive, the pricing labor rate and the planned
 * amount of each product at today's catalog price. Nothing in plannedServices comes from a visit: no logged minute, drive, product or
 * bill. A price match, a price change or a product swapped in the program moves it. Before office costs, as on the rest of the screen.
 * A lawn is the exception once it has visits: lawns differ too much for one home, so Should is then those same lawns, each at its own size
 * and month (besideMade). The months listed under it stay the sample home.
 *
 * Lawn follows a swap in the program by itself. Pest, mosquito, roach, flea and rodent bait read the amounts stored for one visit
 * (service_product_usage), because their protocol cards give a strength and not how much a visit uses. protocol-list-watch.js raises
 * a staff alert when a card and its list name different products.
 */
const { lawnTreatmentName } = require('../config/one-time-lawn-names');
const { addETDays, etDateString } = require('../utils/datetime-et');
const pricingEngine = require('./pricing-engine');
const { NEW_TERMITE_BAIT_OFFER } = require('./pricing-engine/new-termite-bait-offer');
const { MOSQUITO, SPECIALTY } = require('./pricing-engine/constants');
const { calculatePerimeter } = require('./pricing-engine/property-calculator');
const { mosquitoPlannedVisit } = require('./pricing-engine/service-pricing');
const jobCosting = require('./job-costing');
const featureGates = require('../config/feature-gates');
const { marginHour } = require('./margin-goals');
const logger = require('./logger');
const { LAWN_ROUNDS_9, ROUNDS_PER_YEAR, roundStart } = require('./lawn-rounds');
const { lineOf, madeOf, marginLines } = require('./margin-rows');
const { ROLES } = require('./one-time-lawn-products');
const { PLANNED_DRIVE_MINUTES, lawnSteps, pricedLawnProgram, quotedProducts, readCatalog } = require('./planned-costs');
const { costLineWithBlockWeight, usageOncePerPackage } = require('./product-costing');
const { detectServiceLine } = require('./service-report/service-line-configs');
const { rodentBaitMinutes, sizedServiceMinutes } = require('./scheduling/service-time-standards');
const { readUsageRows } = require('./tech-scorecard-siteone-use');
const { mapInTurns } = require('../utils/yield-to-loop');

// The home every row is for (owner 2026-12-30). It has no trees or palms: how many a usual home has is not on file.
const HOME = Object.freeze({ home: 2150, lot: 12000, lawn: 8545, beds: 1400 });
const ENGINE_HOME = Object.freeze({
  propertyType: 'single_family', stories: 1, homeSqFt: HOME.home, lotSqFt: HOME.lot, lawnSqFt: HOME.lawn, measuredTurfSf: HOME.lawn, bedArea: HOME.beds,
});
const LAWN_SIZE = `${HOME.lawn.toLocaleString('en-US')} sq ft lawn`;
const SIZING = Object.freeze({ homeSqFt: HOME.home, groundSqFt: HOME.home, turfSqFt: HOME.lawn, bedSqFt: HOME.beds });

// One lawn visit's spot spray (owner 2026-12-28): 0.22 oz of Celsius in 2 gallons with surfactant at 0.25%, or 0.22 oz of Arena.
const CELSIUS = [['Celsius WG', 0.22, 'oz'], ['LESCO 90/10 Nonionic Surfactant', 0.64, 'fl_oz']];
const ARENA = [['Arena 50 WDG', 0.22, 'oz']];
const ARENA_MONTHS = [4, 6, 8, 10]; // Celsius in every other month
const spotSpray = (month) => (ARENA_MONTHS.includes(month) ? ARENA : CELSIUS);
// A bee or wasp nest (owner 2027-01-01): "I used 4 ounces on every one of them". At the card's strength that is 4 gallons, with its surfactant.
const NEST_SPRAY = [['LESCO Crosscheck Plus', 4, 'fl_oz'], ['LESCO 90/10 Nonionic Surfactant', 0.25, 'fl_oz']];
// The average visit of the bed weed plan (protocols.json bed_weeds): Stonewall at 4 lb per 1,000 sq ft twice a year, Snapshot at 3.4 lb
// once, and a gallon of spot spray at 1 1/3 fl oz on every visit. The gallon is an estimate until the first jobs are timed.
const BED_WEED_YEAR = [
  ['LESCO Stonewall 0.43% 0-0-8 AM 2.72% S 2% Cl SOP Pre-Emergent Mini Granular Herbicide Plus Fertilizer', (2 * 4 * HOME.beds) / 1000, 'lb'],
  ['Snapshot 2.5TG', (3.4 * HOME.beds) / 1000, 'lb'], ['Ranger Pro Herbicide', 6 * 1.33, 'fl_oz'],
];
const STICKER = [['Termite protection notice sticker 5.5x4', 1, 'each']];
// A one-time lawn visit treats the whole sample lawn, per 1,000 sq ft (owner 2027-01-01: a row each, as their products differ). Weeds: the middle
// Celsius rate with its surfactant. Insects are planned as chinch bugs and fungus as large patch with Artavia (owner 2027-01-01), each at the rate we start at.
const WHOLE_LAWN = {
  weed: [['Celsius WG', 0.085, 'oz'], ['LESCO 90/10 Nonionic Surfactant', 0.64, 'fl_oz']],
  pest: [['Arena 50 WDG', 6.2, 'g']],
  fungicide: [['Artavia 2 SC (Azoxy)', 0.77, 'fl_oz']],
};
const BORA_CARE = 'Bora-Care';
const FOAM = 'Termidor Foam';
const CARTRIDGE = 'Trelona Compressed Termite Bait Cartridges';
const [ADJOURN, TEKKO] = ['Adjourn SC', 'Tekko Pro IGR'];
const TERMITE_STATION = 'Trelona ATBS Bait Station'; // its cartridges come in it
const RODENT_STATION = 'EVO Express Rodent Bait Station';
// The distance around the home, as the termite bait quote works it out from the same footprint.
const AROUND = calculatePerimeter(HOME.home);

const lawnQuote = (visits, tier) => ({ lawnFreq: visits, services: { lawn: { track: 'st_augustine', tier, lawnFreq: visits } } });

const oneTimeLawn = (treatment) => ({
  booked: lawnTreatmentName(treatment), services: { oneTimeLawn: { treatmentType: treatment } },
  ...(WHOLE_LAWN[treatment] && { products: ({ catalog }) => named(catalog, WHOLE_LAWN[treatment].map(([name, rate, unit]) => [name, round((rate * HOME.lawn) / 1000), unit])) }),
});

// Left in the yard on every visit of these lines, and on no termite or rodent visit (owner 2026-09-03): one sign with its stake.
const SIGN = 'Yard sign 6x6 with stake (Great Lakes)';
const SIGN_LINES = ['pest', 'mosquito', 'lawn', 'tree_shrub'];

/**
 * The services with a goal. `booked` is the service's name on a visit: it picks the row, the target minutes and the visits of Made. `plan` is its name in a row of several plans, `size` the job the goal is for.
 * `secondBooked` is the name of a second visit that is booked as its own service, `alsoBooked` another name of the same one. `minutesOn` takes the minutes of a job the time
 * standards leave to its quote. `list` names its stored amounts, `once` when they are for the whole job, and `area` the part of the home they are for. `priceOf` takes the price from the lines of a quote that has no single price for the job, `supplies` a cost the quote has in dollars only. `trips` are the visits one price pays for: every figure is a visit's share of it, as Made is.
 */
const SERVICES = [
  { key: 'pest_quarterly', plan: 'Quarterly', booked: 'Quarterly Pest Control Service', services: { pest: { frequency: 'quarterly' } }, list: 'Quarterly Pest Control', area: 'home' },
  { key: 'pest_bimonthly', plan: 'Bi-monthly', booked: 'Bi-Monthly Pest Control Service', services: { pest: { frequency: 'bimonthly' } }, list: 'Bi-Monthly Pest Control', area: 'home' },
  { key: 'pest_monthly', plan: 'Monthly', booked: 'Monthly Pest Control Service', services: { pest: { frequency: 'monthly' } }, list: 'Monthly Pest Control', area: 'home' },
  // Owner 2026-12-30: a one-time visit is the same as a plan's first one. It bills about twice as much, so it is no part of Pest.
  { key: 'one_time_pest', booked: 'One-Time Pest Control Service', services: { oneTimePest: {} }, list: 'Quarterly Pest Control', area: 'home',
    minutesOn: () => [sizedServiceMinutes('oneTimePest', SIZING, { newVisit: true })] },
  { key: 'lawn_9', plan: '9 a year', booked: 'Every 6 Weeks Lawn Care Service', ...lawnQuote(9, 'enhanced') },
  { key: 'lawn_12', plan: '12 a year', booked: 'Monthly Lawn Care Service', ...lawnQuote(12, 'premium') },
  { key: 'one_time_lawn_weed', size: LAWN_SIZE, ...oneTimeLawn('weed') },
  { key: 'one_time_lawn_fertilizer', size: LAWN_SIZE, feeding: true, ...oneTimeLawn('fertilizer') },
  { key: 'one_time_lawn_pest', size: `chinch bugs, ${LAWN_SIZE}`, ...oneTimeLawn('pest') },
  { key: 'one_time_lawn_fungus', size: `large patch, ${LAWN_SIZE}`, ...oneTimeLawn('fungicide') },
  { key: 'tree_shrub', plan: '6 a year', booked: 'Bi-Monthly Tree & Shrub Care Service', services: { treeShrub: { offerFourAndSix: true } }, products: treeShrubProducts },
  { key: 'tree_shrub_4', plan: '4 a year', booked: 'Quarterly Tree & Shrub Care Service', services: { treeShrub: { offerFourAndSix: true, tier: 'four_x' } }, products: treeShrubProducts },
  { key: 'bed_weeds', plan: '6 a year', booked: 'Bed Weed Control', services: { bedWeedControl: { areaSqFt: HOME.beds } }, onSale: () => featureGates.bedWeedsLive(),
    products: ({ catalog }) => named(catalog, BED_WEED_YEAR.map(([name, amount, unit]) => [name, amount / 6, unit])), minutesOn: (line) => [line.estimatedOnSiteMinutes] },
  { key: 'mosquito', plan: 'Monthly', booked: 'Monthly Mosquito Control Service', services: { mosquito: { tier: 'monthly12' } }, list: 'Mosquito Treatment - Monthly Plan', area: 'lot', minutesOn: mosquitoMinutes },
  { key: 'mosquito_seasonal', plan: 'Seasonal', booked: 'Seasonal Mosquito Control Service', services: { mosquito: { tier: 'seasonal9' } }, list: 'Mosquito Treatment - Seasonal Plan', area: 'lot', minutesOn: mosquitoMinutes },
  { key: 'one_time_mosquito', booked: 'One-Time Mosquito Control Service', services: { oneTimeMosquito: {} }, products: oneTimeMosquitoProducts, minutesOn: mosquitoMinutes },
  { key: 'rodent_bait', plan: 'Quarterly', booked: 'Quarterly Rodent Bait Station Service', services: { rodentBait: {} }, list: 'Rodent Bait', area: 'home' },
  // The first visit puts the stations in (owner 2026-12-25). It bills the setup and the first application together.
  { key: 'rodent_bait_setup', plan: 'Setup', size: 'setup and first application', booked: 'Rodent Bait Station Setup Fee Service', services: { rodentBait: {} }, list: 'Rodent Bait', area: 'home',
    priceOf: ([visit, setup]) => visit.perVisit + (setup?.price || 0), // a setup fee of $0 has no line
    products: stationProducts(RODENT_STATION), minutesOn: (line) => [rodentBaitMinutes({ baitStations: line.stations }, { install: true })] },
  { key: 'termite_bait', plan: 'Yearly', booked: 'Annual Termite Active Bait Station Service', alsoBooked: 'Termite Bait Station Service', services: { termiteBait: NEW_TERMITE_BAIT_OFFER }, products: termiteBaitProducts },
  { key: 'termite_setup', plan: 'Setup', size: 'stations put in', booked: 'Termite Installation Setup Service', services: { termiteBait: NEW_TERMITE_BAIT_OFFER },
    priceOf: ([line]) => line.setup.price, products: stationProducts(TERMITE_STATION), minutesOn: (line) => [line.installEstimatedOnSiteMinutes] },
  { key: 'cockroach', size: '2 visits', booked: 'Cockroach Treatment Service', services: { germanRoach: {} }, list: 'Cockroach Treatment', area: 'home', trips: 2 },
  { key: 'flea', size: '2 visits', booked: 'Flea Control Service', services: { flea: {} }, list: 'Flea Treatment', area: 'home', trips: 2 },
  // The $350 trapping job has its setup and one trap check. The bed bug row is one room, ready for treatment, not heavy: two treatments,
  // 60 and 30 minutes (owner 2026-12-08). Foam is the smallest job the quote sells: up to 5 holes and one can.
  { key: 'rodent_trapping', size: 'setup and 1 check', booked: 'Rodent Trapping Service', secondBooked: 'Rodent Trapping Follow-Up Visit Service', services: { rodentTrapping: {} }, list: 'Rodent Trapping', once: true, trips: 2 },
  // A check resets the traps that are there. The pea of bait on each is not on file as an amount.
  { key: 'rodent_trap_check', plan: 'Extra check', booked: 'Rodent Trap Check - Additional', services: { rodentTrapping: {} }, priceOf: ([line]) => line.additionalCheckPrice, products: () => [] },
  // The quote has its bleach, gloves and odor treatment as one sum.
  { key: 'dead_rodent', size: 'easy to reach', booked: 'Dead Rodent Removal', services: { deadAnimalRemoval: { tier: 'reachable' } }, products: () => [], supplies: ({ costs }) => costs.material, minutesOn: (line) => [line.durationMin] },
  { key: 'bed_bug', size: '1 room, 2 visits', booked: 'Bed Bug Treatment Service', services: { bedBug: { method: 'CHEMICAL', rooms: 1, severity: 'light', prepStatus: 'ready', occupancyType: 'singleFamily' } },
    list: 'Bed Bug Treatment', trips: 2, minutesOn: (line) => [line.estimatedOnSiteMinutes, 30] },
  { key: 'termite_foam', size: 'up to 5 holes', booked: 'Termite Foam Service', services: { foam: { points: 5 } }, products: foamProducts, minutesOn: (line) => [line.estimatedOnSiteMinutes] },
  { key: 'termite_foam_recurring', size: 'up to 5 holes', booked: 'Recurring Termite Foam Service', services: { foamRecurring: { points: 5 } }, products: foamProducts, minutesOn: (line) => [line.estimatedOnSiteMinutes] },
  { key: 'trenching', size: `${AROUND} ft around the home`, booked: 'Termite Trenching Service', services: { trenching: { perimeterLF: AROUND } },
    products: ({ catalog, line }) => named(catalog, [[SPECIALTY.trenching.products[line.productKey].catalogProductName, line.productOz, 'fl_oz']]), minutesOn: (line) => [line.estimatedOnSiteMinutes] },
  // Owner 2026-12-30: both Bora-Care jobs so far were curative, on about 1,500 sq ft.
  // A usual exclusion is one hole, 15 to 20 minutes: planned at 20, at the seal price without the inspection. Its materials are not on file.
  { key: 'bora_care', size: '1,500 sq ft', booked: 'Bora-Care Wood Treatment Service', services: { boraCare: { atticSqFt: 1500, treatmentType: 'curative' } },
    products: ({ catalog, line }) => named(catalog, [[BORA_CARE, line.gallons, 'gal']]), minutesOn: (line) => [line.estimatedOnSiteMinutes] },
  { key: 'exclusion', size: '1 hole, before materials', booked: 'Rodent Exclusion Service', services: { exclusion: { pricingVersion: 'v2', standardWireMeshPoints: 1, waiveInspection: true } },
    priceOf: (lines) => sum(lines, ({ price }) => price), products: () => [], minutesOn: () => [20] },
  { key: 'bee_wasp', size: '1 nest', booked: 'Bee / Wasp Nest Removal Service', services: { stinging: {} }, products: ({ catalog }) => named(catalog, NEST_SPRAY) },
  { key: 'wdo', booked: 'WDO Inspection Service', services: { wdo: {} }, products: ({ catalog }) => named(catalog, STICKER) },
];

const namesOf = ({ booked, secondBooked, alsoBooked }) => [booked, secondBooked, alsoBooked].filter(Boolean);

const sum = (list, valueOf) => list.reduce((total, item) => total + valueOf(item), 0);
const round = (value, places = 2) => Math.round(value * 10 ** places) / 10 ** places;

/** The package price goes first: a price match moves it, and can leave an older stored cost per ounce behind. */
const todaysCost = (row, areaSqFt) => {
  const line = costLineWithBlockWeight({ ...row, cost_per_unit: null }, areaSqFt);
  return line.source ? line : costLineWithBlockWeight(row, areaSqFt);
};

/** One planned product for a visit. `cost` is null when the catalog cannot price that amount. */
function priced(row, areaSqFt = 0, times = 1) {
  const { cost, source, usageAmount } = todaysCost(row, areaSqFt);
  return { id: row.product_id, name: row.product_name, amount: usageAmount && round(usageAmount * times, 4), unit: row.usage_unit, cost: source ? cost * times : null };
}

/** Amounts the program sets outside the stored lists, priced as a stored amount is. */
const named = (catalog, amounts) => amounts.map(([name, amount, unit]) => {
  const { id, ...product } = catalog.get(name) || {};
  return priced({ ...product, product_id: id, product_name: name, usage_amount: amount, usage_unit: unit });
});

/** Bait counted in blocks is for one station; an amount in grams is for the house (its note says so). */
const timesOf = (row, { trips = 1, once }, stations = 1) => (once || usageOncePerPackage(row) ? 1 / trips : 1) * (/^blocks?$/.test(row.usage_unit || '') ? stations : 1);

/** A product with a row for every visit and one for the first is one product here. */
function listedProducts(service, { usage, line }) {
  const items = new Map();
  for (const row of usage.filter(({ service_type: list }) => list === service.list)) {
    const item = priced(row, HOME[service.area], timesOf(row, service, line.stations));
    const same = `${item.id} ${item.unit}`;
    const first = items.get(same);
    items.set(same, first ? { ...first, amount: round(first.amount + item.amount, 4), cost: first.cost == null || item.cost == null ? null : first.cost + item.cost } : item);
  }
  return [...items.values()];
}

/** A new plan puts nothing on every home: sprays go on what is found. Palm food is left out with the palms. */
function treeShrubProducts() { return []; }

/** The cartridges the price itself plans to replace in a year, spread over its visits. */
function termiteBaitProducts({ catalog, line }) {
  const { cartridgesPerStation, cartridgeReplacementRate } = line.costs;
  return named(catalog, [[CARTRIDGE, (line.stations * cartridgesPerStation * cartridgeReplacementRate) / line.visitsPerYear, 'each']]).map((product) => ({ ...product, unit: 'cartridges' }));
}

/** The stations an install puts out, as many as the quote has. */
function stationProducts(station) {
  return ({ catalog, line }) => named(catalog, [[station, line.stations, 'each']]).map((product) => ({ ...product, unit: 'stations' }));
}

/** A one-time visit gets the first visit's mix (owner 2026-12-31), on the part of the lot that is sprayed. */
function oneTimeMosquitoProducts({ catalog }) {
  const { sqFtPerGallon, ozPerGallon: { adjournOz, tekkoProOz } } = MOSQUITO.productUsage.mixes.start;
  const gallons = (HOME.lot * MOSQUITO.productUsage.sprayedLotShare) / sqFtPerGallon;
  return named(catalog, [[ADJOURN, round(adjournOz * gallons, 4), 'fl_oz'], [TEKKO, round(tekkoProOz * gallons, 4), 'fl_oz']]);
}

/** The cans on the quote. The catalog price is for one can. */
function foamProducts({ catalog, line: { cans } }) {
  const { id, best_price: price } = catalog.get(FOAM) || {};
  return [{ id, name: FOAM, amount: cans, unit: 'can', cost: price == null ? null : Number(price) * cans }];
}

/** The sign one visit leaves, as its products: none while the switch is off, or for a service that leaves none. */
const signOf = ({ booked }, { catalog }) => (featureGates.marginGoalsLive() && SIGN_LINES.includes(detectServiceLine(booked)) ? named(catalog, [[SIGN, 1, 'each']]) : []);

/** A year of lawn visits: the 15th of each month, or a week into each of the nine rounds. */
function lawnVisits(count, year, serviceType) {
  const rounds = count === ROUNDS_PER_YEAR;
  return Array.from({ length: count }, (_, i) => {
    const day = rounds ? etDateString(addETDays(new Date(`${roundStart(year, i + 1)}T17:00:00Z`), 7)) : `${year}-${String(i + 1).padStart(2, '0')}-15`;
    return { month: Number(day.slice(5, 7)), service_type: serviceType, scheduled_date: day, recurring_pattern: rounds ? LAWN_ROUNDS_9 : 'monthly' };
  });
}

/** `stations` is the count on the quote, for a visit timed by the station. */
const minutesOf = (visit, { lawn = HOME.lawn, stations } = {}) => jobCosting.standardLaborMinutesFor({
  ...visit, property_sizing: { ...SIZING, turfSqFt: lawn, termiteStations: stations, baitStations: stations },
});

/** The month's spot spray as one product: the surfactant is in its cost. */
function spotOf(catalog, month) {
  const [spot, ...mixedIn] = named(catalog, spotSpray(month));
  return mixedIn.find(({ cost }) => cost == null) || { id: spot.id, name: spot.name, cost: spot.cost == null ? null : spot.cost + sum(mixedIn, ({ cost }) => cost) };
}

/** The lawn plan visit by visit, each with its own products and minutes. A one-time feeding is the month's own, with nothing else of the plan. */
async function lawnYear(service, { db, catalog, year, lawnProgram }) {
  const visitsPerYear = service.feeding ? 12 : service.lawnFreq;
  const booked = lawnVisits(visitsPerYear, year, service.booked);
  const program = await quotedProducts(db, { key: 'lawn', booked, visitsPerYear, sizes: HOME, priced: lawnProgram });
  if (!program) return null;
  const thousands = HOME.lawn / 1000;
  return booked.map((visit, i) => ({
    month: visit.month,
    minutes: minutesOf(service.feeding ? { service_type: service.booked } : visit),
    products: [
      ...program.months[i].products.filter(({ role }) => !service.feeding || !role || ROLES.fertilizer.includes(role))
        .map(({ id, name, cost }) => ({ id, name, cost: cost == null ? null : cost * thousands })),
      ...(service.feeding ? [] : [spotOf(catalog, visit.month)]),
    ],
  }));
}

/** The owner's standard figures for a mosquito visit (2026-12-25, MOSQUITO.visitCost), on the part of the lot that is sprayed. */
function mosquitoMinutes({ visits = 1 }) {
  return [mosquitoPlannedVisit(HOME.lot * MOSQUITO.productUsage.sprayedLotShare, visits).minutes];
}

const minutesOfTrips = ({ booked, secondBooked = booked, trips = 1, minutesOn }, line) => (minutesOn
  ? minutesOn(line) : Array.from({ length: trips }, (_, i) => minutesOf({ service_type: i ? secondBooked : booked, followup_included: i > 0 }, line)));

/** One goal never takes the screen down. What the quote refuses, or has no line for, is logged and shows no goal. */
function orNoGoal(key, work) {
  try {
    return work();
  } catch (err) {
    logger.warn(`[planned-margins] No goal for ${key}: ${err.message}`);
    return { waiting: 'No price' };
  }
}

/** The price of one row in the live engine: a visit of a plan, or the whole job. */
const quoted = ({ key, services, lawnFreq, priceOf }, lawn = HOME.lawn) => orNoGoal(key, () => {
  const { lineItems = [] } = pricingEngine.generateEstimate({ ...ENGINE_HOME, lawnSqFt: lawn, measuredTurfSf: lawn, services, ...(lawnFreq && { lawnFreq }) });
  const [line] = lineItems;
  const price = priceOf ? priceOf(lineItems) : Number(line?.perVisit ?? line?.perApp ?? line?.price ?? line?.total);
  if (!(price > 0)) throw new Error('its quote has no price');
  return { line, price };
});

const basis = ({ price, minutes, products }, rate) => {
  const [labor, drive] = [minutes, PLANNED_DRIVE_MINUTES].map((spent) => (spent / 60) * rate);
  const kept = price - labor - drive - products;
  return { price: round(price), minutes: round(minutes, 1), labor: round(labor), driveMinutes: PLANNED_DRIVE_MINUTES, drive: round(drive), products: round(products), kept: round(kept), marginPct: round((kept / price) * 100) };
};

/** What keeps a row from having a figure, or null. An unknown is never counted as $0. */
function missingFrom({ minutes, products }) {
  if (minutes.some((value) => value == null)) return 'No target minutes';
  const unpriced = products.find(({ cost }) => cost == null);
  return unpriced ? `No price for ${unpriced.name}` : null;
}

async function plannedLawn(service, price, context) {
  const year = await lawnYear(service, context);
  if (!year) return { waiting: 'No lawn program' };
  const sign = signOf(service, context);
  const waiting = missingFrom({ minutes: year.map(({ minutes }) => minutes), products: [...year.flatMap(({ products }) => products), ...sign] });
  if (waiting) return { waiting };
  const cost = ({ products }) => sum([...products, ...sign], (product) => product.cost);
  return {
    items: sign,
    sampleLawn: HOME.lawn,
    // What besideMade needs to hold the real lawns to, so that it reads nothing twice. It is not sent to the screen.
    ...(service.lawnFreq && { forOwnLawns: { rate: context.rate, sign: sum(sign, (product) => product.cost), program: context.lawnProgram, spots: new Map(Array.from({ length: 12 }, (_, i) => [i + 1, spotOf(context.catalog, i + 1).cost])) } }),
    should: basis({ price, minutes: sum(year, ({ minutes }) => minutes) / year.length, products: sum(year, cost) / year.length }, context.rate),
    months: year.map((visit) => ({ month: visit.month, items: visit.products, ...basis({ price, minutes: visit.minutes, products: cost(visit) }, context.rate) })),
  };
}

function plannedJob(service, { line, price }, context) {
  const listed = service.list ? listedProducts(service, { ...context, line }) : [];
  if (service.list && !listed.length) return { waiting: 'No product list' };
  const items = [...listed, ...(service.products?.({ ...context, line }) || []), ...signOf(service, context)];
  const minutes = minutesOfTrips(service, line);
  const waiting = missingFrom({ minutes, products: items });
  if (waiting) return { waiting };
  const { trips = 1 } = service;
  return { items, trips, should: basis({ price: price / trips, minutes: sum(minutes, (value) => value) / trips, products: sum(items, ({ cost }) => cost) + (service.supplies?.(line) || 0) }, context.rate) };
}

async function plannedService(service, context) {
  const quote = quoted(service);
  const { of, name } = lineOf(service.booked);
  const row = { key: service.key, of, name: service.plan || name, size: service.size, booked: namesOf(service) };
  if (quote.waiting) return { ...row, ...quote };
  return { ...row, ...(service.lawnFreq || service.feeding ? await plannedLawn(service, quote.price, context) : orNoGoal(service.key, () => plannedJob(service, quote, context))) };
}

/** The products the program names itself, by name, and the short name staff gave any product, by id. */
function namedCatalog(rows) {
  const products = [SIGN, CARTRIDGE, FOAM, BORA_CARE, TERMITE_STATION, RODENT_STATION, ADJOURN, TEKKO, ...[...CELSIUS, ...ARENA, ...NEST_SPRAY, ...BED_WEED_YEAR, ...STICKER, ...Object.values(WHOLE_LAWN).flat()].map(([name]) => name),
    ...Object.values(SPECIALTY.trenching.products).map(({ catalogProductName }) => catalogProductName)];
  return {
    catalog: new Map(rows.filter(({ active, name }) => active && products.includes(name)).map((row) => [row.name, row])),
    shortNames: new Map(rows.filter((row) => row.display_name != null).map((row) => [row.id, row.display_name])),
  };
}

async function readPlanned(db, now, { buyerRate, programs } = {}) {
  const products = programs ? programs.catalog : await readCatalog(db);
  const { catalog, shortNames } = namedCatalog(products);
  const context = {
    db,
    year: Number(etDateString(now).slice(0, 4)),
    rate: buyerRate ?? await marginHour(db),
    usage: programs ? programs.usage : await readUsageRows(db),
    lawnProgram: programs ? programs.lawnProgram : await pricedLawnProgram(db, products),
    catalog,
  };
  const planned = [];
  for (const service of SERVICES.filter(({ onSale }) => !onSale || onSale())) planned.push(await plannedService(service, context));
  useDisplayNames(planned, shortNames);
  return planned;
}

/** The short name staff gave a product, where it has one. */
function useDisplayNames(planned, names) {
  const items = planned.flatMap((row) => [...(row.items || []), ...(row.months || []).flatMap((month) => month.items)]);
  for (const item of items) item.name = names.get(item.id) || item.name;
}

/** The goal of every service that has one. It never reads a visit. `known`: an answer of getRealMargins, whose rate, catalog, lawn program and lists of amounts it then uses, so nothing is read. */
async function plannedServices(db, { now = new Date(), known } = {}) {
  // A goal at yesterday's price is no goal: without the live prices the screen says that it did not load.
  if (pricingEngine.needsSync() && !(await pricingEngine.syncConstantsFromDB(db))) throw new Error('The live prices could not be read');
  if (known) return readPlanned(db, now, known);
  return db.transaction((trx) => readPlanned(trx, now), { isolationLevel: 'repeatable read', readOnly: true });
}

/** The goal of a lawn plan over the lawns it was done on: each visit's price, minutes and products at its own size, in its own month. Null with none.
 * The spot spray goes by the calendar, the whole-lawn products by the step the visit was finished on.
 * Each size is priced once (`prices`, by plan and size), and other requests get their turn in between. */
async function ownLawnsGoal(service, steps, { rate, spots, sign }, prices) {
  const priceKey = (lawn) => `${service.key} ${lawn}`;
  const sizes = [...new Set(steps.map(({ lawn_sqft: lawn }) => lawn))].filter((lawn) => !prices.has(priceKey(lawn)));
  await mapInTurns(sizes, (lawn) => prices.set(priceKey(lawn), quoted(service, lawn).price));
  const visits = steps.map(({ id, lawn_sqft: lawn, cents, ...visit }) => ({
    id, price: prices.get(priceKey(lawn)), minutes: minutesOf(visit, { lawn }), spot: spots.get(visit.calendarMonth), cents,
  })).filter(({ price, minutes, spot, cents }) => price > 0 && minutes != null && spot != null && cents != null);
  if (!visits.length) return null;
  const each = (valueOf) => sum(visits, valueOf) / visits.length;
  return { ids: new Set(visits.map(({ id }) => id)), should: basis({ price: each(({ price }) => price), minutes: each(({ minutes }) => minutes), products: each(({ cents, spot }) => cents / 100 + spot + sign) }, rate) };
}

/** The lines of the screen (margin-rows.js), each lawn plan held to the lawns it was done on. `noGoal` counts its visits with no size or plan on file,
 * which its goal leaves out. `planned` is what the others made, so a shortfall compares the goal with the same visits; null with none of them. */
const besideMade = async (db, planned, made, offered) => (await besideMadeIn(db, planned, [made], offered))[0];

/** The same for several periods, as a list of lines for each. Lawn steps are read, and each lawn size is priced, once for them all. */
async function besideMadeIn(db, planned, periods, offered) {
  const linesOf = periods.map(({ byName }) => marginLines(planned, byName, offered));
  const plans = new Map(SERVICES.filter(({ lawnFreq }) => lawnFreq).map((service) => [service.key, service]));
  const lawns = linesOf.flat().filter(({ forOwnLawns }) => forOwnLawns);
  const yearly = new Map(lawns.flatMap(({ key, visitIds }) => visitIds.map((id) => [id, plans.get(key).lawnFreq])));
  const program = lawns[0]?.forOwnLawns.program;
  const steps = program ? await lawnSteps(db, [...yearly.keys()], yearly, program) : [];
  const prices = new Map();
  const held = async ({ forOwnLawns, visitIds, ...line }, madeOver) => {
    if (!line.made || !forOwnLawns) return line;
    const ids = new Set(visitIds);
    const goal = await ownLawnsGoal(plans.get(line.key), steps.filter(({ id }) => ids.has(id)), forOwnLawns, prices);
    if (!goal) return { ...line, planned: null, made: { ...line.made, noGoal: line.made.visits } };
    return { ...line, should: goal.should, planned: madeOf(madeOver(goal.ids)), made: { ...line.made, noGoal: line.made.visits - goal.ids.size } };
  };
  const beside = [];
  for (const [i, { madeOver }] of periods.entries()) beside.push(await mapInTurns(linesOf[i], (line) => held(line, madeOver)));
  return beside;
}

module.exports = { besideMade, besideMadeIn, plannedServices, spotSpray };
