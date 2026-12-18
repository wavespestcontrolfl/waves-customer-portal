/**
 * Auto-dispatch rain pass (owner 2026-10-08, GATE_AUTO_DISPATCH_RAIN_PASS,
 * dark).
 *
 * The 04:10 auto-dispatch run never moves a visit inside 72 hours
 * (route-tiers.js), and the hourly rain forecast is only good for the next
 * RAIN_DAYS dates (rain-fit.js). So the run cannot see rain, and nothing
 * looked at a visit that was already booked when rain entered its forecast.
 * This pass is that look: every hour of the working day it reads every live visit on the next
 * RAIN_DAYS dates, keeps the outdoor ones (rain-fit's classification, by
 * catalog identity) whose hourly chance of rain reaches the seasonal move
 * threshold (`movePctForDate`: 70% wet season Jun–Oct, 60% dry season Nov–May) from the
 * start of the work through RAIN_AFTER_HOURS after its end, and looks for a
 * dry, open hour on the same date.
 *
 * It only tells. Each wet visit gets ONE admin notification on the 'schedule'
 * channel, through raiseAdminAlert (docs/admin-notifications.md), naming the
 * chance and the dry hour it found; the link opens the visit, where a person
 * moves it with Quick Move. Nothing is moved and no customer is texted.
 *
 * Noise limits: outdoor work only; wet season (Jun–Oct) keeps MOVE_PCT (70%) above
 * the booking ranking's RAIN_PCT (in summer most afternoons read 60%), while dry
 * season (Nov–May) lowers non-thunder alerts to DRY_SEASON_MOVE_PCT (60%) to catch
 * winter rain without lightning; one notice per
 * visit at a given date and start (dedupeKey), so a forecast that goes back
 * and forth never rings twice while the notice stands; every run closes the
 * notices whose visit is no longer wet at that slot; at most MAX_NOTICES_PER_DAY new notices a day; a visit that starts within LEAD_MINUTES is
 * left to storm-watch.js, which nudges the technician. Never throws.
 */
const logger = require('../logger');
const {
  rainFitFor, rainAfterHoursFor, normalizeAfterHours, rainClassOf, withCatalogKeys, inRainHorizon,
  RAIN_AFTER_HOURS, RAIN_DAYS,
} = require('../scheduling/rain-fit');
const { fetchHourlyObs, liveRainAt } = require('../scheduling/work-hour-rain');
const { etParts, etDateString, addETDays, parseETDateTime, formatETTime, dateOnlyString, etCalendarDayOf } = require('../../utils/datetime-et');
const { addDateOnlyDays } = require('../../utils/date-only');

const GATE = 'GATE_AUTO_DISPATCH_RAIN_PASS';
const KEY_PREFIX = 'rain-pass:';
// A visit is wet at MOVE_PCT (70%) in Florida wet season (Jun–Oct) and DRY_SEASON_MOVE_PCT (60%) in dry season
// (Nov–May, owner 2026-12-02); a target hour is dry below DRY_PCT.
// Thunder/lightning triggers a move at THUNDER_MOVE_PCT (50%) and disqualifies candidate dry slots at THUNDER_DRY_PCT (40%).
const MOVE_PCT = 70;
const DRY_SEASON_MOVE_PCT = 60;
const WET_SEASON_MONTHS = new Set([6, 7, 8, 9, 10]);
const DRY_PCT = 40;
const THUNDER_MOVE_PCT = 50;
const THUNDER_DRY_PCT = 40;
const LEAD_MINUTES = 120;
// Consolidated per-tech morning alerts fire 1h before a tech's first wet stop today (so an 8 AM stop rings at 7 AM);
// today's stops stay visible inside that 1h window down to 30 min before start so the morning bell never drops them.
const CONSOLIDATED_TODAY_LEAD_MINUTES = 30;
const FIRST_STOP_LEAD_MINUTES = 60;
// docs/admin-notifications.md section 3: at most this many new notices an ET
// day, over every run of that day. The rest ring on a later day's run; a
// standing notice never uses the budget.
const MAX_NOTICES_PER_DAY = 10;
// 'rescheduled' rows wait for a new place: their date and window are stale.
// A NULL status is a live row too (rebooker.js, visit-groups.js).
const LIVE_STATUSES = ['pending', 'confirmed'];
// What the route model reads to build a physical stop and its minutes (the
// arrival-route.js column list: sequence, premise identity, planning-minute
// inputs), plus what this pass reads itself.
const VISIT_COLUMNS = ['id', 'customer_id', 'technician_id', 'scheduled_date', 'window_start', 'window_end',
  'estimated_duration_minutes', 'status', 'route_order', 'created_at', 'visit_id', 'time_window',
  'service_type', 'service_id', 'source_estimate_id',
  'service_address_line1', 'service_address_line2', 'service_address_city', 'service_address_zip',
  'reservation_service_mix', 'reservation_policy_version', 'is_recurring', 'is_callback', 'followup_included', 'notes',
  'property_id', 'lat', 'lng', 'service_key_snapshot'];

