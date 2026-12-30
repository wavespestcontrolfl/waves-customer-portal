// What a day's list says above its visits, read from that day's /admin/schedule payload.
import { etParts, formatETTime } from '../../lib/timezone';
import { NOT_OCCUPYING, useHourClock } from './openHours';
import { plannedMinutes } from './rangeTotals';

// Rain over 50% keeps HOLD. Wind over 15 mph is a check, not a hold (owner 2026-10-31, D2;
// ruling 2026-10-29: weather warns, it never holds); the tech judges the wind at the nozzle.
// A missing reading compares false, so it falls through to UNKNOWN.
function sprayStatusOf(rainProbability, windSpeed) {
  if (rainProbability > 50) return 'HOLD';
  if (windSpeed > 15) return 'CHECK WIND';
  return rainProbability == null || windSpeed == null ? 'UNKNOWN' : 'GO';
}

export function dayWeatherOf(day) {
  const weather = day.weather || {};
  const rainProbability = weather.rainProbability ?? weather.rain_probability ?? null;
  const windSpeed = weather.windSpeed ?? weather.wind_speed ?? null;
  return {
    weatherTemp: weather.temp ?? weather.temperature ?? null,
    windSpeed,
    rainProbability,
    sprayStatus: sprayStatusOf(rainProbability, windSpeed),
    // Per-zone NWS rain chances for the zones on the day's board (zoneRain:
    // { zoneSlug: 0-100|null }). Exception-based: only zones at 40% or more
    // surface as chips on the weather bar, amber under 50, alert-red from 50.
    zoneRainAlerts: Object.entries(day.zoneRain || {})
      .filter(([, chance]) => chance != null && chance >= 40)
      .sort(([, a], [, b]) => b - a),
    zoneLabels: day.zoneLabels || {},
  };
}

const MIN = 60000;
const ARRIVED = new Set(['on_site', 'in_progress']);
const startMinutes = (svc) => {
  const [h, m] = String(svc.windowStart || '').split(':').map(Number);
  return Number.isFinite(h) && Number.isFinite(m) ? h * 60 + m : 0;
};
// The order the list shows: the route order when stamped, else the booked start.
const byRoute = (a, b) => (a.displayOrder != null && b.displayOrder != null
  ? a.displayOrder - b.displayOrder
  : startMinutes(a) - startMinutes(b));

// A leg is stamped on a stop's first card only, so visits at one address share it.
const legIn = (s) => (s.driveInShown ? s.driveFromPrevMin || 0 : 0);
const outAt = (s) => Date.parse(s.checkOutTime) || 0;

// When the visits already begun end: their planned time from the check-in, never before now.
// Visits of one group, or linked at one home, share a check-in, so what is left starts when the last finished one did.
const stayOf = (s) => s.visitId || s.linkedBeside || s.id;
function hereUntil(arrived, done, nowMs) {
  if (!arrived.length) return nowMs;
  const groups = new Set(arrived.map(stayOf).filter(Boolean));
  const checkedIn = Math.min(...arrived.map((s) => Date.parse(s.checkInTime) || nowMs));
  const began = Math.max(checkedIn, ...done.filter((s) => groups.has(stayOf(s))).map(outAt));
  return Math.max(nowMs, began + arrived.reduce((sum, s) => sum + plannedMinutes(s), 0) * MIN);
}

// One technician's open visits in turn: the drive, a wait for the booked start, then the planned time.
// Null with nothing left. Stops taken out of order drive back along the route the legs were measured on.
function routeEnd(rows, now) {
  const visits = [...rows].sort(byRoute);
  const place = new Map();
  visits.reduce((along, s) => { place.set(s, along + legIn(s)); return place.get(s); }, 0);
  const done = visits.filter((s) => s.status === 'completed').sort((a, b) => outAt(a) - outAt(b));
  const arrived = visits.filter((s) => ARRIVED.has(s.status));
  const ahead = visits.filter((s) => !ARRIVED.has(s.status) && !NOT_OCCUPYING.has(s.status))
    .sort((a, b) => (b.status === 'en_route') - (a.status === 'en_route'));
  if (!arrived.length && !ahead.length) return null;
  const { hour, minute } = etParts(now);
  const midnight = Math.floor(now.getTime() / MIN) * MIN - (hour * 60 + minute) * MIN;
  const last = arrived.at(-1) || done.at(-1);
  let at = last ? place.get(last) : place.get(ahead[0]) - legIn(ahead[0]);
  let clock = hereUntil(arrived, done, now.getTime());
  for (const s of ahead) {
    const left = (s.status === 'en_route' && Date.parse(s.enRouteAt)) || clock;
    const drive = Math.abs(place.get(s) - at) * MIN;
    // A job shown beside the one it is linked with is worked in the same stay: no wait for its own hour.
    const booked = s.linkedBeside && visits.some((v) => v.id === s.linkedBeside) ? 0 : midnight + startMinutes(s) * MIN;
    clock = Math.max(clock, left + drive, booked) + plannedMinutes(s) * MIN;
    at = place.get(s);
  }
  return clock;
}

// When the last technician's day ends. Null with nothing left, so nothing reads "ETA now".
export function finishTimeOf(services, now) {
  const byTech = new Map();
  for (const s of services) byTech.set(s.technicianId, [...(byTech.get(s.technicianId) || []), s]);
  const ends = [...byTech.values()].map((rows) => routeEnd(rows, now)).filter(Boolean);
  return ends.length ? formatETTime(new Date(Math.max(...ends))) : null;
}

// Today's finish time, kept current while the screen stays open.
export function useFinishTime({ range, today } = {}) {
  const now = useHourClock(MIN);
  return today ? finishTimeOf(range.services, now) : null;
}
