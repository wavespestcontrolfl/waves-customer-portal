/**
 * Pricing > Margins, one row a service: what a visit SHOULD keep (goals only) beside what the visits MADE. Read-only.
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
const { addETDays, etDateString } = require('../utils/datetime-et');
const pricingEngine = require('./pricing-engine');
const { NEW_TERMITE_BAIT_OFFER } = require('./pricing-engine/new-termite-bait-offer');
const { MOSQUITO } = require('./pricing-engine/constants');
const { mosquitoPlannedVisit } = require('./pricing-engine/service-pricing');
const jobCosting = require('./job-costing');
const { resolveConfiguredLaborRate } = require('./labor-rate');
const { LAWN_ROUNDS_9, ROUNDS_PER_YEAR, roundStart } = require('./lawn-rounds');
const { PLANNED_DRIVE_MINUTES, lawnSteps, pricedLawnProgram, quotedProducts } = require('./planned-costs');
const { costLineWithBlockWeight, usageOncePerPackage } = require('./product-costing');
const { sizedServiceMinutes } = require('./scheduling/service-time-standards');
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
// A bee or wasp nest (owner 2027-01-01): "I used 4 ounces on every one of them". At the card's strength that is 4 gallons, with its surfactant.
const NEST_SPRAY = [['LESCO Crosscheck Plus', 4, 'fl_oz'], ['LESCO 90/10 Nonionic Surfactant', 0.25, 'fl_oz']];
const STICKER = [['Termite protection notice sticker 5.5x4', 1, 'each']];
const BORA_CARE = 'Bora-Care';
const FOAM = 'Termidor Foam';
const CARTRIDGE = 'Trelona Compressed Termite Bait Cartridges';

const lawnQuote = (visits, tier) => ({ lawnFreq: visits, services: { lawn: { track: 'st_augustine', tier, lawnFreq: visits } } });

/**
 * The rows, in the order of the screen. `booked` is the service's name on a visit: it picks the target minutes and the visits of Made.
 * `secondBooked` is the name of a second visit that is booked as its own service, `alsoBooked` another name of the same one. `minutesOn` takes the minutes of a job the time
 * standards leave to its quote. `list` names its stored amounts, `once` when they are for the whole job, and `area` the part of the home they are for. `everyLine`: the quote splits the price over its lines. `trips` are the visits one price pays for: every figure is a visit's share of it, as Made is.
 */
