/**
 * Rain term for the 4:10 AM auto-dispatch night run (owner 2026-11-26,
 * GATE_AUTO_DISPATCH_RAIN_TERM: 'shadow' or 'true').
 *
 * The idea: an outdoor visit that sits on a forecast-wet day 3 to 6 days out
 * should drift to a drier day inside its own legal band, silently, before the
 * 72-hour reminder text.
 *
 * Mode:
 *   - 'shadow': records constraints_checked.rain_term on audit rows only, moves
 *     nothing, calls no apply.js function.
 *   - 'true': in apply mode, moves eligible non-grouped outdoor visits that did
 *     not already move in the drive-time pass to their verified 5-day drier-date
 *     slot through index.js's applyAutoDispatchMove helper, respecting
 *     maxChangesPerRun, Sunday budget, and the move proofreader.
 *   - anything else (unset, 'off'): off, byte-identical: no forecast call, no
 *     extra read, no extra audit field.
 *
 * Once per run (start): the free NWS hourly forecast is read once per forecast
 * area (scheduling/forecast-zones.js ZONE_COORDS) with getNwsHourlyRainPatient: 10 s
 * wait and one retry per area, never the paid Open-Meteo backup. An area NWS
 * does not answer is unread, and visits there get no rain term.
 *
 * Day wetness (0..1) = the mean over the work hours (DAY_OPEN..DAY_CLOSE of
 * candidate-slots.js) of clamp((chance of rain - 30) / 50, 0, 1). The nearer
 * the day, the more the forecast is trusted (LEAD_TRUST).
 *
 * Per visit (note): the run's own per-visit hook, reached only by a visit the
 * run did not already skip (the reminder-off lock, the told lock, the
 * asked-time box and every other early exit never get here). A visit whose
 * date is 3 to 6 days out, in an area with a forecast, and with wetness x
 * trust at WET_SCORE or more, and that is outdoor work (rain-fit.js rainFitFor
 * 'avoid', by catalog identity), is searched for a drier legal date:
 *   - the band, neighbour fence and freeze are the run's own: the window the
 *     run resolved (guard.window, flex-tier.js flexTierMoveWindow) and
 *     flexWindowAdmits; a second window with a 73-hour landing floor comes
 *     from the SAME flexTierMoveWindow, by moving only its `today`.
 *   - the free slot is candidate-slots.js findValidCandidateSlots with the
 *     arrival search on and no road reader: the slot finder then asks the
 *     travel source for zero paid requests (find-time.js providerTravel false
 *     -> route-optimizer.js createSchedulingTravel maxRequests 0 -> preload
 *     returns before any fetch). Same technician only.
 * Two answers are kept: with the current 5-day landing floor
 * (route-tiers.js MIN_DESTINATION_DAYS_OUT) and with a 73-hour floor (an owner
 * decision pending). A visit that shares a stop with other live visits is not verified (the
 * grouped-move guard in apply.js writes, so no apply.js function is called here): its slot is
 * recorded as a `candidate` with would_move false. A full day and an
 * unverifiable route look the same to the finder: a 'none' can hide one. Nothing changes a placement, a score, a move, a text or
 * the change cap. Every function here never throws into the run.
 */
const logger = require('../logger');
const db = require('../../models/db');
const { toDateStr, shiftDateStr } = require('./dates');
const { daysBetween, MIN_DESTINATION_DAYS_OUT } = require('./route-tiers');
const flexTier = require('./flex-tier');
const moveRules = require('./move-rules');
const { isBounceBackDate } = require('./bounce-guard');
const { DAY_OPEN, DAY_CLOSE } = require('./candidate-slots');
const { ZONE_COORDS, stopForecastZone } = require('../scheduling/forecast-zones');
const { getNwsHourlyRain, getNwsHourlyRainPatient } = require('../weather-forecast');
const { etDateString, parseETDateTime } = require('../../utils/datetime-et');

const MODE_SHADOW = 'shadow';
const MODE_LIVE = 'true';
// Days out of the forecast window the rain term looks at, and how far each lead is trusted.
const FIRST_LEAD_DAYS = 3;
const LAST_LEAD_DAYS = 6;
const LEAD_TRUST = { 3: 1.0, 4: 0.7, 5: 0.4, 6: 0.25 };
// A visit counts as on a wet day when wetness x lead trust reaches this.
const WET_SCORE = 0.35;
// A drier date must beat the current day by this much (expected wetness, below).
const DRIER_MARGIN = 0.25;
// A landing day must read this much wetter than the day the visit leaves before a move onto it is refused.
const LANDING_MARGIN = 0.1;
// A date far out is read as this much wet in the part the forecast cannot vouch for.
const PRIOR_WETNESS = 0.3;
// Chance of rain: 30% or less is dry, 80% or more is fully wet.
const POP_DRY = 30;
const POP_SPAN = 50;
// The owner's pending landing floor: the visit may land 73 hours or more from now.
const FLOOR_HOURS_PENDING = 73;
// At most this many drier-date searches per run: each is a read-only slot search.
const MAX_SEARCHES_PER_RUN = 60;
// Searches reserved for Pass-2 live refreshes in apply mode so Pass 1 cannot starve live moves.
const LIVE_REFRESH_RESERVE = 10;
// Occupancy probes asked per answer before the rest stay unverified.
const MAX_OCCUPANCY_CHECKS = 4;
// The search lifts the legacy first-80 cap (candidate-slots.js SCORE_CAP) to this; reaching it means the list may be cut.
const SEARCH_SCORE_CAP = 1000;
const HOUR_MIN = 60;
// A row that never reached the search (no forecast, dry day, indoor visit, no band) says so on both floors.
const STATUS_NOT_SEARCHED = 'not_searched';
// Closure days are read strictly once per run, this many days out from today (the widest band ends by day 13).
const CLOSURE_SPAN_DAYS = 16;

const REASONS = {
  OFF_BAND: 'out_of_forecast_range',
  NO_AREA: 'no_forecast_area',
  NO_FORECAST: 'no_forecast',
  DRY: 'dry_enough',
  INDOOR: 'not_outdoor',
  NO_BAND: 'no_flex_band',
  BUDGET: 'search_budget',
  ERROR: 'error',
  NONE: 'no_drier_date',
  CAPPED: 'uncertain_capped',
  GROUPED: 'grouped_unverified',
  OCCUPANCY: 'occupancy_unverified',
  FORECAST: 'uncertain_forecast',
  FOUND: 'drier_date_found',
  FOUND_73H: 'drier_date_only_with_73h_floor',
  FOUND_73H_UNSURE: 'drier_date_with_73h_floor_5day_uncertain',
};

// The call-time gate readers, tolerant of a suite that mocks feature-gates whole.
function modeOf() {
  const { autoDispatchRainTermMode } = require('../../config/feature-gates');
  return typeof autoDispatchRainTermMode === 'function' ? autoDispatchRainTermMode() : 'off';
}

function floor73hEnabled() {
  const { autoDispatchRainTerm73hLive } = require('../../config/feature-gates');
  return typeof autoDispatchRainTerm73hLive === 'function' && autoDispatchRainTerm73hLive() === true;
}

