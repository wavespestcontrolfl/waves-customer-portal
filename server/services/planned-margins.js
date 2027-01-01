/**
 * Pricing > Margins, one row a service: what a visit SHOULD keep (goals only) beside what the visits MADE. Read-only.
 *
 * Should is the live quote price of the sample home, the target minutes, the planned drive, the pricing labor rate and the planned
 * amount of each product at today's catalog price. Nothing in plannedServices comes from a visit: no logged minute, drive, product or
 * bill. A price match, a price change or a product swapped in the program moves it. Before office costs, as on the rest of the screen.
 *
 * Lawn follows a swap in the program by itself. Pest, mosquito, roach, flea and rodent bait read the amounts stored for one visit
 * (service_product_usage), because their protocol cards give a strength and not how much a visit uses. protocol-list-watch.js raises
 * a staff alert when a card and its list name different products.
 */
const { addETDays, etDateString } = require('../utils/datetime-et');
const pricingEngine = require('./pricing-engine');
const { NEW_TERMITE_BAIT_OFFER } = require('./pricing-engine/new-termite-bait-offer');
const jobCosting = require('./job-costing');
const featureGates = require('../config/feature-gates');
const { marginHour } = require('./margin-goals');
const { LAWN_ROUNDS_9, ROUNDS_PER_YEAR, roundStart } = require('./lawn-rounds');
const { PLANNED_DRIVE_MINUTES, quotedProducts } = require('./planned-costs');
const { costLineWithBlockWeight, usageOncePerPackage } = require('./product-costing');
const { detectServiceLine } = require('./service-report/service-line-configs');
const { readUsageRows } = require('./tech-scorecard-siteone-use');
const { SNAPSHOT_PROGRAM_LB_PER_1000 } = require('./tree-shrub-completion-defaults');
const treeShrubYear = require('../../shared/tree-shrub-year.json');

// The home every row is for (owner 2026-12-30). It has no trees or palms: how many a usual home has is not on file.
const HOME = Object.freeze({ home: 2150, lot: 12000, lawn: 8545, beds: 1400 });
const ENGINE_HOME = Object.freeze({
  propertyType: 'single_family', stories: 1, homeSqFt: HOME.home, lotSqFt: HOME.lot, lawnSqFt: HOME.lawn, measuredTurfSf: HOME.lawn, bedArea: HOME.beds,
});
const SIZING = Object.freeze({ homeSqFt: HOME.home, groundSqFt: HOME.home, turfSqFt: HOME.lawn, bedSqFt: HOME.beds });

// One lawn visit's spot spray (owner 2026-12-28): 0.22 oz of Celsius in 2 gallons with surfactant at 0.25%, or 0.22 oz of Arena.
const CELSIUS = [['Celsius WG', 0.22, 'oz'], ['LESCO 90/10 Nonionic Surfactant', 0.64, 'fl_oz']];
const ARENA = [['Arena 50 WDG', 0.22, 'oz']];
const ARENA_MONTHS = [4, 6, 8, 10]; // Celsius in every other month
const spotSpray = (month) => (ARENA_MONTHS.includes(month) ? ARENA : CELSIUS);
const SNAPSHOT = 'Snapshot 2.5TG';
const NEST_SPRAY = [['LESCO Crosscheck Plus', 2, 'fl_oz'], ['LESCO 90/10 Nonionic Surfactant', 0.125, 'fl_oz']];
const BORA_CARE = 'Bora-Care';
const FOAM = 'Termidor Foam';
const CARTRIDGE = 'Trelona Compressed Termite Bait Cartridges';

const lawnQuote = (visits, tier) => ({ lawnFreq: visits, services: { lawn: { track: 'st_augustine', tier, lawnFreq: visits } } });

// Left in the yard on every visit of these lines, and on no termite or rodent visit (owner 2026-09-03): one sign with its stake.
const SIGN = 'Yard sign 6x6 with stake (Great Lakes)';
const SIGN_LINES = ['pest', 'mosquito', 'lawn', 'tree_shrub'];