const toMin = (hhmm) => {
  const m = /^(\d{1,2}):(\d{2})/.exec(String(hhmm || ''));
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
};
const toHHMM = (min) => `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;
// The forecast, from the free NWS feed only (owner 2026-11-26): the booking
// pages' boundedHourlyRain gives NWS 1.2 s and then falls back to the paid
// Open-Meteo key, which an hourly cron with no one waiting must never spend.
// The patient NWS read (getNwsHourlyRainPatient: long wait, one retry, shared
// with both rain records). An area still unread is null, which the verdict
// reads as no_forecast: never dry. One read per forecast area (the NWS grid,
// 2 decimals) per run, a failed one included.
// NWS down: after this many areas stay unread in one run, the rest of the run
// makes no more NWS fetches (a fresh cached NWS answer is still used; else
// no_forecast), so an outage cannot hold the hourly run for 20 s per area.
const NWS_MAX_FAILED_AREAS = 2;
const areaKey = (lat, lng) => `${Number(lat).toFixed(2)},${Number(lng).toFixed(2)}`;

// Primary: patient NWS (10 s wait, one retry). Fallback: Open-Meteo Standard backup when NWS fails both tries.
// After NWS_MAX_FAILED_AREAS areas fail NWS in a single run, remaining areas check cached NWS first and then
// go straight to Open-Meteo backup so an NWS outage neither stalls nor blinds the hourly run.
function nwsOnlyReader(read, backup) {
  const reads = new Map();
  let failed = 0;
  const wf = require('../weather-forecast');
  const backupFn = backup !== undefined
    ? backup
    : (typeof wf.getOpenMeteoHourlyBackup === 'function' ? (lat, lng) => wf.getOpenMeteoHourlyBackup(lat, lng) : null);
  const runBackup = (lat, lng) => (backupFn
    ? Promise.resolve().then(() => backupFn(lat, lng)).catch(() => null).then((h) => h || null)
    : Promise.resolve(null));
  const twice = (lat, lng) => wf.getNwsHourlyRainPatient(lat, lng, { read, backup: null })
    .then((hours) => {
      if (hours) return hours;
      failed += 1;
      return runBackup(lat, lng);
    });
  return (lat, lng) => {
    const key = areaKey(lat, lng);
    if (!reads.has(key)) {
      reads.set(key, failed >= NWS_MAX_FAILED_AREAS
        ? Promise.resolve().then(() => read(lat, lng, { cacheOnly: true })).catch(() => null).then((hours) => hours || runBackup(lat, lng))
        : twice(lat, lng));
    }
    return reads.get(key);
  };
}

// A DATE column arrives as a Date at UTC midnight: its calendar date, not its ET day.
const dateOnly = (value) => String(dateOnlyString(value) || '');

// Florida wet season (Jun–Oct) keeps MOVE_PCT (70%) so routine summer afternoons do not spam alerts;
// dry season (Nov–May) lowers non-thunder alerts to DRY_SEASON_MOVE_PCT (60%) to catch winter rain without lightning.
function movePctForDate(date) {
  if (!date || (date instanceof Date && Number.isNaN(Number(date)))) return MOVE_PCT;
  const iso = date instanceof Date ? etCalendarDayOf(date) : dateOnly(date);
  const match = /^\d{4}-(0[1-9]|1[0-2])-\d{2}$/.exec(iso);
  if (!match) return MOVE_PCT;
  return WET_SEASON_MONTHS.has(Number(match[1])) ? MOVE_PCT : DRY_SEASON_MOVE_PCT;
}

const HOUR_MS = 60 * 60 * 1000;

function hourStartMs(h) {
  const raw = String(h?.startTime || '');
  if (!raw) return NaN;
  if (/[zZ]|[+-]\d{2}:?\d{2}$/.test(raw)) return Date.parse(raw);
  const dt = parseETDateTime(raw.slice(0, 16));
  return dt ? dt.getTime() : NaN;
}

function dateMinToEpochMs(date, totalMin) {
  const dayOffset = Math.floor(totalMin / 1440);
  const rem = ((totalMin % 1440) + 1440) % 1440;
  const slotDate = dayOffset === 0 ? date : addDateOnlyDays(date, dayOffset);
  const hh = String(Math.floor(rem / 60)).padStart(2, '0');
  const mm = String(rem % 60).padStart(2, '0');
  const dt = parseETDateTime(`${slotDate}T${hh}:${mm}`);
  return dt ? dt.getTime() : null;
}

const HOURLY_INDEX_CACHE = new WeakMap();

function getHourlyIndex(hourly) {
  let cached = HOURLY_INDEX_CACHE.get(hourly);
  if (cached) return cached;
  const byMs = new Map();
  const byKey = new Map();
  let hasDupKey = false;
  for (const h of hourly) {
    const t = hourStartMs(h);
    if (Number.isFinite(t)) byMs.set(t, h);
    const k = String(h?.startTime || '').slice(0, 13);
    if (byKey.has(k)) hasDupKey = true;
    byKey.set(k, h);
  }
  cached = { byMs, byKey, hasDupKey };
  HOURLY_INDEX_CACHE.set(hourly, cached);
  return cached;
}

function collectSpanHours(hourly, date, startMin, endMin, safeAfter) {
  const slots = [];
  const { byMs, byKey, hasDupKey } = getHourlyIndex(hourly);
  const startMs = dateMinToEpochMs(date, Math.floor(startMin / 60) * 60);
  const endBaseMs = dateMinToEpochMs(date, endMin);
  const endMs = endBaseMs != null ? endBaseMs + safeAfter * HOUR_MS : null;
  if (hasDupKey || endMin + safeAfter * 60 > 24 * 60 || startMin < 4 * 60) {
    if (startMs == null || endMs == null) return null;
    for (let t = startMs; t < endMs; t += HOUR_MS) slots.push(byMs.get(t) || null);
    return { slots, startMs, endMs };
  }
  const lastMin = endMin + safeAfter * 60;
  for (let m = Math.floor(startMin / 60) * 60; m < lastMin; m += 60) {
    const key = `${date}T${String(Math.floor(m / 60)).padStart(2, '0')}`;
    slots.push(byKey.get(key) || null);
  }
  return { slots, startMs, endMs };
}

function evaluateCollectedSpan(collected, thunderMinPct = null, parseThunder = null) {
  let peak = null;
  let complete = Boolean(collected);
  let hasThunder = false;
  for (const hour of collected?.slots || []) {
    if (!hour || !Number.isFinite(hour.rainChance)) {
      complete = false;
    } else {
      if (peak == null || hour.rainChance > peak) peak = hour.rainChance;
      if (parseThunder && thunderMinPct != null && hour.rainChance >= thunderMinPct
        && (hour.hasThunder === true || parseThunder(hour.shortForecast))) {
        hasThunder = true;
      }
    }
  }
  return { peak, complete, hasThunder };
}

// The chance for every elapsed hour from `startMin` through `afterHours` (default RAIN_AFTER_HOURS) after
// `endMin` (using UTC epoch steps across midnight & ET DST changes): { peak, complete }.
function spanRain(hourly, date, startMin, endMin, { afterHours = RAIN_AFTER_HOURS } = {}) {
  if (!Array.isArray(hourly)) return { peak: null, complete: false };
  const safeAfter = Number.isFinite(Number(afterHours)) && Number(afterHours) >= 0 ? Number(afterHours) : RAIN_AFTER_HOURS;
  const { peak, complete } = evaluateCollectedSpan(collectSpanHours(hourly, date, startMin, endMin, safeAfter));
  return { peak, complete };
}

function classifySpanAlerts(alerts, wf, startMs, endMs) {
  const overlaps = typeof wf.alertOverlapsWindow === 'function' && startMs != null && endMs != null
    ? (a) => wf.alertOverlapsWindow(a, startMs, endMs)
    : () => true;
  const active = (Array.isArray(alerts) ? alerts : []).filter(overlaps);
  return {
    severeAlerts: active.filter((a) => a.moveTrigger === true),
    advisories: active.filter((a) => a.category === 'heat_advisory' || a.category === 'wind_advisory'),
  };
}

// Companion storm/hazard check over the same elapsed span (owner ruling 2026-11-26):
//   - Move triggers: rain >= movePctForDate(date) (checked by caller), thunder/lightning (hasThunder && PoP >= thunderMinPct),
//     or an active NWS Tropical Storm / Hurricane / Severe Thunderstorm / Tornado / Flash Flood alert overlapping the span.
//   - Alert-only: Heat / Wind advisories are returned in `advisories` and NEVER set `wetByStorm`.
function spanStorm(hourly, date, startMin, endMin, alerts = null, { thunderMinPct = THUNDER_MOVE_PCT, afterHours = RAIN_AFTER_HOURS } = {}) {
  const safeAfter = Number.isFinite(Number(afterHours)) && Number(afterHours) >= 0 ? Number(afterHours) : RAIN_AFTER_HOURS;
  const wf = require('../weather-forecast');
  const parseThunder = typeof wf.parseHasThunder === 'function' ? wf.parseHasThunder : () => false;
  const collected = Array.isArray(hourly) ? collectSpanHours(hourly, date, startMin, endMin, safeAfter) : null;
  const { peak, complete, hasThunder } = evaluateCollectedSpan(collected, thunderMinPct, parseThunder);
  const startMs = collected?.startMs ?? dateMinToEpochMs(date, Math.floor(startMin / 60) * 60);
  const endBaseMs = collected ? null : dateMinToEpochMs(date, endMin);
  const endMs = collected?.endMs ?? (endBaseMs != null ? endBaseMs + safeAfter * HOUR_MS : null);
  const { severeAlerts, advisories } = classifySpanAlerts(alerts, wf, startMs, endMs);
  const wetByStorm = severeAlerts.length > 0 || hasThunder;
  const stormLabel = severeAlerts.length > 0 ? severeAlerts[0].event : (hasThunder ? 'thunderstorms' : null);
  return { peak, complete, hasThunder, severeAlerts, advisories, wetByStorm, stormLabel };
}

// Per-area free NWS active alerts reader (fail-open, zero paid calls, zero throw).
function nwsAlertsReader(readAlerts) {
  const reads = new Map();
  return (lat, lng) => {
    const key = areaKey(lat, lng);
    if (!reads.has(key)) {
      reads.set(key, Promise.resolve().then(() => readAlerts(lat, lng)).catch(() => null).then((a) => (Array.isArray(a) ? a : [])));
    }
    return reads.get(key);
  };
}

// The starts a stop could move to on its own date, on the hour from the day's
// start: [{ own, start, end }], where `own` is the stop's own (anchor) start and
// `start`..`end` its whole span (members that work before the anchor included).
// A start is a candidate when the whole span fits inside the day (duration
// limit), the stop's own start is not before `earliestMin` (a notice's lead
// time for today), and it is not the stop's current start. The one walk for
// dryStart here and for the schedule rain record's later-only search.
function candidateStarts({ reach, earliestMin, dayStartMin, dayEndMin }) {
  const before = reach.ownStartMin - reach.startMin;
  const length = reach.endMin - reach.startMin;
  const out = [];
  for (let own = dayStartMin; own + 60 <= dayEndMin; own += 60) {
    const start = own - before;
    if (own === reach.ownStartMin || start < dayStartMin || start + length > dayEndMin || own < earliestMin) continue;
    out.push({ own, start, end: start + length });
  }
  return out;
}

// The dry, open start on the same date that is nearest the visit's own
// start, or null. Dry: every hour of the moved stop and its drying time
// reads below DRY_PCT. Open: no other stop of that technician overlaps it.
// Today's targets start at least LEAD_MINUTES from now.
function dryStart({ hourly, alerts = null, date, reach, isFree, earliestMin, dayStartMin, dayEndMin, afterHours = RAIN_AFTER_HOURS }) {
  let best = null;
  for (const { own, start, end } of candidateStarts({ reach, earliestMin, dayStartMin, dayEndMin })) {
    const storm = spanStorm(hourly, date, start, end, alerts, { thunderMinPct: THUNDER_DRY_PCT, afterHours });
    if (!storm.complete || storm.peak >= DRY_PCT || storm.wetByStorm || !isFree(start, end)) continue;
    if (best == null || Math.abs(own - reach.ownStartMin) < Math.abs(best - reach.ownStartMin)) best = own;
  }
  return best;
}

// Live visits on the dates the forecast can read, one row per stop: services
// that share a stop (visit_id) move as one. Only these live rows and their
// add-ons make the stop: a parked or closed sibling is not work at it.
async function loadStops(db, from, to) {
  const rows = await db('scheduled_services')
    .whereBetween('scheduled_date', [from, to])
    .where((q) => q.whereNull('status').orWhereIn('status', LIVE_STATUSES))
    .whereNotNull('customer_id')
    .whereNotNull('window_start')
    .select(...VISIT_COLUMNS)
    .orderBy(['scheduled_date', 'window_start', 'id']);
  const ids = rows.map((row) => row.id);
  const addOns = ids.length
    ? await db('scheduled_service_addons').whereIn('scheduled_service_id', ids)
      .select('scheduled_service_id', 'service_name', 'service_key_snapshot')
    : [];
  const points = ids.length ? await loadPoints(db, ids) : new Map();
  return groupStops(rows.map((row) => ({ ...row, point: points.get(String(row.id)) || null })), addOns);
}

// Where each visit's work happens, for the forecast. Each candidate is a
// whole pair with its OWN ZIP (the area check's evidence), never one axis or
// a ZIP borrowed from another source; a missing or zero axis is no point
// (geocoder-service-locations.js reads a zero the same way):
//   1. the point stamped on the visit, with the stamped ZIP;
//   2. else its linked property's point and ZIP, only while the property's
//      address still matches the visit's stamped address (the stamp is what
//      was agreed for this visit; a property can be edited or merged later);
//   3. else, for a visit with NO property link, the customer's primary home
//      and ZIP, only while the stamped address does not diverge from it (the
//      guard of scheduling/day-stops.js guardedCoordSelects). A visit linked
//      to a property never takes the primary home: it may be another house.
// Kept apart from the rows' own lat / lng, which the route model reads as stamped.
async function loadPoints(db, ids) {
  const { stampedDivergesSql } = require('../stamped-address');
  const guarded = (alias, column) => db.raw(
    `CASE WHEN NOT ${stampedDivergesSql('scheduled_services', alias)} THEN ${alias}.${column} END as ${alias === 'customers' ? 'customer' : 'property'}_${column === 'latitude' ? 'lat' : column === 'longitude' ? 'lng' : 'zip'}`,
  );
  const rows = await db('scheduled_services')
    .leftJoin('customers', 'scheduled_services.customer_id', 'customers.id')
    .leftJoin('customer_properties', 'scheduled_services.property_id', 'customer_properties.id')
    .whereIn('scheduled_services.id', ids)
    .select('scheduled_services.id', 'scheduled_services.property_id',
      'scheduled_services.lat as stamped_lat', 'scheduled_services.lng as stamped_lng', 'scheduled_services.service_address_zip as stamped_zip',
      guarded('customer_properties', 'latitude'), guarded('customer_properties', 'longitude'), guarded('customer_properties', 'zip'),
      guarded('customers', 'latitude'), guarded('customers', 'longitude'), guarded('customers', 'zip'));
  return new Map(rows.map((row) => [String(row.id), pickPoint(row)]));
}

function pickPoint(row) {
  const pair = (lat, lng, zip) => {
    const point = { lat: Number(lat), lng: Number(lng), zip: zip || null };
    return lat != null && lng != null && Number.isFinite(point.lat) && Number.isFinite(point.lng) && point.lat !== 0 && point.lng !== 0 ? point : null;
  };
  return pair(row.stamped_lat, row.stamped_lng, row.stamped_zip)
    || pair(row.property_lat, row.property_lng, row.property_zip)
    || (row.property_id == null ? pair(row.customer_lat, row.customer_lng, row.customer_zip) : null);
}

// A point inside the service area, or null. The full check: a point in the
// excluded inland part of the box counts only with a ZIP the area serves.
function areaPoint(point) {
  if (!point || !Number.isFinite(point.lat) || !Number.isFinite(point.lng)) return null;
  return require('../service-area').isInServiceAreaBox(point.lat, point.lng, { zip: point.zip }) ? point : null;
}

// The day's rows as PHYSICAL stops, by the route model's own rule
// (route-model.js physicalStops): a visit_id group is one stop with its
// members' minutes added together, a legacy co-visit (same customer, window,
// premise and point, no visit_id) is one stop without a phantom hour, and
// each stop's minutes come from the route's duration rule. This pass adds
// only what it needs on top: every member's id and services, and the stop's
// reach on the clock.
function groupStops(rows, addOns = []) {
  const { physicalStops, stopPlanningMinutes } = require('./route-model');
  const days = new Map();
  for (const row of rows) {
    if (toMin(row.window_start) == null) continue;
    const key = `${dateOnly(row.scheduled_date)}|${row.technician_id || ''}`;
    if (!days.has(key)) days.set(key, []);
    days.get(key).push(row);
  }
  const servicesOf = (row) => [
    { name: row.service_type, serviceKey: row.service_key_snapshot || null },
    ...addOns.filter((a) => String(a.scheduled_service_id) === String(row.id))
      .map((a) => ({ name: a.service_name, serviceKey: a.service_key_snapshot || null })),
  ];
  const stops = [];
  for (const dayRows of days.values()) {
    const byId = new Map(dayRows.map((row) => [String(row.id), row]));
    for (const unit of physicalStops(dayRows)) {
      // The model names every row a stop stands for: a group's members, or
      // the rows it folded into a co-visit.
      const members = (unit.memberIds || unit.coIds).map((id) => byId.get(String(id))).filter(Boolean);
      // The stop's own row for the notice: its earliest member, then the
      // lowest id. Never the model's representative, which follows
      // route_order: a reorder of the day must not give the same stop a
      // second notice under another member's id.
      const anchor = [...members].sort((a, b) => toMin(a.window_start) - toMin(b.window_start) || (String(a.id) < String(b.id) ? -1 : 1))[0];
      const startMin = toMin(anchor.window_start);
      // The stop's minutes from its start, and never before a later member's own work is done.
      const endMin = Math.max(startMin + unit.minutes, ...members.map((m) => toMin(m.window_start) + stopPlanningMinutes(m)));
      stops.push({
        ...anchor,
        memberIds: members.map((m) => String(m.id)).sort(),
        services: members.flatMap(servicesOf),
        reach: { startMin, endMin: Math.min(24 * 60, endMin), ownStartMin: startMin },
      });
    }
  }
  return stops;
}

function buildWetStopVerdict({ storm, liveObs, peak, movePct = MOVE_PCT, work, proposal, afterHours, advisoryFields }) {
  const wetByObserved = Boolean(liveObs && liveObs.wet === true);
  const observedLabel = wetByObserved
    ? (liveObs.thunder
      ? `observed thunderstorm at ${liveObs.station || 'airport'}`
      : `observed rain (${liveObs.inches}" at ${liveObs.station || 'airport'})`)
    : null;
  const stormLabel = storm.stormLabel || observedLabel;
  const optionalStorm = Object.fromEntries([
    ['stormLabel', stormLabel],
    ['hasThunder', storm.hasThunder || Boolean(liveObs && liveObs.thunder)],
    ['severeAlerts', storm.severeAlerts.length ? storm.severeAlerts.map((a) => a.event) : null],
    ['observedInches', wetByObserved ? liveObs.inches : null],
    ['observedStation', wetByObserved ? liveObs.station : null],
  ].filter(([, v]) => Boolean(v)));
  const wetReason = wetByObserved && !storm.wetByStorm && !(peak >= movePct)
    ? 'observed_rain'
    : (storm.wetByStorm && !(peak >= movePct) ? 'storm' : 'wet');
  return {
    wet: true,
    reason: wetReason,
    peak,
    work,
    afterHours,
    proposal: proposal == null ? null : toHHMM(proposal),
    ...optionalStorm,
    ...advisoryFields,
  };
}

