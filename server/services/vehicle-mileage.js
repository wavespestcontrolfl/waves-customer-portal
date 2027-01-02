/**
 * What the trucks used, with nothing typed in: miles and gallons from the Bouncie trips (mileage_log), dollars from the
 * gas station charges in the bank feed (bank_transactions). A charge names no truck, so each month's charges are shared
 * by the gallons each truck burned that month, or by miles when a truck's gallons are missing.
 */
const db = require('../models/db');
const logger = require('./logger');
const { recomputeSummariesForTrips } = require('./bouncie-mileage');
const { etMonthEnd, parseETDateTime } = require('../utils/datetime-et');
const { SEED_RULES } = require('./tax-ledger-seed-rules');
const { cardInEffect } = require('./tech-cost-rates');

const FUEL_CATEGORY = 'Vehicle Expenses';
const FUEL_RE = new RegExp(SEED_RULES.find((rule) => rule.note === 'fuel' && rule.category === FUEL_CATEGORY).pattern, 'i');
const cents = (value) => Math.round(value * 100) / 100;
const total = (rows, field) => rows.reduce((sum, row) => sum + Number(row[field] || 0), 0);
const onDays = (column, { from, to }) => (query) => {
  if (from) query.where(column, '>=', from);
  if (to) query.where(column, '<=', to);
};

/** Each gas station charge as { id, day, cost, station }; a refund is below zero and goes by what its purchase was booked as. Leaves out what the owner put down as personal or as something else. */
async function fuelCharges(days, conn = db) {
  const rows = await conn('bank_transactions as b')
    .joinRaw("LEFT JOIN expenses x ON x.id::text = COALESCE(b.matched_expense_id::text, b.suggestion->>'refundAppliedTo')").leftJoin('expense_categories as c', 'c.id', 'x.category_id')
    .modify(onDays('b.txn_date', days)).whereNot('b.status', 'ignored')
    .whereRaw("COALESCE(b.suggestion->>'personal', 'false') <> 'true'")
    .where((q) => q.whereNull('c.name').orWhere('c.name', FUEL_CATEGORY))
    .select('b.id', 'b.description', 'b.direction', conn.raw('b.txn_date::text as day'), conn.raw('b.amount::float as amount'));
  return rows.filter(({ description }) => FUEL_RE.test(description))
    .map(({ id, day, description, direction, amount }) => ({ id, day, cost: direction === 'credit' ? -amount : amount, station: description }));
}

const USE = `
  COALESCE(SUM(m.distance_miles), 0)::float AS miles,
  COALESCE(SUM(m.distance_miles) FILTER (WHERE m.is_business), 0)::float AS business_miles,
  COALESCE(SUM(m.distance_miles) FILTER (WHERE m.purpose = 'personal'), 0)::float AS personal_miles,
  COALESCE(SUM(m.deduction_amount) FILTER (WHERE m.is_business), 0)::float AS irs_deduction,
  COALESCE(SUM(m.fuel_consumed_gal), 0)::float AS gallons,
  COALESCE(SUM(m.distance_miles) FILTER (WHERE m.fuel_consumed_gal > 0), 0)::float AS miles_with_gallons`;

const monthlyUse = (days, conn) => conn('mileage_log as m').join('equipment as e', 'e.id', 'm.equipment_id')
  .modify(onDays('m.trip_date', days)).groupBy('e.id', 'e.name', 'e.asset_tag').groupByRaw("to_char(m.trip_date, 'YYYY-MM')")
  .select('e.id', 'e.name', 'e.asset_tag', conn.raw("to_char(m.trip_date, 'YYYY-MM') AS month"), conn.raw(USE), conn.raw('COUNT(DISTINCT m.job_id)::int AS jobs'));

// The month's charges over the trucks driven that month. `month` rows cover whole months, so a charge splits the same way in every period.
function shareCharges(months, charges) {
  const byMonth = new Map();
  for (const row of months) byMonth.set(row.month, [...(byMonth.get(row.month) || []), row]);
  return [...byMonth].flatMap(([month, trucks]) => {
    const spent = total(charges.filter(({ day }) => day.startsWith(month)), 'cost');
    const by = trucks.every(({ gallons }) => gallons > 0) ? 'gallons' : 'miles';
    const all = total(trucks, by);
    return trucks.map((truck) => ({ id: truck.id, name: truck.name, asset_tag: truck.asset_tag, fuel_cost: all > 0 ? spent * (truck[by] / all) : 0 }));
  });
}

const wholeMonths = ({ from, to }) => ({ from: from && `${from.slice(0, 7)}-01`, to: to && etMonthEnd(parseETDateTime(`${to}T12:00`)) });

function truckTotals(rows) {
  const [{ id, name, asset_tag: assetTag }] = rows;
  const gallons = total(rows, 'gallons');
  return {
    id, name, asset_tag: assetTag, total_miles: cents(total(rows, 'miles')), business_miles: cents(total(rows, 'business_miles')),
    personal_miles: cents(total(rows, 'personal_miles')), total_fuel_cost: cents(total(rows, 'fuel_cost')), total_fuel_gallons: cents(gallons),
    total_irs_deduction: cents(total(rows, 'irs_deduction')), total_jobs: total(rows, 'jobs'),
    avg_mpg: gallons > 0 ? Math.round((total(rows, 'miles_with_gallons') / gallons) * 10) / 10 : null,
  };
}

/** Every truck driven from `from` to `to` (Eastern days, both counted, either left out), and all the fuel paid for in that time. */
async function truckUse(days = {}, conn = db) {
  const [use, months, charges] = await Promise.all([monthlyUse(days, conn), monthlyUse(wholeMonths(days), conn), fuelCharges(days, conn)]);
  const trucks = new Map();
  for (const row of [...use, ...shareCharges(months, charges).filter(({ fuel_cost: cost }) => cost)]) trucks.set(row.id, [...(trucks.get(row.id) || []), row]);
  return { trucks: [...trucks.values()].map(truckTotals), fuelCost: cents(total(charges, 'cost')) };
}

