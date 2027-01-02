/**
 * What every service really makes, from its costed visits (Pricing > Margins). Read-only.
 *
 * Every visit is in job_costs. What it billed, its products and its other costs are read as job-costing.js stored them.
 * Its time is priced again here, because the ledger holds two bases: before the first technician cost card a visit was
 * costed at the loaded labor rate, since then at the card. Both columns start from the same minutes:
 *   on the job   a time the office corrected, else the truck's GPS minutes at the stop (owner 2027-01-01: "fix the numbers first"),
 *                else what the visit was costed at: charged_on_job_minutes, or the stored labor cost over the loaded rate of its day.
 *                The stored costs keep the owner's standard minutes (2026-10-31); only these figures read the GPS
 *   drive        the visit's matched GPS leg, else the per-stop defaults (job-costing driveOfLeg); none when the visit was
 *                charged no drive, because another visit at that stop carried it
 *   Yours        today's technician and vehicle cost cards (tech-cost-rates.js)
 *   Buyer        what a hired technician costs: the all-in hour of margin-goals.js, van included
 *
 * `fees` is what Stripe kept of each visit's payment, less the surcharge the customer paid (visit-fees.js). The ledger does not hold it, so it is
 * a part of its own. `feesUnknown` counts the visits whose fee cannot be told; they carry none, never a guess.
 *
 * `measuredPct` is the share of a column's cost with a record behind it: a drive or a stop on GPS, a product logged, a bill, a job timed by the clock.
 * The rest is an estimate: the owner's standard minutes or the booked length, a drive with no GPS, a default bait amount.
 *
 * Money is in whole cents per visit, so every service adds up to the ledger. `reconciled` says that it does.
 * A free return visit is a cost of the service that caused it (corrects-visit.js): its visits keep their own count, minutes and products, and
 * the returns are one more cost of theirs. One with no known cause stays a row of its own. Each visit keeps the key 'returns' (pricedVisits).
 *
 * The plan beside it is planned-costs.js. Office bills are a line of their own (monthly-financial-snapshot.js), never inside a service.
 */
const { createHash } = require('node:crypto');
const { addETDays, etMonthStart, etDateString } = require('../utils/datetime-et');
const { dateOnlyString } = require('../utils/date-only');
const { currentServiceName, legacyCatalogName } = require('../config/service-name-aliases');
const { whereNotInternalTestCustomer } = require('./internal-test-customers');
const { isAlwaysFreeServiceType, isConsultationServiceType } = require('./no-cost-visit-types');
const { NON_PERFORMED_VISIT_OUTCOMES } = require('./visit-outcomes');
const { crewOf, emptyPaidTime, marginHour } = require('./margin-goals');
const { vanCosts } = require('./vehicle-mileage');
const { eligibleVendorPricing } = require('./vendor-pricing-eligibility');
const { loadVisitRates } = require('./tech-cost-rates');
const { causesOf } = require('./corrects-visit');
const { syncedAdSpend } = require('./lead-attribution');
const { MAX_GPS_MINUTES } = require('./visit-time-on-site');
const { feesByVisit } = require('./visit-fees');
const { monthWindow, officeLedgerCost } = require('./monthly-financial-snapshot');
const jobCosting = require('./job-costing');
const { LISTED_SERVICES, PLANNED_DRIVE_MINUTES, lawnPlans, listedPlans, pricedLawnProgram, productsBesidePlan, readCatalog } = require('./planned-costs');
const { readUsageRows } = require('./tech-scorecard-siteone-use');
const featureGates = require('../config/feature-gates');

const PERIODS = [3, 12]; // months, the running one included
// First match wins, so a specialty is found before the plain word it contains.
const SERVICES = [
  ['cockroach', 'Cockroach', /roach/i],
  ['mosquito', 'Mosquito', /mosquito/i],
  ['termite', 'Termite and WDO', /termit|termidor|bora[- ]?care|\bwdo\b|pre[- ]?slab/i],
  ['rodent', 'Rodent', /^(?!pest (?:&|and) ).*(?:rodent|exclusion)/i],
  ['stinging', 'Bee and wasp', /\b(?:bee|wasp|hornet|stinging)\b/i],
  ['flea', 'Flea and tick', /\b(?:flea|tick)\b/i],
  ['bed_bug', 'Bed bug', /bed ?bug/i],
  ['tree_shrub', 'Tree and shrub', /shrub|\bpalm\b/i],
  ['lawn', 'Lawn', /lawn|turf/i],
  ['pest', 'Pest', /pest/i],
  ['other', 'Other', /./],
];
const FREE = ['returns', 'assessments'];
const serviceName = (key) => SERVICES.find(([own]) => own === key)?.[1] || (key === 'returns' ? 'Free return visits' : 'Free assessments');
const NO_PRODUCTS_EXPECTED = /inspection|assessment|appointment|estimate|trap.*(check|follow[- ]?up)|additional.*trap/i;
// In SQL: a visit closed as no treatment, or as done without a product. Its products are $0 because nothing was applied.
const UNTREATED = `(COALESCE(sr.structured_notes->>'noPesticideApplied', '') = 'true' OR COALESCE(sr.structured_notes->>'visitOutcome', '') IN (${NON_PERFORMED_VISIT_OUTCOMES.map((outcome) => `'${outcome}'`).join(', ')}))`;

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const NO_DRIVE = { minutes: 0, miles: 0 };
// A GPS stop under 5 minutes is a drive past the house. One over 2 hours and over twice its jobs' own length is a parked truck.
const MIN_STOP_MINUTES = 5;
const LONG_STOP_MINUTES = 120;