// Live airport ASOS observations reflect the current and previous hour only,
// so observed rain overrides only imminent visits (within 3h of start), never
// a dry afternoon stop hours later.
const OBSERVED_RAIN_LEAD_MINUTES = 180;

function observedRainForStop(date, today, reach, nowMin, ctx, point) {
  if (date !== today || !ctx.observedToday) return null;
  if (reach.ownStartMin > nowMin + OBSERVED_RAIN_LEAD_MINUTES) return null;
  return liveRainAt(ctx.observedToday, point, ctx.nowHour);
}

function proposalFloorForStop(earliestMin, nowMin, liveObs) {
  if (liveObs && liveObs.wet === true) {
    return Math.max(earliestMin, nowMin + OBSERVED_RAIN_LEAD_MINUTES + 1);
  }
  return earliestMin;
}

// One stop's verdict: { wet: false, reason } or { wet: true, peak, proposal }.
async function judgeStop(visit, ctx) {
  const { db, deps, today, nowMin, occupancy, day } = ctx;
  const date = dateOnly(visit.scheduled_date);
  if (!inRainHorizon(date, today)) return { wet: false, reason: 'past_horizon' };
  const services = await (deps.withCatalogKeys || withCatalogKeys)(visit.services, db, { gate: deps.catalogGate === undefined ? GATE : deps.catalogGate });
  if (rainFitFor(services) !== 'avoid') return { wet: false, reason: 'not_outdoor' };
  const outdoor = services.find((service) => rainClassOf(service) === 'outdoor');
  const work = String([outdoor?.name, outdoor, visit.service_type, 'visit'].find((v) => v != null));
  const afterHours = rainAfterHoursFor(services);
  const { reach } = visit;
  const earliestMin = date === today ? nowMin + (deps.leadMinutes ?? LEAD_MINUTES) : 0;
  if (reach.ownStartMin < earliestMin) return { wet: false, reason: 'too_soon' };
  const point = areaPoint(visit.point);
  if (!point) return { wet: false, reason: 'no_point' };
  const hourly = await ctx.readHourly(point.lat, point.lng);
  const alerts = ctx.readAlerts ? await ctx.readAlerts(point.lat, point.lng) : [];
  const storm = spanStorm(hourly, date, reach.startMin, reach.endMin, alerts, { afterHours });
  const { peak, complete } = storm;
  const advisoryFields = storm.advisories.length ? { advisories: storm.advisories.map((a) => ({ event: a.event, category: a.category })) } : {};
  const movePct = movePctForDate(date);
  const liveObs = observedRainForStop(date, today, reach, nowMin, ctx, point);
  if (!storm.wetByStorm && !(liveObs && liveObs.wet === true)) {
    if (peak == null) return { wet: false, reason: 'no_forecast', afterHours, ...advisoryFields };
    if (peak < movePct) return { wet: false, reason: 'not_wet', peak, dry: complete, afterHours, ...advisoryFields };
  }
  const isFree = (startMin, endMin) => !occupancy.conflicts(visit, date, startMin, endMin);
  const proposal = dryStart({
    hourly, alerts, date, reach, isFree, afterHours,
    earliestMin: proposalFloorForStop(earliestMin, nowMin, liveObs),
    dayStartMin: day.startMin, dayEndMin: day.endMin,
  });
  return buildWetStopVerdict({ storm, liveObs, peak, movePct, work, proposal, afterHours, advisoryFields });
}

