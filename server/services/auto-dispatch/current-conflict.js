/**
 * CURRENT CONFLICT — whether a visit cannot stay in the slot it holds
 * (owner 2026-10-09: "it should be moving appointments that overlap").
 * ACTIVE ONLY while GATE_AUTO_DISPATCH_CONFLICT_MOVES is on
 * (config.conflictMovesEnabled, carried here as ctx.conflictMoves); off,
 * this module reads nothing and returns null.
 *
 * Three conflicts, the first two read with the same sources the move writer
 * and the offer surfaces use (never a re-expression of them):
 *   closed_day  the visit's date is an owner blackout day or weekly day off
 *               (scheduling/blackout-dates.js isBlackoutDate, strict: a read
 *               failure throws);
 *   overlap     the visit's own arrival span overlaps another live stop that
 *               date: the rebooker's read-only probe (probeMoveConflicts,
 *               booked interviews included) expanded by occupancy.js's
 *               occupiedRows. The visit's own group is not a conflict; its
 *               rows give the unit's own occupied span. Also excluded: every
 *               other row of the same customer AT THE SAME PLACE (two
 *               services at one address in one hour are one stop for the
 *               technician, grouped or not; the same customer's second
 *               property is a different stop, visit-groups.js canJoin) and,
 *               once the schedule is technician-scoped
 *               (techScopedConfirmActive), a row assigned to a different
 *               technician (owner 2026-10-03: only the same technician or an
 *               unassigned row counts);
 *   customer_blackout  after a closed day: the visit's date is inside the
 *               customer's blackout dates (owner 2026-11-26 "move away"). Raises the
 *               needs-a-person notice when no slot fits.
 *   mowing_day  only when
 *               neither of the above applies: a unit with a Lawn Care Service
 *               visit sits on the customer's mowing day or the day before it
 *               (mowing-days.js; the row read here, so the apply-time and
 *               run-end re-reads see what is saved now). It raises no
 *               needs-a-person notice (index.js standingConflict).
 *   preferred_day only when none of the above applies: the customer saved a
 *               weekday in the app (property_preferences.preferred_day, read
 *               by preferences.js normalizePreferences) and the visit is not on
 *               it (owner 2026-11-25 "fix auto dispatch": a visit off the saved
 *               day moves back to it even when no drive time is saved). Same
 *               handling as mowing_day: no needs-a-person notice.
 *
 * The result only lifts the score bar and the drive floor for this visit
 * (move-rules.js). Every other guard still applies to it: eligibility, the
 * 73-hour and reminder freeze, person-placed, customer-confirmed, the flex
 * window, preferences and the writer's own overlap check on the destination.
 * A visit with no arrival window is never in conflict here.
 */
const { toDateStr } = require('./dates');
const { occupiedRows, windowsOverlap, techScopedConfirmActive } = require('../scheduling/occupancy');

const FULL_DAY = { start: '00:00', end: '23:59' };

function hhmmToMin(t) {
  if (!t) return null;
  const [h, m] = String(t).split(':').map(Number);
  return Number.isNaN(h) ? null : h * 60 + (m || 0);
}

function sameCustomer(row, service) {
  return !!row.customer_id && String(row.customer_id) === String(service.customer_id);
}

// A row a different technician works is not this technician's stop — but only
// once the schedule itself is technician-scoped (occupancy.js
// techScopedConfirmActive: the multi-tech gate, in hour or capacity mode). Until
// then occupancy is tech-blind and any overlapping row is a double-booking
// (Codex #6207 r3 P1).
function isOtherStop(row, service) {
  if (!techScopedConfirmActive()) return true;
  return !(row.technician_id && service.technician_id && String(row.technician_id) !== String(service.technician_id));
}

