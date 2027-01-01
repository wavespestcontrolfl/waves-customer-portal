/**
 * What the van's trips to SiteOne cost: the time at the store and the drives there and away, by month (Pricing > Margins).
 *
 * Owner 2027-01-01: store runs are the SiteOne ones, "and that should be it". They are a line of their own, never spread onto services.
 * Read from the trips the trip link saved (trip_links, mileage_log), so nothing here is a guess. A drive, or a short stop, that a
 * visit's own drive already holds (visit_gps_legs.drive_trip_ids) stays with that visit and costs nothing here. A stop where a visit
 * was done is that visit's. A work day without trips, or with a trip that does not say where it ended, is a day with no GPS, and a
 * month of only such days has no figure. Pure reads.
 */
const { etDateString, parseETDateTime } = require('../utils/datetime-et');
const { addDateOnlyDays } = require('../utils/date-only');
const { usablePin, within } = require('./visit-gps-context');
const { SITEONE } = require('./truck-stops');

// The van parks within 50 meters of each store's pin. The next place it stops is about 500 meters away.
const STORE_METERS = 150;
const MINUTE = 60000;
const sum = (list, valueOf) => list.reduce((total, item) => total + valueOf(item), 0);

const storeAt = (point) => (point && Object.keys(SITEONE).find((id) => within(SITEONE[id].pin, point, STORE_METERS))) || null;

async function readTrips(db, from, to) {
  const rows = await db('trip_links as l').leftJoin('mileage_log as m', 'm.id', 'l.mileage_log_id')
    .where('l.trip_end', '>=', parseETDateTime(`${from}T00:00`)).where('l.trip_end', '<', parseETDateTime(`${addDateOnlyDays(to, 1)}T00:00`))
    .orderBy(['l.vehicle_imei', 'l.trip_start', 'l.bouncie_trip_id'])
    .select('l.bouncie_trip_id as id', 'l.vehicle_imei', 'l.technician_id', 'l.trip_start', 'l.trip_end', 'l.ends_at_kind', 'm.distance_miles', 'm.start_lat', 'm.start_lng', 'm.end_lat', 'm.end_lng');
  return rows.map((row) => {
    const end = usablePin(row.end_lat, row.end_lng);
    return {
      id: row.id,
      vehicle: row.vehicle_imei,
      technicianId: row.technician_id,
      startMs: new Date(row.trip_start).getTime(),
      endMs: new Date(row.trip_end).getTime(),
      day: etDateString(new Date(row.trip_end)),
      miles: row.distance_miles == null ? null : Number(row.distance_miles),
      placed: Boolean(end),
      from: storeAt(usablePin(row.start_lat, row.start_lng)),
      store: row.ends_at_kind === 'visit' ? null : storeAt(end),
    };
  });
}

/** Each stop at a store: the trip there, the trip away, and the minutes between. A van moved on the store's own lot is one stop. */
function stopsOf(trips) {
  const stops = [];
  trips.forEach((trip, index) => {
    if (!trip.store || trip.from === trip.store) return;
    const rest = trips.slice(index + 1).filter((next) => next.vehicle === trip.vehicle);
    // The next trip that is not a move on the lot. When it starts somewhere else a trip was lost, so nobody knows when the van left.
    const away = rest.find((next) => next.from !== trip.store || next.store !== trip.store);
    const minutes = away && away.from === trip.store ? (away.startMs - trip.endMs) / MINUTE : null;
    stops.push({ trip, away: minutes == null ? null : away, minutes });
  });
  return stops;
}

/** The trips that are already in a visit's drive, each with the visit whose drive it is. */
async function carriedTrips(db, stops) {
  const ids = stops.flatMap(({ trip, away }) => [trip.id, away?.id]).filter(Boolean);
  const legs = ids.length ? await db('visit_gps_legs').where({ status: 'matched' }).whereRaw('drive_trip_ids && ?::text[]', [ids]).select('leg_group_key', 'drive_trip_ids') : [];
  return new Map(legs.flatMap((leg) => leg.drive_trip_ids.map((id) => [id, leg.leg_group_key])));
}

/** What one stop adds: its minutes, and the drives no visit and no earlier stop holds. */
function chargeOf({ trip, away, minutes }, carried, counted) {
  const inOneDrive = away && carried.has(trip.id) && carried.get(trip.id) === carried.get(away.id);
  const drives = [trip, away].filter((drive) => drive && !carried.has(drive.id) && !counted.has(drive.id));
  drives.forEach((drive) => counted.add(drive.id));
  return {
    month: trip.day.slice(0, 7),
    technicianId: trip.technicianId,
    known: minutes != null && drives.every((drive) => drive.miles != null),
    minutes: inOneDrive ? 0 : minutes || 0,
    drive: { minutes: sum(drives, (drive) => (drive.endMs - drive.startMs) / MINUTE), miles: sum(drives, (drive) => drive.miles || 0) },
  };
}

/** One basis over some stops, in dollars: null when a stop has no card to price it with, never half a figure. */
function basisOf(charges, basis) {
  if (charges.some((charge) => !charge[basis])) return null;
  const [labor, drive, van] = ['labor', 'drive', 'van'].map((part) => sum(charges, (charge) => charge[basis][part]) / 100);
  return { labor, drive, van, cost: Math.round((labor + drive + van) * 100) / 100 };
}

const figures = (charges) => ({
  stops: charges.length,
  untimed: charges.filter((charge) => !charge.known).length,
  minutes: Math.round(sum(charges, (charge) => charge.minutes)),
  driveMinutes: Math.round(sum(charges, (charge) => charge.drive.minutes)),
  miles: Math.round(sum(charges, (charge) => charge.drive.miles)),
  yours: basisOf(charges, 'yours'),
  buyer: basisOf(charges, 'buyer'),
});

/**
 * @param {{ from: string, to: string, days: string[], buyerRate: number, cardsOf: Function, cardCents: Function }} options days: every day a
 * visit was finished, which is a day the van worked. cardsOf and cardCents price it as real-margins.js prices a visit.
 */
async function siteOneLine(db, { from, to, days, buyerRate, cardsOf, cardCents }) {
  const trips = await readTrips(db, from, to);
  const stops = stopsOf(trips);
  const [carried, cards, counted] = [await carriedTrips(db, stops), await cardsOf(new Set(stops.map(({ trip }) => trip.technicianId))), new Set()];
  const charges = stops.map((stop) => {
    const charge = chargeOf(stop, carried, counted);
    const card = cards.get(charge.technicianId);
    const [labor, drive] = [charge.minutes, charge.drive.minutes].map((minutes) => Math.round((minutes / 60) * buyerRate * 100));
    return { ...charge, yours: card && cardCents(card, charge.minutes, charge.drive), buyer: { labor, drive, van: 0 } };
  });
  const lost = new Set(trips.filter((trip) => !trip.placed).map((trip) => trip.day));
  const seen = new Set(trips.map((trip) => trip.day).filter((day) => !lost.has(day)));
  const worked = [...new Set([...days.filter((day) => day <= to), ...trips.map((trip) => trip.day)])].sort();
  const months = [...new Set(worked.map((day) => day.slice(0, 7)))].map((month) => {
    const own = worked.filter((day) => day.startsWith(month));
    const noGps = own.filter((day) => !seen.has(day)).length;
    return { month, days: own.length, noGps, ...(noGps < own.length ? figures(charges.filter((charge) => charge.month === month)) : { stops: null, yours: null, buyer: null }) };
  });
  return { ...figures(charges), known: months.some((month) => month.stops != null), months };
}

module.exports = { siteOneLine };
