/**
 * What the program says a finished visit should cost, beside what it did (Pricing > Margins). Read-only, and it holds no rate of
 * its own: the lawn planner says which step a visit runs and how much goes down (waveguard-plan-engine.js over
 * lawn_protocol_products), and job costing's own rule prices it (inventory-cost.js), at today's prices.
 *
 *   whole lawn      the step's products, for the lawn's size on file. What was used counts here when the program has it now or had it on
 *                   the day of the visit: a bag the program dropped later was no mistake
 *   only if found   weed, disease and insect spots, the wetting agent, the curative granule. Never planned on every visit.
 *   not in plan     anything else that was used
 *
 * It is the program as written today, before what a single lawn changes (half nitrogen on reclaimed water, a held product).
 * Only visits recorded on this program are held against it, never one from before it began.
 *
 * Pest, mosquito and cockroach read the amounts stored for one visit (service_product_usage) as the tech scorecard reads them, from the day
 * that list last changed: an older visit followed another mix. The other lists hold the amount for one bedroom, palm, station or trap
 * job, and how many a visit had is not on file, so those services have no product plan. Tree and shrub has no stored amounts yet.
 * Minutes on the job have no plan here: job costing already books the owner's standard minutes, so both sides would be one number.
 */
const engine = require('./waveguard-plan-engine');
const { LAWN_V13_ANY_GRASS_TRACK: TRACK, LAWN_V13_VERSION, isAsNeededRow, lawnProtocols } = require('./lawn-program');
const { baseQuantityUnit, convertInventoryQuantity } = require('./inventory-units');
const { calculateInventoryCost } = require('./inventory-cost');
const { costLineFromUsage } = require('./product-costing');
const { indexUsageRows, readUsageRows, usageOfRecords, usageOfVisit } = require('./tech-scorecard-siteone-use');
const { etDateString } = require('../utils/datetime-et');
const { dateOnlyString } = require('../utils/date-only');
const { yieldToLoop } = require('../utils/yield-to-loop');
const featureGates = require('../config/feature-gates');
const { DEFAULT_DRIVE_MINUTES_PER_STOP } = require('./job-costing');

// One drive for what was planned and for a visit with no trip on file (owner 2027-01-01: "use the same numbers for everything", 12 minutes).
const PLANNED_DRIVE_MINUTES = DEFAULT_DRIVE_MINUTES_PER_STOP;
const LISTED_SERVICES = ['pest', 'mosquito', 'cockroach']; // rows of real-margins.js whose stored amounts are for a whole visit

/** Dollars for 1,000 sq ft of one planned product, or null when it has no rate, no price, or units that do not convert. */
function costPer1000(product, row, targets) {
  if (!product || !row || !engine.v13RowCalculates(row)) return null;
  const { ratePer1000: amount, rateUnit } = engine.calculateProductAmount({ product, lawnSqft: 1000, ...targets, ...engine.v13RateOptions(row) });
  const amountUnit = baseQuantityUnit(rateUnit);
  const inventoryUnit = product.inventory_unit || amountUnit;
  const deductedAmount = convertInventoryQuantity(amount, amountUnit, inventoryUnit);
  const costOf = (priced) => calculateInventoryCost({ product: priced, deductedAmount, inventoryUnit, amount, amountUnit }).costUsed;
  // The package price first: a price match moves it, and can leave an older cost per ounce behind.
  return costOf({ ...product, cost_per_unit: null }) || costOf(product) || null;
}

/**
 * One step of the program: its whole-lawn products and their cost for 1,000 sq ft. The recipe (lawn-protocol-v13.json) names them and the
 * stored row of that exact name holds the product and the rate. `missing` names the ones with no such row, no price, or no way to price it.
 */
function priceStep(step, products, rows) {
  const names = step.primary.split('\n').filter((line) => line.includes(' \u2014 ')).map((line) => line.split(' \u2014 ')[0].trim()); // a scout visit names none
  const targets = engine.parseVisitNutrientTargets(step.notes);
  const priced = names.map((name) => {
    const row = rows.find((stored) => [stored.protocolProductName, stored.productName].includes(name));
    return { name, id: row?.productId, role: row?.role, cost: costPer1000(products.get(row?.productId), row, targets) };
  });
  return {
    per1000: priced.reduce((total, { cost }) => total + (cost || 0), 0),
    ids: new Set(priced.map(({ id }) => id)),
    products: priced,
    missing: priced.filter(({ cost }) => cost == null).map(({ name }) => name),
  };
}