const MAX_CANDIDATE_SLOTS = 24;
const MAX_FALLBACK_ALTERNATES = 6;
const slotKeyOf = (slot, fallbackTechId) => `${slot.technician_id || fallbackTechId || ''}|${toDateStr(slot.date)}|${String(slot.start_time || '').slice(0, 5)}`;

const clamp01 = (n) => Math.min(1, Math.max(0, n));
const round2 = (n) => Math.round(n * 100) / 100;
const trustFor = (lead) => LEAD_TRUST[lead] || 0;

/**
 * One day's reading from an NWS hourly list: { wetness 0..1, complete }. wetness is null when
 * under half the work hours are in the list (an unread day is not a dry one); complete = every
 * work hour was read. NWS startTime carries the grid's own local hour.
 * Owner ruling 2026-11-26: hours with thunderstorms (hasThunder && PoP >= 40%) read full wetness (1.0),
 * and a day covered by an active NWS Tropical Storm / Hurricane / Severe Thunderstorm warning reads 1.0.
 */
function dayReading(hours, day, alerts = null) {
  const wf = require('../weather-forecast');
  if (Array.isArray(alerts) && alerts.length > 0 && typeof wf.alertOverlapsWindow === 'function') {
    const startDt = parseETDateTime(`${day}T${String(Math.floor(DAY_OPEN / HOUR_MIN)).padStart(2, '0')}:00`);
    const endDt = parseETDateTime(`${day}T${String(Math.floor(DAY_CLOSE / HOUR_MIN)).padStart(2, '0')}:00`);
    if (startDt && endDt && alerts.some((a) => a.moveTrigger === true && wf.alertOverlapsWindow(a, startDt.getTime(), endDt.getTime()))) {
      return { wetness: 1, complete: true };
    }
  }
  if (!Array.isArray(hours)) return { wetness: null, complete: false };
  const parseThunder = typeof wf.parseHasThunder === 'function' ? wf.parseHasThunder : () => false;
  let sum = 0;
  let read = 0;
  let total = 0;
  for (let m = DAY_OPEN; m < DAY_CLOSE; m += HOUR_MIN) {
    total += 1;
    const key = `${day}T${String(Math.floor(m / HOUR_MIN)).padStart(2, '0')}`;
    const hour = hours.find((h) => String(h && h.startTime).slice(0, 13) === key);
    if (hour && Number.isFinite(hour.rainChance)) {
      const isThunder = (hour.hasThunder === true || parseThunder(hour.shortForecast)) && hour.rainChance >= 40;
      sum += isThunder ? 1 : clamp01((hour.rainChance - POP_DRY) / POP_SPAN);
      read += 1;
    }
  }
  return { wetness: read * 2 >= total ? sum / read : null, complete: read === total };
}

const dayWetness = (hours, day) => dayReading(hours, day).wetness;

// What the forecast says about a date a candidate could land on: a dry reading
// far out is shrunk toward PRIOR_WETNESS (a weak forecast does not prove a dry day),
// and a wet reading is never read as drier than it says.
const expectedWetness = (wetness, lead) => Math.max(wetness, trustFor(lead) * wetness + (1 - trustFor(lead)) * PRIOR_WETNESS);

// The patient NWS read shared with the rain records (long wait, one retry, NWS only).
async function readArea(zone, read) {
  const hours = await getNwsHourlyRainPatient(ZONE_COORDS[zone].lat, ZONE_COORDS[zone].lng, { read });
  return Array.isArray(hours) && hours.length ? hours : null;
}

/**
 * The run's rain-term state, or null when the mode is neither 'shadow' nor
 * 'true' (the one check every later call makes first). Reads the free NWS
 * forecast once per area. Never throws: a failed read leaves the area unread.
 */
async function start(run, deps = {}) {
  const mode = modeOf();
  if (mode !== MODE_SHADOW && mode !== MODE_LIVE) return null;
  const read = deps.read || getNwsHourlyRain;
  const dates = [];
  for (let lead = FIRST_LEAD_DAYS; lead <= LAST_LEAD_DAYS; lead++) dates.push(shiftDateStr(run.today, lead));
  const state = {
    mode, dates, forecast: new Map(), partial: new Set(), unread: [], searches: 0, startedAt: Date.now(),
    deps, counts: { in_range: 0, out_of_range: 0, errors: 0 }, liveCandidates: new Map(),
  };
  const wf = require('../weather-forecast');
  const readAlertsFn = deps.readAlerts || (typeof wf.getNwsActiveAlerts === 'function'
    ? (lat, lng) => wf.getNwsActiveAlerts(lat, lng, { fetchTimeoutMs: wf.NWS_PATIENT_WAIT_MS || 10000 })
    : null);
  await Promise.all(Object.keys(ZONE_COORDS).map(async (zone) => {
    try {
      const [hours, alerts] = await Promise.all([
        readArea(zone, read),
        readAlertsFn ? Promise.resolve().then(() => readAlertsFn(ZONE_COORDS[zone].lat, ZONE_COORDS[zone].lng)).catch(() => null) : Promise.resolve(null),
      ]);
      const hasSevereAlerts = Array.isArray(alerts) && alerts.some((a) => a.moveTrigger === true);
      if (!hours && !hasSevereAlerts) { state.unread.push(zone); return; }
      const readings = dates.map((d) => [d, dayReading(hours, d, alerts)]);
      // If hourly failed and no date in the 3-6 day band was covered by an alert, the zone stays unread.
      if (!hours && readings.every(([, r]) => r.wetness == null)) { state.unread.push(zone); return; }
      state.forecast.set(zone, new Map(readings.map(([d, r]) => [d, r.wetness])));
      // A day with some hours missing is read, but never vouched for as complete.
      readings.filter(([, r]) => !r.complete).forEach(([d]) => state.partial.add(`${zone}|${d}`));
    } catch {
      state.unread.push(zone);
    }
  }));
  state.unread.sort();
  return state;
}

// The forecast area of a loaded visit row: forecast-zones.js's own rule.
function areaOf(service) {
  return stopForecastZone({
    zone: service.zone,
    city: service.customer_city,
    zip: service.customer_zip,
    customer_city: service.customer_city,
    customer_zip: service.customer_zip,
    customer_address_line1: service.customer_address_line1,
    service_address_line1: service.service_address_line1,
    service_address_city: service.service_address_city,
    service_address_zip: service.service_address_zip,
  });
}

// Outdoor = rain-fit.js's own class for everything that moves with the visit: bookingRainPlan,
// the move screens' reader, gives the stored primary service, its add-ons and every live
// service that shares the stop. `strict`: an unread service list throws (the row says `error`),
// never a fallback to the primary name that could call a stop with a spray add-on indoor.
async function isOutdoor(service, conn = db) {
  const { rainFitFor, bookingRainPlan } = require('../scheduling/rain-fit');
  const plan = await bookingRainPlan({
    bestRows: true, serviceType: service.service_type, serviceTypes: [], serviceKeys: [], serviceId: service.id, moveAlone: false, strict: true,
  }, conn);
  return rainFitFor(plan.services) === 'avoid';
}

// The earliest start a 73-hour floor allows, and the ET date it falls on.
const floorInstant = (run) => run.nowDate.getTime() + FLOOR_HOURS_PENDING * 3600 * 1000;
const floorDate73 = (run) => etDateString(new Date(floorInstant(run)));

