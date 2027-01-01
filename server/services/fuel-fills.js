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
 *   unseen    a fill the gauge never showed can be what a charge paid for: before a truck's first reading, or after its last. Such a charge
 *             is never given to a fill for certain. It waits while a next reading can still show the fill, and is unknown otherwise
 *
 * The gauge is good to about 1.5 gallons a fill, so a price a gallon here is for comparing. The bank's dollars are exact.
 */
const db = require('../models/db');
const { fuelCharges } = require('./vehicle-mileage');
const { TANK_GALLONS } = require('./gas-stations');
const { distanceMeters } = require('./gps-arrival-detector');
const { addETDays, etDateString, parseETDateTime } = require('../utils/datetime-et');

const FILL_PERCENT = 15;
const POST_DAYS = 5;
const MIN_PRICE = 2;
const MAX_PRICE = 6;
const HOLD_DOLLARS = 1;
const SAME_PLACE_METERS = 300;

const round = (value, places = 2) => Math.round(value * 10 ** places) / 10 ** places;
const shift = (day, days) => etDateString(addETDays(parseETDateTime(`${day}T12:00`), days));

const readings = (conn) => conn('vehicle_fuel_readings as r')
  .leftJoin('mileage_log as m', (join) => join.on('m.bouncie_trip_id', 'r.bouncie_trip_id').andOn('m.vehicle_id', 'r.vehicle_imei'))
  .orderBy(['r.vehicle_imei', 'r.trip_ended_at', 'r.id'])
  .select('r.id', 'r.vehicle_imei', 'r.trip_ended_at', 'm.vehicle_name', 'm.end_address', conn.raw(`r.fuel_percent::float AS percent, m.fuel_consumed_gal::float AS burned,
    m.start_lat::float AS start_lat, m.start_lng::float AS start_lng, m.end_lat::float AS end_lat, m.end_lng::float AS end_lng`));

/** The days each vehicle has a logged trip with no gauge reading. The log does not hold when a trip ended, so the day is as close as it gets. */
const missedDays = (conn, since) => conn('mileage_log as m').where('m.trip_date', '>=', since).whereNotNull('m.vehicle_id')
  .whereNotExists((q) => q.select(1).from('vehicle_fuel_readings as r').whereRaw('r.bouncie_trip_id = m.bouncie_trip_id AND r.vehicle_imei = m.vehicle_id'))
  .distinct('m.vehicle_id', conn.raw("to_char(m.trip_date, 'YYYY-MM-DD') AS day"));

/** Where the truck stood between two trips, or null when the second did not begin where the first ended. No GPS signal reads as 0, 0. */
function placeBetween(before, after) {
  if (!(before.end_lat && before.end_lng && after.start_lat && after.start_lng)) return null;
  const apart = distanceMeters(before.end_lat, before.end_lng, after.start_lat, after.start_lng);
  return apart <= SAME_PLACE_METERS ? { lat: before.end_lat, lng: before.end_lng, address: before.end_address || null } : null;
}

/** The fill between two trip ends of one vehicle, or null. `missed` is the days that vehicle has a trip with no reading. Pure. */
function fillBetween(before, after, missed) {
  const gallons = ((after.percent - before.percent) / 100) * TANK_GALLONS + (after.burned || 0);
  if (gallons < (FILL_PERCENT / 100) * TANK_GALLONS) return null;
  const [day, lastDay] = [before, after].map((row) => etDateString(row.trip_ended_at));
  const place = missed.some((one) => one >= day && one <= lastDay) ? null : placeBetween(before, after);
  return {
    id: after.id, vehicle: after.vehicle_name || before.vehicle_name || null, place, gallons: round(gallons, 1), atLeast: !place || after.burned == null,
    percentBefore: before.percent, percentAfter: after.percent,
    filledAfter: before.trip_ended_at, filledBefore: after.trip_ended_at, day, lastDay, paidBy: shift(lastDay, POST_DAYS),
  };
}