const stepKey = (step) => `${step.primary}|${step.notes}`;

/** Every step of the live lawn program, priced. Null while another program is live. */
async function pricedLawnProgram(db) {
  if (!featureGates.lawnV13Live?.()) return null;
  const { visits } = lawnProtocols()[TRACK];
  const products = new Map((await engine.getProducts(db, { strict: true })).map((product) => [product.id, product]));
  const steps = new Map();
  const asNeeded = new Set();
  const reads = new Map(); // the program's rows, read once for all its months
  for (const visit of visits) {
    const rows = [...(await engine.loadV13RowsForMonth(db, TRACK, visit.month, { reads })).values()];
    for (const row of rows) if (isAsNeededRow(row) && !row.gates?.retired) asNeeded.add(row.productId);
    const variants = [...Object.values(visit.cadenceVariants || {}), ...Object.values(visit.roundVariants || {})];
    for (const step of [visit, ...variants.map((variant) => ({ ...visit, ...variant }))]) steps.set(stepKey(step), { month: visit.month, ...priceStep(step, products, rows) });
  }
  return { visits, steps, asNeeded };
}

/** The planner's step for booked lawn visits. The applications a year are looked up once for each kind of series, not for each visit. */
function stepOfVisits(db) {
  const perYear = new Map();
  return async (recipe, visit, known = null) => {
    const kind = JSON.stringify([visit.service_id, visit.recurring_pattern, visit.recurring_interval_days, visit.service_type]);
    // The planner asks only where the step differs by visits a year, and never for a nine-round visit.
    const asks = !known && recipe?.cadenceVariants && !engine.roundRouting(visit, TRACK);
    if (asks && !perYear.has(kind)) perYear.set(kind, await engine.lawnVisitsPerYear(db, visit));
    const visitsAYear = known || perYear.get(kind);
    // A series with no known number is not asked about again: with no visit to ask for, the planner takes the step as it is.
    return (await engine.visitForPlan(db, recipe, asks && !visitsAYear ? null : visit, visitsAYear, { trackKey: TRACK })).visit;
  };
}

// `month` is the step the visit was assigned, which stays with it when the visit moves to another month.
const recordedOn = (db, recordIds) => db('lawn_protocol_service_completions as c').join('scheduled_services as ss', 'ss.id', 'c.scheduled_service_id')
  .join('lawn_protocol_windows as step', 'step.id', 'c.lawn_protocol_window_id').join('customer_turf_profiles as turf', 'turf.customer_id', 'ss.customer_id')
  .whereIn('c.service_record_id', recordIds).where({ 'c.protocol_version': LAWN_V13_VERSION, 'turf.active': true }).where('turf.lawn_sqft', '>', 0).whereNotNull('ss.recurring_pattern')
  .select(db.raw(`ARRAY(SELECT a.product_id::text FROM lawn_protocol_product_actuals a WHERE a.lawn_protocol_service_completion_id = c.id
    AND a.status IN ('applied', 'substituted_applied') AND a.role IS NOT NULL AND a.role !~ '_spot$|^insect_curative$|^insecticide_optional_addon$' AND a.product_id IS NOT NULL) AS on_the_day`),
  'c.service_record_id', 'step.month', 'ss.scheduled_date', 'ss.recurring_pattern', 'ss.recurring_interval_days', 'ss.service_id', 'ss.service_type', 'turf.lawn_sqft', 'turf.track_key', 'turf.grass_type');

/** The plan of each lawn visit that has one, by service record: whole cents for its lawn, and which products it covers. */
async function lawnPlans(db, recordIds, priced = null) {
  const program = recordIds.length ? priced || await pricedLawnProgram(db) : null;
  const plans = new Map();
  if (!program) return plans;
  const rows = await recordedOn(db, recordIds);
  const stepOf = stepOfVisits(db);
  for (const row of rows) {
    const step = await stepOf(program.visits[row.month - 1], row);
    const { per1000, ids, missing } = program.steps.get(stepKey(step));
    plans.set(row.service_record_id, { sqft: row.lawn_sqft, cents: Math.round((per1000 * row.lawn_sqft) / 10), ids: new Set([...ids, ...row.on_the_day]), missing, asNeeded: program.asNeeded });
    if (plans.size % 25 === 0) await yieldToLoop();
  }
  return plans;
}