const PLACE_COLUMNS = [
  'scheduled_services.id', 'scheduled_services.property_id',
  'scheduled_services.service_address_line1', 'scheduled_services.service_address_line2',
  'scheduled_services.service_address_city', 'scheduled_services.service_address_zip',
  'customers.address_line1 as customer_address_line1', 'customers.address_line2 as customer_address_line2',
  'customers.city as customer_city', 'customers.state as customer_state', 'customers.zip as customer_zip',
];

// Two rows of one customer are worked at one place when they link the same
// property, else when their EFFECTIVE premises agree under the repo's own
// rule (route-reorder-window-fit.js effectivePremise + stamped-address.js
// premiseStampConflicts: street, unit from line 2 or the street line, zip,
// city; an unstamped row inherits the customer's primary address). A premise
// with no street line is unknown, and unknown is a different place.
function samePlace(a, b) {
  if (a.property_id && b.property_id) return String(a.property_id) === String(b.property_id);
  const { effectivePremise } = require('../route-reorder-window-fit');
  const { premiseStampConflicts } = require('../stamped-address');
  const pa = effectivePremise(a);
  const pb = effectivePremise(b);
  if (!pa.service_address_line1 || !pb.service_address_line1) return false;
  return !premiseStampConflicts(pa, pb);
}

// Ids among `rows` that are the visit's own customer at the visit's own
// place: one stop with the visit, not a conflict. The probe's projection
// carries no location, so the place is read here (Codex #6207 r1 P1: a
// customer with two properties booked into one hour IS a conflict; r2 P1:
// so are two units of one building).
async function samePlaceIds(db, service, rows) {
  const ids = rows.filter((r) => sameCustomer(r, service)).map((r) => String(r.id));
  if (!ids.length) return new Set();
  const places = await db('scheduled_services')
    .leftJoin('customers', 'scheduled_services.customer_id', 'customers.id')
    .whereIn('scheduled_services.id', [String(service.id), ...ids])
    .select(...PLACE_COLUMNS);
  const byId = new Map(places.map((p) => [String(p.id), p]));
  return idsAtPlace(byId.get(String(service.id)), ids, byId);
}

// The ids whose place row (`byId`) is `own`'s place. A row that cannot be
// read is treated as a different place (a conflict).
function idsAtPlace(own, ids, byId) {
  return new Set(ids.filter((id) => own && byId.has(id) && samePlace(own, byId.get(id))));
}

// samePlaceIds for a visit not stored yet, whose place is its own fields
// (property_id and the stamped service_address_*; an unstamped one inherits
// its customer's address, read here) — the plan writers' new visits
// (scheduling/plan-taken-hour.js), whose place can differ from any stored row
// of their plan (a template address override, a newly anchored property).
async function samePlaceIdsAt(db, place, rows) {
  const ids = rows.filter((r) => sameCustomer(r, place)).map((r) => String(r.id));
  if (!ids.length) return new Set();
  const places = await db('scheduled_services')
    .leftJoin('customers', 'scheduled_services.customer_id', 'customers.id')
    .whereIn('scheduled_services.id', ids)
    .select(...PLACE_COLUMNS);
  const customer = await db('customers').where({ id: place.customer_id }).first('address_line1', 'address_line2', 'city', 'state', 'zip');
  const own = {
    property_id: place.property_id || null,
    service_address_line1: place.service_address_line1 || null,
    service_address_line2: place.service_address_line2 || null,
    service_address_city: place.service_address_city || null,
    service_address_zip: place.service_address_zip || null,
    customer_address_line1: customer?.address_line1 || null,
    customer_address_line2: customer?.address_line2 || null,
    customer_city: customer?.city || null,
    customer_state: customer?.state || null,
    customer_zip: customer?.zip || null,
  };
  return idsAtPlace(own, ids, new Map(places.map((p) => [String(p.id), p])));
}

const AUTO_PLACED_INITIATORS = new Set(['auto_dispatch', 'day_replan']);
// First-night report-only window (owner 2026-12-19): existing pairs over the
// 4.0-mile cap report in the audit email / alerts without triggering auto-moves
// on the first night after rollout.
const DISTANCE_CAP_REPORT_ONLY_UNTIL = '2026-12-20';