/**
 * What gas and upkeep came to beside the miles driven, for Pricing > Margins: { since, miles, gas, upkeep, target }. Dollars are the booked Vehicle Expenses,
 * the "Van gas and upkeep" line of the Costs screen, so a charge paid from another card counts too. A gas station charge is gas, the rest is upkeep.
 * Counted from the first day a trip was ever logged (`since`, when that is after `from`): dollars with no miles beside them would raise the cost of a mile.
 * `target` is dollars a mile on each truck's cost card, by the miles it drove, or null when a truck driven has none.
 */
async function vanCosts({ from, to }, book, conn = db) {
  const trucks = await conn('mileage_log').groupBy('equipment_id')
    .select('equipment_id', conn.raw('MIN(trip_date)::text AS first_day, COALESCE(SUM(distance_miles) FILTER (WHERE trip_date BETWEEN ? AND ?), 0)::float AS miles', [from, to]));
  const [first] = trucks.map((truck) => truck.first_day).sort();
  const since = first > from ? first : null;
  const booked = await conn('expenses as x').join('expense_categories as c', 'c.id', 'x.category_id').where('c.name', FUEL_CATEGORY)
    .modify(onDays('x.expense_date', { from: since || from, to })).select('x.vendor_name', 'x.description', 'x.amount');
  const [gas, upkeep] = [true, false].map((fuel) => cents(total(booked.filter((row) => FUEL_RE.test(`${row.vendor_name || ''} ${row.description || ''}`) === fuel), 'amount')));
  const driven = trucks.filter((truck) => truck.miles > 0);
  const miles = total(driven, 'miles');
  const cards = await Promise.all(driven.map((truck) => cardInEffect(conn, 'vehicle_cost_cards', 'equipment_id', truck.equipment_id, to, book)));
  const aMile = (column) => driven.reduce((sum, truck, i) => sum + truck.miles * Number(cards[i][column]), 0) / miles;
  return { since, miles: Math.round(miles), gas, upkeep, target: miles > 0 && cards.every(Boolean) ? { gas: aMile('fuel_per_mile'), upkeep: aMile('upkeep_per_mile') } : null };
}

const NO_USE = { total_miles: 0, business_miles: 0, total_fuel_cost: 0, total_irs_deduction: 0 };
/** One truck of `trucks`; all zero for one with no trips, or for anything that is not a truck. */
const pickTruck = (trucks, id) => trucks.find((truck) => truck.id === id) || NO_USE;
/** One truck since its first trip. */
const oneTruck = async (id, conn = db) => pickTruck((await truckUse({}, conn)).trucks, id);

/** One truck's days, newest first. A day with a trip nobody has marked yet has no business share. */
async function truckDays(id, { from, to, limit = 30 } = {}, conn = db) {
  const rows = await conn('mileage_log as m').where('m.equipment_id', id).modify(onDays('m.trip_date', { from, to }))
    .groupBy('m.trip_date').orderBy('m.trip_date', 'desc').limit(limit)
    .select(conn.raw('m.trip_date::text AS day'), conn.raw(USE), conn.raw('COUNT(DISTINCT m.job_id)::int AS jobs'));
  return rows.map((row) => ({
    id: row.day, log_date: row.day, total_miles: cents(row.miles), fuel_gallons: row.gallons > 0 ? cents(row.gallons) : null,
    business_pct: row.miles > 0 && cents(row.business_miles + row.personal_miles) >= cents(row.miles) ? (row.business_miles / row.miles) * 100 : null,
    jobs_serviced: row.jobs, irs_deduction_amount: cents(row.irs_deduction),
  }));
}

/**
 * Gallons come only in Bouncie's trip-end event, and the trip is saved from its trip-metrics event, so they are copied
 * over from the event log, for every trip that has none yet, and the saved day and month totals of those trips are worked
 * out again. For the nightly job: never throws. Returns how many were filled.
 */
async function fillTripGallons(conn = db) {
  try {
    const { rows } = await conn.raw(`
    UPDATE mileage_log m SET fuel_consumed_gal = e.gallons, updated_at = now(),
      fuel_economy_mpg = CASE WHEN m.distance_miles / e.gallons < 1000 THEN ROUND(m.distance_miles / e.gallons, 1) END
    FROM (
      SELECT DISTINCT ON (trip_id) trip_id, vehicle_imei, ROUND(gallons::numeric, 3) AS gallons
      FROM (SELECT payload->>'transactionId' AS trip_id, vehicle_imei, id, payload->'end'->>'fuelConsumed' AS gallons
        FROM bouncie_webhook_log WHERE event_type = 'trip-end') ends
      WHERE gallons ~ '^[0-9]{1,2}([.][0-9]+){0,1}$' ORDER BY trip_id, id DESC
    ) e
    WHERE m.bouncie_trip_id = e.trip_id AND m.vehicle_id = e.vehicle_imei AND m.fuel_consumed_gal IS NULL AND e.gallons > 0
    RETURNING m.equipment_id, m.trip_date::text AS trip_date`);
    await recomputeSummariesForTrips(rows);
    logger.info(`[vehicle-mileage] gallons filled on ${rows.length} trip(s)`);
    return rows.length;
  } catch (err) {
    logger.error(`[vehicle-mileage] gallons fill failed: ${err.message}`);
    return 0;
  }
}

module.exports = { fuelCharges, truckUse, vanCosts, pickTruck, oneTruck, truckDays, fillTripGallons };
