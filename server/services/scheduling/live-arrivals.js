// When each technician reaches the stops they still have today, for the office's Board. The day-plan model (planned-blocks.js) run from
// where they are now instead of from the morning's departure. DISPLAY ONLY: free straight-line drive times, nothing written or sent.
const db = require('../../models/db');
const logger = require('../logger');
const { heatIndexF } = require('../heat-index');
const { classifyWeatherHazard } = require('../weather-forecast');
const { etDateString, etParts } = require('../../utils/datetime-et');
const { driveMin } = require('../auto-dispatch/geo');
const { effectiveWindowRange, baseWorkDuration } = require('../route-reorder-window-fit');
const { activeStopFreeAt, blockedIntervalsFor, loadDayScheduleBlocks } = require('./arrival-route');
const { dayStopsQuery, guardedCoordSelects } = require('./day-stops');
const { dayDepartureMinutes } = require('./departure-time');
const { attachPlannedBlocks } = require('./planned-blocks');
const { ZONE_COORDS, stopForecastZone } = require('./forecast-zones');
const { bookedVisitOrLiveHold } = require('./reservation-occupancy');
const { hasGeo } = require('./stop-drive-legs');
const { hourAt, zoneHourlyOutlooks } = require('./stop-rain');
const { annotateRowRamps } = require('./tech-ramp');
const { homeFromMap, loadTechStartPoints } = require('./tech-start-point');
const { withToldRanges } = require('./told-window');
const { minutesToHHMM } = require('./window-rules');
const { LEFT_STOP_CLOSED_SQL, LEFT_STOP_WAITING_SQL } = require('../tech-notice-scope');
const { TYPE: LEFT_STOP } = require('../truck-left-stop');

const COLUMNS = [
  'id', 'technician_id', 'customer_id', 'property_id', 'source_estimate_id', 'visit_id', 'status', 'route_order', 'window_start', 'window_end',
  'estimated_duration_minutes', 'service_type', 'is_recurring', 'recurring_parent_id', 'is_callback', 'followup_included', 'notes',
  'service_address_line1', 'service_address_line2', 'service_address_city', 'service_address_zip', 'zone',
  'arrived_at', 'check_in_time', 'completed_at', 'actual_end_time', 'check_out_time',
];

const hhmm = (time) => (time ? String(time).slice(0, 5) : null);
const pinOf = (row) => (hasGeo(row) ? { lat: Number(row.lat), lng: Number(row.lng) } : null);

// One row as the day feed gives it to the planner. `displayOrder` holds the planner to the order they drive in.
function feedRow(row, displayOrder) {
  return {
    id: row.id,
    displayOrder,
    customerId: row.customer_id,
    visitId: row.visit_id || null,
    status: row.status,
    routeOrder: row.route_order ?? null,
    windowStart: hhmm(row.window_start),
    windowEnd: hhmm(row.window_end),
    rawEstimateMinutes: row.estimated_duration_minutes == null ? null : Number(row.estimated_duration_minutes),
    serviceTypeRaw: row.service_type || null,
    isRecurring: row.is_recurring === true,
    isCallback: row.is_callback === true,
    followupIncluded: Boolean(row.followup_included),
    notes: row.notes || null,
    propertySizing: row.property_sizing,
    isNewVisit: row.is_new_visit === true,
    ramp_extra_minutes: row.ramp_extra_minutes,
    ...pinOf(row),
    premise: {
      line1: row.service_address_line1 || row.customer_address_line1 || null,
      line2: row.service_address_line2 || row.customer_address_line2 || null,
      city: row.service_address_city || row.customer_city || null,
      zip: row.service_address_zip || row.customer_zip || null,
    },
  };
}

const endOf = (row) => new Date(row.actual_end_time || row.check_out_time || row.completed_at || 0).getTime();

// Where the truck is: its last position, unless they finished a stop since. With neither, where their day starts.
function lastPlace(rows, { position, home }) {
  const [last] = rows.filter((row) => row.status === 'completed').sort((a, b) => endOf(b) - endOf(a));
  const moved = !last || new Date(position?.location_updated_at || 0).getTime() >= endOf(last);
  return (moved && pinOf(position)) || pinOf(last) || pinOf(position) || home;
}

// Where they set off from and when: the stop they are at once its work is done, else where the truck is, now. A day nobody started
// begins at its departure time.
function startOf(rows, here, day) {
  const { departureMin, date, nowMin } = day;
  const started = rows.some((row) => ['completed', 'en_route', 'on_site'].includes(row.status));
  const from = lastPlace(rows, day);
  if (!here.length) return { from, at: started ? nowMin : Math.max(nowMin, departureMin) };
  // Services done together at one stop are one stretch of work.
  const work = here.reduce((sum, row) => sum + baseWorkDuration(row), 0);
  const stop = { ...here[0], planning_exempt: true, window_start: null, window_end: null, estimated_duration_minutes: work };
  return { from: pinOf(here[0]) || from, at: activeStopFreeAt(stop, stop, null, date, nowMin, stop.ramp_extra_minutes) };
}

