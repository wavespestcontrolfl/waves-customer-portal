'use strict';
/**
 * Every fill-up, and the gas station charge that paid for it (owner 2026-12-31: "we can see where the tech filled up ...
 * how much they're charging"). Worked out when read: nothing is stored, and no charge is changed.
 *
 *   fill      the gauge rise from one trip end to the next (vehicle_fuel_readings) plus what the trip between burned,
 *             FILL_PERCENT of a tank or more: the gauge moves a few points by itself
 *   place     where the first of the two trips ended, when the next one began there
 *   at least  a trip between was missed (the truck moved, or the trip log has one of those days with no reading), or its gallons are not on file: the truck took this much or more, so no price a gallon
 *   charge    the gas station charges of vehicle-mileage.js, without $1 holds and refunds. The bank feed gives the day a charge
 *             posted, so a fill's charge is dated from the day of the fill to POST_DAYS later
 *   matched   of the ways to give the most fills one charge each at a believable price, all of them agree on this charge.
 *             Anything else is unknown, never guessed
 *   no fill   a station charge with no fill it could have paid for: most likely the store
 *   unseen    a charge can also be for a fill the gauge never showed. One rule says when: a truck's tank is known only between two readings in
 *             a row with everything between them on file. All its other days are unseen, each truck by itself, and so are the POST_DAYS after:
 *               - before its first reading, back to the first charge
 *               - between two readings with a trip missed: in the log without a reading, or not in the log (the truck moved, no GPS signal, or
 *                 the level fell FILL_PERCENT more than the trip burned); or with a trip whose gallons are not on file and could hide a fill
 *               - after its last reading, parked or not, until the next one
 *               - always, for a truck with trips and no reading at all
 *               - always, for a truck with no tank size on its record (Equipment, specs)
 *             Such a charge is never given to a fill for certain, but for the one that shows in that same gap of that same truck when nothing
 *             else fits either. It waits while a next reading can still show the fill, and is unknown otherwise. A truck marked retired, sold
 *             or lost takes no gas after its last trip
 *   not seen  a top-up under FILL_PERCENT, and gas for a truck with no tracker: neither is ever known here
 *
 * The gauge is good to about 1.5 gallons a fill, so a price a gallon here is for comparing. The bank's dollars are exact.
 */
const db = require('../models/db');
const { fuelCharges } = require('./vehicle-mileage');
const { distanceMeters } = require('./gps-arrival-detector');
const { addETDays, etDateString, parseETDateTime } = require('../utils/datetime-et');

const FILL_PERCENT = 15;
const POST_DAYS = 5;
const MIN_PRICE = 2;
const MAX_PRICE = 6;
const HOLD_DOLLARS = 1;
const SAME_PLACE_METERS = 300;
const MIN_MPG = 5; // no trip on file does worse: the most a trip with no gallons can have burned
const GONE = ['retired', 'sold', 'lost'];
const [FIRST_DAY, LAST_DAY] = ['0000-01-01', '9999-12-31'];

const round = (value, places = 2) => Math.round(value * 10 ** places) / 10 ** places;
const shift = (day, days) => etDateString(addETDays(parseETDateTime(`${day}T12:00`), days));

const readings = (conn) => conn('vehicle_fuel_readings as r')
  .leftJoin('mileage_log as m', (join) => join.on('m.bouncie_trip_id', 'r.bouncie_trip_id').andOn('m.vehicle_id', 'r.vehicle_imei'))
  .orderBy(['r.vehicle_imei', 'r.trip_ended_at', 'r.id'])
  .select('r.id', 'r.vehicle_imei', 'r.trip_ended_at', 'm.vehicle_name', 'm.end_address', conn.raw(`r.fuel_percent::float AS percent, m.fuel_consumed_gal::float AS burned, m.distance_miles::float AS miles,
    m.start_lat::float AS start_lat, m.start_lng::float AS start_lng, m.end_lat::float AS end_lat, m.end_lng::float AS end_lng`));

/**
 * Each vehicle with a trip since the gauge was kept: its last day, the tank size of its newest truck, the days with a trip that has no gauge reading, and whether it is gone. The log
 * does not hold when a trip ended, so the day is as close as it gets.
 */
const loggedTrucks = (conn, since) => conn('mileage_log as m').leftJoin('equipment as e', 'e.id', 'm.equipment_id')
  .where('m.trip_date', '>=', since).whereNotNull('m.vehicle_id').groupBy('m.vehicle_id')
  .select('m.vehicle_id', conn.raw(`MAX(m.trip_date)::text AS last_day, (ARRAY_AGG(e.status ORDER BY m.trip_date DESC, m.created_at DESC))[1] = ANY(?) AS gone,
    (ARRAY_AGG(CASE WHEN jsonb_typeof(e.specs->'gas_tank_gal') = 'number' THEN (e.specs->>'gas_tank_gal')::float END ORDER BY m.trip_date DESC, m.created_at DESC) FILTER (WHERE e.id IS NOT NULL))[1] AS tank,
    COALESCE(ARRAY_AGG(DISTINCT m.trip_date::text) FILTER (WHERE NOT EXISTS (SELECT 1 FROM vehicle_fuel_readings r WHERE r.bouncie_trip_id = m.bouncie_trip_id AND r.vehicle_imei = m.vehicle_id)), '{}') AS missed`, [GONE]));