const TREE_SHRUB = 'Tree and shrub';
const SPECIALTY = 'Specialty pest';

/**
 * The rows, in the order of the screen. `of` is the row it is a line of: the screen shows one row a service. `booked` is the service's name on a visit: it picks the target minutes and the visits of Made.
 * `secondBooked` is the name of a second visit that is booked as its own service. `minutesOn` takes the minutes of a job the time
 * standards leave to its quote. `list` names its stored amounts, `once` when they are for the whole job, and `area` the part of the home they are for. `everyLine`: the quote splits the price over its lines. `trips` are the visits one price pays for: every figure is a visit's share of it, as Made is.
 */
const SERVICES = [
  { key: 'pest_quarterly', name: 'Quarterly', of: 'Pest', booked: 'Quarterly Pest Control Service', services: { pest: { frequency: 'quarterly' } }, list: 'Quarterly Pest Control', area: 'home' },
  { key: 'pest_bimonthly', name: 'Bi-monthly', of: 'Pest', booked: 'Bi-Monthly Pest Control Service', services: { pest: { frequency: 'bimonthly' } }, list: 'Bi-Monthly Pest Control', area: 'home' },
  { key: 'pest_monthly', name: 'Monthly', of: 'Pest', booked: 'Monthly Pest Control Service', services: { pest: { frequency: 'monthly' } }, list: 'Monthly Pest Control', area: 'home' },
  // Owner 2026-12-30: a one-time visit is the same as a plan's first one. It bills about twice as much, so it is no part of Pest.
  { key: 'one_time_pest', name: 'One-time pest', of: 'One-time pest', booked: 'One-Time Pest Control Service', services: { oneTimePest: {} }, list: 'Quarterly Pest Control', area: 'home' },
  { key: 'lawn_9', name: '9 visits', of: 'Lawn', booked: 'Every 6 Weeks Lawn Care Service', ...lawnQuote(9, 'enhanced') },
  { key: 'lawn_12', name: '12 visits', of: 'Lawn', booked: 'Monthly Lawn Care Service', ...lawnQuote(12, 'premium') },
  { key: 'tree_shrub', name: '6 visits', of: TREE_SHRUB, booked: 'Bi-Monthly Tree & Shrub Care Service', services: { treeShrub: { offerFourAndSix: true } }, products: treeShrubProducts },
  { key: 'mosquito', name: 'Monthly', of: 'Mosquito', booked: 'Monthly Mosquito Control Service', services: { mosquito: { tier: 'monthly12' } }, list: 'Mosquito Treatment - Monthly Plan', area: 'lot' },
  { key: 'rodent_bait', name: 'Bait stations', of: 'Rodent', booked: 'Quarterly Rodent Bait Station Service', services: { rodentBait: {} }, list: 'Rodent Bait', area: 'home' },
  { key: 'termite_bait', name: 'Bait stations, yearly', of: 'Termite', booked: 'Annual Termite Active Bait Station Service', services: { termiteBait: NEW_TERMITE_BAIT_OFFER }, products: termiteBaitProducts },
  { key: 'cockroach', name: 'Cockroach, 2 visits', of: SPECIALTY, booked: 'Cockroach Treatment Service', services: { germanRoach: {} }, list: 'Cockroach Treatment', area: 'home', trips: 2 },
  { key: 'flea', name: 'Flea, 2 visits', of: SPECIALTY, booked: 'Flea Control Service', services: { flea: {} }, list: 'Flea Treatment', area: 'home', trips: 2 },
  // The $350 trapping job has its setup and one trap check. The bed bug row is one room, ready for treatment, not heavy: two treatments,
  // 60 and 30 minutes (owner 2026-12-08). Foam is the smallest job the quote sells: up to 5 holes and one can.
  { key: 'rodent_trapping', name: 'Trapping, 1 check', of: 'Rodent', booked: 'Rodent Trapping Service', secondBooked: 'Rodent Trapping Follow-Up Visit Service', services: { rodentTrapping: {} }, list: 'Rodent Trapping', once: true, trips: 2 },
  { key: 'bed_bug', name: 'Bed bug, 1 room, 2 visits', of: SPECIALTY, booked: 'Bed Bug Treatment Service', services: { bedBug: { method: 'CHEMICAL', rooms: 1, severity: 'light', prepStatus: 'ready', occupancyType: 'singleFamily' } },
    list: 'Bed Bug Treatment', trips: 2, minutesOn: (line) => [line.estimatedOnSiteMinutes, 30] },
  { key: 'termite_foam', name: 'Foam, up to 5 holes', of: 'Termite', booked: 'Termite Foam Service', services: { foam: { points: 5 } }, products: foamProducts, minutesOn: (line) => [line.estimatedOnSiteMinutes] },
  // Owner 2026-12-30: both Bora-Care jobs so far were curative, on about 1,500 sq ft.
  // A usual exclusion is one hole, 15 to 20 minutes: planned at 20, at the seal price without the inspection. Its materials are not on file.
  { key: 'bora_care', name: 'Bora-Care, 1,500 sq ft', of: 'Termite', booked: 'Bora-Care Wood Treatment Service', services: { boraCare: { atticSqFt: 1500, treatmentType: 'curative' } },
    products: ({ catalog, line }) => named(catalog, [[BORA_CARE, line.gallons, 'gal']]), minutesOn: (line) => [line.estimatedOnSiteMinutes] },
  { key: 'exclusion', name: 'Exclusion, 1 hole, before materials', of: 'Rodent', booked: 'Rodent Exclusion Service', services: { exclusion: { pricingVersion: 'v2', standardWireMeshPoints: 1, waiveInspection: true } },
    everyLine: true, products: () => [], minutesOn: () => [20] },
  // Owner 2026-12-30: about 2 gallons of Crosscheck mix a nest, 4 at most. The protocol's strength: 1 fl oz a gallon, with surfactant.
  { key: 'bee_wasp', name: 'Bee and wasp nest', of: SPECIALTY, booked: 'Bee / Wasp Nest Removal Service', services: { stinging: {} }, products: ({ catalog }) => named(catalog, NEST_SPRAY) },
  { key: 'wdo', name: 'WDO inspection', of: 'Termite', booked: 'WDO Inspection Service', services: { wdo: {} }, products: () => [] },
];