const num = (value) => Number(value) || 0;
const toCents = (dollars) => Math.round(num(dollars) * 100);
const sum = (list, valueOf) => list.reduce((total, item) => total + valueOf(item), 0);

/** The row a visit belongs to. A free return and a free look are numbers of their own; a follow-up or a trap check sold with a job stays with it. */
function serviceKeyOf(visit) {
  const type = String(visit.service_type || '');
  if (toCents(visit.revenue) === 0 && !visit.followup_included && !/\btrap/i.test(type)) {
    if (isConsultationServiceType(type) || /appointment|estimate/i.test(type)) return 'assessments';
    if (visit.is_callback || isAlwaysFreeServiceType(type)) return 'returns';
  }
  // A name that says nothing ("Trap-Only Retainer") is placed by the catalog service it was booked as.
  const booked = `${visit.service_key_snapshot || ''} ${visit.service_category_snapshot || ''}`.replace(/_/g, ' ');
  return [type, booked].map((text) => SERVICES.find(([, , pattern]) => pattern.test(text))?.[0]).find((key) => key && key !== 'other') || 'other';
}

// A visit or a record known not to be finished is out, as on the dashboard. A visit with no record of its own stays in.
const finished = (db) => db('job_costs as jc')
  .leftJoin('scheduled_services as ss', 'ss.id', 'jc.scheduled_service_id')
  .leftJoin('service_records as sr', 'sr.id', 'jc.service_record_id')
  .whereRaw("COALESCE(ss.status, 'completed') = 'completed' AND COALESCE(sr.status, 'completed') = 'completed'")
  .modify(whereNotInternalTestCustomer, 'jc.customer_id');

const ledger = (db, from, to) => finished(db).whereBetween('jc.service_date', [from, to]);

const visitRows = (db, from, to) => ledger(db, from, to)
  .select('jc.id', 'jc.customer_id', 'jc.scheduled_service_id', 'jc.technician_id', 'jc.service_date', 'jc.service_type', 'jc.revenue', 'jc.labor_cost', 'jc.drive_cost',
    'jc.products_cost', 'jc.total_cost', 'jc.products_used', 'jc.charged_on_job_minutes', 'jc.charged_drive_minutes', 'ss.followup_included', 'ss.estimated_duration_minutes', 'ss.time_on_site_adjusted_minutes', 'ss.service_time_minutes', 'ss.service_key_snapshot', 'ss.service_category_snapshot', 'ss.recurring_pattern', 'jc.service_record_id', 'sr.structured_notes',
    db.raw('(COALESCE(ss.is_callback, false) OR COALESCE(sr.is_callback, false)) AS is_callback'), db.raw(`${UNTREATED} AS untreated`));

/** Finished visits that are on no service here: no cost row, or one this screen cannot count. A visit closed by hand skips the step that writes it. */
function visitsLeftOut(db, from, to) {
  // Costs dated up to the day after count: today's, on a morning run.
  const costed = ledger(db, from, etDateString(addETDays(new Date(`${to}T17:00:00Z`), 1))).whereRaw(`${jobCosting.COST_VISIT} IS NOT NULL`).select(db.raw(jobCosting.COST_VISIT));
  return db('scheduled_services as ss').where('ss.status', 'completed').whereBetween('ss.scheduled_date', [from, to])
    .whereNotIn('ss.id', costed).modify(whereNotInternalTestCustomer, 'ss.customer_id');
}

/** The loaded labor rate a visit of a given day was costed at, read once per rate change. */
async function loadedRates(db) {
  const settings = await jobCosting.costSettings(db);
  const days = [...new Set(settings.map((row) => dateOnlyString(row.effective_date)))].sort();
  const rates = await Promise.all((days.length ? days : [null]).map(async (day) => ({ day, rate: (await jobCosting.getFinancials(db, day, settings)).laborRate })));
  return (day) => (rates.filter((step) => step.day && step.day <= day).at(-1) || rates[0]).rate;
}

const droveTo = (visit) => num(visit.charged_drive_minutes ?? visit.drive_cost) > 0;