const SERVICES = [
  { key: 'pest_quarterly', name: 'Quarterly pest', booked: 'Quarterly Pest Control Service', services: { pest: { frequency: 'quarterly' } }, list: 'Quarterly Pest Control', area: 'home' },
  { key: 'pest_bimonthly', name: 'Every other month pest', booked: 'Bi-Monthly Pest Control Service', services: { pest: { frequency: 'bimonthly' } }, list: 'Bi-Monthly Pest Control', area: 'home' },
  { key: 'pest_monthly', name: 'Monthly pest', booked: 'Monthly Pest Control Service', services: { pest: { frequency: 'monthly' } }, list: 'Monthly Pest Control', area: 'home' },
  { key: 'lawn_12', name: '12-visit lawn', booked: 'Monthly Lawn Care Service', ...lawnQuote(12, 'premium') },
  { key: 'lawn_9', name: '9-visit lawn', booked: 'Every 6 Weeks Lawn Care Service', ...lawnQuote(9, 'enhanced') },
  { key: 'tree_shrub', name: 'Tree and shrub, 6 visits', booked: 'Bi-Monthly Tree & Shrub Care Service', services: { treeShrub: { offerFourAndSix: true } }, products: treeShrubProducts },
  { key: 'mosquito', name: 'Monthly mosquito', booked: 'Monthly Mosquito Control Service', services: { mosquito: { tier: 'monthly12' } }, list: 'Mosquito Treatment - Monthly Plan', area: 'lot', minutesOn: mosquitoMinutes },
  { key: 'rodent_bait', name: 'Rodent bait stations', booked: 'Quarterly Rodent Bait Station Service', services: { rodentBait: {} }, list: 'Rodent Bait', area: 'home' },
  { key: 'termite_bait', name: 'Termite bait stations, yearly', booked: 'Annual Termite Active Bait Station Service', alsoBooked: 'Termite Bait Station Service', services: { termiteBait: NEW_TERMITE_BAIT_OFFER }, products: termiteBaitProducts },
  { key: 'cockroach', name: 'Cockroach, 2 visits', booked: 'Cockroach Treatment Service', services: { germanRoach: {} }, list: 'Cockroach Treatment', area: 'home', trips: 2 },
  { key: 'flea', name: 'Flea, 2 visits', booked: 'Flea Control Service', services: { flea: {} }, list: 'Flea Treatment', area: 'home', trips: 2 },
  // The $350 trapping job has its setup and one trap check. The bed bug row is one room, ready for treatment, not heavy: two treatments,
  // 60 and 30 minutes (owner 2026-12-08). Foam is the smallest job the quote sells: up to 5 holes and one can.
  { key: 'rodent_trapping', name: 'Rodent trapping, 1 check', booked: 'Rodent Trapping Service', secondBooked: 'Rodent Trapping Follow-Up Visit Service', services: { rodentTrapping: {} }, list: 'Rodent Trapping', once: true, trips: 2 },
  { key: 'bed_bug', name: 'Bed bug, 1 room, 2 visits', booked: 'Bed Bug Treatment Service', services: { bedBug: { method: 'CHEMICAL', rooms: 1, severity: 'light', prepStatus: 'ready', occupancyType: 'singleFamily' } },
    list: 'Bed Bug Treatment', trips: 2, minutesOn: (line) => [line.estimatedOnSiteMinutes, 30] },
  { key: 'termite_foam', name: 'Termite foam, up to 5 holes', booked: 'Termite Foam Service', services: { foam: { points: 5 } }, products: foamProducts, minutesOn: (line) => [line.estimatedOnSiteMinutes] },
  // Owner 2026-12-30: a one-time visit is the same as a plan's first one. Both Bora-Care jobs so far were curative, on about 1,500 sq ft.
  // A usual exclusion is one hole, 15 to 20 minutes: planned at 20, at the seal price without the inspection. Its materials are not on file.
  { key: 'one_time_pest', name: 'One-time pest', booked: 'One-Time Pest Control Service', services: { oneTimePest: {} }, list: 'Quarterly Pest Control', area: 'home',
    minutesOn: () => [sizedServiceMinutes('oneTimePest', SIZING, { newVisit: true })] },
  { key: 'bora_care', name: 'Bora-Care, 1,500 sq ft', booked: 'Bora-Care Wood Treatment Service', services: { boraCare: { atticSqFt: 1500, treatmentType: 'curative' } },
    products: ({ catalog, line }) => named(catalog, [[BORA_CARE, line.gallons, 'gal']]), minutesOn: (line) => [line.estimatedOnSiteMinutes] },
  { key: 'exclusion', name: 'Exclusion, 1 hole, before materials', booked: 'Rodent Exclusion Service', services: { exclusion: { pricingVersion: 'v2', standardWireMeshPoints: 1, waiveInspection: true } },
    everyLine: true, products: () => [], minutesOn: () => [20] },
  { key: 'bee_wasp', name: 'Bee and wasp nest', booked: 'Bee / Wasp Nest Removal Service', services: { stinging: {} }, products: ({ catalog }) => named(catalog, NEST_SPRAY) },
  { key: 'wdo', name: 'WDO inspection', booked: 'WDO Inspection Service', services: { wdo: {} }, products: ({ catalog }) => named(catalog, STICKER) },
];

const namesOf = ({ booked, secondBooked, alsoBooked }) => [booked, secondBooked, alsoBooked].filter(Boolean);
/** The names whose visits have a row here: a cost put on any other name would not be on the screen. */
const SHOWN_NAMES = new Set(SERVICES.flatMap(namesOf));

/** Services with a fact only the owner has. Each says which one, never a guess. */
const WAITING = [
  ['trenching', 'Trenching', 'No jobs yet'],
].map(([key, name, waiting]) => ({ key, name, waiting }));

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