/** Where the truck stood between two trips, or null when the second did not begin where the first ended. No GPS signal reads as 0, 0. */
function placeBetween(before, after) {
  if (!(before.end_lat && before.end_lng && after.start_lat && after.start_lng)) return null;
  const apart = distanceMeters(before.end_lat, before.end_lng, after.start_lat, after.start_lng);
  return apart <= SAME_PLACE_METERS ? { lat: before.end_lat, lng: before.end_lng, address: before.end_address || null } : null;
}

/** What two trip ends of one vehicle in a row tell: the fill between them, and the gap when one may not show. `missed` is the days it has a trip with no reading. Pure. */
function between(before, after, { missed, tank }) {
  const leastFill = (FILL_PERCENT / 100) * tank;
  const gallons = ((after.percent - before.percent) / 100) * tank + (after.burned || 0);
  const [day, lastDay] = [before, after].map((row) => etDateString(row.trip_ended_at));
  const paidBy = shift(lastDay, POST_DAYS);
  const unlogged = gallons <= -leastFill || missed.some((one) => one >= day && one <= lastDay);
  const place = unlogged ? null : placeBetween(before, after);
  const atLeast = !place || after.burned == null;
  const gap = { from: day, to: paidBy, status: 'unknown' };
  if (gallons < leastFill) return { gap: !place || (atLeast && gallons + after.miles / MIN_MPG >= leastFill) ? gap : null };
  const fill = {
    id: after.id, vehicle: after.vehicle_name || before.vehicle_name || null, place, gallons: round(gallons, 1), tankGallons: tank, atLeast,
    percentBefore: before.percent, percentAfter: after.percent, filledAfter: before.trip_ended_at, filledBefore: after.trip_ended_at, day, lastDay, paidBy,
  };
  return { fill, gap: atLeast ? { ...gap, fill: fill.id } : null };
}

/** One truck: the fills its gauge shows, and the days a charge can be for one it does not. Pure. */
function tankOf(rows, { missed = [], gone = false, tank, last_day: lastTrip = FIRST_DAY } = {}) {
  const days = rows.map((row) => etDateString(row.trip_ended_at));
  const lastDay = [...days, lastTrip].sort().at(-1);
  const until = gone ? shift(lastDay, POST_DAYS) : LAST_DAY;
  if (!rows.length || !(tank > 0)) return { fills: [], unseen: [{ from: FIRST_DAY, to: until, status: 'unknown' }] };
  const steps = rows.slice(1).map((row, i) => between(rows[i], row, { missed, tank }));
  return {
    fills: steps.flatMap(({ fill }) => fill || []),
    unseen: [
      { from: FIRST_DAY, to: shift(days[0], POST_DAYS), status: 'unknown' }, ...steps.flatMap(({ gap }) => gap || []),
      { from: days.at(-1), to: until, status: gone ? 'unknown' : 'waiting' },
    ],
  };
}

function tanksOf(rows, trucks) {
  const read = Map.groupBy(rows, (row) => row.vehicle_imei);
  const logged = new Map(trucks.map((truck) => [truck.vehicle_id, truck]));
  const tanks = [...new Set([...read.keys(), ...logged.keys()])].map((id) => tankOf(read.get(id) || [], logged.get(id)));
  return { fills: tanks.flatMap(({ fills }) => fills), unseen: tanks.flatMap(({ unseen }) => unseen) };
}

const inWindow = (fill, charge) => charge.day >= fill.day && charge.day <= fill.paidBy;
const priceOf = (fill, charge) => charge.cost / fill.gallons;
/** A fill known only as "at least" can be up to a whole tank, so a charge that buys a full one at MAX_PRICE still may be its. */
const believable = (fill, charge) => priceOf(fill, charge) >= MIN_PRICE && charge.cost <= MAX_PRICE * (fill.atLeast ? Math.max(fill.gallons, fill.tankGallons) : fill.gallons);
const couldPay = (fill, charge) => inWindow(fill, charge) && believable(fill, charge);

/** Gives `fill` a charge, moving other fills to another of theirs when that frees one. `payer` is charge -> fill, `tried` the charges already looked at. */
function place(fill, options, payer, tried) {
  return options[fill].some((charge) => {
    if (tried.has(charge)) return false;
    tried.add(charge);
    if (payer.has(charge) && !place(payer.get(charge), options, payer, tried)) return false;
    payer.set(charge, fill);
    return true;
  });
}