const legsOf = (db, rows) => db('visit_gps_legs').where({ status: 'matched' }).whereIn('scheduled_service_id', rows.map((row) => row.scheduled_service_id).filter(Boolean)).orderBy('scheduled_service_id')
  .select('scheduled_service_id', 'leg_group_key', 'technician_id', 'service_date', 'gps_arrived_at', 'gps_on_site_minutes', 'drive_minutes', 'drive_miles', 'shared_stop_count');
const tripOf = (leg) => [leg.leg_group_key, leg.technician_id, dateOnlyString(leg.service_date)].join();

/** The matched GPS leg of each visit that was charged a drive. Charged visits that share one leg have it on the first of them. */
function drivesByVisit(allLegs, rows) {
  const charged = new Set(rows.filter(droveTo).map((row) => row.scheduled_service_id));
  const legs = allLegs.filter((leg) => charged.has(leg.scheduled_service_id));
  const taken = new Set();
  return new Map(legs.map((leg) => {
    const trip = tripOf(leg);
    const first = !taken.has(trip);
    taken.add(trip);
    // What the leg does not hold, driveOfLeg fills with a default.
    return [leg.scheduled_service_id, first ? { ...jobCosting.driveOfLeg(leg), timed: leg.drive_minutes != null, metered: leg.drive_miles != null } : NO_DRIVE];
  }));
}

/** Products applied on a visit that its costing could not price, by service record. They cost $0 in the ledger and are not in its list. */
async function uncostedByRecord(db, rows) {
  const records = rows.filter((row) => row.service_record_id);
  const applied = await db('property_application_history').whereIn('service_record_id', records.map((row) => row.service_record_id)).whereNull('retracted_at')
    .select('service_record_id', 'product_id', 'service_product_id', 'quantity_applied', 'quantity_unit');
  const byRecord = new Map(records.map((row) => [row.service_record_id, []]));
  for (const use of applied) byRecord.get(use.service_record_id).push(use);
  return new Map(records.map((row) => [row.service_record_id, jobCosting.uncostedApplications(byRecord.get(row.service_record_id), row.structured_notes, row.products_used)
    .map((use) => ({ product_id: use.product_id, qty: use.quantity_applied, unit: use.quantity_unit, line: 0 }))]));
}

/** Today's cost card of every technician in the visits, or the owner's card for one who has none. No cards, so no Yours column, while job costing has them switched off. */
async function cardsByTechnician(db, technicianIds, today, crew) {
  if (!featureGates.techCostRatesLive()) return new Map();
  const [owner, book] = [await crew.owner(), await crew.book()];
  const fallback = owner.id ? await loadVisitRates(db, owner.id, today, book) : null;
  const cards = new Map();
  for (const id of technicianIds) cards.set(id, (id && await loadVisitRates(db, id, today, book)) || fallback);
  return cards;
}

const DEFAULT_DRIVE = { minutes: jobCosting.DEFAULT_DRIVE_MINUTES_PER_STOP, miles: jobCosting.DEFAULT_DRIVE_MILES_PER_STOP };

/** A visit's time at a cost card. Pay and the vehicle are each rounded once, as job costing rounds them, then shared out. `timed`: the job was, by the clock. */
function cardCents(card, onJob, drive, timed) {
  const hours = (onJob + drive.minutes) / 60;
  const labor = Math.round((onJob / 60) * card.laborPerWorkedHourCents);
  const van = Math.round(hours * card.vehicle.fixedPerWorkedHourCents);
  const pay = Math.round(hours * card.laborPerWorkedHourCents);
  const vehicle = Math.round((drive.miles * card.vehicle.perMileTenThousandths) / 100 + hours * card.vehicle.fixedPerWorkedHourCents);
  const vanOnJob = hours > 0 ? Math.round((van * onJob) / 60 / hours) : 0;
  const measured = (timed ? labor + vanOnJob : 0) + (drive.timed ? pay - labor + van - vanOnJob : 0) + (drive.metered ? vehicle - van : 0);
  return { labor, drive: pay - labor + vehicle - van, van, measured };
}

const correctedByOffice = (visit) => num(visit.time_on_site_adjusted_minutes) > 0 || (visit.structured_notes?.timeOnSiteAdjusted === true && num(visit.service_time_minutes) > 0);

/** What a visit was costed at, in minutes on the job. */
const costedMinutes = (visit, rateOn) => (visit.charged_on_job_minutes != null ? num(visit.charged_on_job_minutes) : (num(visit.labor_cost) / rateOn(dateOnlyString(visit.service_date))) * 60);

/** Each visit's minutes of its GPS stop, where the stop can be believed. The stop is judged whole. Visits booked apart each hold a share
 * of it, and services done as one visit all hold that visit's share. What is left after the minutes the office corrected is split by the
 * minutes the others were costed at, so a stop is never counted twice. */