// A slot's ET start against the 73-hour floor: the boundary date stays, its early slots do not.
function startsAfterFloor(slot, run) {
  const at = parseETDateTime(`${toDateStr(slot.date)}T${String(slot.start_time || '').slice(0, 5)}`);
  return !!at && at.getTime() >= floorInstant(run);
}

// The run's own window (5-day landing floor) and the same window with the
// 73-hour floor: flexTierMoveWindow again, with only its `today` moved so its
// landing floor is the date 73 hours out (slots on it are checked by start time).
function bandsFor(service, guard, run) {
  const meta = guard && guard.meta;
  if (!guard || !guard.window || !meta || meta.mode !== 'flex') return null;
  const pending = flexTier.flexTierMoveWindow({
    origDate: service.scheduled_date,
    anchorDate: meta.anchor,
    today: shiftDateStr(floorDate73(run), -MIN_DESTINATION_DAYS_OUT),
    neighbors: meta.neighbors,
    radiusDays: meta.radius_days,
  });
  return { current: guard.window, pending73h: pending || guard.window, meta };
}

// The search ctx: the run's own, with the arrival search on and no road reader
// (the zero-paid-call settings), the wider window, and the technician kept at
// generation (keepTech) with the legacy cap lifted (scoreCap), so the first 80
// ranked survivors cannot hide the one dry slot of the visit's own technician.
function searchCtx(ctx, band, meta, service) {
  return {
    ...ctx,
    arrivalSearch: true,
    roadTravel: null,
    rainLanding: null, // this step compares the days' rain itself (drierOptions)
    tierWindow: band,
    tierMeta: { ...meta, window: band },
    scoreCap: SEARCH_SCORE_CAP,
    ...(service.technician_id ? { keepTech: true } : {}),
  };
}

// Slots that beat the current day by DRIER_MARGIN inside `band` (and, with
// `afterFloor`, that start 73 hours or more from now), best first: Monday-Saturday before Sunday, then lowest
// expected wetness, nearest the current date, earliest start. Destination days that are themselves
// forecast-wet (raw wetness >= WET_SCORE) are rejected so a wet stop never moves onto another wet day.
function drierOptions(candidates, {
  service, band, run, currentWet, wetByDate, afterFloor,
}) {
  const orig = toDateStr(service.scheduled_date);
  const out = [];
  for (const slot of candidates) {
    const date = toDateStr(slot.date);
    const lead = daysBetween(run.today, date);
    const wet = wetByDate.get(date);
    if (date === orig || !Number.isFinite(wet) || !trustFor(lead) || !flexTier.flexWindowAdmits(band, orig, date)) continue;
    if (wet >= WET_SCORE) continue;
    if (afterFloor && !startsAfterFloor(slot, run)) continue;
    const expected = expectedWetness(wet, lead);
    if (currentWet - expected < DRIER_MARGIN) continue;
    out.push({
      slot, date, wet, lead_days: lead, expected, dist: Math.abs(daysBetween(orig, date)), sunday: moveRules.isSundayDate(date),
    });
  }
  // Sunday last (owner 2026-10-24, move-rules.js isSundayDate): a Sunday ranks only when no
  // Monday-Saturday slot clears the margin under this floor.
  return out.sort((a, b) => Number(a.sunday) - Number(b.sunday) || a.expected - b.expected || a.dist - b.dist
    || String(a.slot.start_time).localeCompare(String(b.slot.start_time)));
}

function enrichSiblingGeo(row, service) {
  return {
    ...row,
    customer_address_line1: service.customer_address_line1 ?? null,
    customer_address_line2: service.customer_address_line2 ?? null,
    customer_city: service.customer_city ?? null,
    customer_state: service.customer_state ?? null,
    customer_zip: service.customer_zip ?? null,
    customer_latitude: service.customer_latitude ?? null,
    customer_longitude: service.customer_longitude ?? null,
  };
}

// Whether another active visit sits at the same house on the same date (ungrouped co-visit).
// Checked across all technicians so single-visit rain moves never attempt to split a house
// across two days. Uses excludeHeld (omitting held_at) so GATE_VISIT_HOLD=off matches apply,
// keeps customer-linked rows regardless of stale reservation_expires_at, and enriches legacy
// siblings with customer coords. Read-only; fails closed (true) on error.
async function hasSameHouseDatePartner(service) {
  const dateStr = toDateStr(service && service.scheduled_date);
  if (!service || service.customer_id == null || !dateStr) return false;
  try {
    const { TERMINAL_ROW_STATUSES } = require('../visit-context/statuses');
    const { hasSameHousePartner } = require('./placement-guards');
    const { excludeHeld } = require('../visit-hold');
    const rows = await excludeHeld(db('scheduled_services')
      .where({ customer_id: service.customer_id, scheduled_date: dateStr })
      .whereNot('id', service.id)
      .where((q) => q.whereNull('status').orWhereNotIn('status', TERMINAL_ROW_STATUSES)), 'scheduled_services')
      .select(
        'id', 'customer_id', 'property_id', 'status', 'lat', 'lng',
        'service_address_line1', 'service_address_line2', 'service_address_city', 'service_address_zip',
      );
    const siblings = (rows || []).map((r) => enrichSiblingGeo(r, service));
    return hasSameHousePartner(service, siblings);
  } catch {
    return true;
  }
}

// Whether other live rows move with this visit (its shared stop) or share the same house on
// the same date (ungrouped co-visit). A shadow never runs the grouped-move guard (apply.js
// previewGroupMove): that guard writes, and it does not read sibling occupancy. A grouped or
// same-house co-visit's slot is recorded unverified instead. Read-only; fails closed.
async function movesWithOthers(service) {
  if (service.visit_id) {
    try {
      const { TERMINAL_ROW_STATUSES } = require('../visit-context/statuses');
      const other = await db('scheduled_services').where({ visit_id: service.visit_id }).whereNot('id', service.id)
        .where((q) => q.whereNull('status').orWhereNotIn('status', TERMINAL_ROW_STATUSES))
        .first('id');
      if (other) return true;
    } catch {
      return true;
    }
  }
  return hasSameHouseDatePartner(service);
}

// Audit fields only are rounded; every comparison and sort above reads full-precision values.
const shownSlot = (opt) => (opt ? {
  date: opt.date, start_time: opt.slot.start_time, wetness: round2(opt.wet), lead_days: opt.lead_days, expected: round2(opt.expected),
} : null);

// Free slots in the wider window (same technician only when the visit has one), read-only.
async function freeSlots(service, prefs, ctx, bands) {
  const { findValidCandidateSlots } = require('./candidate-slots');
  const found = await findValidCandidateSlots(service, prefs, searchCtx(ctx, bands.pending73h, bands.meta, service));
  const tech = service.technician_id ? String(service.technician_id) : null;
  const all = (found && found.candidates) || [];
  return {
    slots: all.filter((c) => !tech || String(c.technician_id) === tech),
    capped: all.length >= SEARCH_SCORE_CAP,
  };
}

