'use strict';
/**
 * Every fill-up, and the gas station charge that paid for it (owner 2026-12-31: "we can see where the tech filled up ...
 * how much they're charging"). Worked out when read: nothing is stored, and no charge is changed.
 *
 *   fill      the gauge rise from one trip end to the next (vehicle_fuel_readings) plus what the trip between burned,
 *             FILL_PERCENT of a tank or more: the gauge moves a few points by itself
 *   place     where the first of the two trips ended, when the next one began there
 *   at least  a trip between was missed, or its gallons are not on file: the truck took this much or more, so no price a gallon
 *   charge    the gas station charges of vehicle-mileage.js, without $1 holds and refunds. The bank feed gives the day a charge
 *             posted, so a fill's charge is dated from the day of the fill to POST_DAYS later
 *   matched   of the ways to give the most fills one charge each at a believable price, all of them agree on this charge.
 *             Anything else is unknown, never guessed
 *   no fill   a station charge with no fill it could have paid for: most likely the store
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
const PAD_DAYS = 14; // fills and charges just outside the days asked for compete for the ones inside
const MIN_PRICE = 2;
const MAX_PRICE = 6;
const HOLD_DOLLARS = 1;
const SAME_PLACE_METERS = 300;

const round = (value, places = 2) => Math.round(value * 10 ** places) / 10 ** places;
const shift = (day, days) => etDateString(addETDays(parseETDateTime(`${day}T12:00`), days));

const readings = (conn, { from, to }) => conn('vehicle_fuel_readings as r')
  .leftJoin('mileage_log as m', (join) => join.on('m.bouncie_trip_id', 'r.bouncie_trip_id').andOn('m.vehicle_id', 'r.vehicle_imei'))
  .where('r.trip_ended_at', '>=', parseETDateTime(`${from}T00:00`)).where('r.trip_ended_at', '<', parseETDateTime(`${shift(to, 1)}T00:00`))
  .orderBy(['r.vehicle_imei', 'r.trip_ended_at', 'r.id'])
  .select('r.id', 'r.vehicle_imei', 'r.trip_ended_at', 'm.vehicle_name', 'm.end_address', conn.raw(`r.fuel_percent::float AS percent, m.fuel_consumed_gal::float AS burned,
    m.start_lat::float AS start_lat, m.start_lng::float AS start_lng, m.end_lat::float AS end_lat, m.end_lng::float AS end_lng`));

/** Where the truck stood between two trips, or null when the second did not begin where the first ended. No GPS signal reads as 0, 0. */
function placeBetween(before, after) {
  if (!(before.end_lat && before.end_lng && after.start_lat && after.start_lng)) return null;
  const apart = distanceMeters(before.end_lat, before.end_lng, after.start_lat, after.start_lng);
  return apart <= SAME_PLACE_METERS ? { lat: before.end_lat, lng: before.end_lng, address: before.end_address || null } : null;
}

/** The fill between two trip ends of one vehicle, or null. Pure. */
function fillBetween(before, after) {
  const gallons = ((after.percent - before.percent) / 100) * TANK_GALLONS + (after.burned || 0);
  if (gallons < (FILL_PERCENT / 100) * TANK_GALLONS) return null;
  const place = placeBetween(before, after);
  return {
    id: after.id, vehicle: after.vehicle_name || before.vehicle_name || null, place, gallons: round(gallons, 1), atLeast: !place || after.burned == null,
    percentBefore: before.percent, percentAfter: after.percent,
    filledAfter: before.trip_ended_at, filledBefore: after.trip_ended_at, day: etDateString(before.trip_ended_at), lastDay: etDateString(after.trip_ended_at),
  };
}

const fillsOf = (rows) => rows.slice(1).map((row, i) => (row.vehicle_imei === rows[i].vehicle_imei ? fillBetween(rows[i], row) : null)).filter(Boolean);

const inWindow = (fill, charge) => charge.day >= fill.day && charge.day <= shift(fill.lastDay, POST_DAYS);
const priceOf = (fill, charge) => charge.cost / fill.gallons;
const believable = (fill, charge) => priceOf(fill, charge) >= MIN_PRICE && priceOf(fill, charge) <= MAX_PRICE;