function stopsByVisit(legs, rows, rateOn) {
  const visits = new Map(rows.filter((row) => row.scheduled_service_id).map((row) => [row.scheduled_service_id, { costed: costedMinutes(row, rateOn), booked: num(row.estimated_duration_minutes), fixed: correctedByOffice(row) }]));
  const stopOf = (leg) => (leg.gps_arrived_at ? [leg.technician_id, new Date(leg.gps_arrived_at).getTime()].join() : tripOf(leg));
  const atOneStop = Map.groupBy(legs.filter((leg) => visits.has(leg.scheduled_service_id)), stopOf);
  const stops = new Map();
  for (const members of atOneStop.values()) {
    const jobs = members.map((leg) => ({ id: leg.scheduled_service_id, ...visits.get(leg.scheduled_service_id) }));
    const stop = num(members[0].gps_on_site_minutes) * num(members[0].shared_stop_count);
    const shares = new Map(members.map((leg) => [tripOf(leg), num(leg.gps_on_site_minutes)]));
    const longest = Math.min(MAX_GPS_MINUTES, Math.max(LONG_STOP_MINUTES, 2 * sum(jobs, (job) => job.costed), 2 * sum(jobs, (job) => job.booked)));
    const open = jobs.filter((job) => !job.fixed);
    const left = sum([...shares.values()], (share) => share) - sum(jobs.filter((job) => job.fixed), (job) => job.costed);
    if (stop < MIN_STOP_MINUTES || stop > longest || left <= 0) continue;
    const costed = sum(open, (job) => job.costed);
    for (const job of open) stops.set(job.id, costed > 0 ? (left * job.costed) / costed : left / open.length);
  }
  return stops;
}

/** Minutes on the job, and whether they were recorded: corrected by the office, which outranks everything, on GPS, or timed by the clock. */
function onJobOf(visit, costed, stop) {
  if (correctedByOffice(visit)) return { onJob: costed, timed: true };
  if (stop > 0) return { onJob: stop, timed: true };
  // Minutes equal to the booked length are the booked length: job costing falls back to it when nothing timed the job.
  return { onJob: costed, timed: costed > 0 && jobCosting.standardLaborMinutesFor(visit) == null && Math.round(costed) !== num(visit.estimated_duration_minutes) };
}

/** One visit's minutes, and its time in cents on both bases. */
function timeOf(visit, { rateOn, drives, stops, cards, buyerRate }) {
  // A cost row typed in by hand has no visit and no minutes to price again, so both columns keep the costs typed.
  if (!visit.scheduled_service_id) {
    const [labor, drive] = [toCents(visit.labor_cost), toCents(visit.drive_cost)];
    const typed = { labor, drive, van: 0, measured: labor + drive };
    return { onJob: 0, timed: false, drive: 0, drove: false, tracked: false, yours: typed, buyer: typed };
  }
  const { onJob, timed } = onJobOf(visit, costedMinutes(visit, rateOn), stops.get(visit.scheduled_service_id));
  const leg = drives.get(visit.scheduled_service_id);
  const drove = droveTo(visit) && leg !== NO_DRIVE; // a trip shared with another visit is that visit's
  const drive = drove ? leg || DEFAULT_DRIVE : NO_DRIVE;
  const card = cards.get(visit.technician_id);
  const [labor, driving] = [onJob, drive.minutes].map((minutes) => Math.round((minutes / 60) * buyerRate * 100));
  return {
    onJob,
    timed,
    drive: drive.minutes,
    drove,
    tracked: drove && Boolean(leg),
    yours: card && cardCents(card, onJob, drive, timed),
    buyer: { labor, drive: driving, van: 0, measured: (timed ? labor : 0) + (drive.timed ? driving : 0) },
  };
}

/** A visit's product lines in whole cents that add up to its products cost, which was rounded once for the whole visit. */
function inCents(lines) {
  let run = 0;
  return lines.map((used) => {
    const before = toCents(run);
    run += num(used.line);
    return { ...used, cents: toCents(run) - before };
  });
}

/** The catalog's name today for what a visit was booked as: the list was renamed during 2026, and older visits keep the old name. */
function serviceToday({ service_type, recurring_pattern }) {
  const short = String(currentServiceName(service_type)).replace(/ Service$/, '');
  return legacyCatalogName(short, recurring_pattern) || `${short} Service`;
}

function priceVisit(visit, context) {
  const time = timeOf(visit, context);
  const products = toCents(visit.products_cost);
  const listed = inCents([...visit.products_used, ...(context.uncosted.get(visit.service_record_id) || [])]);
  const fee = context.fees.get(visit.id);
  return {
    ...time,
    id: visit.id,
    customerId: visit.customer_id,
    visitId: visit.scheduled_service_id,
    technicianId: visit.technician_id,
    day: dateOnlyString(visit.service_date),
    month: dateOnlyString(visit.service_date).slice(0, 7),
    key: serviceKeyOf(visit),
    serviceType: serviceToday(visit),
    billed: toCents(visit.revenue),
    products,
    other: toCents(visit.total_cost) - toCents(visit.labor_cost) - toCents(visit.drive_cost) - products,
    listed,
    fees: fee?.cents || 0,
    feeUnknown: fee?.known === false,
    guessedProducts: sum(visit.products_used.filter((used) => used.source === 'service_product_usage_default'), (used) => toCents(used.line)),
    // A yard sign or a sticker is no treatment: with nothing else logged, the products are still missing.
    noProducts: products - sum(listed.filter((used) => context.supplies.has(used.product_id)), (used) => used.cents) <= 0 && !visit.untreated && !NO_PRODUCTS_EXPECTED.test(visit.service_type),
    noTime: time.onJob === 0,
    plan: context.plans.get(visit.service_record_id),
  };
}