/** The pairs (fill -> charge, by position) that are in every one of the largest pairings. `unseen` is the charges a fill not on file could have taken: each has one. Pure. */
function certainPairs(fills, charges, unseen = []) {
  const options = [...fills.map((fill) => charges.flatMap((charge, i) => (couldPay(fill, charge) ? [i] : []))), ...unseen.map((charge) => [charge])];
  const payer = new Map();
  options.forEach((_, fill) => place(fill, options, payer, new Set()));
  const paid = new Set(payer.values());
  const unpaid = options.flatMap((own, fill) => (own.length && !paid.has(fill) ? [fill] : []));
  // A pair is certain when, without it, no other pairing is as large: neither its own fill nor one left over can take up the slack.
  return [...payer].map(([charge, fill]) => [fill, charge]).filter(([fill, charge]) => {
    if (fill >= fills.length) return false;
    const rest = new Map(payer);
    rest.delete(charge);
    const tried = new Set();
    const ownElse = options[fill].some((other) => {
      if (other === charge || tried.has(other)) return false;
      tried.add(other);
      return !rest.has(other) || place(rest.get(other), options, rest, tried);
    });
    return !ownElse && !unpaid.some((one) => place(one, options, rest, tried));
  });
}

function fillStatus(fill, charges, readTo) {
  if (charges.some((charge) => inWindow(fill, charge))) return 'unknown';
  return fill.paidBy >= readTo ? 'waiting' : 'no_charge';
}

/** A charge too small for any fill near it is no gas. One dear enough for one of them may be its. */
const chargeStatus = (charge, fills) => (fills.some((fill) => inWindow(fill, charge) && priceOf(fill, charge) >= MIN_PRICE) ? 'unknown' : 'no_fill');

/** The pairs of a fill that shows in a gap and a charge that only that gap leaves open, when neither fits anything else: whatever the truck took there, it was for this. Pure. */
function pairsInGaps(fills, charges, open) {
  return fills.flatMap((fill, f) => {
    const own = charges.flatMap((charge, c) => (couldPay(fill, charge) ? [c] : []));
    const [c] = own;
    const alone = own.length === 1 && open[c].length === 1 && open[c][0].fill === fill.id && fills.every((other) => other === fill || !couldPay(other, charges[c]));
    return alone ? [[f, c]] : [];
  });
}

/** Fills and charges beside each other. `unseen` is the days of tanksOf. Pure. */
function matchFills(fills, charges, { unseen, today }) {
  const open = charges.map(({ day }) => unseen.filter(({ from, to }) => day >= from && day <= to));
  // Certain only when it holds both ways: with every fill paid by a charge here where one fits, and with an unseen fill behind each open charge.
  const seen = new Set(certainPairs(fills, charges).map(String));
  const pairs = certainPairs(fills, charges, open.flatMap((days, i) => (days.length ? [i] : []))).filter((pair) => seen.has(String(pair)));
  pairs.push(...pairsInGaps(fills, charges, open));
  const chargeOf = new Map(pairs);
  const fillOf = new Map(pairs.map(([fill, charge]) => [charge, fill]));
  const statusOf = (charge, i) => {
    if (fillOf.has(i)) return 'matched';
    if (open[i].length) return open[i].some(({ status }) => status === 'waiting') ? 'waiting' : 'unknown';
    return chargeStatus(charge, fills);
  };
  return {
    fills: fills.map((fill, i) => {
      const charge = charges[chargeOf.get(i)];
      if (!charge) return { ...fill, status: fillStatus(fill, charges, today), charge: null, pricePerGallon: null };
      return { ...fill, status: 'matched', charge, pricePerGallon: fill.atLeast ? null : round(priceOf(fill, charge)) };
    }),
    charges: charges.map((charge, i) => ({ ...charge, status: statusOf(charge, i), fillId: fills[fillOf.get(i)]?.id ?? null })),
  };
}

/**
 * The fill-ups and station charges from `from` to `to` (Eastern days, both counted), newest first. Office only: it holds bank
 * charges. `since` is the first day the gauge was kept.
 * Everything since then is matched, whatever days are asked for: a fill far outside them can decide whether one inside is certain.
 */
async function fuelFills({ from, to, now = new Date() }, conn = db) {
  const ends = await conn('vehicle_fuel_readings').min('trip_ended_at as first').first();
  if (!ends.first) return { since: null, fills: [], charges: [] };
  const since = etDateString(ends.first);
  const [rows, trucks, paid] = await Promise.all([readings(conn), loggedTrucks(conn, since), fuelCharges({ from: since }, conn)]);
  const charges = paid.filter(({ cost }) => cost > HOLD_DOLLARS).sort((a, b) => a.day.localeCompare(b.day) || a.id.localeCompare(b.id));
  const { fills, unseen } = tanksOf(rows, trucks);
  const matched = matchFills(fills, charges, { unseen, today: etDateString(now) });
  const asked = ({ day }) => day >= from && day <= to;
  const newest = (a, b) => b.day.localeCompare(a.day);
  return {
    since,
    fills: matched.fills.filter(asked).sort(newest),
    charges: matched.charges.filter(asked).sort(newest),
  };
}

module.exports = { fuelFills, matchFills };