function rowFor(service, area, lead, wet, extra, mode = MODE_SHADOW) {
  return {
    mode,
    area,
    lead_days: lead,
    current: { date: toDateStr(service.scheduled_date), wetness: wet == null ? null : round2(wet) },
    best_5day: null,
    best_73h: null,
    would_move: false,
    status_5day: STATUS_NOT_SEARCHED,
    status_73h: STATUS_NOT_SEARCHED,
    ...extra,
  };
}

// Whether the slot is free by the writer's own read-only occupancy probe (candidate-slots.js
// filterAndScoreSharedModelCandidates: rebooker probeMoveConflicts over the destination date,
// the visit's own unit excluded, the moving unit's windows, then the shared model's scoring
// reads). With GATE_AUTO_DISPATCH_SHARED_MODEL on the search already ran it on every
// candidate. Reads only: no write, no road lookup. true = free, false = taken, null = unreadable.
async function slotFree(slot, { service, ctx, memo }) {
  const { autoDispatchSharedModelLive } = require('../../config/feature-gates');
  if (typeof autoDispatchSharedModelLive === 'function' && autoDispatchSharedModelLive()) return true;
  const key = `${slot.date}|${slot.start_time}|${slot.technician_id}`;
  if (!memo.has(key)) {
    try {
      const { _internals } = require('./candidate-slots');
      const { resolveGeo } = require('./geo');
      const kept = await _internals.filterAndScoreSharedModelCandidates(service, resolveGeo(service), [slot], ctx, null);
      memo.set(key, kept.length > 0);
    } catch {
      memo.set(key, null);
    }
  }
  return memo.get(key);
}

// The first option whose slot is free. `unverified` = the probe could not be read (or too many
// slots were taken to keep asking): the slot stays a candidate and nothing would move.
async function firstFree(options, check) {
  let asked = 0;
  for (const opt of options) {
    if (asked >= MAX_OCCUPANCY_CHECKS) return { unverified: opt };
    asked += 1;
    const free = await slotFree(opt.slot, check);
    if (free === true) return { opt };
    if (free === null) return { unverified: opt };
  }
  return {};
}

// One floor's answer: found, unverified (the probe could not vet the slots it was given),
// uncertain_capped (the search list may have been cut), uncertain_forecast (a free slot sits
// on a day the forecast did not cover in full) or none (a verified "no slot").
function floorStatus(result, { capped, unread }) {
  if (result.opt) return 'found';
  if (result.unverified) return 'unverified';
  if (capped) return 'uncertain_capped';
  return unread ? 'uncertain_forecast' : 'none';
}

// Whether a free slot the band admits sits on a day within the forecast window that is
// unread or only partly read: the floor cannot be called empty. Days past the window are
// outside what this shadow judges by design, so they do not count.
function forecastGap(slots, {
  service, band, run, wetByDate, zone, state, afterFloor,
}) {
  const orig = toDateStr(service.scheduled_date);
  return slots.some((slot) => {
    const date = toDateStr(slot.date);
    const lead = daysBetween(run.today, date);
    if (date === orig || !trustFor(lead) || !flexTier.flexWindowAdmits(band, orig, date)) return false;
    if (afterFloor && !startsAfterFloor(slot, run)) return false;
    return wetByDate.get(date) == null || state.partial.has(`${zone}|${date}`);
  });
}

// The closure days (the owner's days off, holidays, one-off dates) read strictly once per
// run, as the rain record reads them: the capacity search's own closure read does not fail
// closed on a malformed holiday list. An unreadable list is the run's problem (every searched
// row says `error`), never a verified answer.
function closedDays(state, run) {
  if (!state.closures) {
    state.closures = Promise.resolve()
      .then(() => require('../scheduling/blackout-dates')
        .getBlackoutDates(state.dates[0], shiftDateStr(run.today, CLOSURE_SPAN_DAYS), db, { strict: true }))
      .catch(() => { throw Object.assign(new Error('closure days unreadable'), { code: 'CLOSURES_UNREAD' }); });
  }
  return state.closures;
}

function verdictReason({
  best5, best73, candidate, status5, status73, grouped,
}) {
  if (best5) return REASONS.FOUND;
  if (best73) return status5 === 'none' ? REASONS.FOUND_73H : REASONS.FOUND_73H_UNSURE;
  if (candidate) return grouped ? REASONS.GROUPED : REASONS.OCCUPANCY;
  const both = [status5, status73];
  if (both.includes('uncertain_capped')) return REASONS.CAPPED;
  return both.includes('uncertain_forecast') ? REASONS.FORECAST : REASONS.NONE;
}

// The one place a searched row is built, so no path can drop a floor's status.
function searchRow(base, {
  r5, r73, cov5, cov73, grouped,
}) {
  const best5 = grouped ? null : shownSlot(r5.opt);
  const best73 = grouped ? null : shownSlot(r73.opt);
  const status5 = floorStatus(r5, cov5);
  const status73 = floorStatus(r73, cov73);
  const pending = r5.unverified || r73.unverified;
  const candidate = !best5 && !best73 && pending ? { floor: r5.unverified ? '5day' : '73h', ...shownSlot(pending) } : null;
  return {
    ...base,
    best_5day: best5,
    best_73h: best73,
    would_move: !!best5,
    would_move_73h: !!best73,
    status_5day: status5,
    status_73h: status73,
    ...(candidate ? { candidate } : {}),
    reason: verdictReason({
      best5, best73, candidate, status5, status73, grouped,
    }),
  };
}

// Shared zero-paid-API slot reader + closed/bounce filter used by both Pass 1 (searchVerdict)
// and Pass 2 live refresh (pickAvailableSlot) so route_order_ids stay fresh after earlier moves.
async function filteredFreeSlots(service, prefs, ctx, bands, state, run) {
  const closed = await closedDays(state, run);
  const found = await freeSlots(service, prefs, ctx, bands);
  const recentLeft = state.mode === MODE_LIVE && ctx ? ctx.recentLeftDates : null;
  const slots = found.slots.filter((slot) => !closed.has(toDateStr(slot.date)) && !isBounceBackDate(recentLeft, slot.date));
  return { slots, capped: found.capped };
}

function pass1SearchLimit(state, run) {
  const isLiveApply = state.mode === MODE_LIVE && run?.config?.mode === 'apply';
  return isLiveApply ? Math.max(0, MAX_SEARCHES_PER_RUN - LIVE_REFRESH_RESERVE) : MAX_SEARCHES_PER_RUN;
}