function fillsOf(rows, missed) {
  const byVehicle = Map.groupBy(missed, (row) => row.vehicle_id);
  return rows.slice(1).map((row, i) => (row.vehicle_imei === rows[i].vehicle_imei ? fillBetween(rows[i], row, (byVehicle.get(row.vehicle_imei) || []).map(({ day }) => day)) : null)).filter(Boolean);
}

const inWindow = (fill, charge) => charge.day >= fill.day && charge.day <= fill.paidBy;
const priceOf = (fill, charge) => charge.cost / fill.gallons;
/** A fill known only as "at least" can be up to a whole tank, so a charge that buys a full one at MAX_PRICE still may be its. */
const believable = (fill, charge) => priceOf(fill, charge) >= MIN_PRICE && charge.cost <= MAX_PRICE * (fill.atLeast ? Math.max(fill.gallons, TANK_GALLONS) : fill.gallons);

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
  const options = [...fills.map((fill) => charges.flatMap((charge, i) => (inWindow(fill, charge) && believable(fill, charge) ? [i] : []))), ...unseen.map((charge) => [charge])];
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

/**
 * The days a charge can be for a fill the gauge did not show, by truck: one from before its first reading, or one since its last (the fill shows
 * only at the end of the next trip). A trip with no reading stretches both. After the newest reading of all there is no last day. Pure.
 */
function unseenDays(rows, missed) {
  const read = Map.groupBy(rows, (row) => row.vehicle_imei);
  const unread = Map.groupBy(missed, (row) => row.vehicle_id);
  const spans = [...new Set([...read.keys(), ...unread.keys()])].flatMap((vehicle) => {
    const own = (read.get(vehicle) || []).map((row) => etDateString(row.trip_ended_at));
    const days = [...own, ...(unread.get(vehicle) || []).map(({ day }) => day)].sort();
    const [from, to] = [days[0], shift(days.at(-1), POST_DAYS)];
    if (!own.length) return [{ from, to, status: 'unknown' }];
    return [{ from, to: shift(own[0], POST_DAYS), status: 'unknown' }, { from: own.at(-1), to, status: 'waiting' }];
  });
  const newest = spans.filter(({ status }) => status === 'waiting').map(({ from }) => from).sort().at(-1);
  return [...spans, { from: newest, to: '9999-12-31', status: 'waiting' }];
}

/** Fills and charges beside each other. `unseen` is the days of unseenDays. Pure. */
function matchFills(fills, charges, { unseen, today }) {
  const open = charges.map(({ day }) => unseen.filter(({ from, to }) => day >= from && day <= to).map(({ status }) => status));
  // Certain only when it holds both ways: with every fill paid by a charge here where one fits, and with an unseen fill behind each open charge.
  const seen = new Set(certainPairs(fills, charges).map(String));
  const pairs = certainPairs(fills, charges, open.flatMap((statuses, i) => (statuses.length ? [i] : []))).filter((pair) => seen.has(String(pair)));
  const chargeOf = new Map(pairs);
  const fillOf = new Map(pairs.map(([fill, charge]) => [charge, fill]));
  const statusOf = (charge, i) => {
    if (fillOf.has(i)) return 'matched';
    if (open[i].length) return open[i].includes('waiting') ? 'waiting' : 'unknown';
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
  if (!ends.first) return { tankGallons: TANK_GALLONS, since: null, fills: [], charges: [] };
  const since = etDateString(ends.first);
  const [rows, missed, paid] = await Promise.all([readings(conn), missedDays(conn, since), fuelCharges({ from: since }, conn)]);
  const charges = paid.filter(({ cost }) => cost > HOLD_DOLLARS).sort((a, b) => a.day.localeCompare(b.day) || a.id.localeCompare(b.id));
  const matched = matchFills(fillsOf(rows, missed), charges, { unseen: unseenDays(rows, missed), today: etDateString(now) });
  const asked = ({ day }) => day >= from && day <= to;
  const newest = (a, b) => b.day.localeCompare(a.day);
  return {
    tankGallons: TANK_GALLONS,
    since,
    fills: matched.fills.filter(asked).sort(newest),
    charges: matched.charges.filter(asked).sort(newest),
  };
}

module.exports = { fuelFills, matchFills };