/** One basis over some visits, in dollars. Null when a visit has no card to price it with, never half a figure. */
function basisOf(visits, basis) {
  if (!visits.length || visits.some((visit) => !visit[basis])) return null;
  const [labor, drive, van] = ['labor', 'drive', 'van'].map((part) => sum(visits, (visit) => visit[basis][part]));
  const billed = sum(visits, (visit) => visit.billed);
  const cost = labor + drive + van + sum(visits, (visit) => visit.products + visit.other + visit.fees);
  const measured = sum(visits, (visit) => visit[basis].measured + visit.products - visit.guessedProducts + visit.other + visit.fees);
  // An hour's profit comes only from visits whose time is known: the others would add money and no hours.
  const timed = visits.filter((visit) => !visit.noTime);
  const hours = sum(timed, (visit) => visit.onJob + visit.drive) / 60;
  const timedKept = sum(timed, (visit) => visit.billed - visit.products - visit.other - visit.fees - visit[basis].labor - visit[basis].drive - visit[basis].van);
  return {
    labor: labor / 100,
    drive: drive / 100,
    van: van / 100,
    cost: cost / 100,
    measuredPct: cost > 0 ? Math.round((measured / cost) * 100) : null,
    kept: (billed - cost) / 100,
    marginPct: billed > 0 ? Math.round(((billed - cost) / billed) * 1000) / 10 : null,
    keptPerHour: hours > 0 ? Math.round(timedKept / hours) / 100 : null,
  };
}

/** A basis with the returns these visits caused: in what they cost, kept and earned an hour, and not in their own labor, driving or van. */
function withReturns(visits, returned, basis) {
  const all = basisOf([...visits, ...returned], basis);
  if (!all) return null;
  const { labor = 0, drive = 0, van = 0 } = basisOf(visits, basis) || {};
  return { ...all, labor, drive, van, returns: basisOf(returned, basis)?.cost || 0 };
}

/** `returned`: the free return visits these caused. Only `returns` counts them; their cost is in both bases. */
const figures = (visits, buyerRate, returned = []) => ({
  visits: visits.length,
  returns: returned.length,
  billed: sum(visits, (visit) => visit.billed) / 100,
  products: sum(visits, (visit) => visit.products) / 100,
  other: sum(visits, (visit) => visit.other) / 100,
  fees: sum(visits, (visit) => visit.fees) / 100,
  feesUnknown: visits.filter((visit) => visit.feeUnknown).length,
  onJobMinutes: Math.round(sum(visits, (visit) => visit.onJob)),
  driveMinutes: Math.round(sum(visits, (visit) => visit.drive)),
  trips: visits.filter((visit) => visit.drove).length,
  trackedTrips: visits.filter((visit) => visit.tracked).length,
  noProducts: visits.filter((visit) => visit.noProducts).length,
  noTime: visits.filter((visit) => visit.noTime).length,
  estimatedTime: visits.filter((visit) => !visit.noTime && !visit.timed).length,
  yours: withReturns(visits, returned, 'yours'),
  buyer: withReturns(visits, returned, 'buyer'),
  plan: {
    drive: Math.round(visits.filter((visit) => visit.drove).length * (PLANNED_DRIVE_MINUTES / 60) * buyerRate * 100) / 100,
    products: productsBesidePlan(visits),
  },
});

/** The products some visits used, most money first, with today's catalog price and the one before it. */
function productLines(visits, catalog) {
  const lines = new Map();
  for (const used of visits.flatMap((visit) => visit.listed)) {
    const line = lines.get(used.product_id) || { id: used.product_id, cost: 0, amounts: {}, uses: 0, unpriced: 0 };
    line.uses += 1;
    if (!num(used.line) && !num(used.unit_cost)) line.unpriced += 1;
    line.cost += used.cents;
    if (used.unit) line.amounts[used.unit] = (line.amounts[used.unit] || 0) + num(used.qty);
    lines.set(used.product_id, line);
  }
  return [...lines.values()].sort((a, b) => b.cost - a.cost).map(({ id, cost, amounts, uses, unpriced }) => {
    const now = catalog.get(id) || {};
    // The vendor row's old price is shown while its price is the one the catalog uses, and was for the same pack.
    const stale = now.best_price != null && !(now.best_price_status === 'current' && now.quote_stands);
    const before = !stale && now.previous_same_pack && toCents(now.vendor_price) === toCents(now.best_price) && toCents(now.previous_price) !== toCents(now.best_price);
    return {
      id,
      name: now.name || 'Product no longer in the catalog',
      cost: cost / 100,
      amounts: Object.entries(amounts).map(([unit, amount]) => ({ unit, amount: Math.round(amount * 100) / 100 })),
      uses,
      unpriced,
      price: now.best_price == null ? null : num(now.best_price),
      stale,
      pack: now.container_size || null,
      vendor: now.best_vendor || null,
      previousPrice: before ? num(now.previous_price) : null,
      priceDate: now.price_day || null,
    };
  });
}