/** The lawn plan visit by visit, each with its own products and minutes. */
async function lawnYear(service, { db, catalog, year, lawnProgram }) {
  const booked = lawnVisits(service.lawnFreq, year, service.booked);
  const program = await quotedProducts(db, { key: 'lawn', booked, visitsPerYear: service.lawnFreq, sizes: HOME, priced: lawnProgram });
  if (!program) return null;
  const thousands = HOME.lawn / 1000;
  return booked.map((visit, i) => ({
    month: visit.month,
    minutes: minutesOf(visit),
    products: [...program.months[i].products.map(({ id, name, cost }) => ({ id, name, cost: cost == null ? null : cost * thousands })), spotOf(catalog, visit.month)],
  }));
}

/** The owner's standard figures for a mosquito visit (2026-12-25, MOSQUITO.visitCost), on the part of the lot that is sprayed. */
function mosquitoMinutes({ visits }) {
  return [mosquitoPlannedVisit(HOME.lot * MOSQUITO.productUsage.sprayedLotShare, visits).minutes];
}

const minutesOfTrips = ({ booked, secondBooked = booked, trips = 1, minutesOn }, line) => (minutesOn
  ? minutesOn(line) : Array.from({ length: trips }, (_, i) => minutesOf({ service_type: i ? secondBooked : booked, followup_included: i > 0 }, line)));

/** The price of one row in the live engine: a visit of a plan, or the whole job. */
function quoted({ services, lawnFreq, everyLine }, lawn = HOME.lawn) {
  const { lineItems = [] } = pricingEngine.generateEstimate({ ...ENGINE_HOME, lawnSqFt: lawn, measuredTurfSf: lawn, services, ...(lawnFreq && { lawnFreq }) });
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
  const waiting = missingFrom({ minutes: year.map(({ minutes }) => minutes), products: year.flatMap(({ products }) => products) });
  if (waiting) return { waiting };
  const cost = ({ products }) => sum(products, (product) => product.cost);
  return {
    sampleLawn: HOME.lawn,
    // What besideMade needs to hold the real lawns to, so that it reads nothing twice. It is not sent to the screen.
    forOwnLawns: { rate: context.rate, program: context.lawnProgram, spots: new Map(Array.from({ length: 12 }, (_, i) => [i + 1, spotOf(context.catalog, i + 1).cost])) },
    should: basis({ price, minutes: sum(year, ({ minutes }) => minutes) / year.length, products: sum(year, cost) / year.length }, context.rate),
    months: year.map((visit) => ({ month: visit.month, items: visit.products, ...basis({ price, minutes: visit.minutes, products: cost(visit) }, context.rate) })),
  };
}

function plannedJob(service, { line, price }, context) {
  const items = service.list ? listedProducts(service, { ...context, line }) : service.products({ ...context, line });
  if (service.list && !items.length) return { waiting: 'No product list' };
  const minutes = minutesOfTrips(service, line);
  const waiting = missingFrom({ minutes, products: items });
  if (waiting) return { waiting };
  const { trips = 1 } = service;
  return { items, trips, should: basis({ price: price / trips, minutes: sum(minutes, (value) => value) / trips, products: sum(items, ({ cost }) => cost) }, context.rate) };
}

async function plannedService(service, context) {
  const quote = quoted(service);
  const row = { key: service.key, name: service.name, booked: namesOf(service) };
  if (!(quote.price > 0)) return { ...row, waiting: 'No price' };
  return { ...row, ...(service.lawnFreq ? await plannedLawn(service, quote.price, context) : plannedJob(service, quote, context)) };
}

/** The products the program names itself, by name. */
async function namedCatalog(db) {
  const products = [SNAPSHOT, CARTRIDGE, FOAM, BORA_CARE, ...[...CELSIUS, ...ARENA, ...NEST_SPRAY, ...STICKER].map(([name]) => name)];
  const rows = await db('products_catalog').where({ active: true }).whereIn('name', products).select('id', 'name', 'cost_per_unit', 'cost_unit', 'best_price', 'unit_size_oz', 'container_size', 'inventory_unit');
  return new Map(rows.map((row) => [row.name, row]));
}