// The technician's other stops, from Rain Out's own occupancy probe (the one
// the Quick Move sheet warns with). A failed read answers "not free": the
// pass then names no hour rather than one it could not check.
async function loadDayOccupancy(from, to, deps) {
  try {
    const RainOut = deps.rainOut || require('../rain-out');
    const snapshot = await RainOut.loadOccupancy({ dateFrom: from, dateTo: to });
    return {
      conflicts: (visit, date, startMin, endMin) => RainOut.conflictsForTarget(
        snapshot, visit.id, date, { start: toHHMM(startMin), end: toHHMM(endMin) },
        { excludeServiceIds: visit.memberIds, technicianId: visit.technician_id },
      ).length > 0,
    };
  } catch (err) {
    logger.warn(`[rain-pass] occupancy read failed (no hour proposed): ${err.message}`);
    return { conflicts: () => true };
  }
}

function serviceDay(deps) {
  const { DAY_START_HOUR, DAY_END_HOUR } = deps.dayHours || require('../scheduling/find-time');
  return { startMin: DAY_START_HOUR * 60, endMin: DAY_END_HOUR * 60 };
}

/**
 * Read-only: every stop on the forecast dates with its verdict. Wet stops
 * first, highest chance first. `deps` stand in for the reads in unit tests.
 */