// The verdict for a visit already known wet and outdoor: searches once, answers twice.
// A visit that moves with others (`grouped`) cannot be verified here, so its best drier
// slot is a `candidate` only and nothing would move.
async function searchVerdict({
  service, prefs, ctx, guard, run,
}, state, base, area, grouped) {
  const bands = bandsFor(service, guard, run);
  if (!bands) return { row: { ...base, reason: REASONS.NO_BAND }, bestSlot: null };
  if (state.searches >= pass1SearchLimit(state, run)) return { row: { ...base, reason: REASONS.BUDGET }, bestSlot: null };
  await closedDays(state, run);
  state.searches += 1;
  const { slots, capped } = await filteredFreeSlots(service, prefs, ctx, bands, state, run);
  const wetByDate = state.forecast.get(area);
  const common = {
    service, run, currentWet: wetByDate.get(base.current.date), wetByDate,
  };
  const gap = { ...common, zone: area, state };
  const cov = (band, afterFloor) => ({
    capped, unread: forecastGap(slots, { ...gap, band, afterFloor }),
  });
  const cov5 = cov(bands.current, false);
  const cov73 = cov(bands.pending73h, true);
  const opts5 = drierOptions(slots, { ...common, band: bands.current });
  const opts73 = drierOptions(slots, { ...common, band: bands.pending73h, afterFloor: true });
  if (grouped) {
    // Nothing is vetted: the best slot of each floor stays unverified.
    return {
      row: searchRow(base, {
        r5: opts5.length ? { unverified: opts5[0] } : {}, r73: opts73.length ? { unverified: opts73[0] } : {}, cov5, cov73, grouped,
      }),
      bestSlot: null,
    };
  }
  const check = {
    service, ctx, run, memo: new Map(),
  };
  const r5 = await firstFree(opts5, check);
  let r73 = await firstFree(opts73, check);
  // Any slot valid under the 5-day floor is valid under 73 hours when it also starts 73 hours out.
  if (!r73.opt && r5.opt && startsAfterFloor(r5.opt.slot, run)) r73 = r5;
  const use73h = floor73hEnabled();
  const activeResult = use73h ? r73 : r5;
  const activeOpts = use73h ? opts73 : opts5;
  const row = searchRow(base, {
    r5, r73, cov5, cov73, grouped,
  });
  if (use73h) row.used_73h_floor = true;
  return {
    row,
    bestSlot: activeResult.opt ? activeResult.opt.slot : null,
    candidateSlots: activeOpts.slice(0, MAX_CANDIDATE_SLOTS).map((o) => o.slot),
    use73h,
  };
}

const PAIRED_KEEP_REASONS = new Set(['SAME_TECH_CO_VISIT_KEPT', 'NEARBY_MULTI_PROPERTY_PAIR_KEPT']);

async function judge(args, state, lead) {
  const { service } = args;
  const date = toDateStr(service.scheduled_date);
  const area = areaOf(service);
  const wet = area && state.forecast.has(area) ? state.forecast.get(area).get(date) : null;
  const base = rowFor(service, area || null, lead, wet, {}, state.mode);
  if (!area) return { row: { ...base, reason: REASONS.NO_AREA }, bestSlot: null, candidateSlots: [], use73h: false };
  if (wet == null) return { row: { ...base, reason: REASONS.NO_FORECAST }, bestSlot: null, candidateSlots: [], use73h: false };
  base.current.score = round2(wet * trustFor(lead));
  if (state.partial.has(`${area}|${date}`)) base.current.partial_forecast = true;
  if (wet * trustFor(lead) < WET_SCORE) return { row: { ...base, reason: REASONS.DRY }, bestSlot: null, candidateSlots: [], use73h: false };
  if (PAIRED_KEEP_REASONS.has(args.evalResult && args.evalResult.reason_code)) {
    return { row: { ...base, reason: REASONS.GROUPED }, bestSlot: null, candidateSlots: [], use73h: false };
  }
  if (!(await isOutdoor(service))) return { row: { ...base, reason: REASONS.INDOOR }, bestSlot: null, candidateSlots: [], use73h: false };
  return searchVerdict(args, state, base, area, await movesWithOthers(service));
}

function queueLiveCandidate(state, args, row, bestSlot, { candidateSlots = [], use73h = false } = {}) {
  const eligible = use73h ? row.would_move_73h : row.would_move;
  if (state.mode !== MODE_LIVE || !bestSlot || !eligible) return;
  if (args.evalResult.kind !== 'no_change' || args.evalResult.conflict) return;
  if (PAIRED_KEEP_REASONS.has(args.evalResult.reason_code)) return;
  state.liveCandidates.set(String(args.service.id), {
    service: args.service,
    prefs: args.prefs,
    ctx: args.ctx,
    guard: args.guard,
    evalResult: args.evalResult,
    bestSlot,
    candidateSlots: candidateSlots.length ? candidateSlots : [bestSlot],
    use73h,
    row,
  });
}

function tallyVerdict(state, row) {
  state.counts[row.reason] = (state.counts[row.reason] || 0) + 1;
  if (row.would_move_73h && !row.would_move) {
    // 73h-only counts only when the 5-day floor was a verified "no slot"; any doubt is 'uncertain'.
    const key = row.status_5day === 'none' ? 'would_move_73h_only' : 'uncertain';
    state.counts[key] = (state.counts[key] || 0) + 1;
  }
}

/**
 * The per-visit hook: puts constraints_checked.rain_term on the evaluation's
 * audit. In 'shadow' mode, `evalResult.audit.constraints` is the only thing it
 * touches. In 'true' mode, a non-grouped, verified 5-day drier-date slot on a
 * visit that did not already qualify for a drive-time move is also queued in
 * `state.liveCandidates` for the post-pass applier. Never throws.
 */
async function note(state, args) {
  if (!state || !args.evalResult || !args.evalResult.audit) return;
  // Counted before any read that can fail: a visit in range is in range whatever follows.
  const lead = daysBetween(args.run.today, toDateStr(args.service.scheduled_date));
  if (lead == null || lead < FIRST_LEAD_DAYS || lead > LAST_LEAD_DAYS) { state.counts.out_of_range += 1; return; }
  state.counts.in_range += 1;
  let row;
  let bestSlot = null;
  let candidateSlots = [];
  let use73h = false;
  try {
    const verdict = await judge(args, state, lead);
    row = verdict.row;
    bestSlot = verdict.bestSlot || null;
    candidateSlots = verdict.candidateSlots || [];
    use73h = verdict.use73h === true;
  } catch (err) {
    state.counts.errors += 1;
    row = {
      mode: state.mode, lead_days: lead, would_move: false, status_5day: 'unverified', status_73h: 'unverified', reason: REASONS.ERROR, error: err.code || err.name || 'error',
    };
  }
  tallyVerdict(state, row);
  args.evalResult.audit.constraints = { ...args.evalResult.audit.constraints, rain_term: row };
  queueLiveCandidate(state, args, row, bestSlot, { candidateSlots, use73h });
}

function hasLiveCandidate(state, service) {
  return Boolean(state && state.mode === MODE_LIVE && service && state.liveCandidates && state.liveCandidates.has(String(service.id)));
}

function rainConstraints(entry, extra, checked = null) {
  const base = (entry.evalResult && entry.evalResult.audit && entry.evalResult.audit.constraints) || {};
  return {
    ...base,
    rain_term: { ...entry.row, mode: MODE_LIVE, ...extra },
    ...(checked ? { proofreader: checked.audit } : {}),
  };
}

function sortLiveCandidates(candidates) {
  return [...candidates].sort((a, b) => (a.row.lead_days - b.row.lead_days)
    || ((b.row.current.score || 0) - (a.row.current.score || 0))
    || (((a.row.best_5day && a.row.best_5day.expected) || 0) - ((b.row.best_5day && b.row.best_5day.expected) || 0)));
}

function liveGuardFor(entry) {
  const ctx = entry && entry.ctx;
  if (ctx && ctx.tierWindow && ctx.tierMeta) {
    return { window: ctx.tierWindow, meta: ctx.tierMeta };
  }
  return entry && entry.guard;
}

