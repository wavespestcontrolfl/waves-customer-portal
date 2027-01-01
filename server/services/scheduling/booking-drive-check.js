'use strict';

/**
 * Who should take a booking, what it adds to their driving, and which nearby times add less (owner 2026-12-26).
 *
 * One answer for the Intelligence Bar's booking cards, the Leads page and the after-call flag. It warns and never
 * blocks: the asked-for time is never changed here. The technician pick is resolveOfficeAutoTechnician, the drive is
 * the day's stop order at that exact start (route-model addedDriveAtStart), and the other times are find-time's.
 * Reads only, from saved map points and the drive model: no Google call, no spend. A place with no map point has no
 * drive number and no warning, never a zero.
 */
const defaultDb = require('../../models/db');
const logger = require('../logger');
const featureGates = require('../../config/feature-gates');
const { addedDriveAtStart } = require('../auto-dispatch/route-model');
const { driveMin } = require('../auto-dispatch/geo');
const { loadDayStopPoints } = require('./day-stop-points');
const { loadTechStartPoints, homeFromMap } = require('./tech-start-point');
const { addDateOnlyDays, dateOnlyString } = require('../../utils/date-only');
const { etDateString } = require('../../utils/datetime-et');

/** More than this many added minutes is a long drive (owner 2026-12-26). */
const LONG_DRIVE_MINUTES = 30;
// Another time is worth naming only when it is not a long drive itself and saves at least this much.
const CLOSER_SAVES_MINUTES = 15;
const CLOSER_WITHIN_DAYS = 7;
const CLOSER_SHOWN = 2;
const SAME_AREA_MINUTES = 12;

const CLOCK = /^(\d{1,2}):(\d{2})/;
const minutesOf = (hhmm) => {
  const m = CLOCK.exec(String(hhmm || ''));
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
};
const clock = (hhmm) => {
  const [, h, m] = CLOCK.exec(String(hhmm));
  return `${Number(h) % 12 || 12}${m === '00' ? '' : `:${m}`} ${Number(h) >= 12 ? 'PM' : 'AM'}`;
};
const DAY = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric' });
const dayName = (date) => DAY.format(new Date(`${date}T12:00:00Z`));
const listOf = (names) => (names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : names[0]);

function pointOf(lat, lng) {
  if (lat == null || lng == null || lat === '' || lng === '') return null;
  const point = { lat: Number(lat), lng: Number(lng) };
  return Number.isFinite(point.lat) && Number.isFinite(point.lng) && (point.lat || point.lng) ? point : null;
}