// Late is the rule of the day list (owner 2026-12-23): leaving now, the drive there alone ends past the 2-hour window. Work still open
// at earlier stops is not added. As there, a stop they are driving to is not late, nor one whose drive cannot be measured.
function lastStart(row, drive) {
  if (drive == null || row.status === 'en_route') return null;
  const range = row.arrivalRange || effectiveWindowRange(row);
  return range ? range.endMin - drive : null;
}

// They have to set off by then for their next stop. Said in its last half hour.
const SOON_MIN = 30;
const isSoon = (by, nowMin) => by != null && by >= nowMin && by - nowMin <= SOON_MIN;

// The question names one visit of the stop; the others there were left with it.
const leftStop = (row, open, ids) => open.some(({ id, visit_id: group }) => ids?.has(id) && (id === row.id || (group && group === row.visit_id)));

const samePin = (a, b) => Boolean(a && b) && a.lat === b.lat && a.lng === b.lng;

/**
 * The stops one technician still has, in the order they drive them: [{ job_id, arrival_min, late, leave_by, left }]. `arrival_min` is the
 * minute of the day, null when it cannot be known: they are there already, no time is booked, or a stop before it has no pin.
 * `leave_by` is the minute they have to set off for their next stop, once it is near. `left`: the truck drove off and the visit is still
 * open (truck-left-stop.js), so nobody is there.
 */
function arrivalsOf(rows, day) {
  const open = rows.filter((row) => row.status !== 'completed');
  const left = open.filter((row) => row.status === 'on_site' && leftStop(row, open, day.left));
  const here = open.filter((row) => row.status === 'on_site' && !left.includes(row));
  // The stop they are driving to comes before the rest of the route.
  const driving = open.filter((row) => row.status === 'en_route');
  const ahead = [...driving, ...open.filter((row) => ![here, left, driving].some((group) => group.includes(row)))];
  const start = startOf(rows, here, day);
  const planned = ahead.map(feedRow);
  attachPlannedBlocks(planned, { departureMin: start.at, home: start.from, blockedIntervals: day.blockedIntervals });
  let from = start.from;
  let drive = null;
  const coming = ahead.map((row, index) => {
    const pin = pinOf(row);
    // Services at one address share the drive there.
    if (index === 0 || !samePin(pin, from)) drive = from && pin ? driveMin(from, pin) : null;
    from = pin;
    const by = lastStart(row, drive);
    return {
      job_id: row.id, arrival_min: planned[index].plannedStopArrivalMin, late: by != null && day.nowMin > by,
      leave_by: index === 0 && isSoon(by, day.nowMin) ? by : null, left: false,
    };
  });
  const there = (row) => ({ job_id: row.id, arrival_min: null, late: false, leave_by: null, left: left.includes(row) });
  return [...left.map(there), ...here.map(there), ...coming];
}

async function loadRows(conn, date, technicianId) {
  const rows = await dayStopsQuery(conn, {
    dateStr: date,
    excludeStatuses: ['cancelled', 'rescheduled', 'skipped', 'no_show'],
    select: [
      'scheduled_services.scheduled_date', ...COLUMNS.map((column) => `scheduled_services.${column}`),
      'customers.address_line1 as customer_address_line1', 'customers.address_line2 as customer_address_line2',
      'customers.city as customer_city', 'customers.zip as customer_zip',
      ...guardedCoordSelects(conn),
    ],
  })
    .whereNotNull('scheduled_services.technician_id')
    .modify((query) => { if (technicianId) query.where('scheduled_services.technician_id', technicianId); })
    .where(bookedVisitOrLiveHold)
    .orderByRaw('COALESCE(scheduled_services.route_order, 999), scheduled_services.window_start ASC NULLS LAST, scheduled_services.created_at ASC');
  // Late is late for the window the customer was told.
  return withToldRanges(conn, rows);
}

// The visits a truck left open, as the office was told of them. One the technician is coming back to was answered.
async function loadLeft(conn, techIds) {
  const cards = await conn('tech_notifications').whereIn('technician_id', techIds).where({ type: LEFT_STOP }).whereNull('dismissed_at')
    .whereRaw(`NOT ${LEFT_STOP_WAITING_SQL}`).whereRaw(`NOT ${LEFT_STOP_CLOSED_SQL}`).select('payload');
  return new Set(cards.map(({ payload }) => payload.visit_id));
}

// The day list's forecast areas (stopForecastZone reads the row as the day query gives it, with the address of the visit in `city` and `zip`).
const zoneOf = (row) => stopForecastZone({ ...row, city: row.service_address_city ?? row.customer_city, zip: row.service_address_zip ?? row.customer_zip });

const CALM = { rain: null, storms: false, wind: null, heat: null };

