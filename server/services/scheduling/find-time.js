/**
 * Find-a-Time Scoring Service
 * server/services/scheduling/find-time.js
 *
 * Given a new job (lat/lng + duration) and a date range, returns a ranked list
 * of feasible slots on each tech's day, scored by detour cost (extra drive
 * time added by inserting the new stop into an existing route).
 *
 * Drive-time estimates come from route-optimizer's shared model — the same one
 * auto-dispatch scores a visit's current placement with. Both sides MUST use
 * it: auto-dispatch compares a current placement against the candidates this
 * module produces, so a local copy of the constants here would put the two
 * sides on different scales. Capacity reads use one bounded traffic budget.
 */

const { NOT_A_ROUTE_STOP_STATUSES } = require('../stops-ahead');
const db = require('../../models/db');
const { HQ, driveMin } = require('../auto-dispatch/geo');
const { techColumns, techStartPoint } = require('./tech-start-point');
const { normalizeRampMinutes, capExpectedMinutesWithRamp, withRampField } = require('./tech-ramp');
const { etParts, etDateString } = require('../../utils/datetime-et');
const { dateOnlyString } = require('../../utils/date-only');
const { stampedDivergesSql } = require('../stamped-address');
const { applyAssignable, absentTechDays, loadTechShifts, shiftBounds } = require('../technician-eligibility');
const { arrivalWindowRoutingEnabled, loadArrivalRouteContext, enumerateArrivalPlacements, evaluateArrivalPlacement, hasInsertionIncompatibleRow } = require('./arrival-route');
const { SHIFT, capacityEnabled, placementFitsShift, customerMaxDetourMinutes, selfServeArrivalGraceMinutes } = require('./policy');
const { zoneRouteDaysLive, schedulingPlanMinutesOnly } = require('../../config/feature-gates');
const { readZoneRouteDays } = require('./zone-route-days');
const { serviceFamilyPreference, serviceFamilyTieBreak, combineServiceTypes } = require('../auto-dispatch/service-category');
const { travelGapEnabled, violatesTravelGap, travelGapConflicts, isHoldStop, travelGapArrivalGraceMinutes } = require('./travel-gap');
const { bookGapAdmits, delayWithinGrace } = require('./book-arrival-grace');
const { ensureCatalogLoaded, expectedMinutesSync } = require('./expected-service-minutes');
const { planningTableLive } = require('./planning-minutes');
const { occupiedRows } = require('./visit-capacity');
const { stopCreditResolver } = require('./occupancy');
const { packedBounds } = require('./packing-geometry');
const { customerWindowAdmits } = require('./customer-windows');
const {
  BLOCK_METRICS, DAY_STOP_CONTEXT, SIM_META, blockMetricsFromArrivals, blockMetricsFromStops, rankSlotsWithBlockSteering,
} = require('./block-rank');
const {
  loadOutdoorHoldsForBooking, slotBlockedByOutdoorHold, outdoorHoldsAsScheduleBlocks,
} = require('./rain-outdoor-hold');

// customerWindowAdmits (scheduling/customer-windows.js) is the ONE grid /
// day-end admission rule for customer-facing callers — the
// documented public/token offer grid (09:00-17:00), honoring a preserved
// booking_config.day_end override. Only applied when a
// caller marks itself customerFacing (see findCapacitySlots and the legacy
// per-gap loop below); staff/optimizer callers (admin-schedule-find-time.js,
// intelligence-bar/schedule-tools.js, auto-dispatch/candidate-slots.js)
// never pass that flag and stay on the raw shift bounds (SHIFT,
// placementFitsShift / dayOpen-dayClose below), in both capacity modes
// (Codex r4 P0 on #4663 — the gate-off legacy path never enforced the grid
// at all).
//
// packedBounds/loadPackingAnchors (Codex r5 structural, packing-geometry.js)
// are a DIFFERENT axis: they supply the packed-start GEOMETRY (how close a
// candidate may sit next to a real neighbouring stop, credit-adjusted) —
// customerWindowAdmits is the ADMISSION rule (is this start on the
// customer grid, before day-end). A candidate must
// clear both: customerWindowAdmits gates whether a start is offered on the
// public grid; packedBounds/evaluateGap then tells it how early/late it may
// legally sit against that day's real stops. Neither substitutes for the
// other.

const DAY_START_HOUR = 8;   // 8:00 AM
const DAY_END_HOUR = 17;    // 5:00 PM
const DEFAULT_SERVICE_MIN = 60;

// driveMin is auto-dispatch/geo's — the one coordinate-glue over
// route-optimizer's model, so this module and auto-dispatch score on the
// same scale (a local copy lived here until the travel-gap lane).

// The pins and times of a gap candidate's two neighbours, for a caller that
// re-prices the shown legs on real roads (find-time-hints.js). Symbol-keyed
// so JSON never carries stop coordinates to a client; spreads keep it.
const GAP_LEGS = Symbol('gapLegs');

function hasCoords(stop) {
  return stop != null && stop.lat != null && stop.lng != null;
}

