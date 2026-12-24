/**
 * Find-a-Time endpoint — ranked slot recommendations.
 *
 * POST /api/admin/schedule/find-time
 *   body: {
 *     customerId?,            // resolves lat/lng from customer record
 *     address?,               // "123 Main St, Bradenton FL" — geocoded if no lat/lng
 *     lat?, lng?,             // direct coords (fastest)
 *     durationMinutes?,       // default 60
 *     dateFrom?, dateTo?,     // default: today → +7 days
 *     technicianId?,          // restrict to one tech
 *     topN?,                  // default 10
 *     serviceId?,             // existing-visit surfaces: rank at the VISIT's stamped address
 *     excludeServiceIds?,     // drop these visits from occupancy (reschedule self-exclusion)
 *     slotStepMinutes?,       // snap starts to this granularity (1–120)
 *     arrivalWindows?,        // supported edit/drag picker opt-in
 *     hint?,                  // advisory best-times consumer — gated (GATE_BEST_TIME_HINTS)
 *     summary?,               // hint mode only: also answer `summary.days`, one row per date in
 *                             // the range with every hour that fits (the availability strip)
 *     pickedDate?,            // summary mode: the date `pickedStart` is on (default dateFrom)
 *     compareTechs?,          // hint mode, all techs, gap mode: answer `pickedByTech` — the
 *                             // picked hour on every technician's route that fits it,
 *                             // least added drive first — instead of `picked`
 *     serviceKeys?,           // bestRows: the catalog key of each serviceTypes entry
 *                             // (same order, '' when none), for the rain ranking
 *     serviceTypes?,          // compareTechs: every service in the booking; a tech that
 *                             // cannot perform one is left out of `pickedByTech`
 *     notBeforeMin?,          // hint mode: no start before this minute of the day, on any day
 *     quickMove?,             // Quick Move's picker: the
 *                             // route check Edit appointment uses (arrivalWindows)
 *     openTimes?,             // summary mode: the open-times
 *                             // list (the box; the Dispatch grid's lit hours) instead (up to 28 days,
 *                             // every technician's hours, no picked verdict, no best-times rows);
 *                             // answers `summary.open_times`
 *   }
 */

const express = require('express');
const router = express.Router();
const { bookingRainPlan } = require('../services/scheduling/rain-fit');
const db = require('../models/db');
const { adminAuthenticate, requireTechOrAdmin } = require('../middleware/admin-auth');
const logger = require('../services/logger');
const { findAvailableSlots } = require('../services/scheduling/find-time');
const {
  validateHintParams, markUnknownDetours, guardHintStarts, scorePickedHour, scorePickedHourByTech, hintSearchPlan, buildHintSummary, loadSummaryDayFacts,
} = require('../services/scheduling/find-time-hints');
const { gateEnvValue } = require('../config/feature-gates');
const { createPickerBudget } = require('../services/scheduling/hint-road-times');
const { trackRoadLimit, roadLimitOf } = require('../services/scheduling/picker-road-limit-notice');
const { geocodeAddress, ensureCustomerGeocoded, buildAddress } = require('../services/geocoder');
const { etDateString, addETDays, parseETDateTime } = require('../utils/datetime-et');
const { serviceLocationSelects, resolveServiceLocation } = require('../services/scheduling/day-stops');
const { arrivalWindowRoutingEnabled, pickerRoadCheckLive } = require('../services/scheduling/arrival-route');
const { bookingPropertyStamp } = require('../services/customer-properties');
const { isTechnicianRequest, technicianCurrentVisitFilter, technicianServicesCustomer } = require('../services/technician-visit-scope');

const MAX_FIND_TIME_DAYS = 90;

// requireTechOrAdmin at the router level: the ADMIN-only "Find-a-Time"
// button (CreateAppointmentModal — no `hint`) and every other non-hint use
// stay locked to admin inside the handler below. Technician tokens are
// admitted ONLY for the `hint:true` advisory pickers their own edit/
// reschedule surfaces already call (useBestTimes, from EditServiceModal /
// RescheduleConfirmModal on /admin/dispatch and /admin/schedule, both
// technician-allowed client routes) — and only for a visit/customer they
// currently service, with technicianId forced to themselves so the ranked
// search never walks another technician's route (ADMIN-BUG-R07).
router.use(adminAuthenticate, requireTechOrAdmin);