function rescheduleRowMatchesSlot(latest, service) {
  const curDate = toDateStr(service.scheduled_date);
  const curStart = service.window_start ? String(service.window_start).slice(0, 5) : null;
  const logStart = latest.new_window ? String(latest.new_window).slice(0, 5) : null;
  return Boolean(curDate && curStart && toDateStr(latest.new_date) === curDate && logStart === curStart);
}

async function wasAutoPlacementReassigned(db, service, latest) {
  if (latest.created_at) {
    const manualAssign = await db('audit_log')
      .where({
        resource_type: 'scheduled_service',
        resource_id: String(service.id),
        action: 'dispatch.technician_assigned',
      })
      .where('created_at', '>', latest.created_at)
      .first('id');
    if (manualAssign) return true;
  }
  if (String(latest.initiated_by) === 'auto_dispatch' && service.technician_id) {
    const audit = await db('auto_dispatch_audit_logs')
      .where({ scheduled_service_id: service.id, action: 'changed' })
      .orderBy('created_at', 'desc')
      .first('new_technician_id');
    if (audit?.new_technician_id && String(audit.new_technician_id) !== String(service.technician_id)) {
      return true;
    }
  }
  return false;
}

async function isDistanceCapAlertOnly(db, service, nowDate = new Date()) {
  try {
    const { etDateString } = require('../../utils/datetime-et');
    if (etDateString(nowDate) <= DISTANCE_CAP_REPORT_ONLY_UNTIL || !db || !service?.id) return true;
    const latest = await db('reschedule_log')
      .where({ scheduled_service_id: service.id })
      .whereNotNull('new_date')
      .orderBy('created_at', 'desc')
      .first('initiated_by', 'new_date', 'new_window', 'created_at');
    if (!latest?.initiated_by || !AUTO_PLACED_INITIATORS.has(String(latest.initiated_by))) return true;
    if (!rescheduleRowMatchesSlot(latest, service)) return true;
    return await wasAutoPlacementReassigned(db, service, latest);
  } catch {
    return true;
  }
}

async function filterSharedArrivalConflicts(db, service, conflictRows, dateStr, nowDate = new Date()) {
  if (!conflictRows.length) return { ids: [], alertOnly: false };
  const { sharedArrivalWindowsLive, isHardConflictRow, canShareHour, verifyTechDaySharedHour } = require('../scheduling/shared-arrival-windows');
  const allIds = conflictRows.map((r) => String(r.id));
  const startMin = hhmmToMin(service.window_start);
  if (!sharedArrivalWindowsLive() || !service.technician_id || service.visit_id != null || startMin == null || startMin % 60 !== 0 || !canShareHour(service)) {
    return { ids: allIds, alertOnly: false };
  }
  const sameHourRows = conflictRows.filter((r) => !isHardConflictRow(r, service.technician_id) && hhmmToMin(r.window_start) === startMin);
  if (!sameHourRows.length) return { ids: allIds, alertOnly: false };
  const otherRows = conflictRows.filter((r) => !sameHourRows.includes(r));
  const verdict = await verifyTechDaySharedHour(db, {
    dateStr,
    techId: service.technician_id,
    hour: Math.floor(startMin / 60),
  });
  if (verdict.ok) return { ids: otherRows.map((r) => String(r.id)), alertOnly: false };
  if (otherRows.length === 0 && verdict.reason === 'shared_pair_too_far') {
    const alertOnly = await isDistanceCapAlertOnly(db, service, nowDate);
    return { ids: allIds, alertOnly };
  }
  return { ids: allIds, alertOnly: false };
}