async function catalogOf(db, visits, now) {
  const ids = [...new Set(visits.flatMap((visit) => visit.listed.map((used) => used.product_id)).filter(Boolean))];
  const rows = await db('products_catalog as pc').leftJoin('vendor_pricing as vp', 'vp.id', 'pc.best_vendor_pricing_id').whereIn('pc.id', ids)
    .select('pc.id', 'pc.name', 'pc.best_price', 'pc.best_price_status', 'pc.best_vendor', 'pc.container_size', 'vp.price as vendor_price', 'vp.previous_price',
      eligibleVendorPricing(db('vendor_pricing').whereRaw('vendor_pricing.id = pc.best_vendor_pricing_id'), now).select(db.raw('true')).as('quote_stands'),
      db.raw(`(SELECT ph.quantity FROM price_history ph WHERE ph.product_id = vp.product_id AND ph.vendor_id = vp.vendor_id
        AND ph.price = vp.previous_price ORDER BY ph.recorded_at DESC LIMIT 1) = vp.quantity AS previous_same_pack`),
      db.raw("to_char(COALESCE(vp.last_checked_at, pc.best_price_updated_at) AT TIME ZONE 'America/New_York', 'YYYY-MM-DD') as price_day"));
  return new Map(rows.map((row) => [row.id, row]));
}

/** The newest closed month with stored financials: its booked office bills, without one a visit already carries, and what its visits kept. */
async function officeLine(db, visits, closedMonth, buyerRate) {
  if (!closedMonth) return null;
  const month = dateOnlyString(closedMonth).slice(0, 7);
  const own = visits.filter((visit) => visit.month === month);
  const { startDate, endDate } = monthWindow(month);
  const booked = await officeLedgerCost(db, startDate, endDate);
  // Whatever month its visit was in: a finished visit's costs hold it, once they are as large as the bills tied to it.
  const holders = finished(db).select('jc.scheduled_service_id').whereRaw(`jc.total_cost - jc.labor_cost - jc.drive_cost - jc.products_cost
    >= (SELECT SUM(e.amount) FROM expenses e WHERE e.scheduled_service_id = jc.scheduled_service_id)`);
  const carried = await officeLedgerCost(db, startDate, endDate, { visitIds: holders });
  const bills = (toCents(booked) - toCents(carried)) / 100;
  const { yours, buyer } = figures(own, buyerRate);
  const after = (basis) => basis && { kept: basis.kept, after: Math.round((basis.kept - bills) * 100) / 100 };
  return { month, bills, onVisits: carried, yours: after(yours), buyer: after(buyer) };
}

const AD_PLATFORMS = { google_ads: 'Google Ads', google_lsa: 'Google Local Services', facebook: 'Facebook' };

/** What each ad platform charged, as its daily sync saved it, largest first. No visit carries it: a charge names no service. */
async function adLines(db, from, to) {
  const spent = await syncedAdSpend(from, to, db);
  return [...spent].map(([platform, { spend }]) => ({ name: AD_PLATFORMS[platform] || platform, spend: toCents(spend) / 100 }))
    .filter(({ spend }) => spend > 0).sort((a, b) => b.spend - a.spend);
}

/** The same mark means the very same visits, timed the same way ('gps'), so a figure that moved was changed after the fact (margin-days.js). */
const markOf = (visits) => createHash('sha256').update(['gps', ...visits.map((visit) => visit.id).sort()].join()).digest('hex').slice(0, 16);

const monthsBetween = (now, count) => Array.from({ length: count }, (_, i) => etMonthStart(now, i - count + 1).slice(0, 7));

/** The visit each free return corrects and the name today of its service, as { id, name } by return visit. Only a service with visits of its own here: a return is never a row alone. */
async function causeVisits(db, visits) {
  const named = new Set(visits.filter(({ key }) => !FREE.includes(key)).map(({ serviceType }) => serviceType));
  const ids = visits.filter(({ key, visitId }) => key === 'returns' && visitId).map(({ visitId }) => visitId);
  const causes = await causesOf(db, ids, (service) => !FREE.includes(serviceKeyOf({ service_type: service, revenue: 0 })));
  const causeIds = [...causes.values()].map(({ id }) => id).filter(Boolean);
  const booked = causeIds.length ? await db('scheduled_services').whereIn('id', causeIds).select('id', 'service_type', 'recurring_pattern') : [];
  const byId = new Map(booked.map((row) => [row.id, row]));
  return new Map([...causes].map(([visitId, { id, service }]) => [visitId, { id, name: serviceToday(byId.get(id) || { service_type: service }) }]).filter(([, { name }]) => named.has(name)));
}