// Aborted when the client goes away before the answer is sent (the picker
// closed, or a new search replaced this one): the Google lookups check it.
function closedSignal(res) {
  const controller = new AbortController();
  res.on?.('close', () => { if (!res.writableEnded) controller.abort(); });
  return controller.signal;
}

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  err.statusCode = status;
  err.isOperational = true;
  return err;
}

function finiteNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

function isYmd(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value || ''))) return false;
  const parsed = parseETDateTime(`${value}T12:00`);
  return Number.isFinite(parsed.getTime()) && etDateString(parsed) === value;
}

// The edit form's Service address picker: a property the operator has
// selected but not yet saved. Its stamp (what update-details will write)
// replaces the visit's stored stamp for this search, in the shape the
// arrival context and geocoder read (Codex #4120 r7 P2).
async function pendingPropertyStamp({ customerId, propertyId }) {
  const stamp = await bookingPropertyStamp({ customerId, propertyId });
  return {
    property_id: stamp.property_id,
    address_line1: stamp.service_address_line1,
    city: stamp.service_address_city,
    state: stamp.service_address_state,
    zip: stamp.service_address_zip,
    lat: finiteNumber(stamp.lat),
    lng: finiteNumber(stamp.lng),
  };
}

function targetPropertyId(pendingStamp, visit, propertyId) {
  return pendingStamp?.property_id || visit?.visit_property_id || propertyId || null;
}

function validatePropertyIdParam({ propertyId, hint, serviceId, customerId }) {
  if (propertyId === undefined) return;
  if (!hint || (!serviceId && !customerId) || typeof propertyId !== 'string' || !propertyId.trim()) {
    throw httpError(400, 'propertyId requires hint mode and a serviceId or customerId');
  }
}

