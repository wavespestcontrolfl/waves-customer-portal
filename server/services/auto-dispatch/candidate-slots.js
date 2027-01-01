/**
 * Candidate-slot generation for auto-dispatch.
 *
 * Reuses the existing travel-aware slot finder (services/scheduling/find-time.js
 * findAvailableSlots) over the eligible date window, then applies the HARD
 * constraints auto-dispatch adds on top:
 *   - drop any slot inside the customer's blackout window
 *   - drop any slot NOT on the customer's EXPLICIT preferred day (portal pref)
 *   - drop any slot OUTSIDE the customer's EXPLICIT preferred time window (portal)
 *   - drop any technician whose capability row for the service category is
 *     explicitly deactivated (capability is otherwise a soft scoring factor)
 *
 * Owner directive 2026-06-21: route efficiency is the optimization driver, but a
 * customer's portal scheduling preference OVERRIDES it. So an explicit preferred
 * day/time is a HARD filter here — route can only pick the most efficient slot
 * AMONG slots that honor the preference, never move the visit off it. The
 * service-type DEFAULT time window (pest→AM, lawn→mid-AM) is NOT a customer
 * preference and is left to soft scoring (scoring.js), so route stays free to
 * optimize around it when the customer set no time.
 *
 * Also computes the CURRENT placement's marginal drive cost (detour the visit
 * adds to its present day/route) so the scorer can measure improvement.
 *
 * GATE_AUTO_DISPATCH_SHARED_MODEL (owner-approved 2026-09-26, dispatch
 * backlog item 3): when on, this module additionally (a) re-scores the
 * current placement AND every surviving candidate's drive/cluster numbers
 * with the ONE shared model (route-model.js) instead of the current
 * placement's own two-neighbor haversine calc and find-time's independent
 * simulation, and (b) drops any candidate the rebooker's writer would refuse
 * with SLOT_TAKEN — by calling the WRITER'S OWN read-only conflict probe
 * (rebooker.js probeMoveConflicts, exported unchanged) for the tapped visit
 * and, for a grouped visit, for every sibling's OWN shifted window
 * (visit-groups.js predictMemberWindows — the writer's own per-member
 * shift math, reused, not re-derived) — so the finder only ever offers a
 * slot the move writer will actually accept, on every axis the writer
 * itself checks (tech-blind occupancy, booked interviews, per-member
 * windows). Gate off: byte-for-byte today's behavior (find-time's own
 * numbers, no pre-filter).
 */
const { findAvailableSlots } = require('../scheduling/find-time');
const { etDateString, addETDays, etParts } = require('../../utils/datetime-et');
const { resolveGeo, driveMin, haversine, HQ } = require('./geo');
const { clampDateWindow } = require('./package-followup-guard');
const { toDateStr, shiftDateStr } = require('./dates');
const { clampHardDateBounds } = require('./placement-guards');
const { flexCandidateRules } = require('./flex-tier');
const { autoDispatchSharedModelLive } = require('../../config/feature-gates');
const { isActiveRouteStop } = require('./overlap-predicate');
const { routeCost, routeOrderCovers, adjacentRouteStopIds, clusterShare } = require('./route-model');
const { techStartPointsLive, techStartPoint, START_COLUMNS } = require('../scheduling/tech-start-point');
const { loadDayBlocks, blocksForTechDate, toSimBlock, hasBlockCoords } = require('../scheduling/day-blocks');
const { loadTechRampMap, rampFromMap } = require('../scheduling/tech-ramp');
const { ROAD_LEGS, roadLegsOf } = require('./road-check');
const { occupiedRows, windowsOverlap } = require('../scheduling/occupancy');
const { applyAssignable, absentTechDays, loadTechShifts } = require('../technician-eligibility');
const { currentConflict, samePlace } = require('./current-conflict');
const { capacityEnabled } = require('../scheduling/policy');
const { arrivalWindowRoutingEnabled } = require('../scheduling/arrival-route');
const { allocationKey } = require('../scheduling/visit-capacity');
const { isHoldStop } = require('../scheduling/travel-gap');
const {
  MAX_STOPS_PER_SHARED_HOUR,
  MAX_CONSECUTIVE_SHARED_HOURS,
  sharedArrivalWindowsLive,
  PACK_CLOSE_MIN,
  canShareHour,
  isHardConflictRow,
  allSameCustomer,
  isSamePremiseSameHourPartner,
  coVisitSpillsIntoBlock,
  packingPolicyForTech,
  routeFitsSharedHour,
} = require('../scheduling/shared-arrival-windows');
const dryTime = require('./dry-time');
const { serviceFamilyTieBreak, combineServiceTypes } = require('./service-category');
const { loadStoredAddonsForIds, resolveCatalogFamilyLabel, attachStopCatalogFamilies } = require('../scheduling/family-tie-break');
const mowingDays = require('./mowing-days');
const southDayKept = require('./south-day-kept');
const territory = require('../territory');
const logger = require('../logger');

const DAY_OPEN = 8 * 60;
const DAY_CLOSE = 17 * 60;
const DEFAULT_DURATION = 60;
// Pull the full feasible set so the HARD filters (blackout / capability) run
// BEFORE any top-N trim — otherwise a long early blackout could fill the first N
// find-time results and wrongly yield NO_VALID_SLOT. Then cap how many survivors
// we actually score to bound cost (gate on: index.js caps AFTER scoring —
// see rankSurvivorsForSharedModel).
const FETCH_CAP = 1000;
const SCORE_CAP = 80;

function hhmmToMin(t) {
  if (!t) return null;
  const [h, m] = String(t).split(':').map(Number);
  if (Number.isNaN(h)) return null;
  return h * 60 + (m || 0);
}