function liveRunFor(entry, run) {
  const nowDate = entry && entry.ctx && entry.ctx.nowDate;
  return nowDate ? { ...run, nowDate } : run;
}

function activeWindowFor(entry, run) {
  const effectiveRun = liveRunFor(entry, run);
  const guard = liveGuardFor(entry);
  if (entry.use73h) {
    const bands = bandsFor(entry.service, guard, effectiveRun);
    return bands ? bands.pending73h : (entry.ctx && entry.ctx.tierWindow);
  }
  return (guard && guard.window) || (entry.ctx && entry.ctx.tierWindow);
}

function slotAllowedByBand(entry, slot, run) {
  const effectiveRun = liveRunFor(entry, run);
  const win = activeWindowFor(entry, effectiveRun);
  if (win && !flexTier.flexWindowAdmits(win, toDateStr(entry.service.scheduled_date), toDateStr(slot.date))) {
    return false;
  }
  if (entry.use73h && !startsAfterFloor(slot, effectiveRun)) return false;
  return true;
}

async function refreshCandidatePool(entry, state, run) {
  const effectiveRun = liveRunFor(entry, run);
  const bands = bandsFor(entry.service, liveGuardFor(entry), effectiveRun);
  const area = entry.row && entry.row.area;
  const wetByDate = area && state.forecast ? state.forecast.get(area) : null;
  const currentWet = wetByDate ? wetByDate.get(toDateStr(entry.service.scheduled_date)) : null;
  if (!bands || !wetByDate || !Number.isFinite(currentWet)) return { pool: [], budgetExhausted: false, capped: false, unread: false };
  if (state.searches >= MAX_SEARCHES_PER_RUN) return { pool: [], budgetExhausted: true, capped: false, unread: false };
  await closedDays(state, effectiveRun);
  state.searches += 1;
  const { slots, capped } = await filteredFreeSlots(entry.service, entry.prefs, entry.ctx, bands, state, effectiveRun);
  const band = entry.use73h ? bands.pending73h : bands.current;
  const afterFloor = entry.use73h === true;
  const opts = drierOptions(slots, {
    service: entry.service, band, run: effectiveRun, currentWet, wetByDate, afterFloor,
  });
  const unread = !opts.length && forecastGap(slots, {
    service: entry.service, run: effectiveRun, wetByDate, zone: area, state, band, afterFloor,
  });
  return { pool: opts.slice(0, MAX_CANDIDATE_SLOTS).map((o) => o.slot), budgetExhausted: false, capped, unread };
}

function rainSlotBlock(reasonCode, reasonDescription, applyStatus) {
  return { block: { reason_code: reasonCode, reason_description: reasonDescription, apply_status: applyStatus } };
}

function emptyRefreshBlock(entry, run, { unverified, capped, unread }) {
  if (unverified) {
    return rainSlotBlock(
      'RAIN_TERM_OCCUPANCY_UNVERIFIED',
      'Could not verify destination slot occupancy during live refresh',
      'occupancy_unverified',
    );
  }
  if (capped) {
    return rainSlotBlock(
      'RAIN_TERM_UNCERTAIN_CAPPED',
      'Live refresh hit the candidate slot cap without finding an open dry slot',
      'uncertain_capped',
    );
  }
  if (unread) {
    return rainSlotBlock(
      'RAIN_TERM_UNCERTAIN_FORECAST',
      'Live refresh found open slots only on dates with incomplete weather forecasts',
      'uncertain_forecast',
    );
  }
  if (entry.bestSlot && !slotAllowedByBand(entry, entry.bestSlot, run)) {
    return rainSlotBlock(
      'RAIN_TERM_WINDOW_CHANGED',
      `Drier date ${toDateStr(entry.bestSlot.date)} is no longer inside the visit's flex window`,
      'window_changed',
    );
  }
  return rainSlotBlock(
    'SLOT_TAKEN',
    'All drier candidate slots were already claimed earlier in this run',
    'slot_taken',
  );
}

// Re-reads live candidate slots (same zero-paid-API finder + filter chain as Pass 1) before
// proofreader/apply so route_order_ids reflect earlier Pass-2 and rain moves on the destination day.
async function pickAvailableSlot(entry, state, run, claimedSlots) {
  const { pool, budgetExhausted, capped, unread } = await refreshCandidatePool(entry, state, run);
  if (budgetExhausted) {
    return rainSlotBlock('RAIN_TERM_SEARCH_BUDGET', 'Per-run rain search budget reached before live refresh', 'search_budget');
  }
  const seen = new Set();
  const distinct = [];
  for (const slot of pool) {
    const key = slotKeyOf(slot, entry.service.technician_id);
    if (seen.has(key) || claimedSlots.has(key)) continue;
    seen.add(key);
    if (!slotAllowedByBand(entry, slot, run)) continue;
    distinct.push(slot);
  }
  const memo = new Map();
  let probes = 0;
  let unverified = false;
  for (let i = 0; i < distinct.length && probes < MAX_OCCUPANCY_CHECKS; i += 1) {
    const slot = distinct[i];
    probes += 1;
    const free = await slotFree(slot, { service: entry.service, ctx: entry.ctx, run, memo });
    if (free === true) {
      return { chosen: slot, alternates: distinct.slice(i + 1, i + 1 + MAX_FALLBACK_ALTERNATES) };
    }
    if (free === null) unverified = true;
  }
  if (distinct.length > MAX_OCCUPANCY_CHECKS) unverified = true;
  return emptyRefreshBlock(entry, run, { unverified, capped, unread });
}

async function precheckVisitState(entry, run, helpers) {
  const live = await helpers.revalidatePlacement(entry.service);
  if (!live.ok) {
    return { ok: false, reason_code: 'SUPERSEDED_DURING_RUN', reason_description: `Superseded during the run — ${live.reason}`, apply_status: 'superseded' };
  }
  const guardSkip = await helpers.recheckPlannedMove(entry, run);
  if (guardSkip) {
    return { ok: false, reason_code: guardSkip.code, reason_description: guardSkip.description, apply_status: 'guard_skip' };
  }
  const limited = await helpers.recheckMoveLimit(entry, run);
  if (limited) {
    return { ok: false, reason_code: limited.reason_code, reason_description: limited.reason_description, apply_status: 'move_limit' };
  }
  return { ok: true };
}

async function precheckSlotMove(entry, run, helpers) {
  if (!slotAllowedByBand(entry, entry.bestSlot, run)) {
    return { ok: false, reason_code: 'RAIN_TERM_WINDOW_CHANGED', reason_description: `Drier date ${toDateStr(entry.bestSlot.date)} is no longer inside the visit's flex window`, apply_status: 'window_changed' };
  }
  const unitSize = await helpers.unitMoveSize(entry.service, entry.bestSlot);
  if (unitSize > 1) {
    return { ok: false, reason_code: 'RAIN_TERM_GROUPED', reason_description: 'Grouped stop cannot be moved by rain term', apply_status: 'grouped' };
  }
  if (run.totals.changed + unitSize > run.config.maxChangesPerRun) {
    return {
      ok: false, action: 'recommended', reason_code: 'MAX_CHANGES_REACHED',
      reason_description: `Per-run change cap ${run.config.maxChangesPerRun} reached (rain move held)`, apply_status: 'cap_held',
    };
  }
  if (run.sundays && run.sundays.holds(entry.service, entry.bestSlot)) {
    return {
      ok: false, action: 'recommended', reason_code: 'SUNDAY_CAP_REACHED',
      reason_description: `Per-run Sunday move cap ${run.config.maxSundayMovesPerRun} reached (rain move held)`, apply_status: 'sunday_cap_held',
    };
  }
  return { ok: true };
}