async function resolveFindTimeTarget({ serviceId, propertyId, customerId, address, lat, lng }) {
  let targetLat = finiteNumber(lat);
  let targetLng = finiteNumber(lng);
  let source = targetLat != null && targetLng != null ? 'request_coordinates' : null;
  let customer = null;
  let targetAddress = address || null;
  let resolvedCustomerId = customerId || null;
  let resolvedPropertyId = targetPropertyId(null, null, propertyId);
  let profileLabel = null;
  let pendingStamp = null;

  // Existing-visit surfaces rank at the VISIT's stamped address — a call
  // booking for a secondary/rental property must not score detours at the
  // customer's primary home. Same divergence rule as the schedule API and
  // find-time occupancy: stamped coords win; the customer mirror only
  // backfills a NON-divergent stamp; a divergent coordless stamp degrades
  // to geocoding the stamped address, never the wrong house.
  if (serviceId && (targetLat == null || targetLng == null)) {
    const visit = await db('scheduled_services')
      .where('scheduled_services.id', serviceId)
      .leftJoin('customers', 'scheduled_services.customer_id', 'customers.id')
      .first(...serviceLocationSelects(db), 'scheduled_services.customer_id as visit_customer_id', 'scheduled_services.property_id as visit_property_id', 'customers.profile_label as visit_profile_label');
    if (!visit) throw httpError(404, 'Visit not found');
    resolvedCustomerId = resolvedCustomerId || visit.visit_customer_id || null;
    profileLabel = visit.visit_profile_label || null;
    pendingStamp = propertyId ? await pendingPropertyStamp({ customerId: visit.visit_customer_id, propertyId }) : null;
    resolvedPropertyId = targetPropertyId(pendingStamp, visit, propertyId);
    const location = await resolveServiceLocation(pendingStamp || visit, pendingStamp ? undefined : targetAddress);
    targetAddress = location.address || null;
    targetLat = finiteNumber(location.lat);
    targetLng = finiteNumber(location.lng);
    source = pendingStamp && location.source === 'visit_stamp' ? 'pending_property' : location.source;
  }

  // An EXPLICIT request address (the create modal's service-address picker
  // sending a secondary property without stored coords) is authoritative
  // over the customer's primary: geocode it here, and never let the
  // customer-coords fallback below re-center the search on the wrong house.
  let explicitAddressAttempted = false;
  if (!serviceId && address && (targetLat == null || targetLng == null)) {
    explicitAddressAttempted = true;
    const geocoded = await geocodeAddress(address);
    if (geocoded) {
      targetLat = geocoded.lat;
      targetLng = geocoded.lng;
      source = 'address_geocoded_now';
    }
  }

  // With a serviceId in hand the visit resolution above is authoritative —
  // falling through to the customer's PRIMARY coords here would re-center a
  // divergent (coordless) stamp on the wrong house; the stamped address
  // geocodes below instead. Likewise an explicit request address that failed
  // to geocode fails closed (400 below) rather than scoring at the primary.
  if (!serviceId && customerId && !address && (targetLat == null || targetLng == null)) {
    customer = await db('customers')
      .where({ id: customerId })
      .first('id', 'latitude', 'longitude', 'address_line1', 'city', 'state', 'zip', 'profile_label');
    if (!customer) throw httpError(404, 'Customer not found');
    targetAddress = targetAddress || buildAddress(customer);
    const customerLat = finiteNumber(customer.latitude);
    const customerLng = finiteNumber(customer.longitude);
    if (customerLat != null && customerLng != null) {
      targetLat = customerLat;
      targetLng = customerLng;
      source = 'customer_geocode';
    } else {
      const geocoded = await ensureCustomerGeocoded(customerId);
      if (geocoded) {
        targetLat = geocoded.lat;
        targetLng = geocoded.lng;
        source = 'customer_geocoded_now';
      }
    }
  }

  // A transient geocoder miss is deliberately not memoized (geocoder.js), so
  // the explicit-address attempt above must not be repeated here for the
  // same string — one Find-a-Time request, one attempt per address.
  if (!serviceId && (targetLat == null || targetLng == null) && targetAddress
    && !(explicitAddressAttempted && targetAddress === address)) {
    const geocoded = await geocodeAddress(targetAddress);
    if (geocoded) {
      targetLat = geocoded.lat;
      targetLng = geocoded.lng;
      source = 'address_geocoded_now';
    }
  }

  if (targetLat == null || targetLng == null) {
    throw httpError(400, 'Best-times search needs a service address with geocoded latitude/longitude');
  }

  return {
    target: {
      lat: targetLat,
      lng: targetLng,
      address: targetAddress,
      source,
      customerId: customer?.id || resolvedCustomerId,
      propertyId: resolvedPropertyId,
      profileLabel: customer?.profile_label || profileLabel,
    },
    pendingStamp,
  };
}

function firstTrimmed(obj, keys) {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim()) return val.trim();
    if (val != null && typeof val !== 'string' && String(val).trim()) return String(val).trim();
  }
  return '';
}

function normalizeServiceEntry(addon) {
  if (!addon) return null;
  if (typeof addon === 'string') return addon.trim() ? { service_type: addon.trim() } : null;
  if (typeof addon !== 'object') return null;
  const service_type = firstTrimmed(addon, ['service_type', 'serviceType', 'service_name', 'serviceName', 'name']);
  const service_key = firstTrimmed(addon, ['service_key', 'serviceKey', 'service_key_snapshot']);
  const service_id = firstTrimmed(addon, ['service_id', 'serviceId']);
  if (!service_type && !service_key && !service_id) return null;
  return {
    ...(service_type ? { service_type } : {}),
    ...(service_key ? { service_key } : {}),
    ...(service_id ? { service_id } : {}),
  };
}