async function planRainPass({ now = new Date(), db, deps = {} } = {}) {
  const today = etDateString(now);
  const last = etDateString(addETDays(parseETDateTime(`${today}T12:00`), RAIN_DAYS - 1));
  const parts = etParts(now);
  const stops = await (deps.loadStops || loadStops)(db, today, last);
  const wf = require('../weather-forecast');
  const defaultAlertRead = typeof wf.getNwsActiveAlerts === 'function'
    ? (lat, lng) => wf.getNwsActiveAlerts(lat, lng, { fetchTimeoutMs: wf.NWS_PATIENT_WAIT_MS || 10000 })
    : null;
  const hasTodayStop = stops.some((s) => dateOnly(s.scheduled_date) === today);
  const readObservedToday = () => {
    if (!hasTodayStop || deps.useObservedRain !== true || deps.observedRain === null) return Promise.resolve(null);
    const fn = deps.observedRain || ((d) => fetchHourlyObs(d, { includeSpeci: true }));
    return Promise.resolve().then(() => fn(today)).catch(() => null);
  };
  const [observedToday, occupancy] = await Promise.all([readObservedToday(), loadDayOccupancy(today, last, deps)]);
  const ctx = {
    db, deps: deps, today, nowMin: parts.hour * 60 + parts.minute, nowHour: parts.hour, observedToday,
    // A caller's own reader (the schedule rain record) is asked as before; default is NWS primary + Open-Meteo backup.
    readHourly: deps.hourlyRain
      ? (lat, lng) => deps.hourlyRain(lat, lng, true)
      : nwsOnlyReader(deps.nwsHourlyRain || ((...args) => require('../weather-forecast').getNwsHourlyRain(...args)), deps.hourlyBackup),
    readAlerts: deps.activeAlerts
      ? nwsAlertsReader(deps.activeAlerts)
      : (defaultAlertRead ? nwsAlertsReader(defaultAlertRead) : async () => []),
    occupancy, day: serviceDay(deps),
  };
  const rows = [];
  for (const visit of stops) {
    let verdict;
    try {
      verdict = await judgeStop(visit, ctx);
    } catch (err) {
      logger.warn(`[rain-pass] visit ${visit.id} skipped: ${err.message}`);
      verdict = { wet: false, reason: 'error' };
    }
    rows.push({ visit, date: dateOnly(visit.scheduled_date), start: String(visit.window_start).slice(0, 5), ...verdict });
  }
  return rows.sort((a, b) => Number(b.wet) - Number(a.wet) || (b.peak ?? 0) - (a.peak ?? 0));
}