/** Each lawn visit with a lawn size on file and a plan, at the step it was finished on, else the one of its round, else its month: whole cents of products for that lawn, or
 * null when one of them cannot be priced. `plans` tells the visits a year of a visit's plan where the caller knows them. */
async function lawnSteps(db, visitIds, plans = new Map(), priced = null) {
  const program = visitIds.length ? priced || await pricedLawnProgram(db) : null;
  if (!program) return [];
  const finished = db('lawn_protocol_service_completions as c').join('lawn_protocol_windows as step', 'step.id', 'c.lawn_protocol_window_id').whereIn('c.scheduled_service_id', visitIds)
    .where('c.protocol_version', LAWN_V13_VERSION).distinctOn('c.scheduled_service_id').orderBy(['c.scheduled_service_id', { column: 'c.created_at', order: 'desc' }]).select('c.scheduled_service_id', 'step.month');
  const lawns = await db('scheduled_services as ss').leftJoin(finished.as('finished'), 'finished.scheduled_service_id', 'ss.id').join('customer_turf_profiles as turf', 'turf.customer_id', 'ss.customer_id').whereIn('ss.id', visitIds)
    .where('turf.active', true).where('turf.lawn_sqft', '>', 0).whereNotNull('ss.recurring_pattern')
    .select('ss.id', 'finished.month as finished_step', db.raw('EXTRACT(MONTH FROM ss.scheduled_date)::int AS month'), 'ss.scheduled_date', 'ss.recurring_pattern', 'ss.recurring_interval_days', 'ss.service_id', 'ss.service_type', 'turf.lawn_sqft', 'turf.track_key', 'turf.grass_type');
  const visits = [];
  const stepOf = stepOfVisits(db);
  for (const row of lawns) {
    const month = row.finished_step || engine.roundRouting(row, TRACK)?.month || row.month;
    const step = await stepOf(program.visits[month - 1], row, plans.get(row.id));
    const { per1000, missing } = program.steps.get(stepKey(step));
    visits.push({ ...row, month, calendarMonth: row.month, cents: missing.length ? null : Math.round((per1000 * row.lawn_sqft) / 10) });
    if (visits.length % 25 === 0) await yieldToLoop();
  }
  return visits;
}

/** What the products of visits still to come should cost, in whole cents by visit: a lawn by its step, a listed service by its list.
 * A visit with a product that cannot be priced is left out, so its cost is never understated. */
async function productsAhead(db, { lawn, listed }) {
  const ahead = new Map((await lawnSteps(db, lawn)).filter(({ cents }) => cents != null).map(({ id, cents }) => [id, cents]));
  for (const { id, rows, areaSqFt } of listed.length ? await usageOfRecords(db, listed, { booked: true }) : []) {
    const priced = rows.map((row) => costLineFromUsage(row, areaSqFt));
    if (priced.length && priced.every((line) => line.source)) ahead.set(id, Math.round(sum(priced, (line) => line.cost) * 100));
  }
  return ahead;
}

const LAWN_PLANS = [6, 9, 12]; // applications a year

/** `priced` is the program where the caller has read it: it is the same for every size and plan. */
async function quotedLawn(db, { booked, visitsPerYear, sizes, priced }) {
  const program = LAWN_PLANS.includes(visitsPerYear) && sizes.lawn > 0 ? priced || await pricedLawnProgram(db) : null;
  if (!program) return null;
  const steps = [];
  for (const { month, ...visit } of booked) {
    const step = engine.roundRouting(visit, TRACK)?.month || month; // nine visits go by round, as in productsAhead
    const { visit: recipe } = await engine.visitForPlan(db, program.visits[step - 1], visit, visitsPerYear, { trackKey: TRACK });
    steps.push({ ...program.steps.get(stepKey(recipe)), month });
  }
  return {
    months: steps.map(({ month, per1000, products, missing }) => ({ month, products, cents: missing.length ? null : Math.round((per1000 * sizes.lawn) / 10) })),
    ids: [...new Set(steps.flatMap(({ ids }) => [...ids]))].filter(Boolean),
    missing: [...new Set(steps.flatMap(({ missing }) => missing))],
    list: `lawn program ${LAWN_V13_VERSION}, whole-lawn products only`,
  };
}