async function overlappingStopCheck(service, ctx, excludeIds, dateStr) {
  // Required lazily, like candidate-slots.js (the writer modules load on use).
  const { probeMoveConflicts, occupancyProbeEnd } = require('../rebooker');
  const start = hhmmToMin(service.window_start);
  const end = hhmmToMin(occupancyProbeEnd(service.window_start, service.window_end, service.estimated_duration_minutes));
  if (start == null || end == null) return { ids: [], alertOnly: false };
  // The probe excludes nothing: the visit's own unit comes back too, so its
  // span is expanded by the same occupiedRows as every other stop. A
  // combined allocation of two 60-minute services at 10:00 holds the
  // technician until 12:00, not 11:00 (Codex #6207 pre-push P1).
  const { rows } = await probeMoveConflicts({
    conn: ctx.db,
    target: {
      id: `auto-dispatch-conflict-probe:${dateStr}`, date: dateStr, windowStart: FULL_DAY.start, windowEnd: FULL_DAY.end, technicianId: null,
    },
    excludeServiceIds: [],
  });
  const spans = occupiedRows(rows).filter((r) => r.startMin != null && Number.isFinite(r.endMin));
  const own = spans.filter((r) => excludeIds.has(String(r.id)));
  const others = spans.filter((r) => !excludeIds.has(String(r.id)) && isOtherStop(r, service));
  // The span tested is the MOVING unit's own (the visit and its group). A
  // same-customer row at the same place is not a conflict for this visit,
  // and it does not widen the span either: it is a separate row that does
  // not move with this visit, so a later stop that overlaps only that row is
  // that row's own conflict, found when that row is evaluated. Forcing this
  // visit to move would leave that overlap in place (Codex #6207 r6 P1 and
  // the pre-push audit on its first fix).
  const unitStart = Math.min(start, ...own.map((r) => r.startMin));
  const unitEnd = Math.max(end, ...own.map((r) => r.endMin));
  const overlapping = others.filter((r) => windowsOverlap(unitStart, unitEnd, r.startMin, r.endMin));
  const samePlace = await samePlaceIds(ctx.db, service, overlapping);
  const conflictRows = overlapping.filter((r) => !samePlace.has(String(r.id)));
  return filterSharedArrivalConflicts(ctx.db, service, conflictRows, dateStr, ctx.nowDate || new Date());
}

async function overlappingStopIds(service, ctx, excludeIds, dateStr) {
  return (await overlappingStopCheck(service, ctx, excludeIds, dateStr)).ids;
}

async function readVisitConflictPrefs(conn, service, cols) {
  if (service.property_id) {
    const effective = await require('../property-preferences-store').readEffectivePreferences(conn, service.customer_id, service.property_id);
    return effective && !effective.error ? effective.prefs : null;
  }
  return conn('property_preferences').where('customer_id', service.customer_id).first(...cols);
}

// The visit's date is a blocked weekday of its customer's mowing rule and its
// unit (the visit, else an open group member in `excludeIds`) holds a Lawn
// Care Service visit.
async function mowingDayConflict(service, conn, excludeIds, dateStr) {
  const mowingDays = require('./mowing-days');
  const lawn = mowingDays.isLawnCareService(service.service_type);
  const others = [...(excludeIds || [])].map(String).filter((id) => id !== String(service.id));
  // A visit alone that is not a Lawn Care Service visit: nothing to read.
  if (!lawn && !others.length) return null;
  const row = await readVisitConflictPrefs(conn, service, ['preferred_day', 'mowing_days']);
  const { normalizePreferences } = require('./preferences');
  const rule = mowingDays.ruleFor(row, normalizePreferences(row, service.service_type).preferred_day_indexes);
  if (!mowingDays.blocksDay(dateStr, rule)) return null;
  const types = lawn ? [] : await conn('scheduled_services').whereIn('id', others).pluck('service_type');
  if (!mowingDays.unitRule({ mowing: rule }, [service, ...types.map((t) => ({ service_type: t }))])) return null;
  return { kind: 'mowing_day', date: dateStr, mowing_days: rule.days };
}