// Where the technician's other stops are: each city once, most stops first, then the earlier one.
function areasOf(stops) {
  const counts = new Map();
  for (const { city } of stops) if (city) counts.set(city, (counts.get(city) || 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([city]) => city);
}

function nearbyCity(stops, point) {
  const near = stops.filter((s) => s.point && s.city && driveMin(s.point, point) <= SAME_AREA_MINUTES)
    .sort((a, b) => driveMin(a.point, point) - driveMin(b.point, point));
  return near[0]?.city || null;
}

// The same technician's open times within a week of the asked-for day that add far less driving.
async function closerTimes({ date, windowStart, durationMinutes, serviceType, technicianId, point, addedMinutes, stops, excludeServiceIds }) {
  const today = etDateString();
  const earliest = addDateOnlyDays(date, -CLOSER_WITHIN_DAYS);
  const { findAvailableSlots } = require('./find-time');
  const found = await findAvailableSlots({
    lat: point.lat, lng: point.lng, durationMinutes, serviceType, technicianId, excludeServiceIds,
    dateFrom: earliest > today ? earliest : today, dateTo: addDateOnlyDays(date, CLOSER_WITHIN_DAYS),
    slotStepMinutes: 60, techStartPoints: true, providerTravel: false, topN: 500,
  });
  const most = Math.min(LONG_DRIVE_MINUTES, addedMinutes - CLOSER_SAVES_MINUTES);
  const bestOfDay = new Map();
  for (const slot of found?.slots || []) {
    const start = String(slot.start_time).slice(0, 5);
    if (!Number.isFinite(slot.detour_minutes) || slot.detour_minutes > most || (slot.date === date && start === windowStart)) continue;
    const seen = bestOfDay.get(slot.date);
    if (!seen || slot.detour_minutes < seen.addedMinutes) bestOfDay.set(slot.date, { date: slot.date, start, addedMinutes: Math.round(slot.detour_minutes) });
  }
  return [...bestOfDay.values()].sort((a, b) => a.addedMinutes - b.addedMinutes || a.date.localeCompare(b.date)).slice(0, CLOSER_SHOWN)
    .map((time) => ({ ...time, near: nearbyCity(stops.filter((s) => s.date === time.date), point) }));
}

/** The drive one timed visit adds to one technician's day, or null when it cannot be measured. */
async function measureDrive(conn, { date, windowStart, durationMinutes, serviceType, technicianId, lat, lng, excludeServiceIds = [], offerCloser = true }) {
  const point = pointOf(lat, lng);
  const startMin = minutesOf(windowStart);
  if (!point || startMin == null || !technicianId || !date) return null;
  const skip = new Set(excludeServiceIds.filter(Boolean).map(String));
  const around = offerCloser ? CLOSER_WITHIN_DAYS : 0; // the days around it only matter for the closer times
  const [rows, homes] = await Promise.all([
    loadDayStopPoints(conn, { dateFrom: addDateOnlyDays(date, -around), dateTo: addDateOnlyDays(date, around) }),
    loadTechStartPoints(conn, [technicianId]),
  ]);
  const stops = rows.filter((s) => s.technicianId === String(technicianId) && !skip.has(s.id));
  const sameDay = stops.filter((s) => s.date === date).sort((a, b) => a.startMin - b.startMin);
  const addedMinutes = addedDriveAtStart(sameDay.filter((s) => s.point), { startMin, point }, homeFromMap(homes, technicianId));
  const long = addedMinutes > LONG_DRIVE_MINUTES;
  let closer = [];
  if (long && offerCloser) {
    try {
      closer = await closerTimes({ date, windowStart: String(windowStart).slice(0, 5), durationMinutes, serviceType, technicianId, point, addedMinutes, stops, excludeServiceIds: [...skip] });
    } catch (err) {
      logger.warn(`[booking-drive-check] closer times unavailable: ${err.message}`);
    }
  }
  return { addedMinutes, long, areas: areasOf(sameDay), stopsThatDay: sameDay.length, closer };
}

/** "Adds about 55 min of driving. Adam's other stops that day are in Bradenton and Lakewood Ranch." or null. */
function longDriveWarning(drive, technicianName) {
  if (!drive.long) return null;
  const who = String(technicianName || '').trim().split(/\s+/)[0] || 'The technician';
  const adds = `Adds about ${drive.addedMinutes} min of driving.`;
  if (!drive.stopsThatDay) return `${adds} ${who} has no other stops that day.`;
  return drive.areas.length ? `${adds} ${who}'s other stops that day are in ${listOf(drive.areas)}.` : adds;
}

/** "Thu, Jan 7, 10 AM adds about 8 min. Already in Venice." */
function closerLabel(time) {
  const adds = time.addedMinutes ? `about ${time.addedMinutes} min` : 'no driving';
  return `${dayName(time.date)}, ${clock(time.start)} adds ${adds}.${time.near ? ` Already in ${time.near}.` : ''}`;
}

/**
 * The whole answer for a booking that is not saved yet. `booking` is the facts, or a function that reads them.
 *   technicianId: who was named. Without one, and with `pick`, the office pick chooses (GATE_UNASSIGNED_VISIT_GUARD).
 *   offerCloser: false skips the search for closer times.
 * @returns {Promise<{ technician: {id, name}|null, picked: boolean, drive: object|null, driving: string, warning: string|null, closer: string[] }>}
 * Never throws: a failed read is "no technician picked, no drive number", so it can never stop a booking.
 */
async function checkBookingDrive(booking) {
  const none = { technician: null, picked: false, drive: null, driving: undefined, warning: null, closer: [] };
  try {
    const { conn = defaultDb, technicianId = null, pick = true, durationMinutes = 60, ...visit } = typeof booking === 'function' ? await booking() : booking;
    const date = dateOnlyString(visit.date);
    let id = technicianId;
    if (!id && pick && featureGates.unassignedVisitGuardLive()) {
      id = (await require('./office-auto-technician').resolveOfficeAutoTechnician({ conn, ...visit, date, durationMinutes })).technicianId;
    }
    const technician = id ? await conn('technicians').where({ id }).first('id', 'name') : null;
    if (!technician) return none;
    const drive = await measureDrive(conn, { ...visit, date, durationMinutes, technicianId: id }).catch((err) => {
      logger.warn(`[booking-drive-check] drive unavailable: ${err.message}`);
      return null;
    });
    const found = { ...none, technician, picked: !technicianId, drive };
    if (!drive) return found;
    const warning = longDriveWarning(drive, technician.name);
    return { ...found, warning, driving: warning || `Adds about ${drive.addedMinutes} min`, closer: drive.closer.map(closerLabel) };
  } catch (err) {
    logger.warn(`[booking-drive-check] check failed: ${err.message}`);
    return none;
  }
}

module.exports = { checkBookingDrive, LONG_DRIVE_MINUTES };