/** The plans that repeat. Every other row is a one-time job. */
const RECURRING = new Set(['pest_quarterly', 'pest_bimonthly', 'pest_monthly', 'lawn_9', 'lawn_12', 'tree_shrub', 'mosquito', 'rodent_bait', 'termite_bait']);

/** Services with a fact only the owner has. Each says which one, never a guess. */
const WAITING = [
  ['trenching', 'Trenching', 'Termite', 'No jobs yet'],
].map(([key, name, of, waiting]) => ({ key, name, of, waiting }));

/** The row of a visit whose name is on no line above, by its service in real-margins.js. */
const ROW_OF = { pest: 'Pest', lawn: 'Lawn', tree_shrub: TREE_SHRUB, mosquito: 'Mosquito', rodent: 'Rodent', termite: 'Termite', cockroach: SPECIALTY, flea: SPECIALTY, bed_bug: SPECIALTY, stinging: SPECIALTY };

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

function listedProducts(service, { usage, line }) {
  return usage.filter((row) => row.service_type === service.list).map((row) => priced(row, HOME[service.area], timesOf(row, service, line.stations)));
}

/** The year's Snapshot rounds spread over its visits. Palm food is left out with the palms. */
function treeShrubProducts({ catalog }) {
  const visits = Object.values(treeShrubYear['6 a year']);
  const rounds = visits.filter((due) => due.includes('snapshot')).length;
  return named(catalog, [[SNAPSHOT, (rounds / visits.length) * SNAPSHOT_PROGRAM_LB_PER_1000 * (HOME.beds / 1000), 'lb']]);
}