/** The most fills that can each have a charge of their own, as fill -> charge (positions). `without` is one pair not allowed. */
function pairUp(options, without) {
  const payer = new Map();
  const place = (fill, tried) => options[fill].some((charge) => {
    if (tried.has(charge) || (without && without[0] === fill && without[1] === charge)) return false;
    tried.add(charge);
    if (payer.has(charge) && !place(payer.get(charge), tried)) return false;
    payer.set(charge, fill);
    return true;
  });
  options.forEach((_, fill) => place(fill, new Set()));
  return [...payer].map(([charge, fill]) => [fill, charge]);
}

/** The pairs that are in every one of the largest pairings. Pure. */
function certainPairs(fills, charges) {
  const options = fills.map((fill) => charges.map((charge, i) => (inWindow(fill, charge) && believable(fill, charge) ? i : -1)).filter((i) => i >= 0));
  const pairs = pairUp(options);
  return pairs.filter((pair) => pairUp(options, pair).length < pairs.length);
}

function fillStatus(fill, charges, readTo) {
  if (charges.some((charge) => inWindow(fill, charge))) return 'unknown';
  return shift(fill.lastDay, POST_DAYS) >= readTo ? 'waiting' : 'no_charge';
}

/** A charge too small for any fill near it is no gas. One dear enough for one of them may be its. */
const chargeStatus = (charge, fills) => (fills.some((fill) => inWindow(fill, charge) && priceOf(fill, charge) >= MIN_PRICE) ? 'unknown' : 'no_fill');

/** Fills and charges beside each other. A charge from the last day read or later waits: its fill shows only at the end of the next trip. Pure. */
function matchFills(fills, all, { readTo, today }) {
  const charges = all.filter(({ day }) => day < readTo);
  const pairs = certainPairs(fills, charges);
  const chargeOf = new Map(pairs);
  const fillOf = new Map(pairs.map(([fill, charge]) => [charge, fill]));
  return {
    fills: fills.map((fill, i) => {
      const charge = charges[chargeOf.get(i)];
      if (!charge) return { ...fill, status: fillStatus(fill, all, today), charge: null, pricePerGallon: null };
      return { ...fill, status: 'matched', charge, pricePerGallon: fill.atLeast ? null : round(priceOf(fill, charge)) };
    }),
    charges: [
      ...charges.map((charge, i) => (fillOf.has(i) ? { ...charge, status: 'matched', fillId: fills[fillOf.get(i)].id } : { ...charge, status: chargeStatus(charge, fills), fillId: null })),
      ...all.filter(({ day }) => day >= readTo).map((charge) => ({ ...charge, status: 'waiting', fillId: null })),
    ],
  };
}

/**
 * The fill-ups and station charges from `from` to `to` (Eastern days, both counted), newest first. Office only: it holds bank
 * charges. `since` is the first day the gauge was kept. A charge that may have posted for a fill before it is left out.
 */
async function fuelFills({ from, to, now = new Date() }, conn = db) {
  const wide = { from: shift(from, -PAD_DAYS), to: shift(to, PAD_DAYS) };
  const [rows, paid, ends] = await Promise.all([
    readings(conn, wide), fuelCharges(wide, conn), conn('vehicle_fuel_readings').min('trip_ended_at as first').max('trip_ended_at as last').first(),
  ]);
  if (!ends.first) return { tankGallons: TANK_GALLONS, since: null, fills: [], charges: [] };
  const since = etDateString(ends.first);
  const charges = paid.filter(({ day, cost }) => day >= since && cost > HOLD_DOLLARS).sort((a, b) => a.day.localeCompare(b.day) || a.id.localeCompare(b.id));
  const matched = matchFills(fillsOf(rows), charges, { readTo: etDateString(ends.last), today: etDateString(now) });
  const asked = ({ day }) => day >= from && day <= to;
  const newest = (a, b) => b.day.localeCompare(a.day);
  return {
    tankGallons: TANK_GALLONS,
    since,
    fills: matched.fills.filter(asked).sort(newest),
    charges: matched.charges.filter(asked).filter(({ status, day }) => status !== 'no_fill' || day >= shift(since, POST_DAYS)).sort(newest),
  };
}

module.exports = { fuelFills, matchFills };