// The technicians among `techIds` who cannot perform one of the booking's
// services (including catalog service_key and add-on services). A list row
// books its technician explicitly, past the auto matcher's capability check,
// so such a technician is never listed.
async function techsLackingServices(techIds, { serviceType, serviceTypes, serviceKey, serviceKeys, serviceAddons }) {
  const entries = [];
  const seenTypes = new Set();
  const seenKeys = new Set();
  const seenIds = new Set();
  const addEntry = (rawEntry) => {
    const entry = normalizeServiceEntry(rawEntry);
    if (!entry) return;
    const typeKey = entry.service_type ? entry.service_type.toLowerCase() : '';
    const keyVal = entry.service_key || '';
    const idVal = entry.service_id || '';
    if (keyVal && seenKeys.has(keyVal)) return;
    if (!keyVal && idVal && seenIds.has(idVal)) return;
    if (!keyVal && !idVal && typeKey && seenTypes.has(typeKey)) return;
    if (keyVal) seenKeys.add(keyVal);
    if (idVal) seenIds.add(idVal);
    if (typeKey) seenTypes.add(typeKey);
    entries.push(entry);
  };
  if (typeof serviceType === 'string' && serviceType.trim()) {
    addEntry({ service_type: serviceType.trim(), ...(serviceKey ? { service_key: String(serviceKey) } : {}) });
  } else if (serviceKey) {
    addEntry({ service_key: String(serviceKey) });
  }
  const keyList = Array.isArray(serviceKeys) ? serviceKeys : [];
  if (Array.isArray(serviceTypes)) {
    serviceTypes.forEach((t, idx) => {
      if (typeof t === 'string' && t.trim()) {
        addEntry({ service_type: t.trim(), ...(keyList[idx] ? { service_key: String(keyList[idx]) } : {}) });
      }
    });
  }
  if (Array.isArray(serviceAddons)) {
    for (const addon of serviceAddons) addEntry(addon);
  }
  const ids = [...new Set(techIds.filter(Boolean).map(String))];
  if (!entries.length || !ids.length) return new Set();
  const inactive = await require('../services/technician-capabilities').inactiveCapabilitiesForServices(
    db, ids, entries,
  );
  return new Set(inactive.map((row) => String(row.technician_id)));
}

function forwardedServiceLists(bookingServices, moveAlone = false, isTech = false, techId = null, serviceId = null) {
  const extra = {
    ...(moveAlone ? { moveAlone: true } : {}),
    ...(isTech ? { familyScopedToTech: techId, familyAuthorizedServiceId: serviceId || null } : {}),
  };
  if (!Array.isArray(bookingServices.serviceTypes)) {
    const keys = Array.isArray(bookingServices.serviceKeys)
      ? bookingServices.serviceKeys.map((k) => (typeof k === 'string' ? k.trim() : '')).filter(Boolean)
      : [];
    return keys.length ? { serviceKeys: keys, ...extra } : extra;
  }
  const rawKeys = Array.isArray(bookingServices.serviceKeys) ? bookingServices.serviceKeys : [];
  const serviceTypes = [];
  const serviceKeys = [];
  bookingServices.serviceTypes.forEach((item, idx) => {
    const type = typeof item === 'string' ? item.trim() : '';
    if (!type) return;
    serviceTypes.push(type);
    serviceKeys.push(typeof rawKeys[idx] === 'string' ? rawKeys[idx].trim() : '');
  });
  return {
    ...(serviceTypes.length ? { serviceTypes } : {}),
    ...(serviceKeys.some(Boolean) ? { serviceKeys } : {}),
    ...extra,
  };
}

function extractBookingServices(body = {}) {
  const { serviceType, serviceTypes, serviceKey, serviceKeys, serviceAddons } = body;
  return {
    serviceType: typeof serviceType === 'string' ? serviceType : undefined,
    serviceTypes,
    serviceKey: typeof serviceKey === 'string' ? serviceKey : undefined,
    serviceKeys,
    serviceAddons: Array.isArray(serviceAddons) ? serviceAddons : undefined,
  };
}