/** The cartridges the price itself plans to replace in a year, spread over its visits. */
function termiteBaitProducts({ catalog, line }) {
  const { cartridgesPerStation, cartridgeReplacementRate } = line.costs;
  return named(catalog, [[CARTRIDGE, (line.stations * cartridgesPerStation * cartridgeReplacementRate) / line.visitsPerYear, 'each']]).map((product) => ({ ...product, unit: 'cartridges' }));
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

const minutesOf = (visit) => jobCosting.standardLaborMinutesFor({ ...visit, property_sizing: SIZING });

/** The month's spot spray as one product: the surfactant is in its cost. */
function spotOf(catalog, month) {
  const [spot, ...mixedIn] = named(catalog, spotSpray(month));
  return mixedIn.find(({ cost }) => cost == null) || { id: spot.id, name: spot.name, cost: spot.cost == null ? null : spot.cost + sum(mixedIn, ({ cost }) => cost) };
}

/** The lawn plan visit by visit, each with its own products and minutes. */
async function lawnYear(service, { db, catalog, year }) {
  const booked = lawnVisits(service.lawnFreq, year, service.booked);
  const program = await quotedProducts(db, { key: 'lawn', booked, visitsPerYear: service.lawnFreq, sizes: HOME });
  if (!program) return null;
  const thousands = HOME.lawn / 1000;
  return booked.map((visit, i) => ({
    month: visit.month,
    minutes: minutesOf(visit),
    products: [...program.months[i].products.map(({ id, name, cost }) => ({ id, name, cost: cost == null ? null : cost * thousands })), spotOf(catalog, visit.month)],
  }));
}

const minutesOfTrips = ({ booked, secondBooked = booked, trips = 1, minutesOn }, line) => (minutesOn
  ? minutesOn(line) : Array.from({ length: trips }, (_, i) => minutesOf({ service_type: i ? secondBooked : booked, followup_included: i > 0 })));

/** The price of one row in the live engine: a visit of a plan, or the whole job. */
function quoted({ services, lawnFreq, everyLine }) {
  const { lineItems = [] } = pricingEngine.generateEstimate({ ...ENGINE_HOME, services, ...(lawnFreq && { lawnFreq }) });
  const [line] = lineItems;
  return { line, price: everyLine ? sum(lineItems, ({ price }) => price) : Number(line?.perVisit ?? line?.perApp ?? line?.price ?? line?.total) };
}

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
    should: basis({ price, minutes: sum(year, ({ minutes }) => minutes) / year.length, products: sum(year, cost) / year.length }, context.rate),
    months: year.map((visit) => ({ month: visit.month, items: visit.products, ...basis({ price, minutes: visit.minutes, products: cost(visit) }, context.rate) })),
  };
}

function plannedJob(service, { line, price }, context) {
  const used = service.list ? listedProducts(service, { ...context, line }) : service.products({ ...context, line });
  if (service.list && !used.length) return { waiting: 'No product list' };
  const items = [...used, ...signOf(service, context)];
  const minutes = minutesOfTrips(service, line);
  const waiting = missingFrom({ minutes, products: items });
  if (waiting) return { waiting };
  const { trips = 1 } = service;
  return { items, trips, should: basis({ price: price / trips, minutes: sum(minutes, (value) => value) / trips, products: sum(items, ({ cost }) => cost) }, context.rate) };
}

async function plannedService(service, context) {
  const quote = quoted(service);
  const row = { key: service.key, name: service.name, of: service.of, recurring: RECURRING.has(service.key), booked: [service.booked, service.secondBooked].filter(Boolean) };
  if (!(quote.price > 0)) return { ...row, waiting: 'No price' };
  return { ...row, ...(service.lawnFreq ? await plannedLawn(service, quote.price, context) : plannedJob(service, quote, context)) };
}