/** What PostgreSQL itself says of the days: the sums of the ledger, the finished visits left out of it up to yesterday (today's costs can
 * still come), and the newest closed month with stored financials. */
const closingFigures = (db, from, to, now) => ledger(db, from, to).first(db.raw(`COUNT(*) AS visits, SUM(jc.revenue) AS billed, SUM(jc.products_cost) AS products,
    SUM(jc.total_cost - jc.labor_cost - jc.drive_cost - jc.products_cost) AS other`),
visitsLeftOut(db, from, etDateString(addETDays(now, -1))).count('*').as('left_out'),
db('monthly_financial_snapshots').where('month', '>=', from).max('month').as('closed_month'));

/** Whether the rows shown, and the returns inside them, add up to the ledger's own sums, part by part, and to the whole on both bases. */
function addsUp(booked, { total, shown, returned }) {
  const parts = ['visits', 'billed', 'products', 'other'];
  const all = [...shown, returned];
  return parts.every((part) => sum(all, (row) => toCents(row[part])) === toCents(booked[part]))
    && sum(all, (row) => toCents(row.fees)) === toCents(total.fees)
    && ['yours', 'buyer'].every((basis) => !total[basis] || sum(shown, (row) => toCents(row[basis]?.cost)) === toCents(total[basis].cost));
}

/** What the plan of any visit is read from, and the goals too (planned-margins.js): the product catalog, the lawn program and every list of amounts. */
async function readPrograms(db) {
  const catalog = await readCatalog(db);
  return { catalog, lawnProgram: await pricedLawnProgram(db, catalog), usage: await readUsageRows(db) };
}

const suppliesIn = (catalog) => new Set(catalog.filter(({ category }) => /^\s*supplies\s*$/i.test(category)).map(({ id }) => id));

/** What each visit should have used. A listed service always uses something, so a visit with nothing logged is left out, not read as a saving. */
async function plansOf(db, rows, { lawnProgram, usage }) {
  const recordsOf = (keep) => rows.filter((row) => row.service_record_id && keep(row, serviceKeyOf(row))).map((row) => row.service_record_id);
  return new Map([
    ...await lawnPlans(db, recordsOf((row, key) => key === 'lawn'), lawnProgram),
    ...await listedPlans(db, recordsOf((row, key) => LISTED_SERVICES.includes(key) && !row.untreated && row.products_used.length > 0), usage),
  ]);
}

/** Every finished visit between two days, priced on both bases. `buyerOnly`: for the buyer's margin and nothing else, so what only Yours, the plan or
 * the product lists need is not read. `supplies`: whether `noProducts` is read too, which needs the catalog's signs and stickers.
 * `known`: an answer of readPrograms, where the caller has read it. */
async function pricedVisits(db, from, to, { buyerOnly = false, supplies = !buyerOnly, crew = crewOf(db), known } = {}) {
  const programs = known || (buyerOnly ? undefined : await readPrograms(db));
  // A row typed in by hand can hold anything in its product list.
  const rows = (await visitRows(db, from, to)).map((row) => ({ ...row, products_used: Array.isArray(row.products_used) ? row.products_used.filter((used) => UUID.test(used?.product_id)) : [] }));
  const buyerRate = await marginHour(db);
  const [rateOn, legs] = [await loadedRates(db), await legsOf(db, rows)];
  const context = {
    buyerRate,
    rateOn,
    drives: drivesByVisit(legs, rows),
    stops: stopsByVisit(legs, rows, rateOn),
    uncosted: buyerOnly ? new Map() : await uncostedByRecord(db, rows),
    fees: await feesByVisit(db, rows),
    cards: buyerOnly ? new Map() : await cardsByTechnician(db, new Set(rows.map((row) => row.technician_id)), to, crew),
    plans: buyerOnly ? new Map() : await plansOf(db, rows, programs),
    supplies: suppliesIn(programs ? programs.catalog : supplies ? await readCatalog(db) : []),
  };
  return { buyerRate, programs, visits: rows.map((row) => priceVisit(row, context)) };
}

/** What some visits made, for the rows of margin-rows.js. `byName`: the visits of each service by its name today, with the returns they caused.
 * `madeOver`: the same of some of those visits only, by id, with the returns that correct one of them. */
function madeBy({ named, causedBy, rest, placed, causes, buyerRate }) {
  const entryOf = (own, returned) => ({ ...figures(own, buyerRate, returned), unbilled: own.filter((visit) => !(visit.billed > 0)).length, visitIds: own.map((visit) => visit.visitId).filter(Boolean) });
  return {
    byName: Object.fromEntries([...named].map(([name, own]) => [name, entryOf(own, causedBy.get(name))])),
    madeOver: (ids) => entryOf(rest.filter((visit) => ids.has(visit.visitId)), placed.filter((visit) => ids.has(causes.get(visit.visitId).id))),
  };
}