// The keys of the notices this pass rang today (ET), first rings and
// comebacks alike: each ring stamps its ET day on the row (`rang_on`; a
// comeback keeps the row's created_at, so that cannot tell). A notice rings
// at most once a day (ringWet), so the size of this set is the day's rings.
async function keysRungToday(db, now) {
  const rows = await db('notifications').where({ recipient_type: 'admin' })
    .whereRaw("starts_with(metadata->>'dedupeKey', ?)", [KEY_PREFIX])
    .whereRaw("metadata->>'rang_on' = ?", [etDateString(now)])
    .select(db.raw("metadata->>'dedupeKey' as dedupe_key"));
  return rows.map((row) => row.dedupe_key);
}

// One key per physical stop at a date and start (legacy per-stop key) and one consolidated key per tech-day.
const noticeKey = (row) => `${KEY_PREFIX}${row.visit.visit_id || row.visit.id}:${row.date}:${row.start}`;
const techNoticeKey = (row) => `${KEY_PREFIX}tech:${row.visit.technician_id || 'unassigned'}:${row.date}`;

async function lookupTechName(db, techId, deps) {
  if (!techId) return null;
  if (deps.techName) return deps.techName(techId);
  try {
    const row = await db('technicians').where({ id: techId }).first('name');
    return row?.name ? String(row.name).trim().split(/\s+/)[0] : null;
  } catch {
    return null;
  }
}

function summarizeGroupWeather(group) {
  const peak = group.reduce((m, r) => (r.peak != null && (m == null || r.peak > m) ? r.peak : m), null);
  const stormRow = group.find((r) => r.stormLabel);
  const dryCount = group.filter((r) => r.proposal).length;
  const weatherDesc = stormRow
    ? `${stormRow.stormLabel}${peak != null ? ` (${peak}% rain)` : ''}`
    : `${peak ?? 0}% rain`;
  const dryDesc = dryCount === group.length
    ? 'dry open hours available'
    : (dryCount > 0 ? `${dryCount} of ${group.length} have dry open hours` : 'no dry open hours that day');
  return { peak, weatherDesc, dryDesc, stormRow };
}

async function sendTechDayNotice(group, { db, deps, reopen = null, now = new Date() }) {
  const { raiseAdminAlert, cutAtWord, MAX_WHY_CHARS } = require('../admin-alert-compose');
  const { lookupCustomerName } = require('../admin-alert-names');
  const sorted = [...group].sort((a, b) => (toMin(a.start) ?? 0) - (toMin(b.start) ?? 0));
  const first = sorted[0];
  const { date } = first;
  const techId = first.visit.technician_id || null;
  const techName = await lookupTechName(db, techId, deps);
  const at = parseETDateTime(`${date}T${first.start}`);
  const spokenDay = at.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'America/New_York' }).replace(',', '');
  const { peak, weatherDesc, dryDesc, stormRow } = summarizeGroupWeather(sorted);
  const who = techName ? `${techName}'s ` : '';
  const action = sorted.length === 1
    ? `move ${who}wet visit (${spokenDay})`
    : `move ${who}${sorted.length} wet stops (${spokenDay})`;
  const why = cutAtWord(`${spokenDay} from ${formatETTime(at)}: ${weatherDesc}; ${dryDesc}.`, MAX_WHY_CHARS);
  const stopLines = await Promise.all(sorted.map(async (r) => {
    const cust = await (deps.customerName || lookupCustomerName)(db, r.visit.customer_id);
    const slot = formatETTime(parseETDateTime(`${r.date}T${r.start}`));
    const dry = r.proposal ? `dry ${formatETTime(parseETDateTime(`${r.date}T${r.proposal}`))}` : 'no dry hour';
    return `- ${slot} ${cust || 'Customer'} (${r.work || r.visit.service_type}, ${r.stormLabel || `${r.peak}% rain`}; ${dry})`;
  }));
  const link = sorted.length === 1
    ? `/admin/dispatch?tab=schedule&date=${encodeURIComponent(date)}&appointment=${encodeURIComponent(first.visit.id)}`
    : `/admin/dispatch?tab=schedule&date=${encodeURIComponent(date)}`;
  const singleService = sorted.length === 1 ? String(first.work || first.visit.service_type || 'visit').replace(/\s+/g, ' ').trim() : null;
  const singleDry = sorted.length === 1
    ? (first.proposal ? `; ${formatETTime(parseETDateTime(`${date}T${first.proposal}`))} is dry and open` : '; no dry open hour that day')
    : null;
  const singleWhy = singleService
    ? `${cutAtWord(singleService, MAX_WHY_CHARS - (` ${spokenDay} ${formatETTime(at)} has ${weatherDesc}${singleDry}.`).length)} ${spokenDay} ${formatETTime(at)} has ${weatherDesc}${singleDry}.`
    : why;
  return (deps.raiseAdminAlert || raiseAdminAlert)(
    'schedule',
    {
      area: 'Schedule',
      action,
      why: singleWhy,
      severity: 'needs-you',
      link,
      subject: { type: 'visit', id: String(first.visit.id) },
      doneWhen: 'visit_moved_or_done',
      who: 'person',
    },
    {
      dedupeKey: techNoticeKey(first),
      refreshOnDedupe: true,
      ringOnRefresh: (_existing, meta) => meta?.autoCleared === true,
      bellDefault: true,
      ...(reopen ? { dedupeVersion: reopen } : {}),
      detail: `${techName || 'Technician'} has ${sorted.length} outdoor stop${sorted.length === 1 ? '' : 's'} in rain on ${date}:\n${stopLines.join('\n')}\nNothing was moved and no customer was texted.`,
      metadata: {
        technicianId: techId,
        scheduledServiceId: first.visit.id,
        visit_ids: sorted.map((r) => String(r.visit.id)),
        wet_count: sorted.length,
        rain_chance_pct: peak,
        scheduled_date: date,
        window_start: first.start,
        proposed_start: first.proposal,
        autoCleared: false,
        customerId: first.visit.customer_id,
        ...(stormRow?.stormLabel ? { storm_hazard: stormRow.stormLabel } : {}),
        ...(reopen ? { rang_on: etDateString(now) } : {}),
      },
    },
  );
}