function hhmmFromMin(min) {
  const h = Math.floor(min / 60);
  const m = min % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

// Columns a technician-day's OTHER stops need for the shared route model
// (route-model.js: geo, planning-minutes category, the canonical sequence
// keys route_order/created_at, and the co-visit merge's identity inputs —
// customer, premise, time_window — Codex r4) and the overlap predicate
// (overlap-predicate.js: status/window/reservation). Shared by
// computeCurrentPlacement's neighbor query and loadDayStops below so both
// sides of the comparison read the identical shape.
const DAY_STOP_COLUMNS = [
  'scheduled_services.id',
  'scheduled_services.visit_id',
  'scheduled_services.customer_id',
  'scheduled_services.property_id',
  'scheduled_services.source_estimate_id',
  'scheduled_services.recurring_parent_id',
  'scheduled_services.route_order',
  'scheduled_services.created_at',
  'scheduled_services.reservation_policy_version',
  'scheduled_services.reservation_service_mix',
  'scheduled_services.time_window',
  'scheduled_services.window_start',
  'scheduled_services.window_end',
  'scheduled_services.estimated_duration_minutes',
  'scheduled_services.status',
  'scheduled_services.reservation_expires_at',
  'scheduled_services.service_type',
  'scheduled_services.service_id',
  'scheduled_services.service_key_snapshot',
  'scheduled_services.is_recurring',
  'scheduled_services.is_callback',
  'scheduled_services.followup_included',
  'scheduled_services.notes',
  'scheduled_services.service_address_line1',
  'scheduled_services.service_address_line2',
  'scheduled_services.service_address_city',
  'scheduled_services.service_address_zip',
  'customers.address_line1 as customer_address_line1',
  'customers.address_line2 as customer_address_line2',
  'customers.city as customer_city',
  'customers.state as customer_state',
  'customers.zip as customer_zip',
  'scheduled_services.lat as svc_lat',
  'scheduled_services.lng as svc_lng',
  'customers.latitude as customer_latitude',
  'customers.longitude as customer_longitude',
];

// A version-2 reservation keeps the planning minutes it was offered under
// even if GATE_SCHEDULING_CAPACITY is rolled back — the mapping every
// canonical planning-minutes caller applies (slot-reservation.js:
// `preserveCapacity: row.reservation_policy_version === 2`, read by
// planning-minutes.js plannedWorkMinutes). Codex r7.
function preservesCapacity(row) {
  return row.reservation_policy_version === 2;
}

// Shapes a DAY_STOP_COLUMNS row into the plain {geo, startMin, ...} object
// route-model.js and overlap-predicate.js read. `visit_id` travels through
// unchanged (Codex pre-push P1) so route-model.js's clusterShare can collapse
// a visit-group's members — the SAME physical address on several rows — to
// one physical stop rather than over-counting them.
function rowToDayStop(r) {
  const startMin = hhmmToMin(r.window_start) ?? DAY_OPEN;
  const geo = resolveGeo(r);
  return {
    id: r.id,
    visit_id: r.visit_id,
    customer_id: r.customer_id,
    property_id: r.property_id ?? null,
    route_order: r.route_order,
    created_at: r.created_at,
    time_window: r.time_window,
    preserveCapacity: preservesCapacity(r),
    reservation_policy_version: r.reservation_policy_version ?? null,
    reservation_service_mix: r.reservation_service_mix ?? null,
    // The co-visit merge (isCoVisitPair) reads the stop's coordinates and
    // premise under the canonical column names.
    lat: geo ? geo.lat : null,
    lng: geo ? geo.lng : null,
    svc_lat: r.svc_lat !== undefined ? r.svc_lat : (r.lat ?? null),
    svc_lng: r.svc_lng !== undefined ? r.svc_lng : (r.lng ?? null),
    customer_latitude: r.customer_latitude ?? null,
    customer_longitude: r.customer_longitude ?? null,
    service_address_line1: r.service_address_line1,
    service_address_line2: r.service_address_line2,
    service_address_city: r.service_address_city,
    service_address_zip: r.service_address_zip,
    customer_address_line1: r.customer_address_line1,
    customer_address_line2: r.customer_address_line2,
    customer_city: r.customer_city,
    customer_state: r.customer_state,
    customer_zip: r.customer_zip,
    geo,
    startMin,
    endMin: r.window_end != null ? hhmmToMin(r.window_end) : startMin + (Number(r.estimated_duration_minutes) || DEFAULT_DURATION),
    window_start: r.window_start,
    window_end: r.window_end,
    status: r.status,
    reservation_expires_at: r.reservation_expires_at,
    service_type: r.service_type,
    service_id: r.service_id,
    service_key_snapshot: r.service_key_snapshot,
    is_recurring: r.is_recurring,
    is_callback: r.is_callback,
    followup_included: r.followup_included,
    notes: r.notes,
    estimated_duration_minutes: r.estimated_duration_minutes,
    ...(r.property_sizing ? { property_sizing: r.property_sizing } : {}),
    ...(r.is_new_visit === true ? { is_new_visit: true } : {}),
  };
}

// The moving UNIT's shape for route-model.js's routeCost: the tapped visit's
// own planning fields plus `unitMembers`, its group siblings (loadGroupContext).
// The siblings are excluded from the day's other stops because they move too,
// so routeCost must charge their planning minutes with the visit's — on the
// current placement and every candidate alike — or a grouped visit's route
// minutes would omit their work (Codex pre-push P1).
function serviceToRouteStop(service, geo, startMin, siblings = [], routeOrder = service.route_order, insertByTime = false, routeOrderIds = null) {
  return {
    geo,
    startMin,
    // Sequence tie keys (Codex r4): where the visit joins the day's order.
    id: service.id,
    route_order: routeOrder,
    created_at: service.created_at,
    visit_id: service.visit_id,
    service_type: service.service_type,
    is_recurring: service.is_recurring,
    is_callback: service.is_callback,
    followup_included: service.followup_included,
    notes: service.notes,
    estimated_duration_minutes: service.estimated_duration_minutes,
    ...(service.property_sizing ? { property_sizing: service.property_sizing } : {}),
    ...(service.is_new_visit === true ? { is_new_visit: true } : {}),
    window_start: service.window_start,
    window_end: service.window_end,
    preserveCapacity: preservesCapacity(service),
    unitMembers: siblings,
    ...(insertByTime ? { insertByTime: true } : {}),
    ...(insertByTime && Array.isArray(routeOrderIds) ? { routeOrderIds } : {}),
  };
}

function arrivalVisitOpts(service) {
  return {
    ...(service && service.followup_included === true ? { followupIncluded: true } : {}),
    ...(service && service.notes ? { notes: service.notes } : {}),
    // The home's measured sizes (and the services inside the visit), attached by loadGroupContext: the save's own route check
    // plans the visit from them, so a search without them offers hours the save then refuses (a big lawn read as 25 minutes).
    ...(service && service.property_sizing ? { propertySizing: service.property_sizing } : {}),
    ...(service && service.is_new_visit === true ? { isNewVisit: true } : {}),
  };
}

// Standalone moves can persist mid-route route_order on commit via apply.js
// placeInRoute -> arrival-route.js placeMovedVisit iff capacity mode is off
// and arrival-window routing is enabled (arrival-route.js:1373). Keep search,
// scoring, and commit gated on the exact same predicate.
function canPlaceInRoute(siblings) {
  return !capacityEnabled() && arrivalWindowRoutingEnabled() && siblings.length === 0;
}

// Same date, technician, and arrival window as the visit's stored placement:
// rebooker.js sees placementWindowChanged === false and skips placeMovedVisit,
// so never score it as a fresh mid-route insertion on a stale numbered day.
function isSamePlacement(service, cand) {
  return toDateStr(service.scheduled_date) === cand.date
    && String(service.technician_id || '') === String(cand.technician_id || '')
    && String(service.window_start || '').slice(0, 5) === String(cand.start_time || '').slice(0, 5);
}

// Which tech-day a batched day-stop row belongs to (loadDayStopRows serves
// every candidate tech-day from ONE query).
const DAY_STOP_KEY_COLUMNS = ['scheduled_services.scheduled_date', 'scheduled_services.technician_id'];

// The ROUTE-SCORING input (routeCost/clusterShare) for a set of tech-days, in
// ONE query (Codex r1: no per-tech-day serial reads): every OTHER stop (never
// one of `excludeIds`) on any of `dates` assigned to one of `technicianIds`
// or to no technician — an unassigned row is a stop someone serves that day,
// so it counts on every technician's day (Codex r1). Separate from the
// SLOT_TAKEN pre-filter, which asks the writer's own probe (below). Active
// stops only: cancelled/completed/skipped/rescheduled excluded in SQL, a
// no_show row or an expired estimate-slot hold dropped by isActiveRouteStop,
// and a windowless placeholder (window_start NULL — a due-date recurring
// child not yet placed) excluded outright, as the occupancy reader keeps it
// inert; otherwise it would default to a fictional 08:00 stop. No
// technician ids: the unassigned rows alone.
async function loadDayStopRows(db, { technicianIds, dates, excludeIds }) {
  const techIds = [...new Set((technicianIds || []).filter(Boolean).map(String))];
  const dateList = [...new Set((dates || []).filter(Boolean))];
  if (!dateList.length) return [];
  const ids = [...(excludeIds || [])].map(String);
  const query = require('../visit-hold').excludeHeld(db('scheduled_services')
    .whereIn('scheduled_services.scheduled_date', dateList)
    .where((q) => {
      if (techIds.length) q.whereIn('scheduled_services.technician_id', techIds).orWhereNull('scheduled_services.technician_id');
      else q.whereNull('scheduled_services.technician_id');
    })
    .whereNotIn('scheduled_services.status', ['cancelled', 'completed', 'skipped', 'rescheduled']), 'scheduled_services')
    .whereNotNull('scheduled_services.window_start')
    .leftJoin('customers', 'scheduled_services.customer_id', 'customers.id');
  if (ids.length) query.whereNotIn('scheduled_services.id', ids);
  const rows = await query.select(...DAY_STOP_COLUMNS, ...DAY_STOP_KEY_COLUMNS);
  await require('../property-sizing-sync').attachPropertySizing(db, rows);
  return rows
    .map((r) => ({ ...rowToDayStop(r), scheduled_date: r.scheduled_date, dateStr: toDateStr(r.scheduled_date), technician_id: r.technician_id ?? null }))
    .filter(isActiveRouteStop);
}

// One tech-day's stops out of a loadDayStopRows result.
function stopsForTechDay(stops, technicianId, dateStr) {
  return stops.filter((s) => s.dateStr === dateStr
    && (s.technician_id == null || String(s.technician_id) === String(technicianId)));
}

// A single tech-day (computeCurrentPlacement's current day); a null
// technicianId reads the unassigned rows alone.
async function loadDayStops(db, { technicianId, dateStr, excludeIds }) {
  return loadDayStopRows(db, { technicianIds: technicianId ? [technicianId] : [], dates: [dateStr], excludeIds });
}

// The technicians whose day an UNASSIGNED visit could sit on (Codex pre-push
// P1): eligible recurring visits can carry technician_id NULL, and every
// candidate is scored on its tech's stops plus the unassigned ones, so the
// current placement must read a technician's day the same way — not an
// empty one, which would score a well-clustered unassigned visit as a lone
// HQ round trip and let any candidate clear the threshold. One assignable
// technician (technician-eligibility.js's applyAssignable): theirs. Several
// (the second technician, owner 2026-10-25): those who could take the visit
// that date by the rules every candidate already passes — not absent or off
// that weekday (absentTechDays, the seam find-time skips tech-days through)
// and not switched off for its category (the `deactivated` HARD filter in
// candidateFromSlot); when that leaves nobody, all of them, as one
// technician's day is read whether or not they work it. None, or an
// unreadable read, FAILS CLOSED (Codex r7): scoring the current day on the
// unassigned rows alone would understate it the same way, so the evaluation
// is skipped (CURRENT_DAY_TECH_UNRESOLVED), never guessed. A visit with a
// territory technician (GATE_TERRITORY_NIGHT_RUN, unitTerritory)
// is read on that technician's day alone, the only technician candidate
// admission lets it move to (or, on a day he is off or absent, the line's
// cover technician's day): a closer route it may not take must not set the
// bar a legal move has to beat. An owner who is not assignable, or Off for the
// category, leaves the cover's day (admission's only other technician); with no
// assignable cover, or two owners in one unit (no candidate survives either
// way), the owner's day or the full list as before.
const CURRENT_DAY_TECH_UNRESOLVED = 'CURRENT_DAY_TECH_UNRESOLVED';
async function currentDayTechs(service, ctx, dateStr, category) {
  if (service.technician_id) return [service.technician_id];
  const { techId: owner, coverId } = ctx.territoryTechId !== undefined
    ? { techId: ctx.territoryTechId, coverId: ctx.territoryCoverId || null }
    : await unitTerritory(service, resolveGeo(service), ctx);
  let ids;
  let away = new Set();
  try {
    const techs = await applyAssignable(ctx.db('technicians')).select('technicians.id');
    ids = Array.isArray(techs) ? techs.map((t) => t.id) : [];
    const own = owner ? ids.filter((id) => String(id) === String(owner)) : [];
    const cover = coverId ? ids.filter((id) => String(id) === String(coverId)) : [];
    // The bar is the territory technician's day while he can take this visit that day. When he cannot (not
    // assignable, Off for the category, off or absent) it is the cover's: the only other technician admission
    // lets the visit move to. Absences are read only when there is a cover to fall back to.
    const ownCanTake = own.length > 0 && ctx.capabilityFor(own[0], category) !== 'deactivated'
      && !(cover.length && (await absentTechDays(ctx.db, { dateFrom: dateStr, dateTo: dateStr, technicianIds: own })).has(`${own[0]}:${dateStr}`));
    if (cover.length && !ownCanTake) ids = cover;
    else if (own.length) ids = own;
    if (ids.length > 1) away = await absentTechDays(ctx.db, { dateFrom: dateStr, dateTo: dateStr, technicianIds: ids });
  } catch (err) {
    throw skipEvaluation(CURRENT_DAY_TECH_UNRESOLVED, 'The technicians who could work an unassigned visit\'s day could not be read', err);
  }
  if (!ids.length) {
    throw skipEvaluation(CURRENT_DAY_TECH_UNRESOLVED, 'No assignable technician for an unassigned visit\'s day');
  }
  const able = ids.filter((id) => !away.has(`${id}:${dateStr}`) && ctx.capabilityFor(id, category) !== 'deactivated');
  return able.length ? able : ids;
}

// An error that abandons ONE visit's evaluation (the orchestrator records a
// no-change row with `code`, ids-only) instead of failing it: the shared
// model could not establish what it would be comparing, so it moves nothing.
function skipEvaluation(code, message, cause) {
  return Object.assign(new Error(message), { code, skipEvaluation: true, ...(cause ? { cause } : {}) });
}

// The moving unit: its ids (self + every open group member — the rebooker's
// excludeServiceIds for a unit move, so members never conflict with each
// other and never count as a stationary "other stop" for scoring), the
// sibling rows predictMemberWindows (dates, windows, durations) and
// routeCost (planning fields) need, and the visit's canonical start (the
// unit mover's anchor when the tapped row is windowless). ONE `openMembers`
// read (the accessor the unit mover itself uses) and, only when there ARE
// siblings, one read of those rows and one of the visit. An unreadable group
// FAILS CLOSED (Codex r3 P1): a visit_id row whose members cannot be read may
// well be grouped, and scoring it as standalone would probe and place only
// the tapped row — so the evaluation is abandoned (GROUP_CONTEXT_UNAVAILABLE,
// which the orchestrator records as a no-change skip).
const GROUP_CONTEXT_UNAVAILABLE = 'GROUP_CONTEXT_UNAVAILABLE';
async function attachUnitSizing(db, service, siblings) {
  if (!db || !service) return;
  await require('../property-sizing-sync').attachPropertySizing(db, [service, ...(siblings || [])]);
}

async function loadGroupContext(db, service) {
  const selfId = String(service.id);
  const standalone = { excludeIds: new Set([selfId]), siblings: [], visitWindowStart: null };
  if (!service.visit_id) {
    await attachUnitSizing(db, service, []);
    return standalone;
  }
  try {
    const { openMembers } = require('../visit-groups');
    const members = await openMembers(db, service.visit_id);
    const excludeIds = new Set([selfId, ...(members || []).map((m) => String(m.id))]);
    const siblingIds = [...excludeIds].filter((id) => id !== selfId);
    if (!siblingIds.length) {
      await attachUnitSizing(db, service, []);
      return { ...standalone, excludeIds };
    }
    const [siblings, visit] = await Promise.all([
      db('scheduled_services')
        .whereIn('id', siblingIds)
        .select(
          'id', 'customer_id', 'property_id', 'source_estimate_id', 'recurring_parent_id',
          'service_address_line1', 'service_address_line2', 'service_address_city', 'service_address_zip',
          'scheduled_date', 'technician_id', 'window_start', 'window_end', 'route_order', 'created_at',
          'estimated_duration_minutes', 'service_type', 'service_id', 'service_key_snapshot', 'is_recurring', 'is_callback', 'followup_included', 'notes', 'reservation_policy_version',
        ),
      db('service_visits').where({ id: service.visit_id }).first('window_start'),
    ]);
    await attachUnitSizing(db, service, siblings);
    return {
      excludeIds,
      siblings: siblings.map((sib) => ({ ...sib, preserveCapacity: preservesCapacity(sib) })),
      visitWindowStart: (visit && visit.window_start) || null,
    };
  } catch (err) {
    throw skipEvaluation(GROUP_CONTEXT_UNAVAILABLE, 'Visit group could not be read', err);
  }
}

// ONE group read per evaluation (Codex pre-push P1): the current placement
// and the candidates must score the SAME unit — two separate, non-atomic
// openMembers reads could straddle a membership change and compare a
// current placement for one unit against candidates for another. Gate on,
// findValidCandidateSlots reads the group once into an evaluation-scoped
// copy of ctx (never the caller's ctx, which a later re-evaluation reuses
// and must read afresh); gate off, nothing is read and ctx passes through.
async function withGroupContext(service, ctx) {
  if (!autoDispatchSharedModelLive()) return ctx;
  return { ...ctx, groupContext: await loadGroupContext(ctx.db, service) };
}

// The evaluation's group context, or a fresh read for a direct caller.
async function groupContextFor(service, ctx) {
  return ctx.groupContext || loadGroupContext(ctx.db, service);
}

// A full-day window: auto-dispatch never passes the probe's `travel` or admin
// `arrivalWindow` options, so probeMoveConflicts takes findConflictingVisits'
// plain overlap path, where the window is only a WHERE bound — a full day
// returns every row (visits + booked interviews) that could conflict with
// ANY window that date.
const FULL_DAY_PROBE_WINDOW = { start: '00:00', end: '23:59' };
// Dates probed at once; each probe is one visit read + one interview read.
const PROBE_DATE_CONCURRENCY = 4;

// One date's occupancy through the WRITER'S OWN read-only probe
// (rebooker.js probeMoveConflicts, exported unchanged: tech-blind, same
// status/hold/windowless rules, booked interviews included), with the moving
// unit's ids excluded exactly as the unit move excludes them. Rows are
// expanded to their occupied span with occupancy.js's own occupiedRows —
// the expansion findConflictingVisits itself applies — so a candidate
// window then clears or clashes by the same half-open windowsOverlap the
// probe finishes with.
async function loadDateOccupiedSpans(db, dateStr, excludeIds, includeMeta = false) {
  // Required lazily, like openMembers above (the writer modules load on use).
  const { probeMoveConflicts } = require('../rebooker');
  const { rows } = await probeMoveConflicts({
    conn: db,
    target: {
      id: `auto-dispatch-date-probe:${dateStr}`,
      date: dateStr,
      windowStart: FULL_DAY_PROBE_WINDOW.start,
      windowEnd: FULL_DAY_PROBE_WINDOW.end,
      technicianId: null,
    },
    excludeServiceIds: [...excludeIds],
  });
  const withMeta = includeMeta === true || sharedArrivalWindowsLive();
  return occupiedRows(rows)
    .map((r) => (withMeta
      ? {
        startMin: r.startMin,
        endMin: r.endMin,
        id: r.id,
        technician_id: r.technician_id ?? null,
        visit_id: r.visit_id ?? null,
        customer_id: r.customer_id ?? null,
        reservation_expires_at: r.reservation_expires_at ?? null,
        reservation_service_mix: r.reservation_service_mix ?? null,
        _interview: r._interview === true,
        kind: r.kind || null,
      }
      : { startMin: r.startMin, endMin: r.endMin }))
    .filter((r) => r.startMin != null && Number.isFinite(r.endMin));
}

// Every candidate date's occupancy: one probe per DISTINCT date (never per
// candidate or per member — Codex r1), PROBE_DATE_CONCURRENCY at a time.
async function loadOccupiedSpansByDate(db, dates, excludeIds, includeMeta = false) {
  const list = [...new Set(dates)];
  const byDate = new Map();
  for (let i = 0; i < list.length; i += PROBE_DATE_CONCURRENCY) {
    const chunk = list.slice(i, i + PROBE_DATE_CONCURRENCY);
    const spans = await Promise.all(chunk.map((d) => loadDateOccupiedSpans(db, d, excludeIds, includeMeta)));
    chunk.forEach((d, j) => byDate.set(d, spans[j]));
  }
  return byDate;
}

// Where the writer would put the moving unit for this candidate, or null
// when it would refuse the placement outright. Standalone: reschedule()'s own
// span — the requested end, else the stored end, else occupancyProbeEnd's
// duration/one-hour rule. Grouped: predictMemberWindows — moveVisitAsUnit's
// own planning (anchor, shifted windows, midnight and admin-window
// refusals) — then each member's span by the same end rule, as that
// member's reschedule() probes it; a windowless member is not probed.
// Returns `{ windows, targets }`: the probe spans, and each member's target
// `{ id, start, end }` (where route scoring sequences the unit).
function planUnitPlacement(service, group, cand) {
  const { occupancyProbeEnd } = require('../rebooker');
  let targets = [{ id: service.id, start: cand.start_time, end: cand.end_time || service.window_end, duration: service.estimated_duration_minutes }];
  if (group.members) {
    const { predictMemberWindows } = require('../visit-groups');
    const predicted = predictMemberWindows({
      members: group.members,
      primaryId: service.id,
      visitWindowStart: group.visitWindowStart,
      requestedStart: cand.start_time,
      requestedEnd: cand.end_time,
      newDateStr: cand.date,
    });
    if (!predicted.ok) return null;
    targets = predicted.targets.map((t, i) => ({ id: t.id, start: t.start, end: t.end, duration: group.members[i].estimated_duration_minutes }));
  }
  try {
    const windows = targets.filter((t) => t.start).map((t) => ({ start: t.start, end: occupancyProbeEnd(t.start, t.end, t.duration) }));
    return { windows, targets: targets.map(({ id, start, end }) => ({ id, start: start || null, end: end || null })) };
  } catch {
    return null;
  }
}

// The grouped visit's rows in the shape predictMemberWindows reads (the
// primary first), or null for a standalone visit.
function unitMembers(service, siblings) {
  if (!siblings.length) return null;
  const self = {
    id: service.id,
    scheduled_date: service.scheduled_date,
    window_start: service.window_start,
    window_end: service.window_end,
    estimated_duration_minutes: service.estimated_duration_minutes,
  };
  return [self, ...siblings];
}

// The siblings as they will stand after this candidate's move — each at its
// predicted target window, with the route_order the rebooker leaves it
// (candidateRouteOrder, per member) — so route-model's groupUnit places the
// unit exactly as dispatch will sequence it (Codex r5).
function movedSiblings(siblings, placement, cand) {
  const target = new Map(placement.targets.map((t) => [String(t.id), t]));
  return siblings.map((sib) => {
    const t = target.get(String(sib.id));
    return {
      ...sib,
      window_start: t && t.start ? t.start : sib.window_start,
      window_end: t && t.start ? t.end : sib.window_end,
      route_order: candidateRouteOrder(sib, cand),
    };
  });
}

// GATE_TECH_START_POINTS: where each technician's day starts and ends. One
// batched read per run for the technicians not yet seen (ctx.startPoints is
// the run's cache; without one it lives on the ctx). Gate off:
// no read, and homeFor answers the office (HQ itself) for everyone.
async function loadStartPoints(ctx, technicianIds) {
  if (!techStartPointsLive()) return;
  // The run's cache (index.js passes run.startPoints); a caller without one
  // gets a cache on its own ctx, so the read still happens once per ctx.
  const cache = ctx.startPoints || (ctx.startPoints = new Map());
  const missing = [...new Set((technicianIds || []).filter(Boolean).map(String))].filter((id) => !cache.has(id));
  if (!missing.length) return;
  const rows = await ctx.db('technicians').whereIn('id', missing).select(['id', ...START_COLUMNS]);
  for (const id of missing) cache.set(id, HQ);
  for (const row of rows) cache.set(String(row.id), techStartPoint(row));
}

// Every technician's point, read BEFORE the slot search reads them itself: the
// search (legacy path included) scores a destination from its own fresh read,
// so the cache must hold that technician too, and must not be NEWER than the
// search. An edit between the two reads leaves the cache older, which the
// commit fence refuses; the reverse order would hide it. A technician already
// cached keeps the older snapshot. Once per run (marked on the run's Map).
async function loadAllStartPoints(ctx) {
  if (!techStartPointsLive()) return;
  const cache = ctx.startPoints || (ctx.startPoints = new Map());
  if (cache.allLoaded) return;
  const rows = await ctx.db('technicians').select(['id', ...START_COLUMNS]);
  for (const row of rows) if (!cache.has(String(row.id))) cache.set(String(row.id), techStartPoint(row));
  cache.allLoaded = true;
}

// The point a technician was scored from, as the run's cache holds it. Does
// NOT read the live gate: the commit fence compares it with the live answer,
// so a gate switched off after home-based scoring is caught there.
function scoredStartPoint(ctx, technicianId) {
  return (technicianId && ctx.startPoints && ctx.startPoints.get(String(technicianId))) || HQ;
}

function homeFor(ctx, technicianId) {
  return techStartPointsLive() ? scoredStartPoint(ctx, technicianId) : HQ;
}

async function loadRampMinutes(ctx, technicianIds) {
  if (!ctx || !(ctx.rampMinutes instanceof Map) || ctx.rampMinutes.allLoaded) return;
  const cache = ctx.rampMinutes;
  const missing = [...new Set((technicianIds || []).filter(Boolean).map(String))].filter((id) => !cache.has(id));
  if (!missing.length) return;
  const loaded = await loadTechRampMap(ctx.db, missing);
  for (const id of missing) cache.set(id, rampFromMap(loaded, id));
}

function rampFor(ctx, technicianId) {
  return (technicianId && ctx.rampMinutes && ctx.rampMinutes.get(String(technicianId))) || 0;
}

function withRamp(stop, rampExtraMinutes) {
  if (!rampExtraMinutes || stop.ramp_extra_minutes != null) return stop;
  return { ...stop, ramp_extra_minutes: rampExtraMinutes };
}

function sharedSlotFit(placement, overlaps, sharedCtx) {
  if (!sharedCtx || !sharedArrivalWindowsLive() || placement.windows.length !== 1) return null;
  const { service, geo, cand, dayStopList, home, departureMin, role, shift } = sharedCtx;
  if (!cand?.technician_id || !geo || service?.visit_id != null) return null;
  if (!allSameCustomer(overlaps, service.customer_id) || overlaps.some((o) => isHardConflictRow(o, cand.technician_id))) return null;
  const w = placement.windows[0];
  const ramp = sharedCtx.rampExtraMinutes;
  const candidateStop = withRamp({
    ...service, lat: geo.lat, lng: geo.lng, technician_id: cand.technician_id, window_start: w.start, window_end: w.end, route_order: null,
  }, ramp);
  if (!canShareHour(candidateStop)) return null;
  const techStops = (dayStopList || [])
    .filter((s) => s.technician_id != null && String(s.technician_id) === String(cand.technician_id))
    .map((s) => withRamp(s, ramp));
  const verdict = routeFitsSharedHour({
    stops: [...techStops, candidateStop],
    origin: home,
    departureMin,
    blockedIntervals: sharedCtx.blockedIntervals || [],
    returnByMin: packingPolicyForTech({ role, shift }).returnByMin,
    maxConsecutiveSharedHours: MAX_CONSECUTIVE_SHARED_HOURS,
    targetHour: Math.floor(hhmmToMin(w.start) / 60),
    allowEqualHourPermutations: true,
    preserveExistingOrder: true,
    candidateId: candidateStop.id,
  });
  return verdict.fits ? { fits: true, routeOrderIds: buildCoVisitRouteOrderIds(verdict, dayStopList, candidateStop.id) } : null;
}

function placementEndMin(placement) {
  return Math.max(0, ...placement.windows.map((w) => hhmmToMin(w.end) || 0));
}

function latePlacementWithinReturnCutoff(placement, sharedCtx) {
  if (!sharedCtx || !sharedArrivalWindowsLive()) return true;
  const { service, geo, cand, dayStopList, home, departureMin, role, shift, rampExtraMinutes = 0 } = sharedCtx;
  const policy = packingPolicyForTech({ role, shift });
  if (policy.returnByMin == null) return true;
  const endMin = placementEndMin(placement);
  const cutoffGateStart = shift ? Math.min(DAY_CLOSE, policy.returnByMin - 60) : DAY_CLOSE;
  if (endMin <= cutoffGateStart) return true;
  if (!cand?.technician_id || !geo || service?.visit_id != null || placement.windows.length !== 1) return false;
  const w = placement.windows[0];
  const candidateStop = withRamp({
    ...service,
    lat: geo.lat,
    lng: geo.lng,
    technician_id: cand.technician_id,
    window_start: w.start,
    window_end: w.end,
    route_order: null,
  }, rampExtraMinutes);
  const techStops = (dayStopList || [])
    .filter((s) => s.technician_id != null && String(s.technician_id) === String(cand.technician_id))
    .map((s) => withRamp(s, rampExtraMinutes));
  const verdict = routeFitsSharedHour({
    stops: [...techStops, candidateStop],
    origin: home,
    departureMin,
    blockedIntervals: sharedCtx.blockedIntervals || [],
    returnByMin: policy.returnByMin,
    allowEqualHourPermutations: true,
    candidateId: candidateStop.id,
  });
  return verdict.fits === true;
}

function isCoVisitCandidateEligible(placement, sharedCtx) {
  if (!sharedCtx || sharedCtx.coVisitPairingEnabled !== true || placement.windows.length !== 1) return false;
  const { service, geo, cand } = sharedCtx;
  return Boolean(cand?.technician_id && geo && service?.visit_id == null && !allocationKey(service) && !isHoldStop(service));
}

function allOverlapsMatchCoVisit(overlaps, byId, candidateStop, techId) {
  return overlaps.every((o) => {
    const partner = o && o.id != null ? byId.get(String(o.id)) : null;
    return Boolean(partner && isSamePremiseSameHourPartner(candidateStop, partner, techId));
  });
}

function buildCoVisitRouteOrderIds(verdict, dayStopList, candidateId) {
  if (!Array.isArray(verdict.order)) return null;
  if ((dayStopList || []).some((s) => s && s.technician_id == null)) return null;
  return verdict.order.map((id) => (String(id) === String(candidateId) ? '__candidate__' : String(id)));
}

function coVisitSameHourFit(placement, overlaps, sharedCtx) {
  if (!isCoVisitCandidateEligible(placement, sharedCtx)) return null;
  const {
    service, geo, cand, dayStopList, home, departureMin, role, shift, rampExtraMinutes = 0, blockedIntervals = [],
  } = sharedCtx;
  const w = placement.windows[0];
  const candidateStop = withRamp({
    ...service,
    visit_id: null,
    service_address_line1: service.service_address_line1 ?? null,
    lat: geo.lat,
    lng: geo.lng,
    technician_id: cand.technician_id,
    window_start: w.start,
    window_end: w.end,
    route_order: null,
  }, rampExtraMinutes);
  const techStops = (dayStopList || [])
    .filter((s) => s.technician_id != null && String(s.technician_id) === String(cand.technician_id))
    .map((s) => withRamp(s, rampExtraMinutes));
  const byId = new Map(techStops.map((s) => [String(s.id), s]));
  if (!allOverlapsMatchCoVisit(overlaps, byId, candidateStop, cand.technician_id)) return null;
  const policy = packingPolicyForTech({ role, shift });
  const sharedLive = sharedArrivalWindowsLive();
  const verdict = routeFitsSharedHour({
    stops: [...techStops, candidateStop],
    origin: home,
    departureMin,
    blockedIntervals,
    returnByMin: policy.returnByMin,
    maxPerHour: sharedLive ? MAX_STOPS_PER_SHARED_HOUR : 1,
    allowEqualHourPermutations: sharedLive,
    candidateId: candidateStop.id,
  });
  if (verdict.fits !== true || coVisitSpillsIntoBlock(verdict, candidateStop.id, blockedIntervals)) return null;
  return { fits: true, routeOrderIds: buildCoVisitRouteOrderIds(verdict, dayStopList, candidateStop.id) };
}

function evaluateSlotOccupancy(placement, occupied, sharedCtx = null) {
  if (!placement) return { taken: true, coVisitSameHour: false, routeOrderIds: null };
  const overlaps = [];
  for (const w of placement.windows) {
    const s = hhmmToMin(w.start);
    const e = hhmmToMin(w.end);
    for (const o of occupied) {
      if (windowsOverlap(s, e, o.startMin, o.endMin)) overlaps.push(o);
    }
  }
  if (!overlaps.length) {
    return { taken: !latePlacementWithinReturnCutoff(placement, sharedCtx), coVisitSameHour: false, routeOrderIds: null };
  }
  const coVisit = coVisitSameHourFit(placement, overlaps, sharedCtx);
  if (coVisit && coVisit.fits) {
    return { taken: false, coVisitSameHour: true, routeOrderIds: coVisit.routeOrderIds };
  }
  const shared = sharedSlotFit(placement, overlaps, sharedCtx);
  if (shared && shared.fits) {
    return { taken: false, coVisitSameHour: false, sharedHourMove: true, routeOrderIds: shared.routeOrderIds };
  }
  return { taken: true, coVisitSameHour: false, sharedHourMove: false, routeOrderIds: null };
}

function slotTaken(placement, occupied, sharedCtx = null) {
  return evaluateSlotOccupancy(placement, occupied, sharedCtx).taken;
}

// The route_order the moved visit would carry: reschedule() clears it on a
// date or technician change (the destination day appends the stop) and keeps
// it on a same-day, same-tech window move.
function candidateRouteOrder(service, cand) {
  const sameDay = toDateStr(service.scheduled_date) === cand.date;
  const sameTech = String(service.technician_id || '') === String(cand.technician_id || '');
  return sameDay && sameTech ? service.route_order : null;
}

// One surviving candidate's numbers on the shared model — the SAME
// routeCost/clusterShare computeCurrentPlacement uses — over that tech-day's
// active stops. Only candidates with a certified solver order (`route_order_ids`,
// standalone, non-same-slot, no unassigned stops outside the tech's order) use
// mid-route insertion in both scoring and commit (apply.js placeInRoute); legacy
// or mismatched candidates keep currentOrder on both sides.
function certifiedRouteOrderIds(service, cand, stops, siblings) {
  const allowedByShared = (cand?.co_visit_same_hour === true || cand?.shared_hour_move === true) && siblings.length === 0;
  if (isSamePlacement(service, cand) || (!canPlaceInRoute(siblings) && !allowedByShared)) return null;
  if (!Array.isArray(cand.route_order_ids) || !cand.route_order_ids.length) return null;
  if ((stops || []).some((s) => s && s.technician_id == null)) return null;
  if (!routeOrderCovers(stops, cand.route_order_ids)) return null;
  return cand.route_order_ids;
}

// Whether another active stop on the SAME technician's day belongs to the same
// customer at the same premise (owner 2026-11-28: pair same-tech visits like
// Lawn + T&S or Pest + Rodent/Termite on the same route day while keeping
// separate visits/invoices). Reuses current-conflict.js samePlace so multi-home
// accounts never pair across properties, and ignores unassigned stops.
function isSameTechCoVisitPartner(service, techId, stop) {
  if (!service?.customer_id || !techId || !stop) return false;
  return stop.technician_id != null
    && String(stop.technician_id) === String(techId)
    && String(stop.customer_id || '') === String(service.customer_id)
    && samePlace(stop, service);
}

function hasSameTechCoVisit(service, techId, stops) {
  if (!service?.customer_id || !techId || !Array.isArray(stops) || !stops.length) return false;
  return stops.some((stop) => isSameTechCoVisitPartner(service, techId, stop));
}

function sameCoords(a, b) {
  return Boolean(a && b
    && Number.isFinite(Number(a.lat)) && Number.isFinite(Number(b.lat))
    && Number.isFinite(Number(a.lng)) && Number.isFinite(Number(b.lng))
    && Math.abs(Number(a.lat) - Number(b.lat)) < 1e-5
    && Math.abs(Number(a.lng) - Number(b.lng)) < 1e-5);
}

// Verify the immediate route neighbor (prev or next by stop ID in the placed
// chain) IS an active matching partner stop (same tech, customer, premise, and
// coordinates) with 0 detour — prevents an unrelated co-located neighbor from
// satisfying the pairing exception when the real partner sits elsewhere.
function hasAdjacentSameTechCoVisit(service, techId, stops, visit, cost) {
  if (!cost || cost.detourMinutes !== 0 || !visit || !visit.geo) return false;
  const partnerById = new Map();
  for (const stop of (stops || [])) {
    if (stop && stop.id != null && isSameTechCoVisitPartner(service, techId, stop)) {
      partnerById.set(String(stop.id), stop);
    }
  }
  if (!partnerById.size) return false;
  const { prevIds, nextIds } = adjacentRouteStopIds(stops, visit);
  const matchesPartner = (id) => {
    const partner = partnerById.get(String(id));
    return Boolean(partner && sameCoords(partner.geo, visit.geo));
  };
  return prevIds.some(matchesPartner) || nextIds.some(matchesPartner);
}

function hasSameHourSameTechCoVisit(service, geo, techId, startTime, stops) {
  const startMin = hhmmToMin(startTime);
  if (startMin == null || !geo || !Array.isArray(stops) || !stops.length) return false;
  return stops.some((stop) => isSameTechCoVisitPartner(service, techId, stop)
    && hhmmToMin(stop.window_start) === startMin
    && sameCoords(stop.geo, geo));
}

const NEARBY_MULTI_PROPERTY_MAX_MILES = 2.0;

function nearbyMultiPropertyMiles(a, b) {
  if (!a || !b) return null;
  const latA = Number(a.lat);
  const lngA = Number(a.lng);
  const latB = Number(b.lat);
  const lngB = Number(b.lng);
  if (!Number.isFinite(latA) || !Number.isFinite(lngA) || !Number.isFinite(latB) || !Number.isFinite(lngB)) return null;
  return haversine(latA, lngA, latB, lngB);
}

function haveDistinctPremises(a, b) {
  if (a.property_id && b.property_id) return String(a.property_id) !== String(b.property_id);
  if (!String(a?.service_address_line1 || '').trim() || !String(b?.service_address_line1 || '').trim()) return false;
  const { premiseStampConflicts } = require('../stamped-address');
  return premiseStampConflicts(a, b);
}

function parseFiniteCoords(lat, lng) {
  if (lat == null || lng == null || lat === '' || lng === '') return null;
  const la = Number(lat);
  const ln = Number(lng);
  if (!Number.isFinite(la) || !Number.isFinite(ln)) return null;
  return { lat: la, lng: ln };
}

// Property-attributable coordinates only: a service's own stored lat/lng, or
// customer primary coords ONLY when service_address_line1, customer_address_line1,
// and unit (explicit line2 or unit embedded in line1) are all consistent.
function attributablePropertyGeo(row) {
  if (!row) return null;
  const hasAliasedSvc = row.svc_lat !== undefined || row.svc_lng !== undefined;
  const svcLat = hasAliasedSvc ? row.svc_lat : row.lat;
  const svcLng = hasAliasedSvc ? row.svc_lng : row.lng;
  // Never fall back to customer coords (or let resolveGeo mix halves) on partial service coords.
  if ((svcLat != null && svcLat !== '') || (svcLng != null && svcLng !== '')) {
    return parseFiniteCoords(svcLat, svcLng);
  }
  const stampedStreet = String(row.service_address_line1 || '').trim();
  const customerStreet = String(row.customer_address_line1 || '').trim();
  if (!stampedStreet || !customerStreet) return null;
  const { stampedAddressDiverges } = require('../stamped-address');
  if (stampedAddressDiverges(row)) return null;
  const { unitKey, streetEmbeddedUnitKey } = require('../customer-properties');
  const svcUnits = [unitKey(row.service_address_line2), streetEmbeddedUnitKey(row.service_address_line1)].filter(Boolean);
  const custUnits = [unitKey(row.customer_address_line2), streetEmbeddedUnitKey(row.customer_address_line1)].filter(Boolean);
  const allUnits = new Set([...svcUnits, ...custUnits]);
  if (allUnits.size > 1 || (svcUnits.length > 0) !== (custUnits.length > 0)) return null;
  return parseFiniteCoords(
    row.customer_latitude ?? row.cust_lat,
    row.customer_longitude ?? row.cust_lng,
  );
}

// Same-customer, same-technician stop at a DIFFERENT property within
// NEARBY_MULTI_PROPERTY_MAX_MILES (owner 2026-12-02: line up close sister
// homes on the same day back-to-back in adjacent hours, never same-hour).
function isNearbyMultiPropertyPartner(service, techId, stop) {
  if (!service?.customer_id || !techId || !stop || stop.technician_id == null) return false;
  if (String(stop.technician_id) !== String(techId)) return false;
  if (String(stop.customer_id || '') !== String(service.customer_id)) return false;
  if (!haveDistinctPremises(stop, service)) return false;
  const dist = nearbyMultiPropertyMiles(attributablePropertyGeo(service), attributablePropertyGeo(stop));
  return dist != null && dist <= NEARBY_MULTI_PROPERTY_MAX_MILES;
}

function hasNearbyMultiProperty(service, techId, stops) {
  if (!service?.customer_id || !techId || !Array.isArray(stops) || !stops.length) return false;
  return stops.some((stop) => isNearbyMultiPropertyPartner(service, techId, stop));
}

function isConsecutiveHour(stop, visit) {
  const stopMin = Number.isFinite(Number(stop?.startMin)) ? Number(stop.startMin) : hhmmToMin(stop?.window_start);
  const visitMin = Number.isFinite(Number(visit?.startMin)) ? Number(visit.startMin) : hhmmToMin(visit?.window_start);
  return stopMin != null && visitMin != null && Math.abs(stopMin - visitMin) === 60;
}

function hasAdjacentNearbyMultiProperty(service, techId, stops, visit) {
  if (!visit || !attributablePropertyGeo(service)) return false;
  const adjacentPartnerIds = new Set();
  for (const stop of (stops || [])) {
    if (stop && stop.id != null
      && isConsecutiveHour(stop, visit)
      && isNearbyMultiPropertyPartner(service, techId, stop)) {
      adjacentPartnerIds.add(String(stop.id));
    }
  }
  if (!adjacentPartnerIds.size) return false;
  const { prevIds, nextIds } = adjacentRouteStopIds(stops, visit);
  return prevIds.some((id) => adjacentPartnerIds.has(String(id)))
    || nextIds.some((id) => adjacentPartnerIds.has(String(id)));
}

// Minutes follow the day and technician being tried (a lawn's spreader months, a bait check beside its pest visit).
function onCandidateDay(service, siblings, cand, stops) {
  if (!cand.date) return (visit) => visit;
  const { baitVisitBeside } = require('../property-sizing-sync');
  const beside = [service, ...siblings, ...stops.filter((stop) => isSameTechCoVisitPartner(service, cand.technician_id, stop))];
  return (visit) => baitVisitBeside({ ...visit, scheduled_date: cand.date }, cand.date, beside);
}

function scoreOnSharedModel(service, geo, cand, stops, siblings, placement, home = HQ, rampExtraMinutes = 0, unitAddons = [], unitFamilyTarget = undefined, locatedBlocks = []) {
  const onDay = onCandidateDay(service, siblings, cand, stops);
  const moved = movedSiblings(siblings, placement, cand).map(onDay);
  const certifiedOrder = certifiedRouteOrderIds(service, cand, stops, siblings);
  const visitStop = onDay(serviceToRouteStop(
    service,
    geo,
    hhmmToMin(cand.start_time),
    moved,
    candidateRouteOrder(service, cand),
    Boolean(certifiedOrder),
    certifiedOrder,
  ));
  const cost = routeCost(stops, visitStop, home, { rampExtraMinutes, locatedBlocks });
  const sameTechCoVisit = hasSameTechCoVisit(service, cand.technician_id, stops);
  const adjacentCoVisit = sameTechCoVisit
    && hasAdjacentSameTechCoVisit(service, cand.technician_id, stops, visitStop, cost);
  const sameHourCoVisit = adjacentCoVisit
    && hasSameHourSameTechCoVisit(service, geo, cand.technician_id, cand.start_time, stops);
  const nearbyMultiProperty = hasNearbyMultiProperty(service, cand.technician_id, stops);
  const adjacentNearbyMultiProperty = nearbyMultiProperty
    && hasAdjacentNearbyMultiProperty(service, cand.technician_id, stops, visitStop);
  const unitRows = [service, ...(moved || [])];
  const familyTarget = unitFamilyTarget !== undefined
    ? unitFamilyTarget
    : combineServiceTypes([...unitRows, ...(Array.isArray(unitAddons) ? unitAddons : [])]);
  const excludeIds = unitRows.map((row) => row?.id);
  const skip = new Set(excludeIds.filter((id) => id != null).map(String));
  const { prevIds, nextIds } = adjacentRouteStopIds(stops, visitStop);
  const neighborFor = (ids) => stops.filter((s) => s?.id != null && ids.includes(String(s.id)) && !skip.has(String(s.id)));
  const rawFamilyTie = serviceFamilyTieBreak(stops, familyTarget, {
    before: neighborFor(prevIds),
    after: neighborFor(nextIds),
    excludeIds,
  });
  // A same-house co-visit never takes an opposite-family penalty for pairing with the customer's other service.
  const serviceFamilyTie = sameTechCoVisit ? Math.max(0, rawFamilyTie) : rawFamilyTie;
  const { route_order_ids: _ignoredOrder, ...candBase } = cand;
  return {
    ...candBase,
    ...(certifiedOrder ? { route_order_ids: certifiedOrder } : {}),
    detour_minutes: cost.detourMinutes,
    total_drive_minutes: cost.driveWithMinutes,
    route_minutes: cost.routeTimeWithMinutes,
    stops_that_day: stops.length + 1,
    same_area_share: clusterShare(stops, geo),
    same_tech_co_visit: sameTechCoVisit,
    adjacent_same_tech_co_visit: adjacentCoVisit,
    same_hour_co_visit: sameHourCoVisit,
    nearby_multi_property: nearbyMultiProperty,
    adjacent_nearby_multi_property: adjacentNearbyMultiProperty,
    ...(serviceFamilyTie ? { service_family_tie: serviceFamilyTie } : {}),
    model: 'shared_v1',
    [ROAD_LEGS]: roadLegsOf(cost, cand.date, hhmmToMin(cand.start_time)),
  };
}

/**
 * GATE_AUTO_DISPATCH_SHARED_MODEL applied to a HARD-filtered candidate list:
 * drops every candidate the rebooker's writer would refuse with SLOT_TAKEN
 * (planUnitPlacement against the writer's own probe, loaded once per date),
 * and re-scores each survivor on the shared model over its technician's day
 * (one batched day-stop read). Nothing here writes.
 */
async function loadBlockedIntervalsByTechDate(db, techIds, dates) {
  if (typeof db !== 'function' || !techIds.length || !dates.length) return () => [];
  const blocks = await loadDayBlocks(db, { dates, technicianIds: techIds, includeScheduleBlocks: true, includeReminders: false }).catch(() => []);
  const reminders = await loadDayBlocks(db, { dates, technicianIds: techIds, includeScheduleBlocks: false, includeReminders: true }).catch(() => []);
  const raw = [...blocks, ...reminders];
  const cache = new Map();
  return (techId, dateStr) => {
    const k = `${techId}|${dateStr}`;
    if (!cache.has(k)) cache.set(k, blocksForTechDate(raw, techId, dateStr).map(toSimBlock));
    return cache.get(k);
  };
}

async function loadSharedTechContext(db, techIds, ctx, dates = []) {
  const needsShared = sharedArrivalWindowsLive() || ctx.coVisitPairingEnabled === true;
  if (!needsShared) return null;
  const unique = [...new Set((techIds || []).filter(Boolean).map(String))];
  const uniqueDates = [...new Set((dates || []).filter(Boolean).map(String))];
  if (!unique.length) return { roles: new Map(), shiftOf: () => null, blockedFor: () => [] };
  let roles = new Map();
  try {
    const rows = await db('technicians').whereIn('id', unique).select('id', 'role');
    roles = new Map((rows || []).map((r) => [String(r.id), r.role || null]));
  } catch {
    roles = new Map();
  }
  let shiftOf = typeof ctx.shiftOf === 'function' ? ctx.shiftOf : null;
  if (!shiftOf) {
    try {
      shiftOf = await loadTechShifts(db, { technicianIds: unique });
    } catch {
      // Fail closed when GATE_TECH_SHIFT_HOURS is active and shifts cannot be read:
      // omit shared-hour clearance so overlapping slots stay taken.
      return null;
    }
  }
  const blockedFor = await loadBlockedIntervalsByTechDate(db, unique, uniqueDates);
  return { roles, shiftOf, blockedFor };
}

function activeLocatedBlocks(blocks, ctx) {
  const dep = Number.isFinite(ctx?.departureMinutes) ? ctx.departureMinutes : DAY_OPEN;
  return (blocks || []).filter((b) => hasBlockCoords(b) && b.endMin > dep);
}

async function resolveBlockedFor(db, sharedTech, techIds, dates) {
  if (sharedTech?.blockedFor) return sharedTech.blockedFor;
  const uniqTechs = [...new Set(techIds.filter(Boolean).map(String))];
  const uniqDates = [...new Set(dates.filter(Boolean).map(String))];
  return loadBlockedIntervalsByTechDate(db, uniqTechs, uniqDates);
}

async function filterAndScoreSharedModelCandidates(service, geo, candidates, ctx, drops) {
  const { excludeIds, siblings, visitWindowStart } = await groupContextFor(service, ctx);
  const group = { members: unitMembers(service, siblings), visitWindowStart };
  const dates = candidates.map((c) => c.date);
  const techIds = candidates.map((c) => c.technician_id);
  const includeMeta = sharedArrivalWindowsLive() || ctx.coVisitPairingEnabled === true;
  const [occupiedByDate, dayStops, sharedTech, unitAddons] = await Promise.all([
    loadOccupiedSpansByDate(ctx.db, dates, excludeIds, includeMeta),
    loadDayStopRows(ctx.db, { technicianIds: techIds, dates, excludeIds }),
    loadSharedTechContext(ctx.db, techIds, ctx, dates),
    loadStoredAddonsForIds(ctx.db, excludeIds),
  ]);
  const blockedFor = await resolveBlockedFor(ctx.db, sharedTech, techIds, dates);
  const [unitFamilyTarget] = await Promise.all([
    resolveCatalogFamilyLabel(ctx.db, [service, ...siblings, ...unitAddons]),
    attachStopCatalogFamilies(ctx.db, dayStops),
  ]);
  await loadStartPoints(ctx, techIds);
  await loadRampMinutes(ctx, techIds);
  const stopsByTechDay = new Map();
  const kept = [];
  for (const cand of candidates) {
    const placement = planUnitPlacement(service, group, cand);
    const key = `${cand.technician_id}|${cand.date}`;
    if (!stopsByTechDay.has(key)) stopsByTechDay.set(key, stopsForTechDay(dayStops, cand.technician_id, cand.date));
    const dayStopList = stopsByTechDay.get(key);
    const sharedCtx = sharedTech
      ? {
        service: onCandidateDay(service, siblings, cand, dayStopList)(service), geo, cand, dayStopList,
        coVisitPairingEnabled: ctx.coVisitPairingEnabled === true,
        home: homeFor(ctx, cand.technician_id),
        departureMin: Number.isFinite(ctx.departureMinutes) ? ctx.departureMinutes : DAY_OPEN,
        role: sharedTech.roles.get(String(cand.technician_id)) ?? null,
        shift: sharedTech.shiftOf(cand.technician_id, cand.date),
        rampExtraMinutes: rampFor(ctx, cand.technician_id),
        blockedIntervals: sharedTech.blockedFor(cand.technician_id, cand.date),
      }
      : null;
    const occ = evaluateSlotOccupancy(placement, occupiedByDate.get(cand.date) || [], sharedCtx);
    if (occ.taken) {
      if (drops) drops.slot_taken = (drops.slot_taken || 0) + 1;
      continue;
    }
    const effectiveCand = applyOccupancyCandidate(cand, occ);
    // A candidate certified only via mid-route insertion (cand.route_order_ids)
    // must still match the day's stops cleanly; if an unassigned stop or
    // between-read edit invalidated its order, drop it rather than keeping an
    // unverified append-at-999 slot.
    if (Array.isArray(effectiveCand.route_order_ids) && !isSamePlacement(service, effectiveCand)
      && !certifiedRouteOrderIds(service, effectiveCand, dayStopList, siblings)) {
      continue;
    }
    const locatedBlocks = activeLocatedBlocks(blockedFor(cand.technician_id, cand.date), ctx);
    kept.push(scoreOnSharedModel(service, geo, effectiveCand, dayStopList, siblings, placement, homeFor(ctx, effectiveCand.technician_id), rampFor(ctx, effectiveCand.technician_id), unitAddons, unitFamilyTarget, locatedBlocks));
  }
  return kept;
}

function applyOccupancyCandidate(cand, occ) {
  const order = occ.routeOrderIds ? { route_order_ids: occ.routeOrderIds } : {};
  if (occ.coVisitSameHour) return { ...cand, co_visit_same_hour: true, ...order };
  if (occ.sharedHourMove) return { ...cand, shared_hour_move: true, ...order };
  return cand;
}

// The legacy pre-score cap. For a visit in conflict, same-day slots that sit
// past the cap are ADDED to the capped set (marked `past_cap`), so a same-day
// repair is never cut behind cheaper other-day slots before move-rules.js
// ranks same-day first (pre-push P1). The capped set itself is untouched:
// it is what the visit is ranked on once its conflict is gone, and past_cap
// slots take no part in that ordinary ranking (Codex #6207 r8, r11 P2).
// Any other visit, or gate off: the capped set only.
function legacyCap(service, candidates, ctx) {
  const cap = ctx.scoreCap || SCORE_CAP;
  const capped = candidates.slice(0, cap);
  if (!ctx.evalConflict) return capped;
  const own = toDateStr(service.scheduled_date);
  return [...capped, ...candidates.slice(cap).filter((c) => c.date === own).map((c) => ({ ...c, past_cap: true }))];
}

// Single entry point findValidCandidateSlots calls unconditionally, so the
// gate adds no branch there. Gate off: find-time's order trimmed to the
// SCORE_CAP survivors that get scored, exactly as before. Gate on: every
// survivor, ordered by the shared model's detour — index.js scores ALL of
// them and caps by total score instead (Codex r1: a pre-score cap on a
// detour proxy could drop the best-scoring candidate unscored).
// Legacy model, grouped visit in a conflict (an overlap or a closed day;
// Codex #6207 r15 P1): find-time sized each opening for the tapped row
// only. The unit mover shifts every member, so a slot the members' predicted windows do not fit
// (the writer's SLOT_TAKEN) is dropped before the ranking; legacy apply
// makes one attempt (Codex #6207 r14 P1). Any other visit: unchanged.
async function dropSlotsTheUnitCannotTake(service, candidates, ctx, drops) {
  if (!ctx.evalConflict) return candidates;
  const { excludeIds, siblings, visitWindowStart } = await groupContextFor(service, ctx);
  if (!siblings.length) return candidates;
  const group = { members: unitMembers(service, siblings), visitWindowStart };
  const occupiedByDate = await loadOccupiedSpansByDate(ctx.db, candidates.map((c) => c.date), excludeIds);
  return candidates.filter((cand) => {
    const taken = slotTaken(planUnitPlacement(service, group, cand), occupiedByDate.get(cand.date) || []);
    if (taken && drops) drops.slot_taken = (drops.slot_taken || 0) + 1;
    return !taken;
  });
}

// TERRITORY COVER (dropCoverWhenOwnerHas) runs here, after the feasibility filters and before the cap: a
// territory technician whose slots all fail the overlap or grouped-unit checks has no candidate, so the cover's stay.
async function rankSurvivorsForSharedModel(service, geo, candidates, ctx, drops) {
  if (!autoDispatchSharedModelLive()) {
    const feasible = await dropSlotsTheUnitCannotTake(service, candidates, ctx, drops);
    return legacyCap(service, dropCoverWhenOwnerHas(feasible, { ...ctx, drops }), ctx);
  }
  const survivors = dropCoverWhenOwnerHas(await filterAndScoreSharedModelCandidates(service, geo, candidates, ctx, drops), { ...ctx, drops });
  return survivors.slice().sort((a, b) => (a.detour_minutes || 0) - (b.detour_minutes || 0));
}

function inBlackout(dateStr, blackout) {
  return !!(blackout && dateStr >= blackout.start && dateStr <= blackout.end);
}

// Weekday 0=Sun..6=Sat of a YYYY-MM-DD calendar date, tz-independent (noon UTC).
// Mirrors scoring.js weekdayOf so the HARD day filter and the soft day score
// agree on which weekday a candidate falls on.
function weekdayOf(dateStr) {
  const d = new Date(`${String(dateStr).split('T')[0]}T12:00:00Z`);
  return Number.isNaN(d.getTime()) ? null : d.getUTCDay();
}

// find-time suppresses Sundays by default but NOT Saturdays; honor skip_weekends.
function isSaturday(dateStr) {
  return weekdayOf(dateStr) === 6;
}

// skip_weekends means Saturday AND Sunday (the seeder's own rule,
// recurring-appointment-seeder.js). Sundays reach this filter only when the
// run searches them (GATE_AUTO_DISPATCH_DAY_RULES); off, it is the Saturday
// check above.
function isWeekendDay(dateStr) {
  const dow = weekdayOf(dateStr);
  return dow === 0 || dow === 6;
}

// HARD: a plan that skips weekends stays off Saturday and Sunday, unless this is the weekend day the customer picked as
// their best day (owner 2026-12-26: the customer's own choice wins, as it does for mowing days).
function skipsWeekendDay(service, dateStr, prefs) {
  return service.skip_weekends === true && isWeekendDay(dateStr)
    && !(prefs?.preferred_day_indexes || []).includes(weekdayOf(dateStr));
}

// HARD: the customer set an explicit preferred day in the portal and this slot
// is not on it. preferred_day_indexes is empty when the customer has no day
// preference (→ no filter; route is free to pick any day).
function violatesPreferredDay(dateStr, prefs) {
  const dayIdx = prefs.preferred_day_indexes;
  if (!dayIdx || dayIdx.length === 0) return false;
  const dow = weekdayOf(dateStr);
  return dow == null || !dayIdx.includes(dow);
}

// HARD: the customer set an explicit preferred time in the portal and this
// slot's start falls outside it. Uses preferred_time_window (the EXPLICIT pref),
// NOT effective/default — the service-type default window is soft scoring only.
// Boundary semantics mirror scoring.js: [startMin, endMin).
function violatesPreferredTime(startTime, prefs, ctx) {
  const win = prefs.preferred_time_window || (ctx && ctx.packageFollowup && ctx.packageFollowup.halfDayWindow);
  if (!win) return false;
  const startMin = hhmmToMin(startTime);
  if (startMin == null) return false; // unparseable start → don't hard-drop
  return startMin < win.startMin || startMin >= win.endMin;
}

/**
 * Marginal drive minutes the visit adds to its CURRENT day's route, plus how
 * many stops share that day. The day's home book-ends it: the office, or the
 * technician's start point (GATE_TECH_START_POINTS). Mirrors find-time's gap math.
 */
async function computeCurrentPlacement(service, prefs, ctx) {
  const geo = resolveGeo(service);
  const dateStr = toDateStr(service.scheduled_date);
  const techId = service.technician_id || null;
  const category = capabilityNeeds(prefs);

  let neighbors = [];
  // Gate on: sharedModelCurrentPlacement reads the day itself and replaces
  // every field these neighbors feed (they only matter when the visit has a
  // location, and then the shared model overrides them), so skip the legacy
  // read instead of querying the same tech-day twice per evaluation.
  if (techId && !autoDispatchSharedModelLive()) {
    const rows = await require('../visit-hold').excludeHeld(ctx.db('scheduled_services')
      .where('scheduled_services.scheduled_date', dateStr)
      .where('scheduled_services.technician_id', techId)
      .whereNot('scheduled_services.id', service.id)
      // 'rescheduled' phantom rows keep a stale date until staff action them —
      // not a real stop the tech will work, so exclude from detour/density too.
      .whereNotIn('scheduled_services.status', ['cancelled', 'completed', 'skipped', 'rescheduled']), 'scheduled_services')
      .leftJoin('customers', 'scheduled_services.customer_id', 'customers.id')
      .select(...DAY_STOP_COLUMNS);
    neighbors = rows
      .map(rowToDayStop)
      .filter((n) => n.geo)
      .sort((a, b) => a.startMin - b.startMin);
  }

  const myStart = hhmmToMin(service.window_start) ?? DAY_OPEN;
  await loadStartPoints(ctx, [techId]);
  const home = homeFor(ctx, techId);
  const anchors = [
    { geo: home, startMin: DAY_OPEN, endMin: DAY_OPEN },
    ...neighbors,
    { geo: home, startMin: DAY_CLOSE, endMin: DAY_CLOSE },
  ];
  let prev = anchors[0];
  let next = anchors[anchors.length - 1];
  for (let i = 0; i < anchors.length; i++) {
    if (anchors[i].startMin <= myStart) prev = anchors[i];
  }
  for (let i = anchors.length - 1; i >= 0; i--) {
    if (anchors[i].startMin >= myStart) next = anchors[i];
  }

  let detour = 0;
  if (geo) {
    detour = Math.max(0, driveMin(prev.geo, geo) + driveMin(geo, next.geo) - driveMin(prev.geo, next.geo));
  }

  return {
    is_current: true,
    detour_minutes: detour,
    total_drive_minutes: geo ? driveMin(prev.geo, geo) + driveMin(geo, next.geo) : 0,
    stops_that_day: neighbors.length + 1,
    technician_id: techId,
    date: dateStr,
    start_time: service.window_start ? String(service.window_start).slice(0, 5) : null,
    capability_level: ctx.capabilityFor(techId, category),
    // The legacy neighbors above exclude only this row, so a grouped visit's
    // detour is measured against its own siblings (move-rules.js drive floor).
    ...(await groupFields(service, ctx)),
    ...(await sharedModelCurrentPlacement(service, geo, ctx, dateStr, category)),
    ...(await currentConflictField(service, ctx)),
  };
}

// When the visit has a live grouped sibling: `grouped` (the whole group moves
// together, so the minutes rule does not apply; move-rules.js minutesRuleOk,
// owner 2026-11-24) and, legacy model only, `detour_group_blind`. A visit_id
// alone is not enough — a group whose other members are all terminal has a
// valid detour (Codex #6207 r7 P2).
// Shared model: the evaluation's one group read (withGroupContext); a direct
// caller with none gets no `grouped` (it never ranks moves). Legacy model: the
// read it always made.
async function groupFields(service, ctx) {
  if (!service.visit_id) return {};
  if (autoDispatchSharedModelLive()) {
    const group = ctx.groupContext;
    return group && group.siblings.length ? { grouped: true } : {};
  }
  const { siblings } = await groupContextFor(service, ctx);
  return siblings.length ? { grouped: true, detour_group_blind: true } : {};
}

// GATE_AUTO_DISPATCH_CONFLICT_MOVES (ctx.conflictMoves): `conflict` when the
// visit overlaps another customer's stop or sits on a closed day
// (current-conflict.js). Gate off: no read, no field.
async function currentConflictField(service, ctx) {
  // findValidCandidateSlots reads it once for the evaluation (evalConflict).
  const conflict = ctx.evalConflict !== undefined ? ctx.evalConflict : await readCurrentConflict(service, ctx);
  if (!conflict) return {};
  // Every row that moves with this visit: the dry run counts the whole unit
  // as moved when it recommends one member (Codex #6207 r9 P2).
  const { excludeIds } = await groupContextFor(service, ctx);
  return { conflict, conflict_unit_ids: [...new Set([String(service.id), ...[...(excludeIds || [])].map(String)])] };
}

// Also the apply-time re-read (apply.js makeMoveGuard, on the move
// transaction): the group is read on the same connection as the conflict.
async function readCurrentConflict(service, ctx) {
  if (!ctx.conflictMoves) return null;
  const { excludeIds } = await groupContextFor(service, ctx);
  return currentConflict(service, ctx, excludeIds);
}

// GATE_AUTO_DISPATCH_SHARED_MODEL: the current placement's numbers from the
// SAME inputs and functions every candidate gets (scoreOnSharedModel) — the
// same day model (a technician's stops plus unassigned rows; active stops
// only; the visit's own group excluded), so detour, route minutes, stop count
// and cluster share all describe one stop list (Codex r1: stops_that_day
// counted the legacy list). The day is the visit's technician's. An
// unassigned visit is scored on each day it could sit on (currentDayTechs)
// and keeps the one it adds the least drive to, the owner's "closest route
// that day" for a visit with no technician (pick-technician.js, 2026-10-03),
// so a move must save drive against the best of them; `day_technician_id`
// names that day's technician for the start-point fence (apply.js
// makeMoveGuard). Overrides the legacy fields above; gate off returns {} so
// the legacy object is byte-for-byte unchanged.
async function sharedModelCurrentPlacement(service, geo, ctx, dateStr, category) {
  if (!autoDispatchSharedModelLive()) return {};
  const { excludeIds, siblings } = await groupContextFor(service, ctx);
  const dayTechs = await currentDayTechs(service, ctx, dateStr, category);
  const [days, blockedFor] = await Promise.all([
    Promise.all(dayTechs.map((technicianId) => loadDayStops(ctx.db, { technicianId, dateStr, excludeIds }))),
    loadBlockedIntervalsByTechDate(ctx.db, dayTechs, [dateStr]),
  ]);
  await loadStartPoints(ctx, dayTechs);
  await loadRampMinutes(ctx, dayTechs);
  const startMin = hhmmToMin(service.window_start) ?? DAY_OPEN;
  return leastDrive(dayTechs.map((dayTech, i) => {
    const stops = days[i];
    const locatedBlocks = activeLocatedBlocks(blockedFor(dayTech, dateStr), ctx);
    // The unit as it stands: every member at its stored window and route_order
    // (route-model's groupUnit sequences it, as a candidate's is).
    const cost = geo ? routeCost(stops, serviceToRouteStop(service, geo, startMin, siblings), homeFor(ctx, dayTech), { rampExtraMinutes: rampFor(ctx, dayTech), locatedBlocks }) : null;
    return {
      ...(cost ? { detour_minutes: cost.detourMinutes, total_drive_minutes: cost.driveWithMinutes, route_minutes: cost.routeTimeWithMinutes } : {}),
      stops_that_day: stops.length + 1,
      same_area_share: clusterShare(stops, geo),
      // An unassigned visit (technician_id null) is not yet paired with any tech's stop.
      same_tech_co_visit: service.technician_id ? hasSameTechCoVisit(service, service.technician_id, stops) : false,
      nearby_multi_property: service.technician_id ? hasNearbyMultiProperty(service, service.technician_id, stops) : false,
      model: 'shared_v1',
      [ROAD_LEGS]: roadLegsOf(cost, dateStr, startMin),
      ...(service.technician_id ? {} : { day_technician_id: dayTech }),
    };
  }));
}

// The placement the visit adds the least drive to; a tie keeps the first
// technician by id, so the answer never depends on row order.
function leastDrive(placements) {
  const drive = (p) => (Number.isFinite(p.detour_minutes) ? p.detour_minutes : Infinity);
  return placements.slice().sort((a, b) => (drive(a) - drive(b))
    || String(a.day_technician_id).localeCompare(String(b.day_technician_id)))[0];
}

// Rows find-time ignores when it looks for free slots. A visit that overlaps
// another stop may be repaired by a same-day shift, and its group moves with
// it: a sibling's old window must not hide the 11:00 start of a 10:00 unit,
// so the whole moving unit is excluded, as the destination writer does
// (Codex #6207 r8 P1). Any other visit: itself only, as before.
async function movingUnitIds(service, ctx) {
  if (!ctx.evalConflict || ctx.evalConflict.kind !== 'overlap') return [service.id];
  const { excludeIds } = await groupContextFor(service, ctx);
  return [...new Set([String(service.id), ...[...(excludeIds || [])].map(String)])];
}

// The auto-dispatch HARD filters, in order: the first that matches drops the
// slot and counts it under its own key in `drops`.
//   after_hours  find-time (findAvailableSlots) shares ONE admission bound
//     across every caller once GATE_SCHEDULING_CAPACITY is on —
//     scheduling/policy.js SHIFT.endMinutes is the CUSTOMER day close (18:00
//     since picker-windows PR 2, 2026-09-23), not an auto-dispatch one.
//     Auto-dispatch re-optimizes an EXISTING technician's route, not a
//     customer-facing offer, and this module's own DAY_CLOSE (used for the
//     current-placement HQ anchor, above) has always been 17:00 — without
//     this filter, capacity mode would let auto-dispatch move a visit into
//     the new 17:00-18:00 hour the owner's ruling only extended for customer
//     booking (Codex r1 P1 on #4663). Post-filtered here rather than threaded
//     through find-time's shared admission check, which every
//     customer-facing caller (booking, reschedule, re-service, the estimate
//     picker, slot-reservation) also relies on for offer/commit parity at
//     the real 18:00 close.
//   blackout, sibling (a same-series occurrence that day), weekend (a
//     skip_weekends series, unless the customer picked that day).
//   preferred_day, preferred_time: explicit portal preferences override
//     route efficiency. Route may only optimize among slots on the
//     customer's preferred day + time window.
//   mowing_day (mowing-days.js): a
//     Lawn Care Service unit never lands on or next to a mowing day.
//   wet_day (rain-term.js wetLandingDates, owner 2026-12-21): an outdoor visit never moves onto a
//     forecast-wet day that is wetter than the day it leaves. A visit in conflict has to move, so it may still.
//   south_day_kept (GATE_SOUTH_ZONE_DAY_FUNNEL, south-day-kept.js): a visit outside the
//     funneled far-south zones never moves onto another DATE that holds a far-south stop
//     (with GATE_MULTI_TECH_CONFIRM, for a single visit: a stop of the slot's technician, or an unassigned one).
//   other_tech (GATE_AUTO_DISPATCH_KEEP_TECH, ctx.keepTech): a visit that has
//     a technician stays with that technician. An unassigned visit is not
//     filtered.
//   other_territory (GATE_TERRITORY_NIGHT_RUN, territoryTechnicianForVisit):
//     an unassigned pest / termite visit goes only to the technician who
//     owns its ZIP, or to the line's cover technician when the owner has no
//     candidate at all (dropCoverWhenOwnerHas: his day off, absence, full days).
const slotTechId = (slot) => slot.technician && slot.technician.id;
// The territory technician, or the unit's cover technician (territoryCoverId; dropCoverWhenOwnerHas below
// keeps the cover's slots only when the territory technician has none).
const isTerritoryHolder = (techId, h) => String(techId) === String(h.territoryTechId)
  || (!!h.territoryCoverId && String(techId) === String(h.territoryCoverId));
const HARD_FILTERS = [
  ['after_hours', (slot, h) => hhmmToMin(slot.end_time) > (sharedArrivalWindowsLive() && !h.service?.visit_id ? PACK_CLOSE_MIN : DAY_CLOSE)],
  ['blackout', (slot, h) => inBlackout(slot.date, h.prefs.blackout)],
  ['sibling', (slot, h) => h.siblingDates.has(slot.date)],
  ['weekend', (slot, h) => skipsWeekendDay(h.service, slot.date, h.prefs)],
  ['preferred_day', (slot, h) => violatesPreferredDay(slot.date, h.prefs)],
  ['preferred_time', (slot, h) => violatesPreferredTime(slot.start_time, h.prefs, h.ctx)],
  ['mowing_day', (slot, h) => mowingDays.blocksDay(slot.date, h.mowing)],
  ['wet_day', (slot, h) => !!h.wetDates && h.wetDates.has(slot.date)],
  ['south_day_kept', (slot, h) => southDayKept.blocks(slot.date, h.south, slotTechId(slot))],
  ['other_tech', (slot, h) => h.ctx.keepTech === true && !!h.service.technician_id && String(slotTechId(slot)) !== String(h.service.technician_id)],
  ['other_territory', (slot, h) => !!h.territoryTechId && !isTerritoryHolder(slotTechId(slot), h)],
];

// What ctx.capabilityFor is asked: the visit's category, with its clearance (WDO, Arborjet) when it needs one.
const capabilityNeeds = (prefs) => prefs.capability_categories || prefs.service_category;

// One find-time slot through the auto-dispatch HARD filters, as a candidate;
// null (and a tally in `drops`) when a filter drops it. Also the filter every
// added same-day hour (conflictSameDaySlots) passes.
function candidateFromSlot(slot, hard) {
  const { ctx, category, drops } = hard;
  const dropped = HARD_FILTERS.find(([, test]) => test(slot, hard));
  if (dropped) { drops[dropped[0]]++; return null; }
  const techId = slotTechId(slot);
  const cap = ctx.capabilityFor(techId, category);
  if (cap === 'deactivated') { drops.deactivated++; return null; }                    // HARD: tech turned off for this category
  return {
    is_current: false,
    date: slot.date,
    start_time: slot.start_time,
    end_time: slot.end_time,
    detour_minutes: slot.detour_minutes,
    total_drive_minutes: slot.total_drive_minutes,
    // find-time reports stops BEFORE insertion; +1 for the moved visit so it
    // matches the current placement's count (which includes the visit itself).
    stops_that_day: (slot.stops_that_day || 0) + 1,
    technician_id: techId || null,
    technician_name: (slot.technician && slot.technician.name) || null,
    capability_level: cap,
    find_time_score: slot.score,
    ...(Array.isArray(slot.route_order_ids) ? { route_order_ids: slot.route_order_ids } : {}),
    ...(Number.isFinite(slot.arrival_margin_minutes) ? { arrival_margin_minutes: slot.arrival_margin_minutes } : {}),
  };
}

// Territory first, cover second (owner 2026-10-30; the cover keeps the hire's days off): when the
// territory technician has at least one candidate, the cover technician's are dropped (counted under
// other_territory). The territory technician's own days, absences and full days decide "has none".
function dropCoverWhenOwnerHas(candidates, { territoryTechId, territoryCoverId, drops }) {
  if (!territoryTechId || !territoryCoverId) return candidates;
  if (!candidates.some((c) => String(c.technician_id) === String(territoryTechId))) return candidates;
  const kept = candidates.filter((c) => String(c.technician_id) !== String(territoryCoverId));
  drops.other_territory += candidates.length - kept.length;
  return kept;
}

// How many same-day starts one technician's day can hold at a 60-minute step.
const SAME_DAY_STARTS_CAP = 24;

/**
 * Every whole-hour start on the visit's OWN date, with its own technician,
 * for a visit whose current placement overlaps another stop (conflict.kind
 * 'overlap'). The legacy slot finder offers ONE start per gap in the day,
 * the earliest feasible one, so a visit in overlap often saw one to three
 * candidates and took a far one. This asks the SAME finder for every
 * step-aligned start (`everyStepStart`), so each added hour has passed the
 * finder's own checks: the drive in from the stop before it and out to the
 * stop after it, the technician's time off, closed days. Nothing is built
 * here by hand (Codex #6253 r1 P1: hand-built hours skipped those checks).
 * The added slots then pass the same HARD filters as every other slot
 * (candidateFromSlot, flex admission) and the writer's conflict probe.
 *
 * Nothing is added in capacity mode (GATE_SCHEDULING_CAPACITY already lists
 * every start the route accepts — so does the night arrival search,
 * findTimeArgs.arrivalSearch), without the shared route model (the only
 * mode this was measured in), for a visit not in overlap, or for a start the
 * first search already returned.
 */
async function conflictSameDaySlots(service, current, slots, findTimeArgs) {
  if (!current || !current.conflict || current.conflict.kind !== 'overlap' || !service.technician_id) return [];
  if (!autoDispatchSharedModelLive() || capacityEnabled() || findTimeArgs.arrivalSearch === true) return [];
  const techId = String(service.technician_id);
  const sameDayTech = (slot) => slot.date === current.date && String(slot.technician && slot.technician.id) === techId;
  const offered = new Set(slots.filter(sameDayTech).map((slot) => slot.start_time));
  const res = await findAvailableSlots({
    ...findTimeArgs,
    dateFrom: current.date,
    dateTo: current.date,
    technicianId: service.technician_id,
    everyStepStart: true,
    topN: SAME_DAY_STARTS_CAP,
  });
  return ((res && res.slots) || [])
    .filter((slot) => sameDayTech(slot) && slot.start_time !== current.start_time && !offered.has(slot.start_time));
}

// GATE_AUTO_DISPATCH_DRY_TIME_ORDER (dry-time.js): find-time offers only each
// gap's earliest start, so a visit whose dry window opens later in the day (the
// rain-proof 1-5 PM window) would never see a start inside it. When the dry
// window applies (no customer-set time, in season) and opens after the day's
// first hour, the SAME finder is asked once more with the window's start as the
// floor (the preferred-time mechanism above): same checks, same road model, no
// new paid calls. Nothing is added in capacity mode or the arrival search (they
// already list every start), gate off (no dry_time on the prefs), or for a
// start the first search returned.
const DAY_OPEN_MIN = 8 * 60;
const candidateKey = (c) => `${c.date}|${c.start_time}|${c.technician_id}`;
const slotKey = (slot) => `${slot.date}|${slot.start_time}|${slot.technician && slot.technician.id}`;

// Owner 2026-12-01 (same-start-hour co-visit pairing): find-time omits hours
// already occupied by another job on the technician's route, so a same-house
// partner's exact window_start (e.g. 13:00 Rodent Exclusion + 13:00 Lawn Care)
// is never proposed by find-time alone. Query matching active ungrouped
// same-premise partners in [dateFrom, dateTo], enforce blackout/absence/
// work_days/shift/dayRules gates, and feed their exact window_start slots
// through flexRules, HARD_FILTERS, and coVisitSameHourFit route verification.
async function querySamePremisePartners(service, geo, ctx, dateFrom, dateTo) {
  const rows = await require('../visit-hold').excludeHeld(ctx.db('scheduled_services')
    .where('scheduled_services.customer_id', service.customer_id)
    .whereNot('scheduled_services.id', service.id)
    .whereBetween('scheduled_services.scheduled_date', [dateFrom, dateTo])
    .whereNotNull('scheduled_services.technician_id')
    .whereNotNull('scheduled_services.window_start')
    .whereNull('scheduled_services.visit_id')
    .whereNotIn('scheduled_services.status', ['cancelled', 'completed', 'skipped', 'rescheduled', 'no_show']), 'scheduled_services')
    .leftJoin('customers', 'scheduled_services.customer_id', 'customers.id')
    .select(...DAY_STOP_COLUMNS, ...DAY_STOP_KEY_COLUMNS);
  return (rows || [])
    .map((r) => ({ ...rowToDayStop(r), scheduled_date: r.scheduled_date, dateStr: toDateStr(r.scheduled_date), technician_id: r.technician_id }))
    .filter((p) => isActiveRouteStop(p) && !isHoldStop(p) && !allocationKey(p)
      && samePlace(p, service) && sameCoords(p.geo, geo)
      && (ctx.dayRules === true || weekdayOf(p.dateStr) !== 0)
      && !(ctx.keepTech === true && service.technician_id && String(p.technician_id) !== String(service.technician_id)));
}

function buildPartnerStartSlot(p, {
  techById, blackout, absent, shiftOf, seen, duration, todayEt, todayFloorMin,
}) {
  const tech = techById.get(String(p.technician_id));
  if (!tech || blackout.has(p.dateStr) || absent.has(`${tech.id}:${p.dateStr}`)) return null;
  const startMin = hhmmToMin(p.window_start);
  // Stops stay on the whole-hour grid (AGENTS.md: never propagate legacy off-hour starts like 13:30).
  if (startMin == null || startMin < DAY_OPEN || startMin % 60 !== 0) return null;
  if (p.dateStr < todayEt || (p.dateStr === todayEt && startMin < todayFloorMin)) return null;
  const endMin = startMin + duration;
  const shift = typeof shiftOf === 'function' ? shiftOf(tech.id, p.dateStr) : null;
  if (shift && (startMin < shift.startMin || endMin > shift.endMin)) return null;
  const startTime = hhmmFromMin(startMin);
  const key = `${p.dateStr}|${startTime}|${tech.id}`;
  if (seen.has(key)) return null;
  seen.add(key);
  return {
    date: p.dateStr,
    start_time: startTime,
    end_time: hhmmFromMin(endMin),
    detour_minutes: 0,
    total_drive_minutes: 0,
    stops_that_day: 0,
    technician: { id: tech.id, name: tech.name },
    score: 0,
  };
}

async function coVisitPartnerStartSlots(service, geo, ctx, dateFrom, dateTo, slots) {
  if (!autoDispatchSharedModelLive() || ctx.coVisitPairingEnabled !== true) return [];
  if (!service?.customer_id || service.visit_id != null || !geo) return [];
  const partners = await querySamePremisePartners(service, geo, ctx, dateFrom, dateTo);
  if (!partners.length) return [];
  const partnerTechIds = [...new Set(partners.map((p) => String(p.technician_id)))];
  const partnerDates = partners.map((p) => p.dateStr).sort();
  const minDate = partnerDates[0];
  const maxDate = partnerDates[partnerDates.length - 1];
  const { getBlackoutDates } = require('../scheduling/blackout-dates');
  const [techRows, blackout, absent, shiftOf] = await Promise.all([
    applyAssignable(ctx.db('technicians')).whereIn('id', partnerTechIds).select('id', 'name'),
    getBlackoutDates(minDate, maxDate, ctx.db, { strict: true }),
    absentTechDays(ctx.db, { dateFrom: minDate, dateTo: maxDate, technicianIds: partnerTechIds }),
    typeof ctx.shiftOf === 'function' ? ctx.shiftOf : loadTechShifts(ctx.db, { technicianIds: partnerTechIds }),
  ]);
  const seen = new Set((slots || []).map(slotKey));
  const ownDate = toDateStr(service.scheduled_date);
  const ownStart = service.window_start ? String(service.window_start).slice(0, 5) : null;
  if (ownDate && ownStart && service.technician_id) seen.add(`${ownDate}|${ownStart}|${service.technician_id}`);
  const nowDate = ctx.nowDate || new Date();
  const nowEt = etParts(nowDate);
  const buildCtx = {
    techById: new Map((techRows || []).map((t) => [String(t.id), t])),
    blackout,
    absent,
    shiftOf,
    seen,
    duration: service.estimated_duration_minutes || DEFAULT_DURATION,
    todayEt: etDateString(nowDate),
    todayFloorMin: nowEt.hour * 60 + nowEt.minute + 30,
  };
  return partners.map((p) => buildPartnerStartSlot(p, buildCtx)).filter(Boolean);
}

async function dryWindowSlots(prefs, findTimeArgs, ctx, slots) {
  const info = prefs.dry_time;
  const window = info && !info.customer_time ? dryTime.windowByKey(info.window_key) : null;
  if (!window || window.startMin <= DAY_OPEN_MIN || capacityEnabled() || findTimeArgs.arrivalSearch === true) return [];
  const res = await findAvailableSlots({ ...findTimeArgs, earliestStartMin: window.startMin, topN: ctx.fetchCap || FETCH_CAP });
  const seen = new Set(slots.map(slotKey));
  return ((res && res.slots) || []).filter((slot) => !seen.has(slotKey(slot)));
}

// The dry-window starts as candidates, through the same flex admission, HARD
// filters and ranking as every other slot, and without any already in `scored`.
// Mode 'true': they join the live list, after the route options (never instead
// of them). Mode 'shadow': they are returned as `shadow_candidates` only, with
// their own drop tally, so the live list and its audit counters stay as they were.
async function withDryWindowCandidates(scored, { prefs, findTimeArgs, slots, flexRules, hard, geo }) {
  const extra = await dryWindowSlots(prefs, findTimeArgs, hard.ctx, slots);
  if (!extra.length) return { candidates: scored };
  const live = prefs.dry_time.mode === 'true';
  const drops = live ? hard.drops : Object.fromEntries(Object.keys(hard.drops).map((k) => [k, 0]));
  const made = flexRules.admit(extra, drops).map((slot) => candidateFromSlot(slot, { ...hard, drops })).filter(Boolean);
  const ranked = await rankSurvivorsForSharedModel(hard.service, geo, made, hard.ctx, drops);
  const have = new Set(scored.map(candidateKey));
  const fresh = ranked.filter((c) => !have.has(candidateKey(c)));
  if (!fresh.length) return { candidates: scored };
  return live ? { candidates: dropCoverWhenOwnerHas(scored.concat(fresh), { ...hard, drops }) } : { candidates: scored, shadow_candidates: fresh };
}

// The dates a move may land on. Within ± tolerance days of the visit's
// CURRENT date (clamped to the lock floor and lookahead horizon), so
// optimization tightens the route without collapsing the recurring cadence;
// the route-tier window when the orchestrator passed one; and a customer
// re-anchor's own ±3 days. `dateFrom > dateTo` means the window collapsed.
function searchWindow(service, ctx) {
  const horizonCap = etDateString(addETDays(ctx.nowDate, ctx.lookaheadDays));
  const origDate = toDateStr(service.scheduled_date);
  let dateFrom;
  let dateTo;
  if (ctx.tierWindow) {
    // ROUTE-TIERS (GATE_ROUTE_TIERS on): the orchestrator already intersected
    // tier radius + drift budget + the >=5-days-out destination floor into one
    // window (route-tiers.tierMoveWindow); only the lookahead horizon still
    // caps it here. Absent tierWindow (gate off) the legacy math below runs
    // untouched — byte-for-byte the old candidate window.
    dateFrom = ctx.tierWindow.dateFrom;
    dateTo = ctx.tierWindow.dateTo;
    if (!dateTo || dateTo > horizonCap) dateTo = horizonCap;
  } else {
    const lockFloor = etDateString(addETDays(ctx.nowDate, ctx.lockWindowDays + 1));
    const tol = ctx.dateToleranceDays || 7;
    dateFrom = shiftDateStr(origDate, -tol);
    if (!dateFrom || dateFrom < lockFloor) dateFrom = lockFloor;
    dateTo = shiftDateStr(origDate, tol);
    if (!dateTo || dateTo > horizonCap) dateTo = horizonCap;
  }
  // Customer re-anchors carry a permanent due date (±3 days), and lawn_rounds_9
  // visits never leave their round. Both hard bounds share placement-guards.js
  // with apply.js, two-way-swap.js, and full-day-repack.js.
  if (service.recurring_dispatch_due_date && !service.window_start) {
    // No promised time to freeze: first placement can use tomorrow onward.
    dateFrom = etDateString(addETDays(ctx.nowDate, 1));
    dateTo = horizonCap;
  }
  ({ dateFrom, dateTo } = clampHardDateBounds(service, dateFrom, dateTo));
  ({ dateFrom, dateTo } = clampDateWindow(dateFrom, dateTo, ctx?.packageFollowup?.dateBounds));
  return { dateFrom, dateTo };
}

// Dates already occupied by another occurrence of THIS recurring series. The
// rebooker only checks tech-time overlap, so without this two visits from the
// same series could land on the same day (different time/tech). HARD filter.
// ALL non-cancelled rows of the series — including booster-month rows. The
// scheduler dedupes base recurring dates against boosters to avoid a
// base+booster same-day double-booking, and the rebooker only checks
// technician-time overlap, so boosters must block candidate dates too.
async function seriesDatesInWindow(service, ctx, dateFrom, dateTo) {
  const parentId = service.recurring_parent_id || service.id;
  const siblingRows = await ctx.db('scheduled_services')
    .where(function () { this.where('id', parentId).orWhere('recurring_parent_id', parentId); })
    .whereNot('id', service.id)
    // Due placement must honor reschedule holds preserved by the customer
    // re-anchor. Legacy optimization retains the seeder's request exclusion.
    .whereNotIn('status', service.recurring_dispatch_due_date ? ['cancelled'] : ['cancelled', 'rescheduled'])
    .whereBetween('scheduled_date', [dateFrom, dateTo])
    .select('scheduled_date');
  return new Set(siblingRows.map((r) => toDateStr(r.scheduled_date)));
}

// find-time route-RANKS (lowest detour first) then truncates to topN. Our HARD
// filters (blackout, sibling, weekend, explicit preferred day/time, deactivated
// tech) run AFTER, so if the route-best topN are all filtered out while a valid
// slot sits just past the cap, we'd wrongly report no candidate — i.e. route
// ranking would silently gate what the hard preference filter can see. Bound the
// first pass at FETCH_CAP, but if it truncated (total_feasible > returned),
// re-fetch the FULL feasible set so the hard filters see every slot. The window
// is only ±tolerance days, so the full set is small; the re-fetch is rare (never
// at current crew size) and only pays off in a dense window.
// Resolves to { slots, searchedDates }: find-time's slots and the days it
// actually searched (for the audit's search summary; null when not reported).
async function everyFeasibleSlot(findTimeArgs, ctx) {
  await loadAllStartPoints(ctx);
  let res = await findAvailableSlots({ ...findTimeArgs, topN: ctx.fetchCap || FETCH_CAP });
  let slots = (res && res.slots) || [];
  if (res && typeof res.total_feasible === 'number' && res.total_feasible > slots.length) {
    res = await findAvailableSlots({ ...findTimeArgs, topN: res.total_feasible });
    slots = (res && res.slots) || [];
  }
  return { slots, searchedDates: Array.isArray(res && res.searched_dates) ? res.searched_dates : null };
}

// What the search saw, for the audit row (owner audit 2026-10-22, finding 6):
// about 66 visits a night ended "no valid slot" with every drop counter at 0,
// and the row kept neither the days searched nor what the finder offered on
// them, so a full week read like a fault. The window and, per day find-time
// actually searched (`searched_dates`: open, someone working — a closed day
// or one nobody works is not listed, Codex #6468 r1), how many open starts it
// returned BEFORE any filter (it offers each free gap's earliest start, so a
// count is the day's open gaps; a full day reads 0). Under the arrival search
// (findTimeArgs.arrivalSearch) find-time offers every admitted hour instead,
// so a count there is the day's open hours.
function searchSummary(dateFrom, dateTo, slots, searchedDates) {
  const open = {};
  for (const d of searchedDates || []) open[d] = 0;
  for (const slot of slots) if (slot && slot.date in open) open[slot.date] += 1;
  return { date_from: dateFrom, date_to: dateTo, open_starts_by_date: open };
}

/**
 * TERRITORY (GATE_TERRITORY_NIGHT_RUN, owner 2026-10-30, build 7): the technician who owns
 * an UNASSIGNED pest, mosquito, rodent or termite visit's ZIP, or null: gate off, a visit
 * with a technician, a lawn visit, a Waves Assessment, a ZIP with no territory technician,
 * or an unreadable territory (logged). The line is the line map's own catalog-first read
 * (line-technician liveServiceLine: "Top Dress" is lawn by its catalog row; a Waves Assessment
 * has no line until GATE_SERVICE_LINE_MAP is live, then the line its lead asked for), never the
 * name-only scheduling category. The place is the visit's service
 * ZIP, else its map position, else the customer row. Gates are read off the module at call
 * time: a partial feature-gates mock reads off.
 */
async function territoryOfVisit(service, geo) {
  const gates = require('../../config/feature-gates');
  if (typeof gates.territoryNightRunLive !== 'function' || !gates.territoryNightRunLive()) return null;
  if (service.technician_id) return null;
  try {
    const { liveServiceLine } = require('../scheduling/line-technician');
    const line = await liveServiceLine(null, {
      serviceId: service.service_id || null, serviceKey: service.service_key_snapshot || null, serviceType: service.service_type || null,
      customerId: service.customer_id || null,
    });
    if (!territory.TERRITORY_LINES.includes(line)) return null;
    const techId = await territory.territoryTechnicianFor(null, {
      zip: service.service_address_zip || null,
      lat: geo ? geo.lat : null,
      lng: geo ? geo.lng : null,
      customerId: service.customer_id || null,
    });
    return techId ? { techId, line } : null;
  } catch (err) {
    logger.warn(`[auto-dispatch] territory unreadable for visit ${service.id} (no area rule): ${err.message}`);
    return null;
  }
}

async function territoryTechnicianForVisit(service, geo) {
  const own = await territoryOfVisit(service, geo);
  return own ? own.techId : null;
}

/**
 * The cover technician of a territory (territory.territoryCoverFor: the technician the line's card
 * row names besides the territory technician), or null: no cover, or an unreadable card (logged;
 * the territory technician alone then, never a wider admission).
 */
async function territoryCoverOf({ techId, line }, db) {
  try {
    return await territory.territoryCoverFor(db || null, line, techId);
  } catch (err) {
    logger.warn(`[auto-dispatch] territory cover unreadable for line ${line} (territory technician only): ${err.message}`);
    return null;
  }
}

/** The cover technician for an unassigned visit (apply.js write fence), or null. Gate off, no territory, no cover: null. */
async function territoryCoverForVisit(service, geo) {
  const own = await territoryOfVisit(service, geo);
  return own ? territoryCoverOf(own, null) : null;
}

// Two restricted members that name different territory technicians: no slot can satisfy both.
const NO_SINGLE_TERRITORY = 'no-single-territory';

/**
 * The territory restriction for the whole moving unit (Codex r1 P2 on #7182): a grouped
 * move gives every member the slot's technician, so each unassigned pest / termite member
 * must land in its own territory. One territory technician shared by every restricted
 * member = that technician; two different ones = NO_SINGLE_TERRITORY (every candidate
 * drops and the stop keeps its place); none = null. The apply-time member guard checks the
 * same rule against the committed rows (apply.js assertInOwnTerritory).
 * { techId, coverId }: coverId is the unit's cover technician, the one every restricted
 * member's line names besides the territory technician; members that name different
 * covers, or a member with none, leave coverId null (the territory technician only).
 */
async function unitTerritory(service, geo, ctx) {
  const members = [];
  const own = await territoryOfVisit(service, geo);
  if (own) members.push(own);
  const siblingIds = ((ctx.groupContext && ctx.groupContext.siblings) || []).map((sib) => sib.id);
  const gates = require('../../config/feature-gates');
  if (siblingIds.length && typeof gates.territoryNightRunLive === 'function' && gates.territoryNightRunLive()) {
    const db = ctx.db || require('../../models/db');
    const rows = await db('scheduled_services').whereIn('id', siblingIds)
      .select('id', 'technician_id', 'customer_id', 'service_id', 'service_key_snapshot', 'service_type', 'service_address_zip', 'lat', 'lng');
    for (const row of rows) {
      const member = await territoryOfVisit(row, row.lat != null && row.lng != null ? { lat: row.lat, lng: row.lng } : null);
      if (member) members.push(member);
    }
  }
  if (!members.length) return { techId: null, coverId: null };
  const named = new Set(members.map((m) => String(m.techId)));
  if (named.size > 1) return { techId: NO_SINGLE_TERRITORY, coverId: null };
  const covers = [];
  for (const member of members) covers.push(await territoryCoverOf(member, ctx.db));
  const sameCover = covers.every((c) => c && String(c) === String(covers[0]));
  return { techId: siblingIds.length ? [...named][0] : members[0].techId, coverId: sameCover ? covers[0] : null };
}

// The wet days this visit may not move to, its own day left out; null when there are none, when the run has no
// live forecast (ctx.rainLanding), or when the visit is in conflict and has to move.
async function wetLandingDatesFor(service, current, ctx, drops) {
  if (!ctx.rainLanding || (current && current.conflict)) return null;
  const dates = await require('./rain-term').wetLandingDates(ctx.rainLanding, service, ctx.nowDate);
  dates.delete(toDateStr(service.scheduled_date));
  if (!dates.size) return null;
  drops.wet_day = 0;
  return dates;
}

async function findValidCandidateSlots(service, prefs, baseCtx) {
  const geo = resolveGeo(service);
  if (!geo) return { current: null, candidates: [], note: 'no_geo' };
  // The visit group is read ONCE for this evaluation and shared by the
  // current placement and every candidate (see withGroupContext).
  const grouped = await withGroupContext(service, baseCtx);
  // Read once: candidate generation, the cap and the current placement all
  // use the same answer. Gate off: null, no read. The territory technician
  // likewise: candidate admission and the current day share one answer.
  const unitTerritoryOf = await unitTerritory(service, geo, grouped);
  const ctx = {
    ...grouped,
    evalConflict: await readCurrentConflict(service, grouped),
    territoryTechId: unitTerritoryOf.techId,
    territoryCoverId: unitTerritoryOf.coverId,
  };
  // The unit's mowing rule (mowing-days.js), or null when no member of the
  // unit is a Lawn Care Service visit.
  const mowing = await unitMowingRule(service, prefs, ctx);
  // Far-south days stay far-south: null (rule off, a far-south visit, zone unresolved) = no filter.
  const south = await southDayKept.ruleFor(service, ctx);

  const { dateFrom, dateTo } = searchWindow(service, ctx);
  if (dateFrom > dateTo) {
    // Window collapsed (visit sits at the very edge of the horizon) — nothing to do.
    const current = await computeCurrentPlacement(service, prefs, ctx);
    return { current, candidates: [], drops: null, feasible: 0, search: { date_from: dateFrom, date_to: dateTo, open_starts_by_date: {} }, ...mowingField(mowing) };
  }
  const duration = service.estimated_duration_minutes || DEFAULT_DURATION;
  const category = capabilityNeeds(prefs);

  const siblingDates = await seriesDatesInWindow(service, ctx, dateFrom, dateTo);

  // FLEX-TIER: the flexible tier's own candidate admission (a no-op in
  // every other mode) — see flexTier.flexCandidateRules.
  const flexRules = flexCandidateRules(service, ctx);
  const findTimeArgs = {
    lat: geo.lat,
    lng: geo.lng,
    durationMinutes: duration,
    dateFrom,
    dateTo,
    excludeServiceIds: await movingUnitIds(service, ctx),
    slotStepMinutes: 60, // stops are always on the hour — never 10:15 / 1:30 starts
    // Each tech's day starts at their start point (GATE_TECH_START_POINTS;
    // staff-only opt-in, never a public surface).
    techStartPoints: true,
    // Owner closed days: an unreadable list must stop the search, not read as
    // "open" (owner 2026-10-09; find-time's default fails open for customers).
    strictBlackout: true,
    // GATE_AUTO_DISPATCH_ARRIVAL_SEARCH='true' (config.arrivalSearch, carried
    // on ctx by index.js): find-time's arrival-window engine for this search
    // alone — every stop on the day still reached inside its 2-hour promise —
    // instead of one-hour blocks with drive time on both sides. It spends none
    // of the paid road allowance customer booking shares (providerTravel
    // false): the run scores on the shared model, and road-check.js still asks
    // Google about an ordinary move before it is made. For standalone visits
    // (`arrivalInsert: true`), allow mid-route insertion into numbered days,
    // matching apply.js placeInRoute -> arrival-route.js placeMovedVisit.
    arrivalSearch: ctx.arrivalSearch === true,
    ...(ctx.arrivalSearch === true ? {
      providerTravel: false,
      ...(service.is_recurring === true ? { isRecurring: true } : {}),
      ...(service.is_callback === true ? { isCallback: true } : {}),
      ...arrivalVisitOpts(service),
    } : {}),
    ...(ctx.arrivalSearch === true && ctx.groupContext && canPlaceInRoute(ctx.groupContext.siblings) ? { arrivalInsert: true } : {}),
    // GATE_AUTO_DISPATCH_DAY_RULES (config.dayRules, carried on ctx by
    // index.js): Sundays are searched too (move-rules.js takes one only when
    // no other day qualifies), and the arrival search's van leaves at the
    // Settings departure time (ctx.departureMinutes, departure-time.js).
    // A customer who picked Sunday is searched on Sundays either way: every other day is filtered out for them.
    ...([ctx.dayRules === true, [prefs.preferred_day_indexes].flat().includes(0)].includes(true) ? { includeWeekends: true } : {}),
    ...(ctx.arrivalSearch === true && Number.isFinite(ctx.departureMinutes) ? { departureMinutes: ctx.departureMinutes } : {}),
    // HARD time preference must enter slot GENERATION, not just post-filtering:
    // find-time emits only each gap's earliest-feasible start, so an empty day
    // with an afternoon preference would yield a single 08:00 candidate that the
    // post-filter drops — never generating the valid 13:00 start. Floor the gap's
    // earliest start at the window start so a preferred-time candidate is emitted.
    // The window UPPER bound + the preferred-DAY constraint stay post-filters
    // (each date is enumerated separately, so day filtering can't collapse a gap).
    ...(prefs.preferred_time_window
      ? { earliestStartMin: prefs.preferred_time_window.startMin }
      : {}),
    // FLEX-TIER: the same generation-time floor on the one date the 73h
    // freeze ends (find-time keeps the larger of it and the preferred-time
    // floor); the admission filter below still drops anything inside it.
    ...flexRules.findTimeArgs,
    // NOTE: occupancy keeps find-time's default ['cancelled'] so it stays
    // consistent with SmartRebooker's overlap check (which treats 'rescheduled'
    // as a conflict). Excluding it here would propose slots apply then rejects.
  };
  const { slots, searchedDates } = await everyFeasibleSlot(findTimeArgs, ctx);

  // Drop tally — why feasible slots were rejected. Surfaced to the audit so an
  // empty candidate set reads as "honored the customer's preference, nothing
  // better available" rather than an opaque NO_VALID_SLOT.
  // slot_taken only increments with GATE_AUTO_DISPATCH_SHARED_MODEL on — the
  // writer-agreement overlap pre-filter (rankSurvivorsForSharedModel below).
  const { territoryTechId } = ctx;
  const drops = {
    blackout: 0, sibling: 0, weekend: 0, preferred_day: 0, preferred_time: 0, deactivated: 0, after_hours: 0, slot_taken: 0, flex_frozen: 0, flex_floor: 0,
    ...(ctx.keepTech === true ? { other_tech: 0 } : {}),
    ...(territoryTechId ? { other_territory: 0 } : {}),
    ...(mowing ? { mowing_day: 0 } : {}),
    ...(south ? { south_day_kept: 0 } : {}),
  };
  // The current placement is read first: a visit in overlap also gets every
  // free same-day hour (conflictSameDaySlots), through the same filters.
  const current = await computeCurrentPlacement(service, prefs, ctx);
  const wetDates = await wetLandingDatesFor(service, current, ctx, drops);
  // FLEX-TIER (Codex #4995): HARD — a destination inside the 73h freeze, or
  // on a date the window does not admit, never becomes a candidate (apply.js
  // re-checks both authoritatively, grouped members' derived starts included).
  const [sameDayConflictSlots, partnerStartSlots] = await Promise.all([
    conflictSameDaySlots(service, current, slots, findTimeArgs),
    coVisitPartnerStartSlots(service, geo, ctx, dateFrom, dateTo, slots),
  ]);
  const admitted = flexRules.admit(slots.concat(sameDayConflictSlots, partnerStartSlots), drops);
  const hard = {
    service, prefs, ctx, category, siblingDates, drops, territoryTechId, territoryCoverId: ctx.territoryCoverId || null, mowing, south, wetDates,
  };
  const candidates = admitted.map((slot) => candidateFromSlot(slot, hard)).filter(Boolean);

  // Gate off: find-time's best-first order, top SCORE_CAP survivors (see
  // rankSurvivorsForSharedModel). Gate on: SLOT_TAKEN candidates dropped and
  // every survivor re-scored on the shared model.
  const scored = await rankSurvivorsForSharedModel(service, geo, candidates, ctx, drops);
  const run = { prefs, findTimeArgs, slots, flexRules, hard, geo };
  const withDry = await withDryWindowCandidates(scored, run);
  return { current, ...withDry, drops, feasible: slots.length, search: searchSummary(dateFrom, dateTo, slots, searchedDates), ...mowingField(mowing) };
}

// The unit's mowing rule (mowing-days.js unitRule): the visit and, when it is
// not a Lawn Care Service visit itself, its open group members, which move
// with it. No `mowing` on the prefs: null, nothing read.
async function unitMowingRule(service, prefs, ctx) {
  if (!prefs.mowing) return null;
  const siblings = service.visit_id && !mowingDays.isLawnCareService(service.service_type)
    ? (await groupContextFor(service, ctx)).siblings : [];
  return mowingDays.unitRule(prefs, [service, ...siblings]);
}

// The evaluation result's `mowing` (index.js audits it); none when the rule
// is null.
const mowingField = (mowing) => (mowing ? { mowing } : {});

module.exports = {
  SCORE_CAP,
  GROUP_CONTEXT_UNAVAILABLE,
  CURRENT_DAY_TECH_UNRESOLVED,
  findValidCandidateSlots,
  computeCurrentPlacement,
  territoryTechnicianForVisit,
  territoryCoverForVisit,
  inBlackout,
  violatesPreferredDay,
  skipsWeekendDay,
  violatesPreferredTime,
  _internals: {
    candidateFromSlot, unitTerritory, dropCoverWhenOwnerHas, NO_SINGLE_TERRITORY, searchWindow, hhmmToMin, weekdayOf, isSaturday, isWeekendDay, loadDayStops, loadDayStopRows, loadGroupContext,
    filterAndScoreSharedModelCandidates, loadDateOccupiedSpans, loadOccupiedSpansByDate, stopsForTechDay, slotTaken, evaluateSlotOccupancy, coVisitSameHourFit, coVisitPartnerStartSlots, canPlaceInRoute, rowToDayStop, serviceToRouteStop, planUnitPlacement, movedSiblings, candidateRouteOrder, isSamePlacement, isSameTechCoVisitPartner, hasSameTechCoVisit, hasAdjacentSameTechCoVisit, hasSameHourSameTechCoVisit, NEARBY_MULTI_PROPERTY_MAX_MILES, attributablePropertyGeo, isNearbyMultiPropertyPartner, hasNearbyMultiProperty, hasAdjacentNearbyMultiProperty, sameCoords, scoreOnSharedModel, readCurrentConflict, loadStartPoints, loadAllStartPoints, homeFor, scoredStartPoint, legacyCap, movingUnitIds, dropSlotsTheUnitCannotTake,
  },
};
// Own lines: the day-replan job reads the same open/close bounds the after_hours filter uses.
module.exports.DAY_OPEN = DAY_OPEN;
module.exports.DAY_CLOSE = DAY_CLOSE;
