'use strict';

/**
 * The visits nobody has yet, on every upcoming day, for the phone Schedule's card (owner 2026-12-26).
 *
 * Each carries who may take it that day and the technician the booking rules would pick, with the driving when it is
 * long (scheduling/booking-drive-check.js). Reads only, from saved map points: no Google call, no spend. Assigning
 * stays with PUT /admin/schedule/:id/assign, which texts no customer.
 */
const db = require('../models/db');
const { NONTERMINAL_SCHEDULED_SERVICE_STATUSES } = require('./scheduled-service-statuses');
const { checkBookingDrive } = require('./scheduling/booking-drive-check');
const { assignableTechnicians } = require('./scheduling/office-auto-technician');
const { loadDayStopPoints } = require('./scheduling/day-stop-points');
const { sharedReads } = require('../utils/shared-reads');
const { tidyName, fullName } = require('./admin-alert-names');
const { dateOnlyString } = require('../utils/date-only');
const { etDateString, deriveWindowEnd } = require('../utils/datetime-et');

const LISTED = 20; // the soonest stops; the next ones come up as these are given out
const AT_ONCE = 10;

/** Live booked visits with no technician, as `s`: not on hold, not an estimate's held slot, not waiting on an address. */
function unassignedVisits(conn) {
  return require('./visit-hold').excludeHeld(conn('scheduled_services as s'), 's')
    .whereNull('s.technician_id')
    .whereIn('s.status', NONTERMINAL_SCHEDULED_SERVICE_STATUSES)
    // Exclude only uncommitted estimate slot holds (no customer + reservation stamp);
    // booked visits with a leftover reservation_expires_at still count (P2).
    .where((q) => q.whereNotNull('s.customer_id').orWhereNull('s.reservation_expires_at'))
    .whereNotExists(function unclearedAddressHold() {
      require('./street-level-hold').heldVisitSubquery(this, 's');
    });
}

// Services booked as one stop are one row: assigning the first gives the whole stop (visit-groups).
function byStop(rows) {
  const stops = new Map();
  for (const row of rows) {
    const key = row.visit_id || row.id;
    if (stops.has(key)) stops.get(key).push(row);
    else stops.set(key, [row]);
  }
  return [...stops.values()].slice(0, LISTED);
}

const minutesOf = (time) => Number(String(time).slice(0, 2)) * 60 + Number(String(time).slice(3, 5));

// The hours the whole stop needs, since one assignment gives every service in it: from the first start to the last
// end, and long enough for the service that finishes last.
function stopHours(rows) {
  const timed = rows.filter((row) => row.window_start).map((row) => {
    const start = String(row.window_start).slice(0, 5);
    const minutes = Number(row.estimated_duration_minutes) || 60;
    return { start, minutes, end: String(row.window_end || deriveWindowEnd(start, minutes) || '23:59').slice(0, 5) };
  });
  if (!timed.length) return { windowStart: null, windowEnd: null, durationMinutes: Math.max(...rows.map((row) => Number(row.estimated_duration_minutes) || 60)) };
  const windowStart = timed.map((row) => row.start).sort()[0];
  return {
    windowStart, windowEnd: timed.map((row) => row.end).sort().at(-1),
    durationMinutes: Math.max(...timed.map((row) => minutesOf(row.start) - minutesOf(windowStart) + row.minutes)),
  };
}

async function describeStop(conn, [first, ...others], { places, addons }) {
  const ids = [first, ...others].map((row) => row.id);
  const place = places.get(String(first.id));
  const date = dateOnlyString(first.scheduled_date);
  const facts = {
    ...stopHours([first, ...others]),
    serviceId: first.service_id, serviceType: first.service_type, serviceAddons: [...others, ...addons.filter((a) => ids.includes(a.scheduled_service_id))],
  };
  const [technicians, check] = await Promise.all([
    assignableTechnicians(conn, { day: date, ...facts }),
    checkBookingDrive({ conn, date, ...facts, customerId: first.customer_id, zip: place?.zip, ...place?.point, excludeServiceIds: ids, excludeCustomerId: null, offerCloser: false }),
  ]);
  return {
    id: first.id, date, windowStart: facts.windowStart, customerName: tidyName(fullName(first)) || 'Customer',
    service: [...new Set([first, ...others].map((row) => row.service_type).filter(Boolean))].join(' + '), city: place?.city || null,
    technicians: technicians.map(({ id, name }) => ({ id, name })),
    suggestedId: check.technician?.id || null, longDriveMinutes: check.drive?.long ? check.drive.addedMinutes : null, addedMinutes: check.drive?.addedMinutes ?? null, visitIds: ids,
  };
}

/** Soonest first: [{ id, date, windowStart, customerName, service, city, technicians, suggestedId, longDriveMinutes, addedMinutes, visitIds }].
 *  `todayOnly` for the Board. */
async function listUnassignedVisits({ conn = db, now = new Date(), todayOnly = false } = {}) {
  const rows = await unassignedVisits(conn)
    .leftJoin('customers as c', 'c.id', 's.customer_id')
    .where('s.scheduled_date', todayOnly ? '=' : '>=', etDateString(now))
    .orderBy([{ column: 's.scheduled_date' }, { column: 's.window_start' }, { column: 's.id' }])
    .limit(LISTED * 5)
    .select('s.id', 's.visit_id', 's.customer_id', 's.scheduled_date', 's.window_start', 's.window_end', 's.service_type', 's.service_id',
      's.estimated_duration_minutes', 'c.first_name', 'c.last_name');
  const stops = byStop(rows);
  if (!stops.length) return [];
  const ids = stops.flat().map((row) => row.id);
  const [points, addons] = await Promise.all([
    loadDayStopPoints(conn, { dateFrom: dateOnlyString(rows[0].scheduled_date), dateTo: dateOnlyString(rows[rows.length - 1].scheduled_date), ids }),
    conn('scheduled_service_addons').whereIn('scheduled_service_id', ids).select('scheduled_service_id', 'service_name as service_type', 'service_id'),
  ]);
  const places = new Map(points.map((point) => [point.id, point]));
  const visits = [];
  const shared = sharedReads(conn); // who works, who is out and what a service needs are the same for most stops
  for (let i = 0; i < stops.length; i += AT_ONCE) {
    visits.push(...await Promise.all(stops.slice(i, i + AT_ONCE).map((stop) => describeStop(shared, stop, { places, addons }))));
  }
  return visits;
}

module.exports = { unassignedVisits, listUnassignedVisits };