// The weather in the hour they get there. `rain`: the chance of it, 0 to 100. `storms`: that rain comes with thunder. `wind` (mph) and
// `heat` (what it feels like, in F) only from where the storm watch warns of them.
function weatherOf(hour) {
  if (!hour) return CALM;
  const { hasThunder, advisories } = classifyWeatherHazard([hour], [], { now: new Date(hour.startTime), endMin: 60, startMin: 0 });
  const warned = (category) => advisories.some((advisory) => advisory.category === category);
  return {
    rain: Number.isFinite(hour.rainChance) ? hour.rainChance : null,
    storms: hasThunder,
    wind: warned('wind_advisory') ? Math.round(Math.max(hour.windMph || 0, hour.windGustMph || 0)) : null,
    heat: warned('heat_advisory') ? Math.round(heatIndexF(hour.temperatureF, hour.relativeHumidity)) : null,
  };
}

// Board asks every minute, so never the paid backup forecast.
async function addWeather(rows, date, byTech) {
  const zones = new Map(rows.map((row) => [row.id, zoneOf(row)]));
  const stops = Object.values(byTech).flat();
  const reached = stops.filter((stop) => stop.arrival_min != null);
  const outlooks = await zoneHourlyOutlooks(reached.map((stop) => zones.get(stop.job_id)), ZONE_COORDS, { nwsOnly: true });
  for (const stop of stops) {
    const hours = stop.arrival_min == null ? null : outlooks[zones.get(stop.job_id)];
    Object.assign(stop, weatherOf(hourAt(hours, date, minutesToHHMM(stop.arrival_min))));
  }
}

// What today's stops of each technician, or of one, are worked out from.
async function loadDays(conn, now, technicianId) {
  const date = etDateString(now);
  const { hour, minute } = etParts(now);
  const rows = await loadRows(conn, date, technicianId);
  const techIds = [...new Set(rows.map((row) => row.technician_id))];
  if (!techIds.length) return { date, rows, days: [] };
  await require('../property-sizing-sync').attachPropertySizing(conn, rows);
  await annotateRowRamps(conn, rows);
  const [departureMin, homes, blocks, left, positions] = await Promise.all([
    dayDepartureMinutes(conn),
    loadTechStartPoints(conn, techIds),
    loadDayScheduleBlocks(conn, date),
    loadLeft(conn, techIds),
    conn('tech_status').whereIn('tech_id', techIds).whereRaw("location_updated_at >= NOW() - INTERVAL '24 hours'").select('tech_id', 'lat', 'lng', 'location_updated_at'),
  ]);
  const days = techIds.map((id) => ({
    id,
    rows: rows.filter((row) => row.technician_id === id),
    day: {
      date, nowMin: hour * 60 + minute, departureMin, left, home: homeFromMap(homes, id),
      position: positions.find((row) => row.tech_id === id), blockedIntervals: blockedIntervalsFor(blocks, id),
    },
  }));
  return { date, rows, days };
}

/** Today's remaining stops of every technician: { [technicianId]: arrivalsOf, each with its weather }. One whose day cannot be worked out is left out. */
async function loadLiveArrivals({ conn = db, now = new Date() } = {}) {
  const { date, rows, days } = await loadDays(conn, now);
  const byTech = {};
  for (const { id, rows: stops, day } of days) {
    try {
      byTech[id] = arrivalsOf(stops, day);
    } catch (err) {
      logger.warn(`[live-arrivals] day not worked out for ${id}: ${err.message}`);
    }
  }
  if (days.length) await addWeather(rows, date, byTech);
  return byTech;
}

// A customer is only told a time while we know where the technician is: working at a stop that is not running well over its usual time,
// or seen on GPS or closing a stop out this recently. Only a place on the map counts: it is where the drive is measured from (lastPlace).
const KNOWN_MIN = 15;
function placeKnown(stops, day, now) {
  const here = stops.filter((row) => row.status === 'on_site' && !leftStop(row, stops, day.left));
  const earlier = day.nowMin - KNOWN_MIN;
  if (here.length && pinOf(here[0])) return startOf(stops, here, { ...day, nowMin: earlier }).at > earlier;
  if (!stops.some((row) => ['completed', 'en_route', 'on_site'].includes(row.status))) return false;
  const [last] = stops.filter((row) => row.status === 'completed').sort((a, b) => endOf(b) - endOf(a));
  const seen = Math.max(pinOf(day.position) ? new Date(day.position.location_updated_at || 0).getTime() : 0, pinOf(last) ? endOf(last) : 0);
  return now.getTime() - seen <= KNOWN_MIN * 60000;
}

/** The minute of the day one technician gets to one stop today, or null when it is not known well enough to tell the customer. */
async function arrivalMinuteOf({ conn = db, technicianId, visitIds, now = new Date() }) {
  const { days: [mine] } = await loadDays(conn, now, technicianId);
  if (!mine || !placeKnown(mine.rows, mine.day, now)) return null;
  return arrivalsOf(mine.rows, mine.day).find((stop) => visitIds.includes(stop.job_id))?.arrival_min ?? null;
}

module.exports = { arrivalsOf, loadLiveArrivals, arrivalMinuteOf };