const servicesIn = (visits) => Map.groupBy(visits.filter(({ key }) => !FREE.includes(key)), (visit) => visit.serviceType);

/** What each closed month made, the oldest first, on the basis of the screen's Actual: `months` of { month, byName, madeOver }. A free return counts in
 * the month of the visit it corrects, whose cost it is. One that corrects an older visit than these is in no month. */
async function monthlyMargins(db, { count = 12, now = new Date() } = {}) {
  const list = monthsBetween(now, count + 1).slice(0, -1);
  const programs = await readPrograms(db);
  const { buyerRate, visits } = await pricedVisits(db, `${list[0]}-01`, etDateString(now), { buyerOnly: true, known: programs });
  const causes = await causeVisits(db, visits);
  const monthOf = new Map(visits.map((visit) => [visit.visitId, visit.month]));
  const [placed, rest] = [true, false].map((known) => visits.filter((visit) => causes.has(visit.visitId) === known));
  const months = list.map((month) => {
    const [own, returned] = [rest.filter((visit) => visit.month === month), placed.filter((visit) => monthOf.get(causes.get(visit.visitId).id) === month)];
    const causedBy = Map.groupBy(returned, (visit) => causes.get(visit.visitId).name);
    return { month, ...madeBy({ named: servicesIn(own), causedBy, rest: own, placed: returned, causes, buyerRate }) };
  });
  return { buyerRate, programs, months };
}

async function readMargins(db, months, now) {
  const list = monthsBetween(now, months);
  const [from, to] = [`${list[0]}-01`, etDateString(now)];
  const crew = crewOf(db);
  const { buyerRate, programs, visits } = await pricedVisits(db, from, to, { crew });
  const catalog = await catalogOf(db, visits, now);
  const causes = await causeVisits(db, visits);
  const booked = await closingFigures(db, from, to, now);
  const [placed, rest] = [true, false].map((known) => visits.filter((visit) => causes.has(visit.visitId) === known));
  const named = servicesIn(rest);
  const causedBy = Map.groupBy(placed, (visit) => causes.get(visit.visitId).name);
  const rowOf = (key, name) => {
    const own = rest.filter((visit) => visit.key === key);
    const returned = placed.filter((visit) => named.get(causes.get(visit.visitId).name)[0].key === key);
    const byMonth = list.map((month) => [month, ...[own, returned].map((some) => some.filter((visit) => visit.month === month))]).filter(([, its, back]) => its.length + back.length)
      .map(([month, its, back]) => ({ month, mark: markOf([...its, ...back]), ...figures(its, buyerRate, back), productLines: productLines(its, catalog) }));
    return { key, name, ...figures(own, buyerRate, returned), months: byMonth, productLines: productLines(own, catalog) };
  };
  const services = SERVICES.map(([key, name]) => rowOf(key, name)).filter((row) => row.visits || row.key !== 'other');
  const free = FREE.map((key) => rowOf(key, key === 'returns' ? 'Callbacks, cause unknown' : serviceName(key)));
  const total = figures(visits, buyerRate);
  return {
    from,
    to,
    buyerRate,
    plannedDriveMinutes: PLANNED_DRIVE_MINUTES,
    services,
    free,
    ...madeBy({ named, causedBy, rest, placed, causes, buyerRate }),
    programs,
    total,
    office: await officeLine(db, visits, booked.closed_month, buyerRate),
    ads: await adLines(db, from, to),
    ...(featureGates.marginGoalsLive() && { emptyTime: await emptyPaidTime(db, { from, now, crew }), van: await vanCosts({ from, to }, await crew.book(), db) }),
    leftOut: Number(booked.left_out),
    reconciled: addsUp(booked, { total, shown: [...services, ...free], returned: figures(placed, buyerRate) }),
  };
}

/** The margin of some days' visits on the buyer's basis, for the Dashboard: of all of them, and by technician. */
async function jobMargins(db, from, to) {
  const { visits } = await pricedVisits(db, from, to, { buyerOnly: true });
  const pctOf = (own) => basisOf(own, 'buyer')?.marginPct ?? null;
  return { all: pctOf(visits), byTechnician: new Map([...Map.groupBy(visits, (visit) => visit.technicianId)].map(([id, own]) => [id, pctOf(own)])) };
}

/** The Margins screen. One database state for every read, so a visit finished meanwhile cannot make the totals disagree. */
function getRealMargins(db, { months = PERIODS[0], now = new Date() } = {}) {
  return db.transaction((trx) => readMargins(trx, months, now), { isolationLevel: 'repeatable read', readOnly: true });
}

module.exports = { basisOf, PERIODS, NO_PRODUCTS_EXPECTED, UNTREATED, finished, getRealMargins, jobMargins, monthlyMargins, pricedVisits, serviceKeyOf, serviceName, visitsLeftOut };