// The notice, by the shared composer: the customer's name in the headline, a
// spoken day and time in the why (no ISO date), a link that opens the visit.
async function sendNotice(row, { db, deps, reopen = null, now = new Date() }) {
  const { raiseAdminAlert, cutAtWord, MAX_WHY_CHARS } = require('../admin-alert-compose');
  const { lookupCustomerName, fitAction } = require('../admin-alert-names');
  const { visit, date, start, peak, proposal } = row;
  const name = await (deps.customerName || lookupCustomerName)(db, visit.customer_id);
  const at = parseETDateTime(`${date}T${start}`);
  const spokenDay = at.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'America/New_York' }).replace(',', '');
  const service = String(row.work || visit.service_type || 'visit').replace(/\s+/g, ' ').trim();
  const dry = proposal ? `; ${formatETTime(parseETDateTime(`${date}T${proposal}`))} is dry and open` : '; no dry open hour that day';
  const afterHours = normalizeAfterHours(row.afterHours);
  const [weatherDesc, weatherDetail] = row.stormLabel
    ? [
        `${row.stormLabel}${peak != null ? ` (${peak}% rain)` : ''}`,
        `Forecast / NWS alert: ${row.stormLabel}${peak != null ? ` (${peak}% hourly rain chance)` : ''} across the visit span through ${afterHours} hours after it ends. `,
      ]
    : [
        `${peak}% rain`,
        `Hourly chance of rain reaches ${peak}% from the visit start through ${afterHours} hours after it ends. `,
      ];
  const tail = ` ${spokenDay} ${formatETTime(at)} has ${weatherDesc}${dry}.`;
  const stormMeta = Object.fromEntries([
    ['storm_hazard', row.stormLabel],
    ['severe_alerts', row.severeAlerts?.length ? row.severeAlerts : null],
    ['has_thunder', row.hasThunder],
    ['rang_on', reopen ? etDateString(now) : null],
  ].filter(([, v]) => Boolean(v)));
  return (deps.raiseAdminAlert || raiseAdminAlert)(
    'schedule',
    {
      area: 'Schedule',
      action: name
        ? fitAction('Schedule', name, [(who) => `move ${who}'s visit out of rain`, (who) => `check ${who}'s visit for rain`, (who) => `check ${who}'s visit`])
        : 'move a visit out of rain',
      // The service name gives up characters first; the day, time, chance and dry hour stay.
      why: `${cutAtWord(service, MAX_WHY_CHARS - tail.length)}${tail}`,
      severity: 'needs-you',
      link: `/admin/dispatch?tab=schedule&date=${encodeURIComponent(date)}&appointment=${encodeURIComponent(visit.id)}`,
      subject: { type: 'visit', id: String(visit.id) },
      doneWhen: 'visit_moved_or_done',
      who: 'person',
    },
    {
      // One notice per visit at this date and start: it rings once. A later
      // run that reads another chance or another dry hour rewrites the
      // standing notice without ringing, so the office never acts on an
      // hour that has since turned wet or been taken.
      dedupeKey: noticeKey(row),
      refreshOnDedupe: true,
      // The one refresh that rings: a notice this pass closed, and whose
      // visit sits in rain at this slot again. `reopen` (set only for a key
      // with no standing notice) makes that refresh happen even when the
      // chance and the dry hour read the same as before.
      ringOnRefresh: (_existing, meta) => meta?.autoCleared === true,
      // Rings unless the owner turned the schedule category off (admin bell policy).
      bellDefault: true,
      ...(reopen ? { dedupeVersion: reopen } : {}),
      detail: `${name || 'A customer'}: ${service} on ${date} at ${start}. `
        + weatherDetail
        + (proposal ? `${proposal} that day reads below ${DRY_PCT}% and no other stop is in it. ` : `No hour that day is both below ${DRY_PCT}% and open. `)
        + 'Nothing was moved and the customer was not contacted. Move it with Quick Move.',
      metadata: {
        scheduledServiceId: visit.id, rain_chance_pct: peak, scheduled_date: date, window_start: start, proposed_start: proposal, autoCleared: false,
        // The central test-account suppression reads the customer from here.
        customerId: visit.customer_id,
        // Only a call that can ring stamps rang_on; a quiet rewrite keeps the row's own.
        ...stormMeta,
      },
    },
  );
}

// A verdict that says nothing about the rain: the forecast or the visit's
// point could not be read. Such a stop keeps the notice it has.
const UNKNOWN = new Set(['no_forecast', 'no_point', 'error']);

// The pass owns its notices from first ring to close (docs/admin-notifications.md
// section 2): every standing notice whose stop is not wet now is closed. That
// covers a forecast that dried, work that is no longer outdoor, and a visit
// that is no longer on that slot at all (moved, parked, cancelled, under way,
// done, date passed). Unknown verdicts AND `too_soon` (still live/unworked
// inside the pre-start window — owner 2026-12-01) keep their standing notice
// alive instead of disappearing right as rain arrives.
async function closeSettled(rows, standing, { episodes, db, now, consolidateByTech = true, replacedTechKeys = new Set() }) {
  const unread = (row) => UNKNOWN.has(row.reason) || (row.reason === 'not_wet' && row.dry !== true);
  const keepRow = (row) => row.wet || unread(row) || row.reason === 'too_soon';
  const keptRows = rows.filter(keepRow);
  const keep = new Set(keptRows.map(consolidateByTech ? techNoticeKey : noticeKey));
  // Preserve legacy per-stop keys for too_soon, unreadable, OR wet stops whose
  // consolidated tech-day replacement was not yet written (deferred/failed).
  if (consolidateByTech) {
    for (const r of keptRows) {
      const replaced = r.wet && replacedTechKeys.has(techNoticeKey(r));
      if (!replaced) keep.add(noticeKey(r));
    }
  }
  const settled = [...standing].filter((key) => !keep.has(key));
  if (settled.length) {
    await episodes.closeAdminAlertKeys(db, settled, 'no_longer_in_rain', { now, resolution: 'Cleared: this visit is no longer outdoor work in rain at that time' });
  }
  return settled;
}