function timeToMinutes(hhmm) {
  if (!hhmm) return null;
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

function minutesToTime(total) {
  const h = Math.floor(total / 60);
  const m = total % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

function toDateStr(d) {
  if (typeof d === 'string') return d.split('T')[0];
  return d.toISOString().split('T')[0];
}

function enumerateDates(from, to, { includeWeekends = false } = {}) {
  const dates = [];
  const start = new Date(from + 'T12:00:00');
  const end = new Date(to + 'T12:00:00');
  for (let d = new Date(start); d <= end; d.setDate(d.getDate() + 1)) {
    if (!includeWeekends && d.getDay() === 0) continue; // legacy default: skip Sundays
    dates.push(toDateStr(d));
  }
  return dates;
}

// Staff existing-appointment pickers (and New Appointment's box, a new stop)
// can use the slack in each promised
// arrival window. Evaluate every on-the-hour promise against the COMPLETE
// resulting route, not just the gap between two stored service-end blocks.
// Staff pickers' route check (owner 2026-10-26: Google
// inside the check, "Next 7 days"; 2026-10-27: "make sure costs are
// appropriate"): today and the next days (hint-road-times.js roadWindows:
// traffic-aware for two days, road times without traffic for five) are
// checked on Google; later days on the model ("~").
// Three passes, as findCapacitySlots does: a leg Google re-timed moves the
// departures after it, which are then asked at their new hour.
async function preloadRouteLegs(travel, items, collect) {
  if (!items.length) return;
  for (let pass = 0; pass < 3; pass++) {
    const legs = [];
    for (const item of items) collect(item, legs);
    await travel.preload(legs);
  }
}

// The road band (owner 2026-10-28 cost plan, step 2: "Google only
// for near-best hours"): each road day's route buys Google road times only for
// its hours near its best. The hours are ranked first on what is already known
// (the road times cached for them, else the model); those within BAND_MINUTES
// of the route's least added drive, and always its BAND_MIN_HOURS best, are
// driven on Google (three passes, as above). When Google then leaves an hour
// outside the band ahead of every hour in it, that hour joins the band and is
// driven too (at most BAND_ROUNDS purchases), so a day's best hour is never one
// the band skipped. Every other hour keeps the model ("~"); an hour the model
// refuses is not driven.
const BAND_MINUTES = 5;
const BAND_MIN_HOURS = 3;
const BAND_ROUNDS = 3;

const detourOf = (placement) => (Number.isFinite(placement.fit.detourMinutes) ? placement.fit.detourMinutes : Infinity);

function nearBestStarts(placements) {
  const ranked = [...placements].sort((a, b) => detourOf(a) - detourOf(b) || a.windowStart.localeCompare(b.windowStart));
  const best = ranked.length ? detourOf(ranked[0]) : Infinity;
  return new Set(ranked.filter((p, i) => i < BAND_MIN_HOURS || detourOf(p) <= best + BAND_MINUTES).map((p) => p.windowStart));
}

// Adds to `band` every hour outside it that now leads every hour in it; true
// when one did.
function widenBand(band, placements) {
  const inside = Math.min(Infinity, ...placements.filter((p) => band.has(p.windowStart)).map(detourOf));
  const ahead = placements.filter((p) => !band.has(p.windowStart) && detourOf(p) < inside);
  ahead.forEach((p) => band.add(p.windowStart));
  return ahead.length > 0;
}

async function preloadBandLegs(travel, routes) {
  const bands = new Map(routes.map((route) => [route, nearBestStarts(enumerateArrivalPlacements(route.context, route.limits).placements)]));
  let pending = routes;
  for (let round = 1; pending.length; round++) {
    await preloadRouteLegs(travel, pending,
      (route, legs) => enumerateArrivalPlacements(route.context, { ...route.limits, collectLegs: legs, startsOnly: bands.get(route) }));
    if (round >= BAND_ROUNDS) return;
    pending = pending.filter((route) => widenBand(bands.get(route), enumerateArrivalPlacements(route.context, route.limits).placements));
  }
}

// A fit whose every leg came back from Google (with or without traffic).
const GOOGLE_SOURCES = new Set(['google_traffic', 'google_road']);
// Bounded staff same-family tie-break carried separately from capacity mode's
// legacy service_family_score so mixed moving units stay neutral in staff hints.
const STAFF_FAMILY_TIE = Symbol('staffFamilyTie');

function nonSelfMemberServices(target) {
  const members = Array.isArray(target?.memberServices) ? target.memberServices : [];
  if (!members.length) return [];
  const selfId = target?.id != null ? String(target.id) : null;
  return members.filter((m) => !selfId || m?.id == null || String(m.id) !== selfId);
}

function pendingServiceTypes(opts) {
  if (!Array.isArray(opts?.serviceTypes)) return [];
  return opts.serviceTypes.filter((t) => typeof t === 'string' && t.trim());
}

function storedTargetServices(target) {
  if (Array.isArray(target?.memberServices) && target.memberServices.length) return target.memberServices;
  return target?.service_type ? [target.service_type] : [];
}

function arrivalTargetType(context, opts) {
  if (opts?.customerFacing === true || opts?.noCustomerReads === true) return null;
  const addons = Array.isArray(opts?.serviceAddons) ? opts.serviceAddons : [];
  const pending = pendingServiceTypes(opts);
  const items = pending.length
    ? [...nonSelfMemberServices(context?.target), ...pending, ...addons]
    : [...storedTargetServices(context?.target), ...addons];
  return combineServiceTypes(items) || (opts ? staffFamilyServiceTypeFor(opts, false) : null);
}

function arrivalNeighbors(rows, fit, targetId) {
  const order = Array.isArray(fit?.routeOrder) ? fit.routeOrder : [];
  const index = order.indexOf(targetId);
  if (index < 0) return { before: null, after: null };
  const byId = new Map(rows.map((row) => [row.id, row]));
  return {
    before: index > 0 ? byId.get(order[index - 1]) : null,
    after: byId.get(order[index + 1]) || null,
  };
}

function arrivalExcludeIds(target) {
  const memberIds = Array.isArray(target?.memberIds) ? target.memberIds : [];
  return [target?.id, ...memberIds];
}

function arrivalSlotFamilyTie(context, techId, fit, opts = null) {
  const targetType = arrivalTargetType(context, opts);
  if (!targetType || !Array.isArray(context?.rows)) return 0;
  const neighbors = arrivalNeighbors(context.rows, fit, context.target?.id);
  return serviceFamilyTieBreak(
    context.rows.filter((row) => row.technician_id === techId),
    targetType,
    { ...neighbors, excludeIds: arrivalExcludeIds(context.target) },
  );
}

// Staff-only bounded same-service-family target (skip customer self-serve
// pickers so a <=3 min tie-break never jumps a slot 6 days ahead of tomorrow).
function staffFamilyServiceTypeFor(opts, wantsPackedEnds) {
  if (wantsPackedEnds || opts.customerFacing === true || opts.noCustomerReads === true) return null;
  const named = combineServiceTypes([
    opts.serviceIdentity?.serviceType,
    opts.serviceType,
    ...(Array.isArray(opts.serviceTypes) ? opts.serviceTypes : []),
    ...(Array.isArray(opts.serviceAddons) ? opts.serviceAddons : []),
  ]);
  if (named) return named;
  return combineServiceTypes([
    opts.serviceKey,
    ...(Array.isArray(opts.serviceKeys) ? opts.serviceKeys : []),
  ]);
}

function gapFamilyTie(dayStops, targetServiceType, before, after) {
  if (!targetServiceType) return 0;
  return serviceFamilyTieBreak(dayStops, targetServiceType, { before, after });
}

function capacityStaffTieField(context, techId, fit, opts) {
  return { [STAFF_FAMILY_TIE]: arrivalSlotFamilyTie(context, techId, fit, opts) };
}

function arrivalSlot({ date, tech, dateFrom, windowStart, windowEnd, fit, day, context, floorMin, opts }) {
  const daysOut = Math.max(0, (new Date(`${date}T12:00:00Z`) - new Date(`${dateFrom}T12:00:00Z`)) / 86400000);
  const stopsThatDay = fit.arrivals.length - 1;
  const familyTie = arrivalSlotFamilyTie(context, tech.id, fit, opts);
  return {
    date, technician: { id: tech.id, name: tech.name },
    start_time: windowStart, end_time: windowEnd,
    detour_minutes: fit.detourMinutes, total_drive_minutes: fit.driveMinutes,
    score: fit.detourMinutes + daysOut * 0.5 - familyTie,
    [STAFF_FAMILY_TIE]: familyTie,
    ...(familyTie ? { service_family_score: familyTie } : {}),
    waiting_minutes: fit.waitingMinutes, arrival_delay_minutes: fit.arrivalDelayMinutes,
    estimated_arrival: fit.estimatedArrival, route_arrivals: fit.arrivals,
    ...(Number.isFinite(fit.arrivalMarginMinutes) ? { arrival_margin_minutes: fit.arrivalMarginMinutes } : {}),
    route_mode: 'arrival_windows', stops_that_day: stopsThatDay,
    latest_start_min: timeToMinutes(windowStart),
    ...(fit.travelSource ? { drive_source: GOOGLE_SOURCES.has(fit.travelSource) ? 'google' : 'estimate' } : {}),
    // This day's existing stops already arrive late; the hour adds no new late stop.
    ...(fit.dayAlreadyLate ? { day_already_late: true } : {}),
    ...withRampField(context.rampExtraMinutes),
    ...arrivalBlockFields(fit, day, context, floorMin),
  };
}

// The shift rule (GATE_TECH_SHIFT_HOURS; owner 2026-11-19, page item D4:
// "offers and confirmations allow only jobs that end by that tech's shift
// end"). On every finder in this file, for every caller, a technician with
// set hours is offered only a job that starts at or after the shift start
// and ends (start + its length) by the shift end. The shift only narrows:
// each finder keeps its own day (its open, its close, its drive rules), and
// a technician without set hours, or the gate off, keeps that day as it is.
// The hours are read once per request, next to the absent tech-days
// (technician-eligibility.js loadTechShifts; today's shift follows the
// clock-in), and shiftBounds in that file is the rule.
//
// The two finders that check an hour on the route (the staff arrival finder
// and the capacity finder) also hand the route engine the shift end
// (arrival-route.js `shiftEndMin`), because the route may reach a visit late
// in its hour: a 14:00 hour reached at 14:20 ends at 15:20, not at 15:00. The
// engine certifies only a stop order in which the visit ends by the shift
// end and moves no other service to end after it (the next stop, or another
// service of the same customer worked at the visit's stop). An hour no order
// fits is refused: as 'shift_end' when an order keeps every arrival promise
// and only the shift end stops it (arrival-route.js limitRefusal names the
// other cases). No shift: the option is not passed.
const shiftEndOf = (shift) => (shift ? { shiftEndMin: shift.endMin } : {});

function recordDateRejection(rejectionsByDate, date, reason) {
  if (!rejectionsByDate[date]) rejectionsByDate[date] = {};
  rejectionsByDate[date][reason] = (rejectionsByDate[date][reason] || 0) + 1;
}

function requestedServiceEntries(opts) {
  if (Array.isArray(opts.serviceTypes) && opts.serviceTypes.length) {
    const keys = Array.isArray(opts.serviceKeys) ? opts.serviceKeys : [];
    const fallbackKey = !keys.some(Boolean) && opts.serviceTypes.length === 1 && opts.serviceKey ? opts.serviceKey : '';
    return opts.serviceTypes.reduce((acc, rawType, idx) => {
      const service_type = typeof rawType === 'string' ? rawType.trim() : '';
      if (!service_type) return acc;
      const key = typeof keys[idx] === 'string' ? keys[idx].trim() : fallbackKey;
      acc.push({ service_type, ...(key ? { service_key: key } : {}) });
      return acc;
    }, []);
  }
  const single = opts.serviceType || opts.serviceKey || '';
  return single ? [{ service_type: single, ...(opts.serviceKey ? { service_key: opts.serviceKey } : {}) }] : [];
}

async function resolveCapacityRequestedServices(opts) {
  let requested = requestedServiceEntries(opts);
  if (opts.excludeServiceIds?.length && !requested.length) {
    requested = await db('scheduled_services').whereIn('id', opts.excludeServiceIds).select('service_type', 'service_id', 'service_key_snapshot');
  }
  if (Array.isArray(opts.serviceAddons) && opts.serviceAddons.length) {
    requested.push(...opts.serviceAddons.filter(Boolean));
  } else if (opts.excludeServiceIds?.length && !Array.isArray(opts.serviceAddons)) {
    const addonRows = await db('scheduled_service_addons')
      .whereIn('scheduled_service_id', opts.excludeServiceIds)
      .select('service_name as service_type', 'service_id');
    if (addonRows.length) requested.push(...addonRows);
  }
  return requested;
}

async function arrivalTargetServicesForCapabilityCheck(baseServices, opts, target) {
  const services = [...baseServices];
  if (Array.isArray(opts.serviceAddons) && opts.serviceAddons.length) {
    services.push(...opts.serviceAddons.filter(Boolean));
    return services;
  }
  if (Array.isArray(opts.serviceAddons)) return services;
  if (!require('../../config/feature-gates').techJobTypeChecksLive?.()) return services;
  const wholeStopIds = opts.arrivalWindow?.alone === true ? [] : (Array.isArray(target?.memberIds) ? target.memberIds : []);
  const serviceIds = [
    ...new Set([
      opts.arrivalWindow?.serviceId,
      ...wholeStopIds,
      ...services.map((s) => s?.id || s?.scheduled_service_id),
    ].filter(Boolean)),
  ];
  if (!serviceIds.length) return services;
  try {
    const addonRows = await db('scheduled_service_addons')
      .whereIn('scheduled_service_id', serviceIds)
      .select('service_name as service_type', 'service_id');
    if (Array.isArray(addonRows) && addonRows.length) services.push(...addonRows);
  } catch { /* mock DBs or schemas without addons table fall back to primary service */ }
  return services;
}

async function findArrivalWindowSlots(opts) {
  const { dateFrom, dateTo, durationMinutes = 60, technicianId, topN = 10 } = opts;
  let query = applyAssignable(db('technicians'));
  if (technicianId) query = query.where('technicians.id', technicianId);
  const techs = await query.select('id', 'name', 'ramp_extra_minutes');
  const now = new Date();
  // Loaded once per request, right where the techs are (technician-
  // eligibility.js) — an absent tech-day is never offered here, matching
  // the commit-time date-scoped assertAssignableTechnician check.
  const absentDays = await absentTechDays(db, { dateFrom, dateTo, technicianIds: techs.map((tech) => tech.id) });
  const shiftOf = await loadTechShifts(db, { technicianIds: techs.map((tech) => tech.id), now });
  const { ADMIN_DAY_END_MINUTES } = require('./window-rules');
  const today = etDateString(now);
  const parts = etParts(now);
  // Off (Codex #6881 r2): no route gets a travel source, so nothing is
  // driven on Google or re-checked (the source itself asks Google for
  // nothing until a route preloads through it).
  const roadCheck = opts.pickerRoadCheck === true;
  // (Owner 2026-10-29): a day whose existing stops already break an arrival promise still lists the
  // hours that add no new late stop, flagged day_already_late. Every caller of this finder is a staff
  // or technician list.
  const roads = require('./hint-road-times');
  const windows = roads.roadWindows();
  const roadTravel = roads.createPickerTravel({ spender: opts.roadSpender, budget: opts.pickerBudget });
  const slots = [];
  // Refusal counts per date (same shape as findCapacitySlots'), so the
  // availability strip can tell a day whose route could not be verified
  // from a day that is full.
  const rejectionsByDate = {};
  let evaluated = 0;
  const routes = [];
  for (const date of enumerateDates(dateFrom, dateTo, { includeWeekends: opts.includeWeekends })) {
    if (date < today) continue;
    for (const tech of techs) {
      if (absentDays.has(`${tech.id}:${date}`)) {
        recordDateRejection(rejectionsByDate, date, 'tech_absent');
        continue;
      }
      // `changes` is the caller's pending edit (duration, a re-picked
      // service address) — the same shape the save probe hands the
      // checker, so the ranking simulates the visit being saved, not the
      // one stored.
      const context = await loadArrivalRouteContext({
        // A new visit (New Appointment) is a new
        // stop at the searched address; an existing one loads its saved row.
        ...(opts.arrivalWindow.prospective ? { prospective: opts.arrivalWindow.prospective } : {
          serviceId: opts.arrivalWindow.serviceId, changes: opts.arrivalWindow.changes,
          // The staff availability box asks for the whole stop, or for this
          // service alone when the operator chose to separate it (ignored
          // when the visit is alone).
          unit: opts.arrivalWindow.unit === true, alone: opts.arrivalWindow.alone === true,
        }),
        date, technicianId: tech.id, excludeServiceIds: opts.excludeServiceIds, now,
        // Staff callers only (GATE_TECH_START_POINTS; tech-start-point.js).
        startPoints: opts.techStartPoints === true,
        // The route check: today's route under way continues from
        // the tech's current stop. `fromActiveStop` asks for that alone, on
        // the model (the tech Quick Move).
        fromActiveStop: roadCheck || opts.fromActiveStop === true,
        rampExtraMinutes: normalizeRampMinutes(tech.ramp_extra_minutes),
      });
      if (!context) continue;
      // A whole visit: the technician must be able to do every service on it
      // (the capacity path below applies the same filter).
      if (context.target.memberServices && (await require('../technician-capabilities')
        .inactiveCapabilitiesForServices(db, [tech.id], await arrivalTargetServicesForCapabilityCheck(context.target.memberServices, opts, context.target))).length) continue;
      const shift = shiftOf(tech.id, date);
      const day = shiftBounds(shift, DAY_START_HOUR * 60, ADMIN_DAY_END_MINUTES);
      const floor = Math.max(day.openMin, date === today ? parts.hour * 60 + parts.minute + 30 : 0);
      routes.push({ date, tech, context, day,
        limits: { durationMinutes, earliestStartMin: floor, latestServiceEndMin: day.closeMin, lateDays: true, ...shiftEndOf(shift) } });
    }
  }
  // The road days' routes are driven on Google, only each route's hours near
  // its best (the road band). Off-road staff-picker days (Days 7+) use
  // water-calibrated straight-line estimates so bay/river crossings do not
  // artificially undercut this week's real Google road times.
  const onRoads = routes.filter((route) => roadCheck && roads.onRoads(route.date, today, windows));
  onRoads.forEach((route) => { route.context.travel = roadTravel; });
  require('./water-crossing').applyOffRoadWaterCalibration(routes, onRoads, opts.waterCrossingCalibration);
  if (onRoads.length) await preloadBandLegs(roadTravel, onRoads);
  for (const route of routes) {
    const { date, tech, context, limits, day } = route;
    const candidates = enumerateArrivalPlacements(context, limits);
    evaluated += candidates.evaluated;
    for (const [reason, count] of Object.entries(candidates.rejections)) {
      if (!rejectionsByDate[date]) rejectionsByDate[date] = {};
      rejectionsByDate[date][reason] = (rejectionsByDate[date][reason] || 0) + count;
    }
    route.slots = candidates.placements.map(({ windowStart, windowEnd, fit }) => arrivalSlot({
      date, tech, dateFrom, windowStart, windowEnd, fit, day, context, floorMin: limits.earliestStartMin, opts,
    }));
    slots.push(...route.slots);
  }
  const ranked = rankSlotsWithBlockSteering(slots, {
    tieBreak: (a, b) => a.waiting_minutes - b.waiting_minutes
      || a.arrival_delay_minutes - b.arrival_delay_minutes || a.start_time.localeCompare(b.start_time),
  });
  return {
    slots: ranked.slice(0, topN).map((slot, i) => ({ rank: i + 1, ...slot })), evaluated, total_feasible: ranked.length,
    rejections_by_date: rejectionsByDate,
  };
}

// Road estimates come out of ONE paid Google allowance per process, shared
// with customer booking. A caller that only advises (the admin picker hint,
// opts.providerTravel === false) uses the conservative model and spends none
// of it; the save it advises checks with that same model. Everyone else keeps
// the default allowance.
function travelAllowance(opts) {
  return opts.providerTravel === false ? { maxRequests: 0 } : undefined;
}

function insertionOptionsFor(opts, context) {
  if (opts.capacityPlacement === true) return { allowInsertion: true };
  if (opts.arrivalSearch === true && opts.arrivalInsert === true && !hasInsertionIncompatibleRow(context)) {
    return { allowInsertion: true, insertionMargin: true, preserveExistingOrder: true, preserveClockOrder: true };
  }
  return { allowInsertion: false };
}

// When providerTravel is explicitly false (auto-dispatch arrivalSearch uses
// maxRequests: 0 and runs road-check.js on winners only), travel.preload is a
// no-op — skip the 3 extra simulation passes over every candidate.
async function preloadCandidateTravel(candidates, travel, opts) {
  if (opts.providerTravel === false) return;
  for (let pass = 0; pass < 3; pass++) {
    const legs = [];
    for (const candidate of candidates) evaluateArrivalPlacement(candidate.context, { ...candidate.options, collectLegs: legs });
    await travel.preload(legs);
  }
}

function arrivalBlockFields(fit, day, context, floorMin) {
  const arrivals = fit?.arrivals;
  if (!day || !Array.isArray(arrivals) || arrivals.length <= 1) return {};
  const simMeta = fit?.[SIM_META];
  const simStartMin = Number.isFinite(simMeta?.startMin)
    ? simMeta.startMin
    : (Number.isFinite(fit.finishMinute) && Number.isFinite(fit.occupiedMinutes)
      ? Math.round(fit.finishMinute - fit.occupiedMinutes)
      : day.openMin);
  const openMin = Math.max(day.openMin, Number.isFinite(floorMin) ? floorMin : 0);
  const driveBlocks = context?.blocks || [];
  const fixedIntervals = Array.isArray(simMeta?.fixedIntervals) ? simMeta.fixedIntervals : [];
  const unavailable = [...driveBlocks, ...fixedIntervals];
  const metrics = blockMetricsFromArrivals(arrivals, {
    openMin, closeMin: day.closeMin, departureMin: simStartMin, unavailable, driveBlocks,
  });
  return metrics ? { [BLOCK_METRICS]: metrics } : {};
}

function legacyBlockFields(dayStops, startMin, endMin, openMin, closeMin, newStop) {
  if (!Array.isArray(dayStops) || !dayStops.length) return {};
  const stopCoords = hasCoords(newStop) ? { lat: Number(newStop.lat), lng: Number(newStop.lng) } : null;
  const metrics = blockMetricsFromStops(dayStops, { startMin, endMin, openMin, closeMin, newStop: stopCoords });
  if (!metrics) return {};
  return {
    [BLOCK_METRICS]: metrics,
    [DAY_STOP_CONTEXT]: {
      stops: dayStops.map((s) => ({
        startMin: s.startMin, endMin: s.endMin, lat: s.lat ?? null, lng: s.lng ?? null,
      })),
      newStop: stopCoords,
      openMin,
      closeMin,
    },
  };
}

function candidateRouteOrderIds(opts, fit, targetId, options, context) {
  if (!(opts.arrivalSearch === true && opts.arrivalInsert === true && options && options.allowInsertion === true) || !Array.isArray(fit.routeOrder)) return {};
  const completed = new Set((context && context.rows || []).filter((r) => r && r.status === 'completed').map((r) => String(r.id)));
  const active = fit.routeOrder.filter((id) => id === targetId || !completed.has(String(id)));
  return { route_order_ids: active.map((id) => (id === targetId ? '__candidate__' : String(id))) };
}

async function loadOutdoorHoldsForCapacity(opts, today) {
  return loadOutdoorHoldsForBooking(opts, { todayEt: today });
}

function blockedByOutdoorHold(outdoorHolds, { date, techId, start, durationMinutes, reject }) {
  if (!outdoorHolds.length) return false;
  const hit = slotBlockedByOutdoorHold(outdoorHolds, {
    date, technicianId: techId, startMin: start, endMin: start + durationMinutes,
  });
  if (hit) reject('weather_outdoor_hold', date);
  return hit;
}

function admitsCapacityCandidate(opts, outdoorHolds, { date, techId, start, durationMinutes, reject }) {
  if (opts.customerFacing && !customerWindowAdmits({ startMin: start, endMin: start + durationMinutes })) return false;
  return !blockedByOutdoorHold(outdoorHolds, { date, techId, start, durationMinutes, reject });
}

function prospectiveFollowUpFields(opts) {
  return {
    ...(opts && opts.followupIncluded === true ? { followup_included: true } : {}),
    ...(opts && opts.notes ? { notes: opts.notes } : {}),
  };
}

async function findCapacitySlots(opts) {
  const { dateFrom, dateTo, durationMinutes = 30, technicianId, topN = 10 } = opts;
  let query = applyAssignable(db('technicians'));
  if (technicianId) query = query.where('technicians.id', technicianId);
  const techs = await query.select('id', 'name', 'ramp_extra_minutes');
  const now = new Date();
  // Loaded once per request, right where the techs are — see
  // findArrivalWindowSlots above.
  const absentDays = await absentTechDays(db, { dateFrom, dateTo, technicianIds: techs.map((tech) => tech.id) });
  const shiftOf = await loadTechShifts(db, { technicianIds: techs.map((tech) => tech.id), now });
  const { getBlackoutDates } = require('./blackout-dates');
  const requestedServices = await resolveCapacityRequestedServices(opts);
  const inactive = opts.arrivalWindow?.serviceId ? []
    : await require('../technician-capabilities').inactiveCapabilitiesForServices(db, techs.map(tech => tech.id), requestedServices);
  const inactiveTechs = new Set(inactive.map(row => row.technician_id));
  const blackout = opts.includeBlackoutDates
    ? new Set()
    : await getBlackoutDates(dateFrom, dateTo, undefined, { strict: opts.strictBlackout === true });
  const today = etDateString(now);
  const parts = etParts(now);
  const outdoorHolds = await loadOutdoorHoldsForCapacity(opts, today);
  const travel = require('../route-optimizer').createSchedulingTravel(travelAllowance(opts));
  // Loaded before the candidate loop, not just before packCapacityEnds
  // (Codex r8 P1 follow-on): capacityGapNeighbours below now resolves each
  // neighbour's credited expected-minutes per candidate via
  // stopCreditResolver, so the catalog must already be warm the first time
  // that runs, not only by the time packCapacityEnds is reached — a cold
  // cache there would silently degrade every neighbour to window-length
  // (no credit) for the whole loop, not just the first candidate.
  if (opts.packEnds === true) await ensureCatalogLoaded(db);
  const rejections = {};
  const rejectionsByDate = {};
  const reject = (reason, date) => {
    rejections[reason] = (rejections[reason] || 0) + 1;
    if (!date) return;
    if (!rejectionsByDate[date]) rejectionsByDate[date] = {};
    rejectionsByDate[date][reason] = (rejectionsByDate[date][reason] || 0) + 1;
  };
  const candidates = [];
  for (const date of enumerateDates(dateFrom, dateTo, { includeWeekends: opts.includeWeekends })) {
    if (date < today || blackout.has(date)) continue;
    for (const tech of techs) {
      if (inactiveTechs.has(tech.id)) { reject('tech_capability', date); continue; }
      if (absentDays.has(`${tech.id}:${date}`)) { reject('tech_absent', date); continue; }
      const context = await loadArrivalRouteContext({ date, technicianId: tech.id, now, travel,
        excludeServiceIds: opts.excludeServiceIds,
        // The requesting estimate's OWN uncommitted hold must not occupy the
        // route it is asking about (codex r16 P1) — the legacy/SSR page no
        // longer adopts that hold, so a tight route could otherwise omit the
        // customer's still-valid held window and leave nothing confirmable.
        // loadArrivalRouteContext has always taken this option; capacity
        // generation simply never passed it.
        excludeEstimateId: opts.excludeEstimateId,
        // The night tool's arrival search (findAvailableSlots below): the
        // arrival rules for this call alone (preserveCapacity, the per-call
        // switch older booking holds already use), today's job lengths for
        // the stops on the route (planningMinutes off: the 04:20 route pass
        // and the schedule screen plan the same day the same way), and the
        // day starting at the tech's start point like the shared model it
        // is scored on (GATE_TECH_START_POINTS; off = the office). Every
        // other caller keeps the defaults. Plan-only mode
        // (GATE_SCHEDULING_CAPACITY=plan) plans the 04:20 pass and the
        // schedule screen from the planning table, so the night search
        // plans the stops on the route from it too, for the same reason.
        preserveCapacity: opts.arrivalSearch === true,
        planningMinutes: opts.arrivalSearch !== true || schedulingPlanMinutesOnly(),
        startPoints: opts.arrivalSearch === true,
        // The van's departure (GATE_AUTO_DISPATCH_DAY_RULES): the night tool
        // passes the Settings time; every other caller keeps 08:00.
        vanDepartureMin: opts.arrivalSearch === true ? opts.departureMinutes : undefined,
        // The tech Quick Move: today's route
        // continues from the current stop, as on the non-capacity path above.
        fromActiveStop: opts.fromActiveStop === true,
        rampExtraMinutes: normalizeRampMinutes(tech.ramp_extra_minutes),
        ...(opts.arrivalWindow?.serviceId ? {
          serviceId: opts.arrivalWindow.serviceId, changes: opts.arrivalWindow.changes,
          // Same as the non-capacity path above.
          unit: opts.arrivalWindow.unit === true, alone: opts.arrivalWindow.alone === true,
        } : { prospective: { lat: opts.lat, lng: opts.lng, estimated_duration_minutes: durationMinutes,
          service_type: opts.serviceType || opts.serviceKey || requestedServices.map(row => row.service_type).join(' '),
          ...(opts.isRecurring === true ? { is_recurring: true } : {}),
          ...(opts.isCallback === true ? { is_callback: true } : {}),
          ...prospectiveFollowUpFields(opts),
          ...(opts.isNewVisit === true ? { is_new_visit: true } : {}),
          ...(opts.propertySizing ? { property_sizing: opts.propertySizing } : {}),
          // Several services under one joined label name no single planning-minutes row (placedVisitMinutes).
          ...(requestedServices.length > 1 ? { combined_services: true } : {}) } }),
      });
      if (!context) continue;
      if (opts.arrivalWindow?.serviceId && (await require('../technician-capabilities')
        // A whole visit carries every member's service plus add-ons: the technician
        // must be able to do all of them.
        .inactiveCapabilitiesForServices(db, [tech.id], await arrivalTargetServicesForCapabilityCheck(context.target.memberServices || [context.target], opts, context.target))).length) continue;
      // This technician's own hours inside the shared shift (shiftBounds): no
      // set hours = the shared shift, and the loop below admits what it did.
      const shift = shiftOf(tech.id, date);
      const day = shiftBounds(shift, SHIFT.startMinutes, SHIFT.endMinutes);
      const floor = Math.max(day.openMin, startFloorFor(date, opts.earliestStartMin, opts.startFloorByDate),
        date === today ? parts.hour * 60 + parts.minute + 30 : 0);
      // Enumerate every on-the-hour start through the shift close and let
      // placementFitsShift (scheduling/policy.js) decide admission from the
      // real (start, start+durationMinutes) window — the loop used to stop
      // 2 hours early (SHIFT.arrivalMinutes), which silently dropped 17:00
      // candidates that fit a normal 60-minute job comfortably before the
      // 18:00 close (Codex r1 P1 on #4663). SHIFT.startMinutes is 08:00 — the
      // full operating shift, not the documented public/token offer grid
      // (09:00-17:00). A customerFacing caller (the estimate picker, /book
      // and everything that shares its builder) additionally runs
      // customerWindowAdmits — the grid floor AND the resolved
      // (booking_config-aware) close in one check — so
      // capacity mode never hands a customer surface an 08:00 candidate or a
      // start past a preserved earlier close
      // the public route contract doesn't describe; staff/optimizer callers
      // that never pass customerFacing are unaffected and stay on the raw
      // shift bound below (Codex r3 P0, r4 P2 on #4663).
      for (let start = Math.ceil(floor / 60) * 60; start < SHIFT.endMinutes; start += 60) {
        if (!admitsCapacityCandidate(opts, outdoorHolds, { date, techId: tech.id, start, durationMinutes, reject })) continue;
        // The job must also end by this technician's own close. The hours tried stay those of
        // the shared shift whatever the job's length is: a stored length that is not positive
        // is refused hour by hour by placementFitsShift, as before.
        if (start + durationMinutes > day.closeMin || !placementFitsShift(start, start + durationMinutes)) continue;
        candidates.push({ context, date, tech, start, day, floor, options: {
          windowStart: minutesToTime(start), windowEnd: minutesToTime(start + durationMinutes),
          // Owner policy: ordinary setup/closeout is already in the on-site allowance.
          // Standalone auto-dispatch arrival searches (opts.arrivalInsert) insert the
          // moved visit into numbered destination days via apply.js placeInRoute
          // (placeMovedVisit), so allow mid-route insertion with the same 15-minute
          // insertion margin instead of forcing candidates behind route_order 999.
          durationMinutes, bufferMinutes: 0, ...insertionOptionsFor(opts, context),
          // The route must also end the visit inside this technician's shift (both checks below).
          ...shiftEndOf(shift),
        } });
      }
    }
  }
  // Pairwise matrix estimates generate candidates; repeated simulation asks
  // for affected legs at their predicted departures. All Google work shares
  // one bounded, request-local budget across the complete calendar horizon.
  await preloadCandidateTravel(candidates, travel, opts);
  const slots = [];
  // Zone route days (GATE_ZONE_ROUTE_DAYS): a customer-facing caller that
  // resolved the request's zone (opts.zoneSlug — /book and the estimate
  // picker) gets a per-candidate cap, lifted on that zone's route weekday
  // (scheduling/zone-route-days.js). Config is read once per request, and
  // only when the gate is on and a zone was passed — otherwise the cap below
  // is the same flat value as before.
  const zoneRouteDays = opts.customerFacing && opts.zoneSlug && zoneRouteDaysLive()
    ? await readZoneRouteDays(db) : null;
  const capFor = (date, technicianId) => (opts.customerFacing
    ? customerMaxDetourMinutes(zoneRouteDays ? { date, technicianId, zoneSlug: opts.zoneSlug, zoneRouteDays } : undefined)
    : Infinity);
  for (const candidate of candidates) {
    const { context, date, tech, start, day, floor, options } = candidate;
    const fit = evaluateArrivalPlacement(context, options);
    if (!fit.feasible) { reject(fit.reason, date); continue; }
    // Existing save probes have no traffic preload; their fallback must fit too.
    if (!opts.capacityPlacement && !evaluateArrivalPlacement({ ...context, travel: null }, options).feasible) {
      reject('conservative_travel', date);
      continue;
    }
    if (fit.detourMinutes > capFor(date, tech.id)) { reject('detour_cap', date); continue; }
    const index = fit.routeOrder.indexOf(context.target.id);
    const byId = new Map(context.rows.map(row => [row.id, row]));
    const familyScore = serviceFamilyPreference(context.rows.filter(row => row.technician_id === tech.id),
      context.target.service_type, { before: byId.get(fit.routeOrder[index - 1]), after: byId.get(fit.routeOrder[index + 1]) });
    const daysOut = Math.max(0, (new Date(`${date}T12:00:00Z`) - new Date(`${dateFrom}T12:00:00Z`)) / 86400000);
    const legs = capacityLegs({ fit, target: context.target });
    slots.push({ date, technician: { id: tech.id, name: tech.name }, start_time: options.windowStart,
      end_time: options.windowEnd, detour_minutes: fit.detourMinutes, total_drive_minutes: fit.driveMinutes,
      // The drive into this stop as the simulation drove it, so a picker can
      // show "N min here". from_name stays null: route rows carry no name.
      drive_in_minutes: legs.driveIn, from_home_base: legs.fromHome, from_name: null,
      score: fit.detourMinutes + daysOut * 0.5 - familyScore, service_family_score: familyScore,
      occupied_minutes: fit.occupiedMinutes, waiting_minutes: fit.waitingMinutes,
      estimated_arrival: fit.estimatedArrival, route_arrivals: fit.arrivals,
      ...(Number.isFinite(fit.arrivalMarginMinutes) ? { arrival_margin_minutes: fit.arrivalMarginMinutes } : {}),
      ...candidateRouteOrderIds(opts, fit, context.target.id, options, context),
      // The simulation's own arrival delay past THIS slot's start (same field
      // findArrivalWindowSlots already exposes) — packCapacityEnds' self-serve
      // arrival grace (owner ruling 2026-09-28) reads it to decide whether a
      // strict-travel-gap-rejected packed end is still within the leniency.
      arrival_delay_minutes: fit.arrivalDelayMinutes,
      return_time: minutesToTime(Math.ceil(fit.finishMinute)),
      route_mode: 'arrival_windows', travel_source: fit.travelSource, travel_reasons: fit.travelReasons,
      stops_that_day: fit.arrivals.length - 1, latest_start_min: start,
      ...withRampField(context.rampExtraMinutes), ...capacityStaffTieField(context, tech.id, fit, opts),
      ...arrivalBlockFields(fit, day, context, floor),
      // Route neighbours of this placement (packed-ends filter below) — BY
      // TIME, including unassigned fixed blockers (Codex r3 P1; see
      // capacityGapNeighbours).
      _gap: capacityGapNeighbours(context, fit, start),
    });
  }
  const packed = opts.packEnds === true ? packCapacityEnds(slots, {
    lat: opts.lat, lng: opts.lng, durationMinutes, expectedMinutes: opts.expectedMinutes,
    // Self-serve arrival grace opt-in (owner ruling 2026-09-28) — ONLY
    // estimate-slot-availability.js ever passes this; see packCapacityEnds'
    // own header for why /book and every other packEnds:true caller must not.
    arrivalGrace: opts.arrivalGrace === true,
    // /book's online-booking grace (GATE_BOOK_ARRIVAL_GRACE, owner-approved
    // 2026-09-29) — a DIFFERENT opt-in from arrivalGrace above: it packs
    // against BOTH route neighbours with the exact rule /book's offer mirror
    // and commit probe use (book-arrival-grace.js). Only routes/booking.js's
    // buildBookingAvailability ever passes it, and only with the gate live.
    bookArrivalGrace: opts.bookArrivalGrace === true,
  }) : slots;
  for (const slot of packed) delete slot._gap;
  const ranked = rankSlotsWithBlockSteering(packed, {
    tieBreak: (a, b) => a.waiting_minutes - b.waiting_minutes || a.start_time.localeCompare(b.start_time),
  });
  // The days actually searched (open, someone working) — the loop's own skips — as findAvailableSlots reports them.
  const searchedDates = enumerateDates(dateFrom, dateTo, { includeWeekends: opts.includeWeekends })
    .filter((date) => date >= today && !blackout.has(date)
      && techs.some((tech) => !inactiveTechs.has(tech.id) && !absentDays.has(`${tech.id}:${date}`)));
  return { slots: ranked.slice(0, topN).map((slot, i) => ({ rank: i + 1, ...slot })),
    evaluated: candidates.length, total_feasible: ranked.length, rejections, rejections_by_date: rejectionsByDate,
    searched_dates: searchedDates, travel: travel.diagnostics() };
}

// Route neighbours of a capacity placement, BY TIME rather than
// fit.routeOrder alone (Codex r3 P1): routeOrder only ever lists the
// SELECTED technician's own stops (completed + pending + the candidate) —
// an unassigned committed visit is a fixed blocker on every technician's
// route (see fixedRows in arrival-route.js) but never appears in
// routeOrder, so a day whose only stop was unassigned collapsed to an
// empty-day gap identity (prevId/nextId both null) and packCapacityEnds
// below kept every hour around the blocker instead of packing against it.
// Merges routeOrder's own stops with the day's unassigned rows (both from
// context.rows), sorted by (allocation-expanded) start, and picks this
// candidate's real time neighbours from that merged list.
//
// Version-2 combined allocations, expanded through visit-capacity.js's
// occupiedRows to their real summed span, with each row's credited
// expected-minutes attached via occupancy.js's stopCreditResolver (summed
// per allocation, not each member's own raw-window credit) — the SAME
// expansion + resolver buildDayStops was wired to in Codex r7 P1, so
// capacity and legacy paths share one neighbour representation (Codex r8
// P1). Before this, a v2 member here was anchored and reshaped from its OWN
// raw window: two credited 09:00-10:00 members occupying (expanded)
// 09:00-11:00 anchored at 10:00, so packCapacityEnds kept a 10:00 packed
// end and dropped the real 11:00 one, then buildBookingAvailability's own
// (already-expanded) commit-side mirror rejected the kept 10:00 as still
// occupied — no offer at all, though 11:00 was genuinely valid.
// Version-2 combined-allocation expansion (occupiedRows) + the SAME
// expected-minutes credit resolver (stopCreditResolver) every other reader
// of a day's rows shares — the one place raw scheduled_services rows become
// the {startMin, endMin, expectedMinutes} shape capacityNeighbourEntity and
// every travel-gap probe in this module read. Pulled out of
// capacityGapNeighbours (Codex r4 on #5314) so a caller outside this
// module's own per-candidate loop — slot-reservation.js's reserve-time rival-
// hold check — can build the exact same neighbour shape instead of
// hand-rolling the expansion. Requires the sync expected-minutes catalog to
// already be warm (ensureCatalogLoaded) exactly like every other caller.
function expandRowsWithCredit(rows, rampOpts = null) {
  const creditResolver = stopCreditResolver(rows);
  const techId = rampOpts && rampOpts.technicianId;
  const ramp = normalizeRampMinutes(rampOpts && rampOpts.rampExtraMinutes);
  return occupiedRows(rows).map((row) => {
    const sameTech = ramp > 0 && row.technician_id != null && techId != null && String(row.technician_id) === String(techId);
    return { ...row, expectedMinutes: creditResolver(row, row.endMin - row.startMin) + (sameTech ? ramp : 0) };
  });
}

function capacityGapNeighbours(context, fit, startMin) {
  const expanded = expandRowsWithCredit(context.rows, {
    technicianId: context.target.technician_id,
    rampExtraMinutes: context.rampExtraMinutes,
  });
  const expandedById = new Map(expanded.map((row) => [row.id, row]));
  const anchors = [
    ...fit.routeOrder
      .filter((id) => id !== context.target.id)
      .map((id) => ({ id, startMin: expandedById.get(id)?.startMin })),
    ...expanded
      .filter((row) => row.technician_id == null && row.status !== 'completed')
      .map((row) => ({ id: row.id, startMin: row.startMin })),
  ].filter((a) => Number.isFinite(a.startMin)).sort((a, b) => a.startMin - b.startMin);
  let prevId = null;
  let nextId = null;
  for (const anchor of anchors) {
    if (anchor.startMin <= startMin) prevId = anchor.id;
    else { nextId = anchor.id; break; }
  }
  // Row references too (Codex r7 P1) — packCapacityEnds needs each
  // neighbour's own coords/window/service identity to run the customer-
  // facing travel-gap predicate before picking a group's packed endpoint.
  // Resolved from the SAME expanded map as the anchors above (Codex r8 P1)
  // — never the raw context.rows member.
  //
  // Every live hold on this tech/date (Codex r2 P1, #5314): prevId/nextId
  // above keep only the SINGLE nearest anchor per side (latest-starting
  // before, earliest-starting after) — the right approximation for a real
  // committed route, where the latest-starting earlier stop is also the
  // latest-ENDING one. A hold's stored window is a PROMISE, not a fixed
  // slot, so an earlier-starting hold can still end later than a
  // later-starting committed stop that the anchor scan picked instead,
  // leaving that hold's own buffer requirement against the candidate
  // completely unchecked. packCapacityEnds' grace only ever waives the ONE
  // neighbour it was asked about — never a hold — so it must check every
  // live hold explicitly before granting.
  return {
    prevId, nextId,
    prevRow: prevId != null ? expandedById.get(prevId) : null,
    nextRow: nextId != null ? expandedById.get(nextId) : null,
    holdRows: expanded.filter((row) => isHoldStop(row)),
    // Every stop on the day (allocation-expanded, credit attached) —
    // packCapacityEnds' /book mode (GATE_BOOK_ARRIVAL_GRACE) judges a
    // candidate against the SAME whole-day stop set /book's own offer mirror
    // reads, not just the one nearest anchor per side.
    dayRows: expanded,
  };
}

// A capacityGapNeighbours neighbour (occupiedRows' allocation-expanded
// startMin/endMin, plus stopCreditResolver's summed expectedMinutes — Codex
// r8 P1) reshaped into the {startMin, endMin, lat, lng, windowMinutes,
// expectedMinutes} entity travel-gap.js's violatesTravelGap reads. Mirrors
// buildDayStops' Codex r7 P1 fix so capacity and legacy paths share one
// neighbour representation; expectedMinutes falls back to the full window
// (no credit) only for a malformed row missing the resolver's attached
// value, which production never produces.
function capacityNeighbourEntity(row) {
  if (!row || !Number.isFinite(row.startMin) || !Number.isFinite(row.endMin)) return null;
  const windowMinutes = Math.max(0, row.endMin - row.startMin);
  return {
    startMin: row.startMin, endMin: row.endMin,
    lat: row.lat ?? null, lng: row.lng ?? null, windowMinutes,
    expectedMinutes: Number.isFinite(row.expectedMinutes) ? row.expectedMinutes : windowMinutes,
  };
}

// capacityNeighbourEntity plus the two facts book-arrival-grace.js's waiver
// reads: whether the stop is a live hold and which technician it is assigned
// to. The identical shape routes/booking.js's mirror rows carry.
function capacityStopEntity(row) {
  const entity = capacityNeighbourEntity(row);
  return entity ? { ...entity, hold: isHoldStop(row), technician_id: row.technician_id ?? null } : null;
}

function sameAssignedTech(row, slot) {
  return row?.technician_id != null && String(row.technician_id) === String(slot?.technician?.id);
}

// Packed-ends for capacity results (Codex r2 P1): findCapacitySlots
// enumerates EVERY feasible whole-hour start against the complete route, so
// a customer-facing caller would still see the hole-making mid-gap hours.
// Group feasible placements by (date, tech, previous stop, next stop) and
// keep only the earliest start when the gap follows a real stop and the
// latest when it precedes one; a gap bordered by no stop (empty day) keeps
// every hour, exactly as the non-capacity packEnds rule does.
//
// `caller` ({ lat, lng, durationMinutes, expectedMinutes }, Codex r7 P1):
// the customer-facing travel-gap predicate (violatesTravelGap, the SAME one
// booking.js's own commit-gate mirror applies) is now run against each
// group's candidates BEFORE picking the packed endpoint, not after. Arrival-
// window route feasibility (evaluateArrivalPlacement) models real drive but
// not this buffer/credit rule, so it could accept a start (say 10:00, right
// after a 09:00-10:00 stop) the customer-facing gate would reject — picking
// that as "the" packed end first, with no fallback, made the whole gap look
// unavailable even when a later start (11:00+) the OLD grid-scan would have
// tried was genuinely fine. Filtering first means the packed pick is always
// one the commit gate would also accept; a group with no survivors on a
// side offers nothing from that side, same as every other packed-ends rule
// in this codebase — never a synthesized fallback.
//
// Self-serve arrival grace (owner ruling 2026-09-28, "I'd rather be more
// lenient than strict" — Parrish live miss): a customer-picked time names an
// ARRIVAL window, so a candidate that fails the strict travel-gap buffer is
// still offered when the day's own route simulation already proves the
// technician arrives within selfServeArrivalGraceMinutes of THIS slot's
// start (slot.arrival_delay_minutes — only ever set on a slot that already
// passed evaluateArrivalPlacement's feasibility check, so "the simulation
// found it feasible" is a precondition of the slot existing at all here).
//
// SCOPED TO THE ESTIMATE PICKER ONLY (Codex r1 P1, #5314 — /book later got its
// OWN opt-in, `bookArrivalGrace`, and its own both-neighbour pick below,
// packCapacityEndsForBook, once its commit could honor a grace-kept slot;
// GATE_BOOK_ARRIVAL_GRACE, owner-approved 2026-09-29): packCapacityEnds
// itself runs for every packEnds:true caller (booking.js's
// buildBookingAvailability too — /book, voice, re-service, inspection, every
// public reschedule), but that builder's own commit path (createSelfBooking,
// the rebooker) runs a STRICT pre-verify travel probe the estimate picker's
// commit does not, so a grace-kept slot there would 409 SLOT_TAKEN before
// ever reaching verifyArrivalCapacity. `caller.arrivalGrace === true` is the
// ONLY signal that opts a call into grace — passed by
// estimate-slot-availability.js alone (guard-tested); every other caller,
// including booking.js's own packEnds:true call, is byte-identical to
// before this whole lane regardless of the env value.
// A live estimate hold neighbour NEVER gives grace — it may evaporate before
// this slot is ever committed, unlike a real committed stop the simulation
// already routed around. Grace may only waive the travel BUFFER against the
// PREVIOUS stop (the candidate itself arriving late, inside its own arrival
// window) — never a real overlap, never a live hold, and never the next
// stop's side, since the next customer's promised start is not this
// customer's to spend.
function graceWaivesBufferOnly(arrivalGraceOptIn, slot, row, candidate, neighbour) {
  // Only a previous stop the simulation actually routed THIS technician
  // through: an unassigned blocker is a fixed overlap to the simulator, with
  // no drive modelled to or from it (Codex r3 P1 on #5314).
  if (!arrivalGraceOptIn || isHoldStop(row) || !sameAssignedTech(row, slot)) return false;
  const grace = selfServeArrivalGraceMinutes({ date: slot.date });
  if (!(grace > 0) || !Number.isFinite(slot.arrival_delay_minutes)) return false;
  if (slot.arrival_delay_minutes > grace) return false;
  // Every live hold is checked separately, for EVERY graced slot, in
  // withinArrivalGrace (Codex r5 P1 on #5314).
  return travelGapConflicts(candidate, [neighbour]).every((c) => c.reason === 'travel_gap');
}

// The candidate entity travel-gap.js reads, from a capacity slot + caller.
function capacityCandidateEntity(slot, caller) {
  const startMin = timeToMinutes(slot.start_time);
  const endMin = timeToMinutes(slot.end_time);
  if (!Number.isFinite(startMin) || !Number.isFinite(endMin)) return null;
  const ownWindow = Number.isFinite(caller.durationMinutes) ? caller.durationMinutes : (endMin - startMin);
  return {
    startMin, endMin, lat: caller.lat ?? null, lng: caller.lng ?? null, windowMinutes: ownWindow,
    expectedMinutes: capExpectedMinutesWithRamp(caller.expectedMinutes, slot?.ramp_extra_minutes, ownWindow),
  };
}

// No live hold on this technician's route (or unassigned) may sit inside the
// strict buffer of a graced slot. capacityGapNeighbours keeps only the
// nearest anchor per side, and an earlier-starting hold can end later than a
// later-starting committed stop (Codex r2 P1), so every hold is checked —
// and for EVERY graced slot, not just ones whose anchor needed a waiver:
// reserveSlot re-checks rival holds for every graced offer, so the offer
// must too or it dead-ends in a 409 (Codex r5 P1). Another technician's
// hold is on a different route (Codex r3 P2).
function liveHoldsClear(slot, candidate) {
  if (!travelGapEnabled() || !candidate) return true;
  const holdRows = (slot._gap?.holdRows || []).filter((holdRow) => holdRow.technician_id == null || sameAssignedTech(holdRow, slot));
  return holdRows.every((holdRow) => {
    const holdNeighbour = capacityNeighbourEntity(holdRow);
    return !holdNeighbour || !violatesTravelGap(candidate, [holdNeighbour]);
  });
}

// Offer/commit parity: with grace opted in and on for the slot's date,
// commit (verifyArrivalCapacity) refuses any fit delayed past grace, so the
// offer must drop those slots too — including ones that pass the strict
// buffer outright. Applied BEFORE a group picks its packed endpoint (Codex
// r1 P2), not as a final pass after — a later, still-valid candidate on the
// same side must not be lost because an earlier one failed only on grace.
function withinArrivalGrace(arrivalGraceOptIn, slot, caller) {
  if (!arrivalGraceOptIn) return true;
  const grace = selfServeArrivalGraceMinutes({ date: slot.date });
  if (!(grace > 0)) return true;
  if (Number.isFinite(slot.arrival_delay_minutes) && slot.arrival_delay_minutes > grace) return false;
  return liveHoldsClear(slot, capacityCandidateEntity(slot, caller));
}

// /book mode (caller.bookArrivalGrace === true, GATE_BOOK_ARRIVAL_GRACE): the
// SAME per-candidate admission /book's offer mirror applies in
// routes/booking.js (book-arrival-grace.js bookGapAdmits over the day's
// stops), so a packed pick is exactly one the mirror keeps.
//
// Why this exists (owner-approved 2026-09-29; Fable read-only prod runs: this
// finder saw 8 bookable Parrish days at cap 30 while /book showed 3): the
// default pick above tests each group's prev-side candidate against the
// PREVIOUS stop only and its next-side candidate against the NEXT stop only.
// A candidate that clears its own neighbour can still crowd the OTHER one; it
// survived here and was then dropped by the mirror's both-neighbour check,
// often emptying 4-7-stop days. Here every candidate is checked against every
// neighbour (and overlap and live hold) BEFORE a group's endpoint is chosen,
// so a later candidate that clears both is never lost to an earlier one that
// crowds the far side. Graced waivers follow bookGapAdmits exactly: previous
// assigned committed stop only, simulation delay within grace, holds clear.
function packCapacityEndsForBook(slots, caller) {
  const admitted = new Map();
  const admits = (slot) => {
    if (!admitted.has(slot)) {
      const candidate = capacityCandidateEntity(slot, caller);
      const grace = selfServeArrivalGraceMinutes({ date: slot.date });
      const stops = (slot._gap?.dayRows || [])
        .filter((row) => row.technician_id == null || sameAssignedTech(row, slot))
        .map(capacityStopEntity).filter(Boolean);
      admitted.set(slot, delayWithinGrace(slot.arrival_delay_minutes, grace)
        && (!candidate || !travelGapEnabled()
          || bookGapAdmits(candidate, stops, {
            technicianId: slot.technician?.id, grace, arrivalDelayMinutes: slot.arrival_delay_minutes,
          })));
    }
    return admitted.get(slot);
  };
  const groups = new Map();
  for (const slot of slots) {
    const key = `${slot.date}|${slot.technician.id}|${slot._gap?.prevId ?? ''}|${slot._gap?.nextId ?? ''}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(slot);
  }
  const keep = new Set();
  for (const group of groups.values()) {
    const prevReal = group[0]._gap?.prevId != null;
    const nextReal = group[0]._gap?.nextId != null;
    const survivors = group.slice().sort((a, b) => a.start_time.localeCompare(b.start_time)).filter(admits);
    if (!survivors.length) continue;
    if (!prevReal && !nextReal) { for (const s of survivors) keep.add(s); continue; }
    if (prevReal) keep.add(survivors[0]);
    if (nextReal) keep.add(survivors[survivors.length - 1]);
  }
  return slots.filter((s) => keep.has(s));
}

function packCapacityEnds(slots, caller = {}) {
  if (caller.bookArrivalGrace === true) {
    // /book mode applies only to a date whose grace is positive: a zero-grace
    // date (same-day pick, env 0) keeps the OLD packing byte for byte — the
    // same per-date rule routes/booking.js signs its policy tag under.
    // Groups key on date, so packing the two subsets separately is exact.
    const graced = slots.filter((s) => selfServeArrivalGraceMinutes({ date: s.date }) > 0);
    if (graced.length === slots.length) return packCapacityEndsForBook(slots, caller);
    const plain = packCapacityEnds(slots.filter((s) => !graced.includes(s)), { ...caller, bookArrivalGrace: false });
    const kept = new Set([...packCapacityEndsForBook(graced, caller), ...plain]);
    return slots.filter((s) => kept.has(s));
  }
  const arrivalGraceOptIn = caller.arrivalGrace === true;
  const groups = new Map();
  for (const slot of slots) {
    const key = `${slot.date}|${slot.technician.id}|${slot._gap?.prevId ?? ''}|${slot._gap?.nextId ?? ''}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(slot);
  }
  const clearsTravelGap = (slot, row, side) => {
    if (!travelGapEnabled()) return true;
    const neighbour = capacityNeighbourEntity(row);
    if (!neighbour) return true;
    const candidate = capacityCandidateEntity(slot, caller);
    if (!candidate) return true;
    if (!violatesTravelGap(candidate, [neighbour])) return true;
    return side === 'prev' && graceWaivesBufferOnly(arrivalGraceOptIn, slot, row, candidate, neighbour);
  };
  const keep = new Set();
  for (const group of groups.values()) {
    const prevReal = group[0]._gap?.prevId != null;
    const nextReal = group[0]._gap?.nextId != null;
    if (!prevReal && !nextReal) {
      for (const s of group) if (withinArrivalGrace(arrivalGraceOptIn, s, caller)) keep.add(s);
      continue;
    }
    const byStart = group.slice().sort((a, b) => a.start_time.localeCompare(b.start_time));
    if (prevReal) {
      const survivors = byStart.filter((s) => clearsTravelGap(s, group[0]._gap.prevRow, 'prev')
        && withinArrivalGrace(arrivalGraceOptIn, s, caller));
      if (survivors.length) keep.add(survivors[0]);
    }
    if (nextReal) {
      const survivors = byStart.filter((s) => clearsTravelGap(s, group[0]._gap.nextRow, 'next')
        && withinArrivalGrace(arrivalGraceOptIn, s, caller));
      if (survivors.length) keep.add(survivors[survivors.length - 1]);
    }
  }
  return slots.filter((s) => keep.has(s));
}

// The candidate's own expected-minutes credit (owner ruling 2026-09-23),
// resolved ONCE per findAvailableSlots call — extracted from the main
// function to keep its own branching down (Codex r4 P2 complexity finding).
// wantsExpectedMinutesCredit false (staff/optimizer callers, or the gate
// off for everyone else) skips the catalog read entirely and returns the
// legacy zero-padding shape.
async function resolveCandidateExpectedMinutes({
  wantsExpectedMinutesCredit, durationMinutes, expectedMinutes, serviceKey, serviceType,
}) {
  if (!wantsExpectedMinutesCredit) return { candidateExpectedMinutes: durationMinutes, candidatePadding: 0 };
  await ensureCatalogLoaded(db);
  const candidateExpectedMinutes = Number.isFinite(expectedMinutes) && expectedMinutes > 0
    ? Math.min(expectedMinutes, durationMinutes)
    : expectedMinutesSync({ serviceKey, serviceType, windowMinutes: durationMinutes });
  return { candidateExpectedMinutes, candidatePadding: Math.max(0, durationMinutes - candidateExpectedMinutes) };
}

// One tech's route stops for one day: filtered to this tech (packed-ends
// callers also anchor on unassigned committed visits — Codex r2 P1), run
// through visit-capacity.js's occupiedRows (the SAME version-2 combined-
// allocation expansion occupancy.js's shared anchor loader uses — a raw
// member row's own window_end understates its real, promised span, so
// without this a two-member allocation stamped 09:00-10:00 each looked
// done at 10:00 while occupancy/commit expand it through the summed 11:00,
// offering an 11:00 packed slot the commit gate then rejected as occupied
// — Codex r5 P1), mapped to the {startMin, endMin, expectedMinutes?} shape
// the gap geometry below reads, sorted by start. Extracted so
// findAvailableSlots' own branching stays in the loop that drives it, not
// the row-shaping itself.
function buildDayStops(services, {
  tech, date, excludeSet, wantsPackedEnds, wantsExpectedMinutesCredit,
}) {
  const filtered = services.filter((s) => {
    if (excludeSet.has(String(s.id))) return false;
    if (toDateStr(s.scheduled_date) !== date) return false;
    // Packed-ends callers (customer-facing): an UNASSIGNED committed
    // visit is a real stop someone will serve that day — it anchors the
    // packing on every tech's route rather than reading as an open day
    // that fans out every grid hour (Codex r2 P1). Legacy callers keep
    // the per-tech route byte-identical.
    return s.technician_id === tech.id || (wantsPackedEnds && s.technician_id == null);
  });
  // One resolver per this tech/date's row set (occupancy.js's
  // stopCreditResolver, shared with the commit-side travel probe and
  // listOccupiedWindows) — NOT a plain per-row expectedMinutesSync call
  // (Codex r7 P1): a version-2 combined allocation's members each carry
  // only their OWN catalog credit, but occupiedRows below expands every
  // member to the allocation's SUMMED span, so crediting one member's own
  // minutes against that summed window understated it (two 60-min members
  // 09:00-11:00 read as done at 09:45 instead of the aggregate 10:30) —
  // exactly the offer/commit mismatch stopCreditResolver's own header
  // describes for the identical bug on the commit side. Built from
  // `filtered` (raw, pre-expansion rows) so its internal allocation sums
  // are computed from each member's own raw span, same as the resolver's
  // own commit-side callers.
  const creditResolver = wantsExpectedMinutesCredit ? stopCreditResolver(filtered) : null;
  const techRamp = normalizeRampMinutes(tech.ramp_extra_minutes);
  return occupiedRows(filtered)
    .map((s) => {
      // s.startMin/s.endMin are occupiedRows' own (allocation-expanded for
      // a version-2 combined member, else identical to the plain
      // window_start/window_end-or-duration fallback this file always used).
      const { startMin, endMin } = s;
      const rowRamp = s.technician_id === tech.id ? techRamp : 0;
      return {
        id: s.id,
        technician_id: s.technician_id ?? null,
        lat: s.svc_lat || s.cust_lat,
        lng: s.svc_lng || s.cust_lng,
        startMin,
        endMin,
        customer: `${s.first_name || ''} ${s.last_name || ''}`.trim() || 'Unknown',
        city: s.city,
        service_type: s.service_type,
        estimated_duration_minutes: s.estimated_duration_minutes,
        ...(isHoldStop(s) ? { hold: true } : {}),
        // Expected-minutes padding credit (owner ruling 2026-09-23) — only
        // resolved for a customer-facing caller; a plain endMin-startMin
        // window with no catalog match degrades to the legacy endMin/zero
        // padding (see packedBounds).
        ...(creditResolver ? {
          expectedMinutes: creditResolver(s, endMin - startMin) + rowRamp,
        } : {}),
      };
    })
    .sort((a, b) => a.startMin - b.startMin);
}

// Adapts a dayStops row ({startMin, endMin, expectedMinutes?}) to the
// {rawStartMin, rawEndMin, expectedEndMin} shape scheduling/packing-
// geometry.js's packedBounds reads — the same credited-effective-end math
// travel-gap.js's effectiveEndMinutes/paddingMinutesOf compute internally.
// HQ anchors are never passed through this (see evaluateGap): a zero-width
// "stop" would otherwise read as having zero window padding and wrongly
// pick up a full buffer credit HQ legs must never carry.
function toPackingBoundAnchor(stop) {
  const windowMinutes = stop.endMin - stop.startMin;
  const expected = Number.isFinite(stop.expectedMinutes) ? Math.min(stop.expectedMinutes, windowMinutes) : windowMinutes;
  return {
    rawStartMin: stop.startMin,
    rawEndMin: stop.endMin,
    expectedEndMin: stop.startMin + expected,
    ...(stop.hold ? { hold: true } : {}),
    ...(stop.hold || stop.technician_id == null ? { strict: true } : {}),
  };
}

// A capacity placement's drive in, as its own route simulation drove it
// (waiting excluded), and whether it starts from home base. These are model
// numbers: the road-times gate re-prices gap chips only, and capacity chips
// show as estimates (Codex #6045 r3-r9).
function capacityLegs({ fit, target }) {
  const arrivals = fit.arrivals || [];
  const at = arrivals.findIndex((row) => row.id === target.id);
  if (at < 0) return { driveIn: null, fromHome: null };
  const drive = Number(arrivals[at].drive);
  const knownOrigin = at > 0 || !!fit.origin;
  return {
    driveIn: knownOrigin && Number.isFinite(drive) ? Math.max(0, Math.round(drive)) : null,
    fromHome: at === 0 ? (fit.origin ? fit.origin.isHome === true : null) : false,
  };
}

// The geometry of ONE route gap (between consecutive anchors prev/next):
// how much drive the detour adds, how early/late a candidate can start in
// it, and a maker for the candidate object at a given start. Pulled out of
// findAvailableSlots' loop (Codex r4 P2 complexity finding) — this is the
// single most decision-heavy piece of the scoring, and it has no reason to
// share a function scope with the day/tech enumeration around it.
// `geo` carries the invariants resolved once per findAvailableSlots call:
// { newStop, dateFrom, stopBuffer, candidateExpectedMinutes, durationMinutes,
//   dayOpen, earliestStartMin, startFloorByDate, todayEt, todayFloorMin }.
function evaluateGap(prev, next, { date, tech, dayStops, geo, dayClose }) {
  const {
    newStop, dateFrom, stopBuffer, candidateExpectedMinutes,
    durationMinutes, dayOpen, earliestStartMin, startFloorByDate, todayEt, todayFloorMin,
    arrivalGraceMinutes = 0,
  } = geo;
  const techRamp = normalizeRampMinutes(tech?.ramp_extra_minutes);
  const techCandidateExpectedMinutes = techRamp > 0 && Number.isFinite(candidateExpectedMinutes)
    ? Math.min(durationMinutes, candidateExpectedMinutes + techRamp)
    : candidateExpectedMinutes;
  const baselineDrive = driveMin(prev, next);
  const driveIn = driveMin(prev, newStop);
  const driveOut = driveMin(newStop, next);
  const detourDrive = driveIn + driveOut;
  const extraDrive = Math.max(0, detourDrive - baselineDrive);

  const prevIsStop = prev.id !== 'HQ_START';
  const nextIsStop = next.id !== 'HQ_END';

  // Neighbour-buffer geometry (owner ruling 2026-09-23), via the shared
  // packing-geometry.js formula every customer-facing picker now shares
  // (Codex r5 structural fix — this file, availability.js and booking.js
  // each carried a slightly different, independently-buggy copy). HQ legs
  // never get a buffer, padding credit, or the raw-overlap clamp — they are
  // not real stops, so packedBounds sees `null` on that side and this file
  // falls back to the plain drive-only shape, exactly as before.
  const { earliestStart: earliestFromPrevStop, latestStart: latestFromNextStop } = packedBounds({
    prev: prevIsStop ? toPackingBoundAnchor(prev) : null,
    next: nextIsStop ? toPackingBoundAnchor(next) : null,
    durationMinutes, expectedMinutes: techCandidateExpectedMinutes,
    driveIn, driveOut, buffer: stopBuffer, arrivalGraceMinutes,
  });

  // Earliest the new job could start: after the previous anchor's
  // (effective) end + drive from prev → new — floored at "now + lead" when
  // the date is today. Against a REAL prev stop, packedBounds' earliestStart
  // already floors at prev's own RAW end (Codex r5 P1: credit can move the
  // effective end earlier, but the candidate can never start before prev's
  // PROMISED window truly closes, however much credit prev carries).
  const earliestFloor = Math.max(
    dayOpen,
    prevIsStop ? earliestFromPrevStop : (prev.endMin + driveIn),
    date === todayEt ? todayFloorMin : 0,
    // honor a hard time-window lower bound, all dates or per date (0 = no-op)
    startFloorFor(date, earliestStartMin, startFloorByDate),
  );
  // Must allow drive from new → next before next.startMin (its real,
  // never-adjusted window start — a promise to whoever holds it). Against a
  // REAL next stop the candidate is the early side of the pair, so —
  // exactly as travel-gap.js requiredGapMinutes/effectiveEndMinutes measure
  // it at commit — the drive starts at the candidate's EXPECTED end (start
  // + its expected minutes), not its full window end; measuring from the
  // window end here rejected starts the commit probe accepts whenever
  // drive > 0 (push-audit P1). The HQ leg keeps the full window (no
  // credit, as before). packedBounds' latestStart is ALSO capped at
  // next.startMin - durationMinutes (Codex r4 P1): the candidate's REAL
  // (full-duration) window must never overlap next's real window, credited
  // or not — travel-gap.js's own real-overlap check is unconditional
  // regardless of credit, so an uncapped bound was rejected downstream with
  // no fallback and the whole gap's "before next" side silently vanished.
  const latestStartFloor = nextIsStop
    ? latestFromNextStop
    : next.startMin - driveOut - durationMinutes;

  // A coordless anchor (ungeocoded stop, or a divergent stamped rental
  // whose primary-coord fallback the SELECT suppressed) degrades to zero
  // drive time via driveMin() rather than hiding the gaps on either side of
  // it — skipping here starved otherwise-valid slots around every
  // coordless stop (codex round-9 P2).

  // Day delay penalty (0.5 min/day) minus bounded staff-only <=3 min family tie-break.
  const daysOut = Math.max(0, (new Date(date + 'T12:00:00') - new Date(dateFrom + 'T12:00:00')) / (1000 * 60 * 60 * 24));
  const familyTie = gapFamilyTie(dayStops, geo.staffFamilyServiceType, prevIsStop ? prev : null, nextIsStop ? next : null);
  const score = extraDrive + daysOut * 0.5 - familyTie;

  const effectiveOpenMin = Math.max(dayOpen, startFloorFor(date, earliestStartMin, startFloorByDate), date === todayEt ? todayFloorMin : 0);

  const makeCandidate = (candidateStartMin) => {
    const candidateEndMin = candidateStartMin + durationMinutes;
    return {
      date,
      technician: { id: tech.id, name: tech.name },
      start_time: minutesToTime(candidateStartMin),
      end_time: minutesToTime(candidateEndMin),
      detour_minutes: extraDrive,
      baseline_drive_minutes: baselineDrive,
      total_drive_minutes: detourDrive,
      // The two legs the detour is made of, so a picker can say what the
      // van actually drives INTO this stop (from the previous anchor)
      // separately from what the insertion adds to the route. A coordless
      // anchor scores as zero drive above (so its gaps stay offered), but
      // that zero is a sentinel, not a trip — report the leg as unknown
      // (null) so a hint omits it rather than claiming "0 min drive"
      // (Codex #4120 r2 P2).
      drive_in_minutes: hasCoords(prev) ? driveIn : null,
      drive_out_minutes: hasCoords(next) ? driveOut : null,
      score, [STAFF_FAMILY_TIE]: familyTie,
      ...(familyTie ? { service_family_score: familyTie } : {}),
      // Last start this gap can hold (its end still clears the drive to
      // the next anchor). Availability surfaces that only offer clean
      // grid-aligned times use this to fan out EVERY aligned start the gap
      // fits — offering only the earliest-feasible minute meant an
      // hour-snap or an occupied hour hid the gap's
      // genuinely free later hours, and whole days with real capacity
      // disappeared from the self-serve booking surfaces (2026-08-05
      // field report).
      latest_start_min: latestStartFloor,
      // The day's close. latest_start_min is bounded by the NEXT anchor,
      // which can be a stop booked after hours, so a surface that walks a
      // gap to latest_start_min also stops where start + duration passes
      // this (the single-candidate path below already refuses that start).
      day_close_min: dayClose,
      insertion: {
        after: prev.id === 'HQ_START' ? 'HQ (start of day)' : `${prev.customer} (${minutesToTime(prev.endMin)})`,
        before: next.id === 'HQ_END' ? 'HQ (end of day)' : `${next.customer} (${minutesToTime(next.startMin)})`,
        // Bare name for labels ("from <previous stop>"); null = the home base.
        after_name: prev.id === 'HQ_START' ? null : prev.customer,
        after_stop_id: prev.id === 'HQ_START' || prev.id === 'HQ_END' ? null : prev.id,
        before_stop_id: next.id === 'HQ_START' || next.id === 'HQ_END' ? null : next.id,
      },
      stops_that_day: dayStops.length,
      ...withRampField(tech.ramp_extra_minutes),
      ...legacyBlockFields(dayStops, candidateStartMin, candidateEndMin, effectiveOpenMin, dayClose, newStop),
      [GAP_LEGS]: {
        prev: hasCoords(prev) ? { lat: Number(prev.lat), lng: Number(prev.lng) } : null,
        next: hasCoords(next) ? { lat: Number(next.lat), lng: Number(next.lng) } : null,
        prevEndMin: prev.endMin,
        prevIsHome: !prevIsStop,
        // For a home-base baseline: when the van would leave home to reach
        // the next stop just in time without this one (Codex #6045 r10).
        nextStartMin: next.startMin,
        baselineDriveMinutes: baselineDrive,
        newStop: { lat: Number(newStop.lat), lng: Number(newStop.lng) },
        durationMinutes,
      },
    };
  };

  return {
    prevIsStop, nextIsStop, earliestFloor, latestStartFloor, makeCandidate,
  };
}

// Packed-ends candidate starts for ONE gap (owner bug report 2026-09-23):
// both ends of a real gap, snapped to the customer hour grid (ceil for
// earliest, floor for latest), restricted to whichever end(s) border a
// real stop. Legacy dedupe-by-slotId downstream (estimate-slot-
// availability's dedupeSlots) tolerates duplicates across gaps; within one
// gap, coincident ends collapse to a single start via the Set.
function packedEndsStarts({ prevIsStop, nextIsStop, earliestFloor, latestStartFloor }, durationMinutes, dayClose) {
  const fits = (startMin) => Number.isFinite(startMin)
    && startMin >= earliestFloor
    && startMin <= latestStartFloor
    && startMin + durationMinutes <= dayClose;
  const earliestHourStart = Math.ceil(earliestFloor / 60) * 60;
  const latestHourStart = Math.floor(latestStartFloor / 60) * 60;
  const starts = new Set();
  if (prevIsStop && fits(earliestHourStart)) starts.add(earliestHourStart); // packed after prev
  if (nextIsStop && fits(latestHourStart)) starts.add(latestHourStart);     // packed before next
  return starts;
}

// One technician's day inside that technician's shift (the shift rule,
// above findArrivalWindowSlots), as candidatesForDay's params. The shift
// start is a start floor for every gap, exactly as a caller's own
// earliestStartMin is: a gap offers its earliest start, so a floor applied
// afterwards would hide the gap's later hours. The shift end is the last
// minute a job may end. No shift = the params as they are.
function withShift(dayParams, shift) {
  if (!shift) return dayParams;
  const day = shiftBounds(shift, dayParams.geo.earliestStartMin || 0, dayParams.dayClose);
  return { ...dayParams, lastEndMin: day.closeMin, geo: { ...dayParams.geo, earliestStartMin: day.openMin } };
}

// Every candidate for ONE (date, tech) pair: builds that day's virtual
// route (HQ ... stops ... HQ), evaluates each gap's geometry, and collects
// its packed-ends or single-candidate output. Extracted from
// findAvailableSlots' own control flow (Codex r4 P2 complexity finding) —
// this is the deepest, most decision-heavy layer of the per-day/per-tech
// double loop, and has no reason to share a function scope with the
// date/tech enumeration around it.
// `params`: { services, geo, excludeSet, wantsPackedEnds,
//   wantsExpectedMinutesCredit, slotStepMinutes, durationMinutes, dayOpen, dayClose,
//   everyStepStart, lastEndMin }.
function parseBlockMinute(value) {
  const m = String(value || '').match(/^(\d{1,2}):(\d{2})/);
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

async function loadPracticeScheduleBlocks({ dateFrom, dateTo, noCustomerReads = false }) {
  if (!noCustomerReads || !capacityEnabled()) return [];
  const rows = await db('tech_schedule_blocks')
    .whereBetween('date', [dateFrom, dateTo])
    .whereNot('block_type', 'available')
    .select('id', 'date', 'technician_id', 'start_time', 'end_time');
  return Array.isArray(rows) ? rows : [];
}

function coalesceOccupiedStops(stops) {
  const sorted = [...stops].sort((a, b) => a.startMin - b.startMin || b.endMin - a.endMin);
  const merged = [];
  for (const stop of sorted) {
    const prev = merged[merged.length - 1];
    if (!prev || stop.startMin > prev.endMin) {
      merged.push({ ...stop });
    } else if (stop.endMin > prev.endMin) {
      merged[merged.length - 1] = { ...prev, endMin: stop.endMin, lat: stop.lat, lng: stop.lng };
    }
  }
  return merged;
}

function mergeScheduleBlockStops(dayStops, scheduleBlocks, date, techId) {
  if (!Array.isArray(scheduleBlocks) || !scheduleBlocks.length) return dayStops;
  const matching = scheduleBlocks
    .filter((b) => dateOnlyString(b.date) === date && (b.technician_id == null || String(b.technician_id) === String(techId)))
    .map((b) => ({ startMin: parseBlockMinute(b.start_time), endMin: parseBlockMinute(b.end_time), id: b.id }))
    .filter((b) => Number.isFinite(b.startMin) && Number.isFinite(b.endMin) && b.endMin > b.startMin)
    .map((b, idx) => ({
      id: `schedule_block:${b.id || idx}`,
      lat: null,
      lng: null,
      startMin: b.startMin,
      endMin: b.endMin,
      customer: 'Schedule block',
      service_type: 'schedule_block',
    }));
  if (!matching.length) return dayStops;
  return coalesceOccupiedStops([...dayStops, ...matching]);
}

function candidatesForDay(date, tech, params) {
  const {
    services, geo, excludeSet, wantsPackedEnds, wantsExpectedMinutesCredit,
    durationMinutes, dayOpen, dayClose, scheduleBlocks,
  } = params;
  // The last minute a job may end: the day's close, or this technician's
  // shift end when that is earlier (withShift). The home-base anchors below
  // stay at the day's own open and close.
  const lastEndMin = params.lastEndMin ?? dayClose;
  const rawDayStops = buildDayStops(services, {
    tech, date, excludeSet, wantsPackedEnds, wantsExpectedMinutesCredit,
  });
  const dayStops = mergeScheduleBlockStops(rawDayStops, scheduleBlocks, date, tech.id);
  // Build virtual stop list: HQ ... stops ... HQ
  // "Stops" include timing. For gaps we evaluate between consecutive anchors.
  // HQ is this tech's start point for an opted-in staff caller: home under
  // GATE_TECH_START_POINTS when one is set, else the office (tech-start-point.js).
  const home = params.techStartPoints ? techStartPoint(tech) : HQ;
  const anchors = [
    { id: 'HQ_START', lat: home.lat, lng: home.lng, startMin: dayOpen, endMin: dayOpen, customer: 'HQ (start)' },
    ...dayStops,
    { id: 'HQ_END', lat: home.lat, lng: home.lng, startMin: dayClose, endMin: dayClose, customer: 'HQ (end)' },
  ];
  const found = [];
  let evaluatedGaps = 0;
  // Evaluate each gap between anchor[i] and anchor[i+1]
  for (let i = 0; i < anchors.length - 1; i++) {
    evaluatedGaps++;
    const gap = evaluateGap(anchors[i], anchors[i + 1], { date, tech, dayStops, geo, dayClose: lastEndMin });

    if (wantsPackedEnds && dayStops.length > 0) {
      for (const startMin of packedEndsStarts(gap, durationMinutes, lastEndMin)) {
        found.push(gap.makeCandidate(startMin));
      }
      continue;
    }

    for (const startMin of legacyGapStarts(gap, { ...params, dayClose: lastEndMin })) found.push(gap.makeCandidate(startMin));
  }
  return { candidates: found, evaluatedGaps };
}

// Legacy path: the starts one gap offers. By default ONE, the earliest
// feasible minute snapped up to slotStepMinutes (default 1 = exact minute);
// none when it does not fit the gap or ends past the day's close. With
// `everyStepStart` (and a step above 1) every later step inside the SAME
// gap bounds follows, so each start still has the drive in from the stop
// before it and the drive out to the stop after it.
function legacyGapStarts(gap, { slotStepMinutes, durationMinutes, dayClose, everyStepStart }) {
  const first = slotStepMinutes > 1
    ? Math.ceil(gap.earliestFloor / slotStepMinutes) * slotStepMinutes
    : gap.earliestFloor;
  const fits = (startMin) => startMin <= gap.latestStartFloor && startMin + durationMinutes <= dayClose;
  if (!fits(first)) return [];
  const starts = [first];
  if (everyStepStart === true && slotStepMinutes > 1) {
    for (let startMin = first + slotStepMinutes; fits(startMin); startMin += slotStepMinutes) starts.push(startMin);
  }
  return starts;
}

// Normalizes findAvailableSlots' raw opts: applies every default, and
// derives the flags/sets the rest of the function reads (stopBuffer,
// wantsPackedEnds, wantsExpectedMinutesCredit, excludeSet). Pure and
// synchronous — no DB access — and kept separate from findAvailableSlots'
// own control flow (Codex r4 P2 complexity finding): this destructuring
// alone, with its dozen defaults, was close to a third of that function's
// reported complexity.
//
// @param {Object} opts
// @param {number} opts.lat                  Target job latitude
// @param {number} opts.lng                  Target job longitude
// @param {number} [opts.durationMinutes=60] How long the new job takes
// @param {string} opts.dateFrom             YYYY-MM-DD
// @param {string} opts.dateTo               YYYY-MM-DD
// @param {string} [opts.technicianId]       Restrict to one tech
// @param {number} [opts.topN=10]            How many slots to return
// @param {number} [opts.dayStartHour=8]
// @param {number} [opts.dayEndHour=17]
// @param {boolean} [opts.includeWeekends=false] Include Sundays in addition to Saturdays
// @param {string[]} [opts.excludeServiceIds] Service ids to drop from the occupied-route
//   set — used when relocating an existing visit so its own current row isn't counted as
//   a stop blocking the slot it's being moved out of. Default [] = identical legacy behavior.
// @param {number} [opts.slotStepMinutes=1] Snap proposed start times up to this minute
//   granularity (e.g. 60 = on the hour). Default 1 = exact earliest-feasible minute.
// @param {boolean} [opts.everyStepStart=false] Legacy path only, with slotStepMinutes > 1:
//   a gap offers EVERY step-aligned start that fits it, not only the earliest. Each start
//   passes the same gap bounds (drive in, drive out, the day's close). Auto-dispatch asks
//   this for one technician and one date, for a visit that overlaps another stop. Capacity
//   mode already lists every start the route accepts and ignores it. Default false =
//   identical legacy behavior.
// @param {number} [opts.earliestStartMin=0] Lower bound (minutes from midnight) on a
//   proposed start time. Used to honor a HARD customer time-window preference: each route
//   gap emits only its earliest-feasible start, so without this an empty/early gap
//   collapses to e.g. 08:00 and a valid later preferred start (e.g. 13:00 for an afternoon
//   preference) is never generated. Floors earliestStart so the gap yields a candidate
//   at/after the window start instead. Default 0 = no effect (identical legacy behavior).
// @param {Object<string, number>} [opts.startFloorByDate] The same lower bound for
//   named dates only ({ 'YYYY-MM-DD': minutes }), combined with earliestStartMin by max
//   and honored wherever earliestStartMin is. Auto-dispatch's flexible tier passes the
//   73-hour freeze boundary's date, so an open gap on that date yields its first start
//   past the boundary instead of a frozen earlier one that would hide it. Default none.
// @param {number} [opts.bufferMinutes=0] Turnaround minutes between the new stop and a
//   NEIGHBOURING STOP (never an HQ leg) on top of the modeled drive. Customer-facing
//   callers pass travel-gap.js customerFacingBufferMinutes() (GATE_SLOT_TRAVEL_GAP);
//   default 0 = legacy geometry for staff and optimizer callers. When this is > 0 the
//   neighbour-buffer geometry also picks up the shared expected-minutes padding reduction
//   (scheduling/travel-gap.js, expected-service-minutes.js, owner ruling 2026-09-23) so
//   offers agree with the same rule the commit gates enforce — with no expected-minutes
//   signal, padding is 0 and the math is identical to before that ruling.
// @param {boolean} [opts.packEnds=false] Packed-ends mode (customer-facing lanes ONLY —
//   estimate slots, /book, reschedule, re-service; staff/optimizer callers never pass
//   this): per route gap with an existing stop on either side, emit BOTH the earliest
//   feasible start (packed after prev) and the latest feasible start (packed before
//   next), each snapped to the hour, instead of one earliest-only candidate. The leading
//   gap (day-open to the first stop) emits ONLY the latest (packed against the first
//   stop); the trailing gap (last stop to day-close) emits ONLY the earliest (packed
//   against the last stop); a middle gap emits both, or one when they coincide. An empty
//   day (no stops at all) is unaffected — the single HQ-to-HQ gap keeps today's
//   one-candidate-at-the-exact-minute behavior. Default false = byte-identical
//   single-candidate-per-gap output.
// @param {string} [opts.serviceKey] The NEW job's own catalog identity, for its
//   expected-minutes padding credit when it is the EARLY side of a gap (packed before an
//   upcoming stop). Optional; no match (or no serviceKey/serviceType given) falls back to
//   the window length — zero padding, legacy gap.
// @param {number} [opts.expectedMinutes] A caller-resolved whole-visit expected minutes
//   (estimate picker: the sum across every service in the profile) — wins over the
//   single serviceKey lookup so a combined visit's other members are never credited
//   toward travel (push-audit P1).
function normalizeFindTimeOptions(opts) {
  const {
    lat, lng,
    durationMinutes = DEFAULT_SERVICE_MIN,
    dateFrom, dateTo,
    technicianId,
    topN = 10,
    dayStartHour = DAY_START_HOUR,
    dayEndHour = DAY_END_HOUR,
    includeWeekends = false,
    excludeServiceIds = [],
    slotStepMinutes = 1,
    earliestStartMin = 0,
    startFloorByDate = null,
    bufferMinutes = 0,
    packEnds = false,
    serviceKey = null,
    expectedMinutes = null,
    everyStepStart = false,
  } = opts;
  const stopBuffer = Math.max(0, Number(bufferMinutes) || 0);
  const wantsPackedEnds = packEnds === true;
  // Expected-minutes credit is keyed to stopBuffer > 0 below for the common
  // case, but SLOT_TRAVEL_BUFFER_MINUTES=0 is a supported, deliberate owner
  // override (travel-gap.js travelBufferMinutes()) — a customer-facing
  // caller (packEnds, per this module's own contract, is customer-facing
  // lanes ONLY) with the gate on but a configured zero buffer would
  // otherwise behave exactly like gate-off here, while the commit probes
  // (travel-gap.js effectiveEndMinutes/paddingMinutesOf) still measure from
  // the expected end regardless of the buffer value — an offer/commit
  // mismatch (Codex r4 P2). ADDITIVE, never subtractive: every existing
  // stopBuffer > 0 caller is unaffected; this only adds the zero-buffer
  // customer-facing case. Staff/optimizer callers (never packEnds, never a
  // customer-facing buffer) stay byte-identical either way.
  const wantsExpectedMinutesCredit = stopBuffer > 0 || (wantsPackedEnds && travelGapEnabled());
  const excludeSet = new Set((excludeServiceIds || []).map(String));
  return {
    lat, lng, durationMinutes, dateFrom, dateTo, technicianId, topN,
    dayStartHour, dayEndHour, includeWeekends, slotStepMinutes,
    earliestStartMin, startFloorByDate, packEnds, serviceKey, expectedMinutes,
    stopBuffer, wantsPackedEnds, wantsExpectedMinutesCredit, excludeSet, everyStepStart,
  };
}

// The caller's start floor (minutes from midnight) for one date: the
// all-dates earliestStartMin, raised by any startFloorByDate entry for it.
function startFloorFor(date, earliestStartMin, startFloorByDate) {
  return Math.max(earliestStartMin || 0, (startFloorByDate && startFloorByDate[date]) || 0);
}

// Loads this request's technician/service/date context: assignable
// technicians (optionally narrowed to one), every route-relevant
// scheduled_services row in range, and the requested date range with
// blackout days removed. Extracted from findAvailableSlots' own control
// flow (Codex r4 P2 complexity finding) — a cohesive "resolve who/what/
// when" step, independent of the per-gap scoring that consumes it. An
// empty techs array short-circuits (no services/dates query) — the caller
// still owns the "no assignable technicians" early return, since that
// shape is a findAvailableSlots response contract, not a loading concern.
const FIND_TIME_SERVICE_COLUMNS = [
  'scheduled_services.id',
  'scheduled_services.scheduled_date',
  'scheduled_services.technician_id',
  'scheduled_services.customer_id',
  'scheduled_services.reservation_expires_at',
  'scheduled_services.window_start',
  'scheduled_services.window_end',
  'scheduled_services.service_type',
  'scheduled_services.service_key_snapshot',
  'scheduled_services.estimated_duration_minutes',
  'scheduled_services.is_recurring',
  'scheduled_services.is_callback',
  'scheduled_services.followup_included',
  'scheduled_services.notes',
  'scheduled_services.reservation_service_mix',
  'scheduled_services.lat as svc_lat',
  'scheduled_services.lng as svc_lng',
];

async function queryFindTimeServices({ dateFrom, dateTo, noCustomerReads = false }) {
  const base = require('../visit-hold').excludeHeld(db('scheduled_services')
    .whereBetween('scheduled_date', [dateFrom, dateTo])
    .whereNotIn('scheduled_services.status', NOT_A_ROUTE_STOP_STATUSES), 'scheduled_services')
    .whereNotNull('scheduled_services.window_start')
    .where((q) => {
      q.whereNull('scheduled_services.reservation_expires_at')
        .orWhereRaw('scheduled_services.reservation_expires_at > NOW()');
    });
  if (noCustomerReads) {
    return base.select(...FIND_TIME_SERVICE_COLUMNS);
  }
  const rows = await base
    .leftJoin('customers', 'scheduled_services.customer_id', 'customers.id')
    .select(
      ...FIND_TIME_SERVICE_COLUMNS,
      'scheduled_services.property_id',
      'scheduled_services.source_estimate_id',
      'scheduled_services.recurring_parent_id',
      'scheduled_services.service_address_line1',
      'scheduled_services.service_address_line2',
      'scheduled_services.service_address_city',
      'scheduled_services.service_address_zip',
      'customers.first_name',
      'customers.last_name',
      'customers.city',
      db.raw(`CASE WHEN NOT ${stampedDivergesSql('scheduled_services', 'customers')} THEN customers.latitude END as cust_lat`),
      db.raw(`CASE WHEN NOT ${stampedDivergesSql('scheduled_services', 'customers')} THEN customers.longitude END as cust_lng`),
    );
  if (planningTableLive()) {
    await require('../property-sizing-sync').attachPropertySizing(db, rows);
  }
  return rows;
}

function shouldUseCapacitySlots(opts) {
  return opts.noCustomerReads !== true && (capacityEnabled() || opts.arrivalSearch === true);
}

function shouldUseArrivalWindowSlots(opts) {
  return opts.noCustomerReads !== true && Boolean((opts.arrivalWindow?.serviceId || opts.arrivalWindow?.prospective) && arrivalWindowRoutingEnabled());
}

async function loadFindTimeContext({ dateFrom, dateTo, technicianId, includeWeekends, includeBlackoutDates, strictBlackout, techStartPoints = false, noCustomerReads = false }) {
  // Only assignable techs (active employment AND field-dispatchable). Every
  // slot consumer (booking, estimate availability, reschedule, re-service,
  // voice relay, auto-dispatch) inherits this filter, so a prospective
  // placeholder or an office-only account never contributes a day.
  let techQuery = applyAssignable(db('technicians'));
  if (technicianId) techQuery = techQuery.where('technicians.id', technicianId);
  const techs = await techQuery.select(techColumns(['id', 'name', 'ramp_extra_minutes'], techStartPoints));
  if (!techs.length) return { techs, services: [], dates: [], absentDays: new Set(), shiftOf: () => null };

  // Loaded once per request, right where the techs are — see
  // findArrivalWindowSlots above. The per-(date,tech) loop below (in
  // findAvailableSlots) skips a pair this names.
  const absentDays = await absentTechDays(db, { dateFrom, dateTo, technicianIds: techs.map((tech) => tech.id) });
  // Each technician's shift for a date, read the same way (the shift rule,
  // above findArrivalWindowSlots).
  const shiftOf = await loadTechShifts(db, { technicianIds: techs.map((tech) => tech.id) });

  // Load all scheduled services in date range, per tech, with coords
  // (omitting the customers join entirely when noCustomerReads is set).
  const services = await queryFindTimeServices({ dateFrom, dateTo, noCustomerReads });
  const scheduleBlocks = await loadPracticeScheduleBlocks({ dateFrom, dateTo, noCustomerReads });

  // Owner blackout days (admin Settings → Scheduling → Blackout days) are
  // removed from the offer enumeration here — /book, the reschedule page,
  // route-aware estimate slots, and the Waves AI searches all generate
  // through this function. (Surfaces that enumerate their own dates —
  // estimate ASAP capacity, rain-out SMS options — and the offer-redemption
  // commits consume the same shared helper.) Admin manual scheduling stays
  // unblocked by design — staff callers (the dispatch Find-best-times tool)
  // pass includeBlackoutDates:true to keep their recommendations complete.
  // The helper fails open, unless the caller passes strictBlackout (the
  // nightly auto-dispatch search): then an unreadable list throws.
  let dates = enumerateDates(dateFrom, dateTo, { includeWeekends });
  if (dates.length && !includeBlackoutDates) {
    const { getBlackoutDates } = require('./blackout-dates');
    const blackout = await getBlackoutDates(dates[0], dates[dates.length - 1], undefined, { strict: strictBlackout === true });
    if (blackout.size) dates = dates.filter((d) => !blackout.has(d));
  }
  return { techs, services, dates, absentDays, shiftOf, scheduleBlocks };
}

/**
 * Main entry. Returns ranked candidate slots — see normalizeFindTimeOptions
 * for the full option contract.
 * @returns {Promise<{slots: Array, evaluated: number}>}
 */
async function findAvailableSlots(opts) {
  // opts.arrivalSearch: the nightly auto-dispatch search alone
  // (GATE_AUTO_DISPATCH_ARRIVAL_SEARCH, candidate-slots.js) — the arrival
  // engine for that call while every booking surface keeps this path.
  // opts.noCustomerReads: practice line boundary — stays on scheduled_services-only
  // gap evaluation without touching customers.
  if (shouldUseCapacitySlots(opts)) return findCapacitySlots(opts);
  const {
    lat, lng, durationMinutes, dateFrom, dateTo, technicianId, topN,
    dayStartHour, dayEndHour, includeWeekends, slotStepMinutes,
    earliestStartMin, startFloorByDate, serviceKey, expectedMinutes,
    stopBuffer, wantsPackedEnds, wantsExpectedMinutesCredit, excludeSet, everyStepStart,
  } = normalizeFindTimeOptions(opts);
  // The requesting estimate's OWN uncommitted holds are not route stops for
  // itself (codex r17 P1). The collision filter downstream already excludes
  // them, but ROUTE GENERATION treated them as occupied anchors — so a held
  // 08:00 or 12:00 window (neither is a PREFERRED_WINDOWS slot) dropped out
  // of both the classified and ASAP pools, and the V1 page, which no longer
  // adopts that hold, could be left with no way to confirm the time the
  // customer already holds. Resolved to ids here so every downstream
  // exclusion — dayStops included — honours it through one set.
  if (opts.excludeEstimateId) {
    const ownHolds = await db('scheduled_services')
      .where({ source_estimate_id: opts.excludeEstimateId })
      .whereNull('customer_id')
      .whereNotNull('reservation_expires_at')
      .select('id');
    for (const row of ownHolds) excludeSet.add(String(row.id));
  }

  if (lat == null || lng == null) {
    return { error: 'lat/lng required', slots: [] };
  }
  if (!dateFrom || !dateTo) {
    return { error: 'dateFrom and dateTo required', slots: [] };
  }

  if (shouldUseArrivalWindowSlots(opts)) {
    return findArrivalWindowSlots(opts);
  }

  const newStop = { lat: parseFloat(lat), lng: parseFloat(lng) };
  const dayOpen = dayStartHour * 60;
  const dayClose = dayEndHour * 60;

  const { techs, services, dates, absentDays, shiftOf, scheduleBlocks } = await loadFindTimeContext({
    dateFrom, dateTo, technicianId, includeWeekends, includeBlackoutDates: opts.includeBlackoutDates, strictBlackout: opts.strictBlackout,
    techStartPoints: opts.techStartPoints === true,
    noCustomerReads: opts.noCustomerReads === true,
  });
  if (!techs.length) return { slots: [], evaluated: 0, note: 'No assignable technicians found' };

  const candidates = [];
  let evaluated = 0;

  // Same-day floor: without it, an evening request still offers (and lets
  // the customer book) "Today 9:00 AM" — a confirmed visit whose window
  // already elapsed. 30-minute lead so a slot isn't offered seconds before
  // it starts.
  const todayEt = etDateString();
  const nowEt = etParts(new Date());
  const todayFloorMin = nowEt.hour * 60 + nowEt.minute + 30;
  const outdoorHoldBlocks = outdoorHoldsAsScheduleBlocks(
    await loadOutdoorHoldsForBooking(opts, { todayEt }),
  );
  const effectiveScheduleBlocks = outdoorHoldBlocks.length
    ? [...scheduleBlocks, ...outdoorHoldBlocks]
    : scheduleBlocks;

  // Expected-minutes padding (owner ruling 2026-09-23) — resolved ONCE for
  // the whole call; only ever matters for a customer-facing caller
  // (wantsExpectedMinutesCredit above). See resolveCandidateExpectedMinutes.
  const { candidateExpectedMinutes } = await resolveCandidateExpectedMinutes({
    wantsExpectedMinutesCredit, durationMinutes, expectedMinutes,
    serviceKey, serviceType: opts.serviceType || null,
  });
  // Invariants every gap's geometry (evaluateGap) needs, bundled once so the
  // per-gap call site stays a single readable line.
  const geo = {
    newStop, dateFrom, stopBuffer, candidateExpectedMinutes, durationMinutes, dayOpen, earliestStartMin, startFloorByDate,
    todayEt, todayFloorMin, arrivalGraceMinutes: wantsExpectedMinutesCredit ? travelGapArrivalGraceMinutes() : 0,
    staffFamilyServiceType: staffFamilyServiceTypeFor(opts, wantsPackedEnds),
  };

  const dayParams = {
    services, scheduleBlocks: effectiveScheduleBlocks, geo, excludeSet, wantsPackedEnds, wantsExpectedMinutesCredit,
    slotStepMinutes, durationMinutes, dayOpen, dayClose, everyStepStart,
    techStartPoints: opts.techStartPoints === true,
  };
  // The days actually searched: open (no owner blackout) with at least one
  // technician working. Auto-dispatch's audit lists these, so a closed day or
  // a day nobody works never reads as "searched, nothing open".
  const searchedDates = [];
  const rejectionsByDate = {};
  for (const date of dates) {
    let searched = false;
    for (const tech of techs) {
      if (absentDays.has(`${tech.id}:${date}`)) {
        recordDateRejection(rejectionsByDate, date, 'tech_absent');
        continue;
      }
      searched = true;
      const { candidates: dayCandidates, evaluatedGaps } = candidatesForDay(date, tech, withShift(dayParams, shiftOf(tech.id, date)));
      evaluated += evaluatedGaps;
      candidates.push(...dayCandidates);
    }
    if (searched) searchedDates.push(date);
  }

  // Sort by score ascending with S1 block-aware steering within 5 min on days with stops
  const ranked = rankSlotsWithBlockSteering(candidates, { tieBreak: () => 0 });

  return {
    slots: ranked.slice(0, topN).map((c, i) => ({ rank: i + 1, ...c })),
    evaluated,
    total_feasible: ranked.length,
    searched_dates: searchedDates,
    rejections_by_date: rejectionsByDate,
  };
}

module.exports = {
  findAvailableSlots,
  GAP_LEGS,
  STAFF_FAMILY_TIE,
  // Service-day bounds (ET hours) — the one place they are defined; other
  // offer surfaces (rain-out same-day presets) clamp to these.
  DAY_START_HOUR,
  DAY_END_HOUR,
  _internals: {
    legacyGapStarts,
    capacityLegs,
    enumerateDates,
    packCapacityEnds,
    capacityGapNeighbours,
    buildDayStops,
    // GATE_TECH_START_POINTS: one (date, tech) day's candidates, anchored at the tech's start point.
    candidatesForDay,
    staffFamilyServiceTypeFor,
    arrivalSlotFamilyTie,
    resolveCapacityRequestedServices,
    // Shared travel-gap neighbour shape (Codex r4 on #5314) — reused by
    // slot-reservation.js's reserve-time rival-hold check so it builds the
    // EXACT same entity shape the offer side does, never a hand-rolled one.
    expandRowsWithCredit,
    capacityNeighbourEntity,
    // The road days' Google purchase, near each route's best.
    preloadBandLegs,
    queryFindTimeServices,
    arrivalTargetServicesForCapabilityCheck,
  },
};