// Scopes this request so a refused Google
// purchase (a spending limit) is noted for the answer's `road_limit`.
router.post('/', trackRoadLimit, async (req, res) => {
  try {
    const {
      customerId, address, lat, lng,
      durationMinutes, dateFrom, dateTo,
      topN,
      hint, serviceId, arrivalWindows, excludeServiceIds, slotStepMinutes,
      pickedStart, pickedEnd, sameDayFloorMin, propertyId, durationEdit,
      summary, pickedDate, moveScope, compareTechs, bestRows,
    } = req.body || {};
    const bookingServices = extractBookingServices(req.body || {});
    // Edit appointment's choice on a shared stop: 'separate' = the save
    // splits this service off and moves only it.
    const moveAlone = moveScope === 'separate';
    let { technicianId } = req.body || {};

    const isTech = isTechnicianRequest(req);
    // Technician authz is decided BEFORE the feature-gate short-circuit
    // below, so a technician gets a real 403/404 regardless of whether
    // GATE_BEST_TIME_HINTS happens to be on — access control never rides on
    // a dark-ship flag. Non-hint mode is the full-org ranged search (the
    // admin "Find-a-Time" button, and any caller that omits `hint`) — never
    // technician-reachable. In hint mode, a technician's own edit/reschedule
    // pickers (useBestTimes) reach here with a serviceId or customerId;
    // require it to be one they currently service, then pin the search to
    // their OWN route: a technician must never see another technician's
    // customers, appointment times or stop ids, nor resolve an arbitrary
    // customer/visit id to a street address (ADMIN-BUG-R07).
    if (isTech) {
      if (!hint) throw httpError(403, 'Admin access required');
      let owned = false;
      if (serviceId) {
        const visit = await technicianCurrentVisitFilter(
          req,
          db('scheduled_services').where({ id: serviceId }),
        ).first('id');
        owned = !!visit;
      } else if (customerId) {
        owned = await technicianServicesCustomer(req, customerId);
      }
      if (!owned) {
        throw httpError(serviceId || customerId ? 404 : 403, serviceId || customerId ? 'Visit not found' : 'Admin access required');
      }
      technicianId = req.technicianId;
    }

    // Best-time hint consumers go dark behind GATE_BEST_TIME_HINTS — read
    // at call time so a flip needs no redeploy (same kill-switch contract
    // as dispatch slot-check: gated:true, no search, pickers render exactly
    // as today). The Find-a-Time button never sends `hint`, so the existing
    // ranged search stays ungated.
    if (hint && !gateEnvValue('GATE_BEST_TIME_HINTS')) {
      return res.json({ ok: true, gated: true, slots: [] });
    }

    // Reschedule pickers exclude the visit's own current row so it can't
    // collide with itself. Same 25-id cap as dispatch slot-check.
    if (excludeServiceIds !== undefined) {
      const valid = Array.isArray(excludeServiceIds)
        && excludeServiceIds.length <= 25
        && excludeServiceIds.every((id) => (
          (typeof id === 'string' && id.trim() !== '')
          || (typeof id === 'number' && Number.isFinite(id))
        ));
      if (!valid) throw httpError(400, 'excludeServiceIds must be an array of up to 25 service ids');
    }
    if (slotStepMinutes !== undefined) {
      const step = Number(slotStepMinutes);
      if (!Number.isInteger(step) || step < 1 || step > 120) {
        throw httpError(400, 'slotStepMinutes must be an integer between 1 and 120');
      }
    }
    // Picker-hint params (the hour in the picker, its window end, the
    // picker's same-day floor) — shapes and meaning in find-time-hints.js.
    const hintParamError = validateHintParams({ pickedStart, pickedEnd, sameDayFloorMin, summary, pickedDate });
    if (hintParamError) throw httpError(400, hintParamError);
    // A pending Service address only means something for an existing
    // visit (the edit form); the stamp helper 422s on an id that is not
    // one of the customer's active saved addresses.
    validatePropertyIdParam({ propertyId, hint, serviceId, customerId });

    const today = etDateString();
    const from = dateFrom || today;
    if (!isYmd(from) || (dateTo && !isYmd(dateTo))) {
      throw httpError(400, 'dateFrom/dateTo must be valid YYYY-MM-DD dates');
    }
    const to = dateTo || etDateString(addETDays(parseETDateTime(`${from}T12:00`), 7));
    if (to < from) throw httpError(400, 'dateTo must be on or after dateFrom');
    const maxTo = etDateString(addETDays(parseETDateTime(`${from}T12:00`), MAX_FIND_TIME_DAYS));
    // What this request searches (find-time-hints.js hintSearchPlan). Every
    // caller but one gets back exactly what it asked for; an availability-
    // strip summary (hint + summary:true, behind the hint gate) is clamped to
    // today, capped in length and forced hourly. A summary it cannot answer
    // (range in the past, picked date outside the range) throws a 400 the
    // handler's catch reports like every other.
    const startedAt = Date.now();
    // The open-times box (owner 2026-10-25, layout A): only open times, over
    // four weeks, on every technician's route. The Dispatch grid's lit hours
    // ask the same search for the board's own days.
    const openTimes = hint && summary === true && req.body?.openTimes === true;
    const plan = hintSearchPlan({
      hint, summary, openTimes,
      from, to, maxTo, today, pickedStart, pickedDate, slotStepMinutes,
    });

    // Google inside the staff pickers' route check (owner 2026-10-26):
    // Quick Move joins Edit appointment's route check (it
    // used the gap check, which offers no start after 4 PM), and the check
    // drives this week on Google road times (find-time.js
    // findArrivalWindowSlots). Under GATE_SCHEDULING_CAPACITY the check stays off.
    // Paid Google road times are staff-only (Codex #6881 security): a
    // technician's own picker keeps the model, so the tech portal can never
    // spend the shared allowance.
    const paidRoads = !isTech;
    const pickerRoadCheck = hint && paidRoads && pickerRoadCheckLive();
    // One Google budget for everything this request asks (the list's route
    // check and the picked-hour verdict), counted against the staff user who
    // asked (picker-road-spend.js daily / monthly ceilings). A picker that
    // closes or re-searches aborts its request: nothing more is bought.
    const pickerBudget = pickerRoadCheck ? createPickerBudget({ signal: closedSignal(res) }) : null;
    const routeCheck = arrivalWindows === true || (pickerRoadCheck && req.body?.quickMove === true);
    const useArrivalWindows = hint && serviceId && routeCheck && arrivalWindowRoutingEnabled();
    // New Appointment has no visit yet (owner 2026-10-26): its open-times box
    // runs the same route check on a new stop at the searched address, as
    // customer booking does (find-time.js findCapacitySlots).
    const newVisitRoute = !serviceId && arrivalWindows === true && plan.openTimes
      && arrivalWindowRoutingEnabled();
    // Arrival checks load the saved appointment too. Request coordinates or
    // an address echo must not make its hint promise a different destination.
    const { target, pendingStamp } = await resolveFindTimeTarget(useArrivalWindows
      ? { serviceId, propertyId }
      : { serviceId, propertyId, customerId, address, lat, lng });
    // The pending edit as the save probe would hand it to the arrival
    // checker (`changes: updates`): when the operator re-picked the Service
    // address, that property's stamp — so the route simulation runs on the
    // visit being saved. The picked verdict adds its window (scorePickedHour);
    // the ranking's candidates carry their own. Gap mode has no route
    // context to feed.
    //
    // The duration rides along ONLY for an explicit duration edit
    // (`durationEdit`, the edit form — update-details writes the form's
    // duration). A move (manual reschedule, drag-drop confirm) sends its
    // stored window span and the reschedule save keeps the stored estimate,
    // so overriding it here would simulate a 60-minute job for a 120-minute
    // visit and promise an hour the save's route check refuses (pre-push
    // hook P1). The checker already takes the larger of the stored work
    // duration and `durationMinutes`, so a lengthened window still counts.
    const spanMin = Math.max(15, parseInt(durationMinutes, 10) || 60);
    const hintChanges = useArrivalWindows
      ? { ...(durationEdit === true ? { estimated_duration_minutes: spanMin } : {}), ...(pendingStamp || {}) }
      : undefined;

    const requestedTopN = Math.min(Math.max(parseInt(topN, 10) || 10, 1), 100);
    const result = await findAvailableSlots({
      // Staff picker: each tech's day starts at their start point
      // (GATE_TECH_START_POINTS; tech-start-point.js).
      techStartPoints: true,
      lat: target.lat,
      lng: target.lng,
      durationMinutes: Math.max(15, parseInt(durationMinutes, 10) || 60),
      serviceType: bookingServices.serviceType, serviceKey: bookingServices.serviceKey,
      ...forwardedServiceLists(bookingServices, moveAlone, isTech, req.technicianId, serviceId),
      serviceAddons: bookingServices.serviceAddons,
      dateFrom: plan.from,
      dateTo: plan.to,
      technicianId: technicianId || undefined,
      // Hint mode takes the engine's ENTIRE candidate list and slices to
      // the requested count below: the occupancy guard can veto whole gaps
      // (a 3× over-fetch on a topN:1 range search starved the hint when its
      // three gaps were all occupied and a fourth was free — pre-push P1),
      // and a picked hour can sit in the worst gap of the day — or, on a
      // busy multi-tech range, past any fixed cap (Codex #4120 r1). topN
      // only changes the engine's final slice, never its work.
      topN: hint ? Number.POSITIVE_INFINITY : requestedTopN,
      // A hint fires on every pick in every staff form; it must not spend
      // the Google drive-time allowance customer booking depends on.
      ...(hint ? { providerTravel: false } : {}),
      // undefined = the engine's own defaults ([] / exact-minute starts).
      excludeServiceIds,
      // Existing-visit staff hints share their route check with the edit
      // and rebooker save probes. Other consumers retain their slot contract.
      // unit: the staff screens this hint feeds move a shared stop as a
      // whole, unless the operator chose to separate this service (alone);
      // for a visit alone, neither matters.
      ...(hint && serviceId && routeCheck ? { arrivalWindow: { serviceId, changes: hintChanges, unit: !moveAlone, alone: moveAlone } } : {}),
      ...(newVisitRoute ? { arrivalWindow: { prospective: { lat: target.lat, lng: target.lng, estimated_duration_minutes: spanMin } } } : {}),
      ...(pickerRoadCheck && (useArrivalWindows || newVisitRoute)
        ? { pickerRoadCheck: true, roadSpender: req.technicianId, pickerBudget } : {}),
      waterCrossingCalibration: plan.summary,
      slotStepMinutes: plan.step,
      // Staff tool: blackout days stay visible — admin manual scheduling is
      // deliberately unblocked (Settings blackouts gate CUSTOMER surfaces).
      includeBlackoutDates: true,
      // Same principle for Sundays: find-time's legacy default drops them,
      // which hid real weekend capacity from the staff picker.
      includeWeekends: true,
    });

    // The picker hints' policy (occupancy guard, same-day floor, dedupe +
    // slice, the picked-hour verdict) lives in scheduling/find-time-hints.js;
    // the ungated Find-a-Time search only gets unknown detours marked.
    const excluded = (excludeServiceIds || []).map(String);
    const step = plan.step !== undefined ? plan.step : 1;
    const rawSlots = markUnknownDetours(Array.isArray(result?.slots) ? result.slots : []);
    // One guard pass answers both lists: `ranked` is the plain hint's top-N
    // (one start per gap); `every` is each start that fits, for the summary.
    const { ranked: slots, every: everyStart } = hint
      ? await guardHintStarts(rawSlots, {
        today, sameDayFloorMin, notBeforeMin: req.body.notBeforeMin, step, spanMin, excluded, topN: requestedTopN, every: plan.summary, perTech: plan.openTimes === true,
      })
      : { ranked: rawSlots };
    // A compareTechs request asks for the hour on every route instead of the
    // single-route verdict (a cost for a route the booking may not use).
    const picked = hint && pickedStart && compareTechs !== true && !plan.openTimes
      ? await scorePickedHour({
        rawSlots, from: plan.verdictDate, today, sameDayFloorMin, useArrivalWindows, pickedStart, pickedEnd, spanMin,
        serviceId, technicianId: technicianId || undefined, excludeServiceIds, excluded, changes: hintChanges,
        withReason: plan.summary, moveAlone, paidRoads, waterCrossingCalibration: plan.summary,
        ...(pickerBudget ? { roadSpender: req.technicianId, pickerBudget } : {}),
      })
      : undefined;

    // New appointment's "who adds the least drive at this hour" list: the
    // picked hour on every technician's route. Only for a search across all
    // technicians in gap mode (the arrival checker prices one route).
    // Every service in the booking must be one the technician performs: a
    // row picks the tech explicitly, past the auto matcher's capability
    // check, so an unqualified tech is never listed (either finder path).
    let pickedByTech = hint && compareTechs === true && pickedStart && !technicianId && !useArrivalWindows && !plan.openTimes
      ? await scorePickedHourByTech({
        rawSlots, from: plan.verdictDate, today, sameDayFloorMin, pickedStart, pickedEnd, spanMin, excluded,
      })
      : undefined;
    if (pickedByTech?.length) {
      const unqualified = await techsLackingServices(pickedByTech.map((v) => v.technician.id), bookingServices);
      pickedByTech = pickedByTech.filter((v) => !unqualified.has(String(v.technician.id)));
    }
    // The open-times list across every route: its rows book their technician
    // the same way (tech pick), so the same check applies to each hour.
    const lacking = plan.openTimes && !technicianId && everyStart?.length
      ? await techsLackingServices(everyStart.map((s) => s.technician?.id), bookingServices)
      : new Set();
    const every = lacking.size ? everyStart.filter((s) => !lacking.has(String(s.technician?.id))) : everyStart;

    // The engine's per-date refusal counts feed the summary's day status
    // only; they are not part of any response contract.
    const { rejections_by_date: rejectionsByDate, ...engineResult } = { ...result };

    // Calendar labels for the strip's day pills (closed day, technician off).
    const dayFacts = await loadSummaryDayFacts(plan, technicianId || null);

    // A summary also answers the best-times rows (find-time-hints.js
    // buildBestRows), with the picked verdict's drive numbers priced the
    // same way as the chips.
    // The open-times list ranks by rain the same way (find-time-hints.js buildOpenTimes).
    const rainPlan = await bookingRainPlan({
      bestRows: bestRows === true || plan.openTimes === true,
      serviceType: bookingServices.serviceType,
      serviceTypes: bookingServices.serviceTypes,
      serviceKeys: bookingServices.serviceKeys,
      serviceId,
      moveAlone,
    }, db);
    const built = await buildHintSummary(plan, every, {
      rejectionsByDate, startedAt, ...dayFacts, today, target, picked, spanMin, pickedDate, pickedEnd,
      // Only a strip that shows the rows asks for them; any other skips the
      // rain and road-time work (Codex #6045 r2).
      bestRows: bestRows === true,
      // Rain ranking reads what is being booked.
      // Each name carries its catalog key when the catalog holds it, so the
      // ranking reads the service's identity, not the words in its name.
      // An existing visit's own rows say what moves, and how far a shared
      // stop reaches around this service (rain-fit.js bookingRainPlan).
      serviceTypes: rainPlan.services,
      rainSpan: rainPlan.rainSpan,
      // The chips' Google prices are staff-only and counted against the
      // staff user who asked (Codex #6881 security).
      paidRoads, roadSpender: req.technicianId, conn: db,
    });
    const pickedOut = built.picked;
    // The staff line for a stopped spending limit. Nothing refused: no field.
    const roadLimit = roadLimitOf(req);

    res.json({
      ...engineResult,
      slots,
      ...(pickedOut ? { picked: pickedOut } : {}),
      ...(pickedByTech ? { pickedByTech } : {}),
      // undefined (dropped from the JSON) for everything but a summary plan.
      summary: built.summary,
      ...(roadLimit ? { road_limit: roadLimit } : {}),
      target,
      range: { dateFrom: plan.from, dateTo: plan.to },
    });
  } catch (err) {
    logger.error('[find-time] failed:', err);
    res.status(err.statusCode || err.status || 500).json({ error: err.message || 'Find-time search failed' });
  }
});

module.exports = router;