function groupWetByTechDay(wet) {
  const { isInternalTestCustomerId } = require('../internal-test-customers');
  const groups = new Map();
  for (const row of wet) {
    // Exclude internal demo accounts before consolidating so a demo visit
    // never becomes the anchor customerId and suppresses real customer alerts.
    if (isInternalTestCustomerId(row.visit?.customer_id)) continue;
    const key = techNoticeKey(row);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  return [...groups.values()];
}

async function ringPerStop(wet, standing, rungToday, { db, deps, now, budget }) {
  let noticed = 0;
  let deferred = 0;
  for (const row of wet) {
    const key = noticeKey(row);
    const isStanding = standing.has(key);
    if (!isStanding && (noticed >= budget || rungToday.has(key))) { deferred += 1; continue; }
    try {
      const result = await sendNotice(row, { db, deps, now, reopen: isStanding ? null : `run:${now.toISOString()}` });
      if (result && !result.suppressed && (!result.deduped || result.rung === true)) noticed += 1;
    } catch (err) {
      logger.warn(`[rain-pass] notice for visit ${row.visit.id} failed: ${err.message}`);
    }
  }
  return { noticed, deferred };
}

function shouldDeferTechGroup({ group, isStanding, today, nowMin, noticed, budget, rungToday, key }) {
  if (isStanding) return false;
  if (noticed >= budget || rungToday.has(key)) return true;
  if (group[0].date !== today) return false;
  const earliestMin = Math.min(...group.map((r) => toMin(r.start) ?? Infinity));
  return Number.isFinite(earliestMin) && nowMin < earliestMin - FIRST_STOP_LEAD_MINUTES;
}

// One consolidated notice per tech per wet day (owner 2026-12-01), or per-stop when
// consolidateByTech is explicitly false. On today, a tech's first bell holds until
// FIRST_STOP_LEAD_MINUTES (60 min) before their earliest wet stop so 5:30 AM runs do not buzz early.
async function ringWet(wet, standing, rungToday, { db, deps, now, consolidateByTech = true }) {
  const budget = Math.max(0, MAX_NOTICES_PER_DAY - rungToday.size);
  if (!consolidateByTech) return { ...(await ringPerStop(wet, standing, rungToday, { db, deps, now, budget })), writtenTechKeys: new Set() };
  let noticed = 0;
  let deferred = 0;
  const writtenTechKeys = new Set();
  const today = etDateString(now);
  const parts = etParts(now);
  const nowMin = parts.hour * 60 + parts.minute;
  for (const group of groupWetByTechDay(wet)) {
    const key = techNoticeKey(group[0]);
    const isStanding = standing.has(key);
    if (shouldDeferTechGroup({ group, isStanding, today, nowMin, noticed, budget, rungToday, key })) {
      deferred += 1;
      continue;
    }
    try {
      const result = await sendTechDayNotice(group, { db, deps, now, reopen: isStanding ? null : `run:${now.toISOString()}` });
      if (result && !result.suppressed) {
        writtenTechKeys.add(key);
        if (!result.deduped || result.rung === true) noticed += 1;
      }
    } catch (err) {
      logger.warn(`[rain-pass] tech-day notice ${key} failed: ${err.message}`);
    }
  }
  return { noticed, deferred, writtenTechKeys };
}

/**
 * The cron entry. Resolves to { ran, checked, wet, noticed, deferred, closed } (for logs and
 * tests); never rejects: a failed run resolves { ran: false, reason: 'error' }
 * and the scheduler turns that into a failed job.
 */
async function runRainPass({ now = new Date(), db = require('../../models/db'), deps = {} } = {}) {
  try {
    const { gateEnvValue } = require('../../config/feature-gates');
    if (!gateEnvValue(GATE)) return { ran: false, reason: 'gate_off' };
    const consolidateByTech = deps.consolidateByTech !== false;
    const planDeps = {
      ...deps,
      useObservedRain: deps.useObservedRain !== false,
      ...(consolidateByTech && deps.leadMinutes === undefined ? { leadMinutes: CONSOLIDATED_TODAY_LEAD_MINUTES } : {}),
    };
    const rows = await planRainPass({ now, db, deps: planDeps });
    const wet = rows.filter((row) => row.wet);
    const episodes = deps.episodes || require('../admin-alert-episodes');
    // Standing: every notice of this pass that it has not closed.
    const standing = new Set(await episodes.openAdminAlertKeys(db, KEY_PREFIX));
    const rungToday = new Set(wet.length ? await (deps.keysRungToday || keysRungToday)(db, now) : []);
    // Ring/refresh consolidated replacements FIRST so closeSettled only retires
    // legacy per-stop wet alerts once their consolidated replacement actually wrote.
    const { noticed, deferred, writtenTechKeys } = await ringWet(wet, standing, rungToday, { db, deps, now, consolidateByTech });
    const dried = await closeSettled(rows, standing, { episodes, db, now, consolidateByTech, replacedTechKeys: writtenTechKeys });
    if (deferred) logger.info(`[rain-pass] ${deferred} wet alert(s) held/deferred (lead-time hold, budget ${MAX_NOTICES_PER_DAY}, or already rung today)`);
    logger.info(`[rain-pass] checked=${rows.length} wet=${wet.length} noticed=${noticed} deferred=${deferred} closed=${dried.length}`);
    return { ran: true, checked: rows.length, wet: wet.length, noticed, deferred, closed: dried.length };
  } catch (err) {
    logger.warn(`[rain-pass] run skipped: ${err.message}`);
    return { ran: false, reason: 'error', error: err.message };
  }
}

// loadStops, loadPoints, spanRain, spanStorm, dryStart and serviceDay are read-only; the schedule rain record (scheduling/rain-schedule-record.js) reuses them.
module.exports = { runRainPass, planRainPass, loadStops, loadPoints, spanRain, spanStorm, dryStart, candidateStarts, serviceDay, movePctForDate, GATE, KEY_PREFIX, MOVE_PCT, DRY_SEASON_MOVE_PCT, DRY_PCT, THUNDER_MOVE_PCT, THUNDER_DRY_PCT, MAX_NOTICES_PER_DAY, CONSOLIDATED_TODAY_LEAD_MINUTES, FIRST_STOP_LEAD_MINUTES, _test: { spanRain, spanStorm, dryStart, groupStops, pickPoint, VISIT_COLUMNS, techNoticeKey, groupWetByTechDay, movePctForDate } };