function isAlreadyHandled(run, id) {
  return Boolean((run.quarantinedIds && run.quarantinedIds.has(id)) || (run.claimedPairIds && run.claimedPairIds.has(id)));
}

function markClaimed(run, id) {
  if (run.claimedPairIds) run.claimedPairIds.add(id);
}

function rainPlacementFor(service, bestSlot, statusOverride = null) {
  const fallbackStatus = service.status === 'pending' ? 'pending' : 'confirmed';
  return {
    date: toDateStr(bestSlot.date),
    window_start: bestSlot.start_time,
    window_end: bestSlot.end_time,
    technician_id: bestSlot.technician_id || service.technician_id,
    status: statusOverride || fallbackStatus,
  };
}

async function logLiveBlocked(entry, state, run, helpers, block, checked = null) {
  markClaimed(run, String(entry.service.id));
  state.counts.apply_skipped = (state.counts.apply_skipped || 0) + 1;
  if (block.action === 'recommended') run.totals.recommended += 1;
  await helpers.logDecision(run.runId, {
    action: block.action || 'no_change',
    service: entry.service,
    reason_code: block.reason_code,
    reason_description: block.reason_description,
    newPlacement: rainPlacementFor(entry.service, entry.bestSlot),
    prefsSnapshot: entry.evalResult.audit && entry.evalResult.audit.prefsSnapshot,
    constraints: rainConstraints(entry, { applied: false, apply_status: block.apply_status }, checked),
  });
}

async function logLiveApplied(entry, state, run, helpers, result, checked) {
  markClaimed(run, String(entry.service.id));
  run.totals.changed += result.movedCount || 1;
  if (run.southDays && typeof run.southDays.invalidate === 'function') run.southDays.invalidate();
  if (run.sundays && typeof run.sundays.note === 'function') run.sundays.note(entry.service, entry.bestSlot);
  state.counts.applied = (state.counts.applied || 0) + 1;
  const fromDate = toDateStr(entry.service.scheduled_date);
  const toDate = toDateStr(entry.bestSlot.date);
  await helpers.logDecision(run.runId, {
    action: 'changed',
    service: entry.service,
    reason_code: 'RAIN_TERM_MOVED',
    reason_description: `Moved off forecast-wet ${fromDate} to drier ${toDate} (${entry.bestSlot.start_time})`,
    oldPlacement: {
      date: fromDate, window_start: entry.service.window_start, window_end: entry.service.window_end,
      technician_id: entry.service.technician_id, status: result.pre_status || entry.service.status,
    },
    newPlacement: rainPlacementFor(entry.service, entry.bestSlot, result.post_status || entry.service.status),
    prefsSnapshot: entry.evalResult.audit && entry.evalResult.audit.prefsSnapshot,
    constraints: rainConstraints(entry, {
      applied: true, apply_status: 'applied', wet_date: fromDate, dry_date: toDate,
    }, checked),
    appliedBy: 'auto_dispatch',
  });
}

function accountPartialCommit(entry, run, err) {
  const moved = err && Number(err.movedCount) > 0 ? err.movedCount : 0;
  if (moved > 0) {
    run.totals.changed += moved;
    if (run.southDays && typeof run.southDays.invalidate === 'function') run.southDays.invalidate();
    if (run.sundays && typeof run.sundays.note === 'function') run.sundays.note(entry.service, entry.bestSlot);
  }
  const failedMembers = err && Array.isArray(err.failedMembers) ? err.failedMembers : [];
  for (const memberId of failedMembers) {
    if (run.quarantinedIds) run.quarantinedIds.add(String(memberId));
    if (run.strandedIds) run.strandedIds.add(String(memberId));
  }
}

async function logLiveError(entry, state, run, helpers, err, checked) {
  const id = String(entry.service.id);
  markClaimed(run, id);
  accountPartialCommit(entry, run, err);
  const newPlacement = rainPlacementFor(entry.service, entry.bestSlot);
  const prefsSnapshot = entry.evalResult.audit && entry.evalResult.audit.prefsSnapshot;
  const refused = helpers.rainRefusal ? helpers.rainRefusal(checked, err) : null;
  if (refused) {
    state.counts.apply_skipped = (state.counts.apply_skipped || 0) + 1;
    await helpers.logDecision(run.runId, {
      action: 'no_change', service: entry.service, reason_code: refused.reason_code,
      reason_description: refused.reason_description, newPlacement, prefsSnapshot,
      constraints: rainConstraints(entry, { applied: false, apply_status: 'refused', apply_error: refused.reason_code }, checked),
    }).catch(() => {});
    return;
  }
  state.counts.apply_errors = (state.counts.apply_errors || 0) + 1;
  run.totals.failed += 1;
  logger.error(`[auto-dispatch] rain term apply failed for ${id}: ${err.message}`);
  await helpers.logDecision(run.runId, {
    action: 'failed', service: entry.service, reason_code: 'RAIN_TERM_ERROR',
    reason_description: err.message, newPlacement, prefsSnapshot,
    constraints: rainConstraints(entry, { applied: false, apply_status: 'error', apply_error: err.code || err.name || 'error' }, checked),
    error: err.message,
  }).catch(() => {});
}

async function applyOneLiveMove(entry, state, run, helpers, claimedSlots = new Set()) {
  if (isAlreadyHandled(run, String(entry.service.id))) return;
  let checked = null;
  let activeEntry = entry;
  try {
    if (run.totals.changed >= run.config.maxChangesPerRun) {
      await logLiveBlocked(entry, state, run, helpers, {
        action: 'recommended',
        reason_code: 'MAX_CHANGES_REACHED',
        reason_description: `Per-run change cap ${run.config.maxChangesPerRun} reached (rain move held)`,
        apply_status: 'cap_held',
      });
      return;
    }
    const visitCheck = await precheckVisitState(entry, run, helpers);
    if (!visitCheck.ok) { await logLiveBlocked(entry, state, run, helpers, visitCheck); return; }
    const picked = await pickAvailableSlot(entry, state, run, claimedSlots);
    if (picked.block) { await logLiveBlocked(entry, state, run, helpers, picked.block); return; }
    const targetEntry = { ...entry, bestSlot: picked.chosen, alternateCandidates: picked.alternates };
    activeEntry = targetEntry;
    const slotCheck = await precheckSlotMove(targetEntry, run, helpers);
    if (!slotCheck.ok) { await logLiveBlocked(targetEntry, state, run, helpers, slotCheck); return; }
    const proof = await helpers.checkProofreader(targetEntry, targetEntry.bestSlot, run);
    checked = proof.checked || null;
    if (!proof.ok) { await logLiveBlocked(targetEntry, state, run, helpers, proof, checked); return; }
    const result = await helpers.applyMove(targetEntry, targetEntry.bestSlot, checked, run);
    const landed = (result && (result.applied || result.appliedSlot)) || targetEntry.bestSlot;
    claimedSlots.add(slotKeyOf(landed, entry.service.technician_id));
    await logLiveApplied({ ...targetEntry, bestSlot: landed }, state, run, helpers, result, checked);
  } catch (err) {
    const loggedEntry = err && err.lastAttempted ? { ...activeEntry, bestSlot: err.lastAttempted } : activeEntry;
    await logLiveError(loggedEntry, state, run, helpers, err, checked);
  }
}