async function readPlanned(db, now) {
  const products = [SIGN, SNAPSHOT, CARTRIDGE, FOAM, BORA_CARE, ...[...CELSIUS, ...ARENA, ...NEST_SPRAY].map(([name]) => name)];
  const rows = await db('products_catalog').where({ active: true }).whereIn('name', products).select('id', 'name', 'cost_per_unit', 'cost_unit', 'best_price', 'unit_size_oz', 'container_size', 'inventory_unit');
  const context = {
    db,
    year: Number(etDateString(now).slice(0, 4)),
    rate: await marginHour(db),
    usage: await readUsageRows(db),
    catalog: new Map(rows.map((row) => [row.name, row])),
  };
  const planned = [];
  for (const service of SERVICES) planned.push(await plannedService(service, context));
  await useDisplayNames(db, planned);
  return [...planned, ...WAITING];
}

/** The short name staff gave a product, where it has one. */
async function useDisplayNames(db, planned) {
  const items = planned.flatMap((row) => [...(row.items || []), ...(row.months || []).flatMap((month) => month.items)]);
  const rows = await db('products_catalog').whereIn('id', [...new Set(items.map(({ id }) => id))]).whereNotNull('display_name').select('id', 'display_name');
  const names = new Map(rows.map((row) => [row.id, row.display_name]));
  for (const item of items) item.name = names.get(item.id) || item.name;
}

/** The goal of every service, in the order of the screen. It never reads a visit. */
async function plannedServices(db, { now = new Date() } = {}) {
  // A goal at yesterday's price is no goal: without the live prices the screen says that it did not load.
  if (pricingEngine.needsSync() && !(await pricingEngine.syncConstantsFromDB(db))) throw new Error('The live prices could not be read');
  return db.transaction((trx) => readPlanned(trx, now), { isolationLevel: 'repeatable read', readOnly: true });
}

/** The visits of a job booked under two names, as one. */
const added = (one, two) => Object.fromEntries(Object.entries(one).map(([part, value]) => [part, part === 'buyer' ? added(value, two.buyer) : value + two[part]]));

/** What the average visit made, those billed $0 included, at the buyer's rate as in the rest of the screen (real-margins.js `byName`). */
function madeOf(own) {
  if (!own) return null;
  const { visits, unbilled, noProducts, noTime, estimatedTime, billed, products, other, onJobMinutes, driveMinutes, buyer } = own;
  const each = (total) => round(total / visits);
  return {
    visits, unbilled, noProducts, noTime, estimatedTime, price: each(billed), minutes: each(onJobMinutes), labor: each(buyer.labor), driveMinutes: each(driveMinutes), drive: each(buyer.drive),
    products: each(products), other: each(other), kept: each(buyer.kept), marginPct: billed > 0 ? round((buyer.kept / billed) * 100) : null,
  };
}

const partsOf = ({ visits, unbilled, noProducts, noTime, estimatedTime, billed, products, other, onJobMinutes, driveMinutes, buyer: { labor, drive, kept } }) => (
  { visits, unbilled, noProducts, noTime, estimatedTime, billed, products, other, onJobMinutes, driveMinutes, buyer: { labor, drive, kept } });

/** The services list of the screen: each goal beside its own visits. */
const besideMade = (planned, byName) => planned.map(({ booked, ...service }) => ({ ...service, made: madeOf(booked?.map((name) => byName[name]).filter(Boolean).map(partsOf).reduce((one, two) => (one ? added(one, two) : two), null)) }));

/** The visits whose name is on no line, as one more line of their service: every visit is on the screen once. They have no goal. */
function otherVisits(byName) {
  const onALine = new Set(SERVICES.flatMap(({ booked, secondBooked }) => [booked, secondBooked]));
  const rows = new Map();
  for (const [name, own] of Object.entries(byName)) {
    if (onALine.has(name)) continue;
    const of = ROW_OF[own.key] || 'Other';
    rows.set(of, rows.has(of) ? added(rows.get(of), partsOf(own)) : partsOf(own));
  }
  return [...rows].map(([of, own]) => ({ key: `${of}:other`, name: 'Other visits', of, noPlan: true, made: madeOf(own) }));
}

module.exports = { besideMade, otherVisits, plannedServices, spotSpray };