// The customer saved a weekday in the app and the visit's date is not on it.
// Read here (not from the run's preference snapshot) so the apply-time and
// run-end re-reads see what is saved now.
async function preferredDayConflict(service, conn, dateStr) {
  const row = await readVisitConflictPrefs(conn, service, ['preferred_day']);
  const { normalizePreferences } = require('./preferences');
  const days = normalizePreferences(row, service.service_type).preferred_day_indexes || [];
  if (!days.length) return null;
  const dow = new Date(`${dateStr}T12:00:00Z`).getUTCDay();
  if (Number.isNaN(dow) || days.includes(dow)) return null;
  return { kind: 'preferred_day', date: dateStr, preferred_days: days };
}

// CUSTOMER BLACKOUT (owner 2026-11-26 "move away", replay audit): the office
// set do-not-come dates on the customer's profile
// (property_preferences.blackout_start/end; not Away Watch, where service goes
// on) and the visit's date is inside them. Before this they only filtered
// destination slots, so a visit booked before the dates were set stayed with
// no notice. Read here
// for the same reason as the saved day. A person hears about it when no slot
// fits (index.js standingConflict, needs-person-notice.js).
async function customerBlackoutConflict(service, conn, dateStr) {
  const row = await readVisitConflictPrefs(conn, service, ['blackout_start', 'blackout_end']);
  const { normalizePreferences } = require('./preferences');
  const off = normalizePreferences(row, service.service_type).blackout;
  if (!off || !(dateStr >= off.start && dateStr <= off.end)) return null;
  return { kind: 'customer_blackout', date: dateStr, start: off.start, end: off.end };
}

/**
 * The visit's conflict, or null. `{ kind: 'closed_day', date }`,
 * `{ kind: 'customer_blackout', date, start, end }`,
 * `{ kind: 'overlap', date, with: [row ids] }` or
 * `{ kind: 'mowing_day', date, mowing_days: ['Mon', ...] }` or
 * `{ kind: 'preferred_day', date, preferred_days: [3] }` — ids and codes only.
 * A read failure propagates: the caller's evaluation fails for this visit
 * and the run records it, rather than a conflict being guessed either way.
 */
async function currentConflict(service, ctx, excludeIds) {
  if (!ctx.conflictMoves || !service.window_start) return null;
  const dateStr = toDateStr(service.scheduled_date);
  const { isBlackoutDate } = require('../scheduling/blackout-dates');
  // Strict: an unreadable closed-day list throws (the visit's evaluation
  // fails and the run says so) instead of reading "open" and leaving the
  // visit on a closed day unseen (Codex #6207 r12 P2).
  if (await isBlackoutDate(dateStr, ctx.db, { strict: true })) return { kind: 'closed_day', date: dateStr };
  const blackout = await customerBlackoutConflict(service, ctx.db, dateStr);
  if (blackout) return blackout;
  const unitIds = excludeIds || new Set([String(service.id)]);
  const overlap = await overlappingStopCheck(service, ctx, unitIds, dateStr);
  if (overlap.ids.length && !overlap.alertOnly) {
    return { kind: 'overlap', date: dateStr, with: overlap.ids };
  }
  const actionable = (await mowingDayConflict(service, ctx.db, unitIds, dateStr)) || (await preferredDayConflict(service, ctx.db, dateStr));
  if (actionable) return actionable;
  if (overlap.ids.length) {
    return { kind: 'overlap', date: dateStr, with: overlap.ids, alertOnly: true };
  }
  return null;
}

// isOtherStop and samePlaceIdsAt are also the plan writers' taken-hour rule
// (scheduling/plan-taken-hour.js).
module.exports = { currentConflict, isOtherStop, samePlace, samePlaceIdsAt, _internals: { isOtherStop, samePlace, samePlaceIds, overlappingStopCheck, overlappingStopIds, isDistanceCapAlertOnly, mowingDayConflict, preferredDayConflict, customerBlackoutConflict } };