/**
 * Post-pass live applier for GATE_AUTO_DISPATCH_RAIN_TERM='true'.
 * Shadow mode ('shadow') and dry_run never enter this pass. Never throws.
 */
async function applyLiveMoves(run, helpers) {
  const state = run && run.rainTerm;
  if (!state || state.mode !== MODE_LIVE || !run.config || run.config.mode !== 'apply') return;
  if (!state.liveCandidates || state.liveCandidates.size === 0) return;
  const claimedSlots = new Set();
  for (const entry of sortLiveCandidates(state.liveCandidates.values())) {
    await applyOneLiveMove(entry, state, run, helpers, claimedSlots);
  }
}

// A planned move's pass-1 rain term, carried to the re-evaluation pass 2 builds,
// so the row that records the move keeps it. Off or absent: nothing.
function carry(from, to) {
  const found = from && from.audit && from.audit.constraints && from.audit.constraints.rain_term;
  if (!found || !to || !to.audit) return;
  to.audit.constraints = { ...to.audit.constraints, rain_term: found };
}

// The block a rebuilt audit keeps ({} when none).
function kept(evaluation) {
  const found = evaluation && evaluation.audit && evaluation.audit.constraints && evaluation.audit.constraints.rain_term;
  return found ? { rain_term: found } : {};
}

function resolveTodayEt(todayOrNow) {
  if (typeof todayOrNow === 'string') return toDateStr(todayOrNow);
  if (todayOrNow instanceof Date) return etDateString(todayOrNow);
  return todayOrNow ? resolveTodayEt(todayOrNow.today || todayOrNow.nowDate) : null;
}

/**
 * Would this move make the visit's rain risk worse? True when the landing day is in the loaded 3-6 day forecast, reads
 * wet (raw wetness >= WET_SCORE) and is LANDING_MARGIN or more wetter than the day the visit leaves. A day past the
 * forecast counts as the average of the area's other read days, so in a summer week when every day storms the moves go
 * on. Raw, not weighted by lead trust: with the weight a wet day 5 days out passed until 88% and one 6 days out always.
 */
function landsWetter(state, service, destDate, todayOrNow) {
  if (!state || state.mode !== MODE_LIVE || !(state.forecast instanceof Map)) return false;
  const destStr = toDateStr(destDate);
  const lead = daysBetween(resolveTodayEt(todayOrNow), destStr);
  if (!Number.isFinite(lead) || lead < FIRST_LEAD_DAYS || lead > LAST_LEAD_DAYS) return false;
  const readings = state.forecast.get(areaOf(service));
  const wet = readings && readings.get(destStr);
  if (!Number.isFinite(wet) || wet < WET_SCORE) return false;
  const from = toDateStr(service.scheduled_date);
  const leaving = from === destStr ? null : readings.get(from);
  const others = [...readings].filter(([d, w]) => d !== destStr && Number.isFinite(w)).map(([, w]) => w);
  const usual = others.length ? others.reduce((sum, w) => sum + w, 0) / others.length : 0;
  return wet - (Number.isFinite(leaving) ? leaving : usual) >= LANDING_MARGIN - 1e-9;
}

/**
 * Zero-API-call destination guard for secondary passes (e.g. full-day repack):
 * returns true when a move to `destDate` would make the visit's rain risk worse
 * (landsWetter) and the visit is outdoor/rain-sensitive. Fails closed (true) if the outdoor
 * lookup throws on a confirmed wet day so repack cannot undo a rain move.
 */
async function isForecastWetDestination(state, service, destDate, todayOrNow = null, conn = null) {
  if (!service) return false;
  if (!landsWetter(state, service, destDate, todayOrNow)) return false;
  const reader = conn || db;
  try {
    let target = service;
    if (conn && service.id) {
      const liveRow = await conn('scheduled_services').where({ id: service.id }).first('service_type');
      if (liveRow && liveRow.service_type) target = { ...service, service_type: liveRow.service_type };
    }
    return await isOutdoor(target, reader);
  } catch (err) {
    logger.warn(`[auto-dispatch] rain destination outdoor check failed for ${service.id}: ${err.message}`);
    return true;
  }
}

/**
 * The dates of the loaded forecast an outdoor visit may not move onto (owner 2026-12-21: every automatic move of
 * lawn work respects rain). Same test as isForecastWetDestination, read once per visit. No forecast, shadow mode or
 * an indoor visit: an empty set. An outdoor lookup that throws on a wet date keeps the date blocked.
 */
async function wetLandingDates(state, service, todayOrNow = null) {
  const none = new Set();
  if (!state || state.mode !== MODE_LIVE || !service || !Array.isArray(state.dates)) return none;
  const wet = state.dates.filter((d) => landsWetter(state, service, d, todayOrNow));
  if (!wet.length) return none;
  try {
    return (await isOutdoor(service)) ? new Set(wet) : none;
  } catch (err) {
    logger.warn(`[auto-dispatch] rain landing check failed for ${service.id}: ${err.message}`);
    return new Set(wet);
  }
}

/**
 * The run's summary, once at the end: one log line and one audit_log row
 * (auto_dispatch.rain_term_shadow or auto_dispatch.rain_term_live). Never
 * throws; null state = nothing.
 */
async function finish(state, run) {
  if (!state) return null;
  const isLive = state.mode === MODE_LIVE;
  const summary = {
    mode: state.mode,
    ...state.counts,
    searches: state.searches,
    areas_read: [...state.forecast.keys()].sort(),
    unread_areas: state.unread,
    days: state.dates,
    ms: Date.now() - state.startedAt,
  };
  try {
    logger.info(`[auto-dispatch] rain term ${isLive ? 'live' : 'shadow'} run ${run.runId}: ${JSON.stringify(summary)}`);
    const { recordAuditEvent } = require('../audit-log');
    await recordAuditEvent({
      actor_type: 'system', action: isLive ? 'auto_dispatch.rain_term_live' : 'auto_dispatch.rain_term_shadow',
      resource_type: 'auto_dispatch_run', resource_id: run.runId, metadata: summary,
    });
  } catch (err) {
    logger.warn(`[auto-dispatch] rain term summary not recorded: ${err.message}`);
  }
  return summary;
}

module.exports = {
  start, note, hasLiveCandidate, applyLiveMoves, carry, kept, finish, dayWetness, expectedWetness, modeOf, isForecastWetDestination, wetLandingDates,
  _test: { drierOptions, dayReading, hasSameHouseDatePartner }, MODE_SHADOW, MODE_LIVE, LEAD_TRUST, WET_SCORE, DRIER_MARGIN, LANDING_MARGIN, PRIOR_WETNESS, FLOOR_HOURS_PENDING, MAX_SEARCHES_PER_RUN, LIVE_REFRESH_RESERVE, REASONS,
};