async function readPlanned(db, now) {
  const context = {
    db,
    year: Number(etDateString(now).slice(0, 4)),
    rate: await resolveConfiguredLaborRate(db, { preferPricingConfig: true }),
    usage: await readUsageRows(db),
    lawnProgram: await pricedLawnProgram(db),
    catalog: await namedCatalog(db),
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

/** What the average visit made, those billed $0 included. A free return is no visit here: its cost is spread over the visits that caused it, at the buyer's rate as in the rest of the screen (real-margins.js `byName`). */
function madeOf(own) {
  if (!own) return null;
  const { visits, returns, unbilled, noProducts, noTime, estimatedTime, feesUnknown, billed, products, other, fees, onJobMinutes, driveMinutes, buyer } = own;
  const each = (total) => round(total / visits);
  return {
    visits, returns, unbilled, noProducts, noTime, estimatedTime, feesUnknown, price: each(billed), minutes: each(onJobMinutes), labor: each(buyer.labor), driveMinutes: each(driveMinutes), drive: each(buyer.drive),
    products: each(products), other: each(other), fees: each(fees), returnsCost: each(buyer.returns), kept: each(buyer.kept), marginPct: billed > 0 ? round((buyer.kept / billed) * 100) : null,
  };
}

const partsOf = ({ visits, returns, unbilled, noProducts, noTime, estimatedTime, feesUnknown, billed, products, other, fees, onJobMinutes, driveMinutes, buyer: { labor, drive, returns: returnsCost, kept } }) => (
  { visits, returns, unbilled, noProducts, noTime, estimatedTime, feesUnknown, billed, products, other, fees, onJobMinutes, driveMinutes, buyer: { labor, drive, returns: returnsCost, kept } });

/** The goal of a lawn plan over the lawns it was done on: each visit's price, minutes and products at its own size, in its own month. Null with none.
 * The spot spray goes by the calendar, the whole-lawn products by the step the visit was finished on. */
function ownLawnsGoal(service, steps, { rate, spots }) {
  const visits = steps.map(({ lawn_sqft: lawn, cents, ...visit }) => ({
    price: quoted(service, lawn).price, minutes: minutesOf(visit, { lawn }), spot: spots.get(visit.calendarMonth), cents,
  })).filter(({ price, minutes, spot, cents }) => price > 0 && minutes != null && spot != null && cents != null);
  if (!visits.length) return null;
  const each = (valueOf) => sum(visits, valueOf) / visits.length;
  return { lawns: visits.length, should: basis({ price: each(({ price }) => price), minutes: each(({ minutes }) => minutes), products: each(({ cents, spot }) => cents / 100 + spot) }, rate) };
}

/** The services list of the screen: each goal beside its own visits. `noGoal` counts the lawn visits with no size or plan on file, which its goal leaves out. */
async function besideMade(db, planned, byName) {
  const ownOf = (booked) => booked?.map((name) => byName[name]).filter(Boolean) || [];
  const plans = new Map(SERVICES.filter(({ lawnFreq }) => lawnFreq).map((service) => [service.key, service]));
  const yearly = new Map(planned.filter(({ key }) => plans.has(key)).flatMap(({ key, booked }) => ownOf(booked).flatMap(({ visitIds }) => visitIds).map((id) => [id, plans.get(key).lawnFreq])));
  const program = planned.find(({ forOwnLawns }) => forOwnLawns)?.forOwnLawns.program;
  const steps = program ? await lawnSteps(db, [...yearly.keys()], yearly, program) : [];
  return planned.map(({ booked, forOwnLawns, ...row }) => {
    const own = ownOf(booked);
    const made = madeOf(own.map(partsOf).reduce((one, two) => (one ? added(one, two) : two), null));
    const ids = new Set(own.flatMap(({ visitIds }) => visitIds));
    if (!made || !forOwnLawns) return { ...row, made };
    const goal = ownLawnsGoal(plans.get(row.key), steps.filter(({ id }) => ids.has(id)), forOwnLawns);
    return { ...row, should: goal?.should || row.should, made: { ...made, noGoal: made.visits - (goal?.lawns || 0) } };
  });
}

module.exports = { SHOWN_NAMES, besideMade, plannedServices, spotSpray };