// The catalog keys that pick a mosquito plan's own list, by visits a year (tech-scorecard-siteone-use.js).
const MOSQUITO_PLANS = { 9: 'mosquito_seasonal', 12: 'mosquito_monthly' };

async function quotedList(db, { key, months, serviceType, visitsPerYear, sizes }) {
  const service_key_snapshot = key === 'mosquito' ? MOSQUITO_PLANS[visitsPerYear] : null;
  const visit = { service_type: serviceType, service_key_snapshot, home_sqft: sizes.home, lot_sqft: sizes.lot, bed_sqft: sizes.beds };
  const { rows, areaSqFt } = await usageOfVisit(visit, indexUsageRows(await readUsageRows(db)), db);
  if (!rows.length) return null;
  const priced = rows.map((row) => ({ ...row, ...costLineFromUsage(row, areaSqFt) }));
  const missing = priced.filter((row) => !row.source).map((row) => row.product_name);
  const cents = missing.length ? null : Math.round(sum(priced, (row) => row.cost) * 100);
  return { months: months.map((month) => ({ month, cents })), ids: rows.map((row) => row.product_id), missing, list: `stored amounts for ${rows[0].service_type}`, noSize: !(areaSqFt > 0) && rows.some((row) => Number(row.usage_per_1000sf) > 0) };
}

/** What one visit of a quote should use, in whole cents for each month asked, for a home not on file. Null when the service has no plan. */
async function quotedProducts(db, quote) {
  if (quote.key === 'lawn') return quotedLawn(db, quote);
  return LISTED_SERVICES.includes(quote.key) ? quotedList(db, quote) : null;
}

/** Every stored amount that cannot be priced, whether or not a visit has used its list yet. */
const unpricedUsage = async (db) => (await readUsageRows(db)).filter((row) => !costLineFromUsage(row).source);

/** The plan of each finished visit whose service has a list of amounts, by service record. */
async function listedPlans(db, recordIds, usage = null) {
  const plans = new Map();
  if (!recordIds.length) return plans;
  for (const { id, service_date: day, rows, areaSqFt } of await usageOfRecords(db, recordIds, { usage })) {
    if (!rows.length) continue;
    const since = etDateString(new Date(Math.max(...rows.map((row) => row.list_changed_at))));
    if (dateOnlyString(day) < since) continue;
    const priced = rows.map((row) => ({ ...row, ...costLineFromUsage(row, areaSqFt) }));
    plans.set(id, {
      cents: Math.round(sum(priced, (row) => row.cost) * 100),
      ids: new Set(rows.map((row) => row.product_id)),
      missing: priced.filter((row) => !row.source).map((row) => row.product_name),
      asNeeded: new Set(),
      since,
    });
  }
  return plans;
}

const sum = (list, valueOf) => list.reduce((total, item) => total + valueOf(item), 0);
const perThousand = (cents, sqft) => Math.round(cents / (sqft / 1000)) / 100;

/** Some visits' products beside their plan, in dollars, over the visits that have one. No planned figure while a product has no price. */
function productsBesidePlan(visits) {
  const own = visits.filter((visit) => visit.plan);
  if (!own.length) return null;
  const sqft = sum(own, ({ plan }) => plan.sqft || 0);
  const planned = sum(own, ({ plan }) => plan.cents);
  const missing = [...new Set(own.flatMap(({ plan }) => plan.missing))];
  const used = { whole: 0, asNeeded: 0, other: 0 };
  for (const { plan, listed } of own) {
    for (const { product_id: id, cents } of listed) used[plan.ids.has(id) ? 'whole' : plan.asNeeded.has(id) ? 'asNeeded' : 'other'] += cents;
  }
  const all = used.whole + used.asNeeded + used.other;
  return {
    visits: own.length,
    since: own.map(({ plan }) => plan.since).sort()[0] || null, // the first day its list of amounts was in force
    missing,
    planned: missing.length ? null : planned / 100,
    used: { whole: used.whole / 100, asNeeded: used.asNeeded / 100, other: used.other / 100 },
    per1000: sqft > 0 && { planned: missing.length ? null : perThousand(planned, sqft), whole: perThousand(used.whole, sqft), all: perThousand(all, sqft) },
  };
}

module.exports = { LISTED_SERVICES, PLANNED_DRIVE_MINUTES, lawnPlans, lawnSteps, listedPlans, pricedLawnProgram, productsAhead, productsBesidePlan, quotedProducts, unpricedUsage };
