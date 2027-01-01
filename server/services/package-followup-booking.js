/**
 * Package follow-up auto-booking — visit 2 of a two-treatment package is put
 * on the schedule the moment visit 1 is booked (owner ruling 2026-10-04:
 * "flea treatment and cockroach treatment should be by default two
 * treatments, two weeks apart"; status confirmed; no weekend roll; bed bug
 * added the same day: "visit two should be same time, we don't want to
 * confirm, they get reminders, they can reschedule").
 *
 * Before this, the second treatment only reached the calendar through the
 * Dispatch closeout card (completion-followup-booking.js) or a phone call
 * that explicitly discussed a follow-up (call-recording-processor
 * ensureCallFollowUpVisit). Every other booking path — admin Schedule
 * create, estimate acceptance (public + one-tap), public self-book, the
 * Intelligence Bar, the Leads page — booked visit 1 alone.
 *
 * The call pipeline writes its own child (it carries the call's linkage and
 * number hold) in this same confirmed shape — see ensureCallFollowUpVisit.
 * Office-review bookings (the voice agent's and the outbound-callback
 * pipeline's pending rows) get no automatic visit 2 in this change: a
 * pending request is not a booking yet, and booking visit 2 at office
 * activation is a follow-up change.
 *
 * One helper, called by each primary writer INSIDE its own transaction,
 * right after the primary row exists:
 *   ensurePackageFollowUpVisit({ trx, primary, cols? })
 * It is a no-op (returns null) unless ALL of:
 *   - GATE_PACKAGE_FOLLOWUP_AUTOBOOK is exactly 'true' (call-time read);
 *   - the primary resolves to a package catalog row (service_id, else
 *     service_key_snapshot) whose service_key is in
 *     PACKAGE_FOLLOWUP_SERVICE_KEYS. A label is never read: the customer
 *     self-serve writers that carry only a label (the /book funnel's
 *     "Pest Control" row, availability.confirmBooking's estimate label) do
 *     not name a catalog service, so they book no visit 2 until they carry
 *     the accepted estimate's catalog identity (follow-up change);
 *   - the primary is a real customer visit: customer_id set, a calendar
 *     date, not recurring, not a callback, not itself an included
 *     follow-up, not terminal, not a slot hold (reservation_expires_at).
 * Idempotent per source visit: an existing live child linked by
 * followup_source_service_id is returned as-is (the partial unique index
 * uq_scheduled_services_followup_source_open caps one live child per
 * source, so a 23505 race also resolves to the winner).
 *
 * The child row:
 *   - scheduled_date = primary date + the catalog's follow_up_interval_days
 *     (14 when unset), ET calendar days, NO weekend/blackout roll (owner);
 *   - inherits the primary's technician (unassigned when no longer
 *     assignable), window, duration, property/address/coords, payer;
 *   - status 'confirmed' (owner ruling) with customer_confirmed false —
 *     the customer can still confirm/reschedule it from the portal;
 *   - $0 + followup_included + create_invoice_on_complete false: the
 *     package price on visit 1 covers both treatments (same billing shape
 *     the closeout CTA and the call pipeline write; job-costing zeroes it,
 *     typedFollowupVerdict's included_followup_visit stop means it never
 *     owes a third visit, review-request treats the linked pair as one
 *     series);
 *   - parent_service_id + followup_source_service_id both point at visit 1
 *     (the shift/cancel hooks key on parent_service_id + source_action;
 *     the closeout pre-check, uniqueness and review logic key on
 *     followup_source_service_id);
 *   - source_action PACKAGE_FOLLOWUP_SOURCE_ACTION, so the call-pipeline
 *     shift/cancel hooks (call-booking-catalog.js) carry it with its
 *     parent and every other parent-linked flow stays untouched.
 *
 * Occupancy: ADVISORY. The child's slot is probed tech-scoped and
 * lock-free (the caller already holds rung-1 locks for the PRIMARY's date;
 * taking a second date key mid-transaction would invert the
 * scheduling/occupancy.js ORDERING CONTRACT). A clash still books — owner
 * ruling 2026-08-25, staff-side saves never block on conflicts — and rings
 * a Schedule needs-you card so the office re-spaces it. Before the insert
 * the child's own day is fenced with the bounded, try-only fenceBookingDay
 * (never waits past its cap, so it cannot deadlock against the ordering
 * contract); a missed fence still books and raises the card, because the
 * probe could not see a concurrent uncommitted booking. The fence and the
 * probe each run in their own savepoint (a failed statement must not abort
 * the child's); the card is raised only after the caller's outermost commit.
 *
 * Reminders: NOT registered here (customer comms never ride a booking
 * helper — booking contract header). The reminder self-heal sweep
 * (appointment-reminders selfHealMissingReminderRows, ≤15 min) registers
 * the row with confirmation_sent=true: 72h/24h reminders arm, no
 * confirmation text goes out for visit 2.
 *
 * Insert goes through createScheduledService (booking contract) — the
 * insert-site ratchet (booking-insert-contract.test.js) certifies it.
 */
const logger = require('./logger');
const { packageFollowupAutobookLive } = require('../config/feature-gates');
const { createScheduledService } = require('./booking/create-scheduled-service');
const { placeAutoSavedVisit } = require('./scheduling/staff-save-route-check');
const { FOLLOWUP_CHILD_INACTIVE_STATUSES } = require('./typed-followup-obligation');
const { SERVICE_TIME_STANDARDS } = require('./scheduling/service-time-standards');
const { parseETDateTime, addETDays, etDateString } = require('../utils/datetime-et');

// Owner scope 2026-10-04: cockroach, flea and bed bug (+ vehicle roach 10-06) — the same set as
// typed-followup-obligation TWO_TREATMENT_PACKAGE_KEYS. The German roach cleanout joins only when its estimate sold two visits
// (soldAsTwoTreatments below, owner 2026-12-26), so its key is not in this list and nothing else treats it as a package.
// Log tag for an error: code or name only. A driver message can carry the
// rejected row's bound values (a customer's service address).
const errTag = (err) => (err && (err.code || err.name)) || 'error';

const PACKAGE_FOLLOWUP_SERVICE_KEYS = Object.freeze(['cockroach_control', 'flea_tick', 'bed_bug_treatment', 'bed_bug_heat_treatment', 'vehicle_german_roach']);
const PACKAGE_FOLLOWUP_MINUTES = Object.freeze({
  cockroach_control: SERVICE_TIME_STANDARDS.cockroachFollowUp.planMinutes,
  flea_tick: SERVICE_TIME_STANDARDS.fleaTickFollowUp.planMinutes,
  vehicle_german_roach: SERVICE_TIME_STANDARDS.vehicleRoachFollowUp.planMinutes,
  german_roach: SERVICE_TIME_STANDARDS.germanRoachFollowUp.planMinutes,
  bed_bug_treatment: 30,
  bed_bug_heat_treatment: 30,
});
// scheduled_services.source_action is varchar(30).
const PACKAGE_FOLLOWUP_SOURCE_ACTION = 'package_followup_auto';
const DEFAULT_PACKAGE_FOLLOWUP_DAYS = 14;
const TERMINAL_PRIMARY_STATUSES = ['completed', 'cancelled', 'skipped', 'no_show'];

const dateOnly = (v) => {
  if (v instanceof Date) {
    if (Number.isNaN(v.getTime())) return null;
    return `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, '0')}-${String(v.getDate()).padStart(2, '0')}`;
  }
  if (v == null) return null;
  const s = String(v).slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null;
};
const hhmm = (v) => {
  const m = String(v || '').match(/^(\d{1,2}):(\d{2})/);
  return m ? `${m[1].padStart(2, '0')}:${m[2]}` : null;
};

function isPackageFollowUpServiceKey(serviceKey) {
  return PACKAGE_FOLLOWUP_SERVICE_KEYS.includes(String(serviceKey || ''));
}

async function soldAsTwoTreatments(conn, primary, serviceKey) {
  return isPackageFollowUpServiceKey(serviceKey)
    || (serviceKey === 'german_roach' && require('./estimate-german-roach-replay').soldAsTwoVisitCleanout(conn, primary));
}

// Visit 2's calendar date: visit 1 + interval, ET calendar days anchored at
// noon so DST seams can't shift the day. No weekend or blackout roll.
function packageFollowUpDate(primaryDate, intervalDays) {
  const base = dateOnly(primaryDate);
  if (!base) return null;
  const days = Number(intervalDays) > 0 ? Number(intervalDays) : DEFAULT_PACKAGE_FOLLOWUP_DAYS;
  const anchor = parseETDateTime(`${base}T12:00`);
  if (Number.isNaN(anchor.getTime())) return null;
  return etDateString(addETDays(anchor, days));
}

// The catalog row the primary was sold as: service_id first (completion
// resolution trusts it before any label), then the durable key snapshot.
// Never the display name. Null when neither names a live row sold as two treatments.
async function resolvePackageCatalogRow(trx, primary) {
  const cols = ['id', 'service_key', 'name', 'category', 'follow_up_interval_days', 'default_duration_minutes'];
  const row = primary.service_id
    ? await trx('services').where({ id: primary.service_id }).first(cols)
    : await packageRowBySnapshot(trx, primary, cols);
  return row && await soldAsTwoTreatments(trx, primary, row.service_key) ? row : null;
}

async function packageRowBySnapshot(trx, primary, cols) {
  const key = String(primary.service_key_snapshot || '').trim();
  if (!key) return null;
  const byKey = await trx('services').where({ service_key: key, is_active: true }).whereRaw('is_archived IS NOT TRUE').select(cols);
  return byKey.length === 1 ? byKey[0] : null;
}

function primaryEligible(primary) {
  if (!primary || !primary.id || !primary.customer_id) return false;
  if (!dateOnly(primary.scheduled_date)) return false;
  if (primary.reservation_expires_at) return false; // an estimate slot hold, not a booking yet
  if (primary.is_recurring === true || primary.recurring_parent_id) return false;
  if (primary.is_callback === true) return false;
  // Never chain off a child: visit 2, or any row linked to a parent.
  if (primary.followup_included === true || primary.followup_source_service_id || primary.parent_service_id) return false;
  if (TERMINAL_PRIMARY_STATUSES.includes(String(primary.status || ''))) return false;
  return true;
}

async function liveChildOf(trx, primaryId) {
  return trx('scheduled_services')
    .where({ followup_source_service_id: primaryId })
    .whereNotIn('status', FOLLOWUP_CHILD_INACTIVE_STATUSES)
    .first('id', 'scheduled_date', 'status', 'technician_id', 'source_action', 'customer_confirmed', 'window_start', 'window_end');
}

// "Pat Example: visit 2 overlaps another visit". Runs after the booking's commit, so it reads on its own connection.
async function forCustomer(customerId, what) {
  const { lookupCustomerName, safeName, fitAction } = require('./admin-alert-names');
  const name = safeName(await lookupCustomerName(require('../models/db'), customerId));
  return fitAction('Schedule', name || 'A customer', [(who) => `${who}: ${what}`]);
}

// Advisory, lock-free, tech-scoped: the office hears about a clash on a
// Schedule needs-you card; the booking is never blocked. The probe reads
// through its OWN savepoint so a failed statement rolls back only itself
// (a caught error would otherwise leave the child's savepoint aborted and
// lose the insert). The card waits for the caller's outermost commit: a
// later rollback must not leave a card pointing at a visit that never was.
async function warnOnOverlap(trx, { child, customerId, outerTrx, fenceMissed = false }) {
  const start = hhmm(child.window_start);
  const end = hhmm(child.window_end);
  if (!start || !end) return;
  let clash = [];
  try {
    const { findConflictingVisits } = require('./scheduling/occupancy');
    clash = await trx.transaction((probeSp) => findConflictingVisits({
      db: probeSp,
      date: child.scheduled_date,
      windowStart: start,
      windowEnd: end,
      excludeServiceIds: [String(child.id)],
      excludeStatuses: ['cancelled', 'completed', 'skipped', 'no_show', 'rescheduled'],
      technicianId: child.technician_id || null,
    }));
  } catch (err) {
    logger.warn(`[package-followup] overlap probe failed for child ${child.id} (booked unprobed): ${errTag(err)}`);
    return;
  }
  if (!clash.length && !fenceMissed) return;
  const raise = async () => {
    const { raiseAdminAlert } = require('./admin-alert-compose');
    await raiseAdminAlert('schedule_conflict', {
      area: 'Schedule',
      action: await forCustomer(customerId, clash.length ? 'visit 2 overlaps another visit' : 'visit 2 slot was not checked'),
      why: clash.length
        ? 'Visit 2 was booked two weeks after visit 1 onto a slot that already has a stop.'
        : 'Visit 2 was booked while another booking held that day, so its slot could not be checked for an overlap.',
      severity: 'needs-you',
      who: 'person',
      subject: { type: 'visit', id: String(child.id) },
      doneWhen: 'followup_respaced',
      link: `/admin/dispatch?tab=schedule&date=${child.scheduled_date}&appointment=${encodeURIComponent(child.id)}`,
    }, { dedupeKey: `package_followup_overlap:${child.id}`, metadata: { customer_id: customerId, scheduled_service_id: child.id, parent_service_id: child.parent_service_id } });
  };
  await raiseAfterCommit(raise, child.id, outerTrx, trx);
}

async function raiseAfterCommit(raise, visitId, ...trxs) {
  const onFail = (err) => logger.error(`[package-followup] card failed for visit ${visitId}: ${errTag(err)}`);
  const { commitPromiseOf } = require('../utils/trx-commit-promise');
  const committed = trxs.map(commitPromiseOf).find(Boolean);
  if (committed) {
    // A rolled-back booking has nothing to flag.
    committed.then(() => raise().catch(onFail), () => {});
    return;
  }
  await raise().catch(onFail);
}

// No linked visit 2. This key has no reminder at visit 1's closeout (most of its programs owe no visit 2), so the office is told now.
async function cardForUnbookedCleanout(trx, primary) {
  const row = await trx.transaction((sp) => resolvePackageCatalogRow(sp, primary)).catch(() => null);
  if (row?.service_key !== 'german_roach') return;
  const date = dateOnly(primary.scheduled_date);
  await raiseAfterCommit(async () => {
    const action = await forCustomer(primary.customer_id, 'check roach visit 2');
    return require('./admin-alert-compose').raiseAdminAlert('schedule_conflict', {
      area: 'Schedule', action,
      why: `The cleanout covers two visits, and no visit 2 is linked to visit 1 on ${date}. If none is booked yet, book it free, about two weeks later.`,
      severity: 'needs-you', who: 'person', subject: { type: 'visit', id: String(primary.id) }, doneWhen: 'visit_booked',
      link: `/admin/dispatch?tab=schedule&date=${date}&appointment=${encodeURIComponent(primary.id)}`,
    }, { dedupeKey: `package_followup_unbooked:${primary.id}`, metadata: { customer_id: primary.customer_id, scheduled_service_id: primary.id } });
  }, primary.id, trx);
}

function addClockMinutes(startHHMM, deltaMin) {
  const m = String(startHHMM || '').match(/^(\d{2}):(\d{2})$/);
  if (!m || !(Number(deltaMin) > 0)) return null;
  const total = Math.min(23 * 60 + 59, Number(m[1]) * 60 + Number(m[2]) + Number(deltaMin));
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

function buildChildInsert(primary, catalogRow, cols, { date, technicianId, now }) {
  const windowStart = hhmm(primary.window_start);
  const standardFollowUpMin = PACKAGE_FOLLOWUP_MINUTES[catalogRow.service_key] || null;
  const followUpMinutes = standardFollowUpMin
    || (Number(primary.estimated_duration_minutes) > 0 ? Number(primary.estimated_duration_minutes) : null)
    || (Number(catalogRow.default_duration_minutes) > 0 ? Number(catalogRow.default_duration_minutes) : null);
  const primaryWindowEnd = hhmm(primary.window_end);
  const windowEnd = (windowStart && primaryWindowEnd && standardFollowUpMin)
    ? addClockMinutes(windowStart, standardFollowUpMin)
    : primaryWindowEnd;
  const data = {
    customer_id: primary.customer_id,
    technician_id: technicianId,
    scheduled_date: date,
    window_start: windowStart,
    window_end: windowEnd,
    service_type: primary.service_type,
    status: 'confirmed',
    customer_confirmed: false,
    confirmed_at: now,
    is_recurring: false,
    notes: `Treatment 2 of 2 — included in the package price; booked ${Number(catalogRow.follow_up_interval_days) > 0 ? Number(catalogRow.follow_up_interval_days) : DEFAULT_PACKAGE_FOLLOWUP_DAYS} days after the initial visit.`,
    parent_service_id: primary.id,
    followup_source_service_id: primary.id,
    followup_included: true,
  };
  const copy = (col, value) => { if (cols[col] && value != null) data[col] = value; };
  copy('service_id', catalogRow.id);
  copy('service_key_snapshot', catalogRow.service_key);
  copy('service_category_snapshot', catalogRow.category);
  copy('payer_id', primary.payer_id);
  copy('property_id', primary.property_id);
  copy('lat', primary.lat);
  copy('lng', primary.lng);
  copy('service_address_line1', primary.service_address_line1);
  copy('service_address_line2', primary.service_address_line2);
  copy('service_address_city', primary.service_address_city);
  copy('service_address_state', primary.service_address_state);
  copy('service_address_zip', primary.service_address_zip);
  copy('zone', primary.zone);
  copy('time_window', primary.time_window);
  copy('window_display', primary.window_display);
  copy('estimated_duration_minutes', followUpMinutes);
  if (cols.estimated_price) data.estimated_price = 0;
  if (cols.create_invoice_on_complete) data.create_invoice_on_complete = false;
  if (cols.booking_source && primary.booking_source) data.booking_source = primary.booking_source;
  return data;
}

/**
 * Book visit 2 for a freshly booked package visit 1. Call INSIDE the
 * primary writer's transaction with the committed-shape primary row (the
 * insert/update RETURNING row). Returns the child row, the existing live
 * child, or null when nothing applies.
 *
 * Runs in a SAVEPOINT on the caller's transaction (same posture as the
 * call pipeline's ensureCallFollowUpVisit): a rejected child write rolls
 * back only itself — the primary booking commits, the failure is logged,
 * and dispatch's closeout card remains the fallback path for visit 2.
 */
async function ensurePackageFollowUpVisit({ trx, primary, cols = null } = {}) {
  if (!packageFollowupAutobookLive()) return null;
  if (!trx || !primaryEligible(primary)) return null;
  try {
    return await trx.transaction((sp) => bookInSavepoint(sp, trx, primary, cols));
  } catch (err) {
    // Lost the one-live-child race (uq_scheduled_services_followup_source_open)
    // to a concurrent writer: the obligation is covered either way. Read the
    // winner HERE, after the savepoint rolled back — inside it the connection
    // is in an aborted-transaction state and every query fails.
    if (err && err.code === '23505') {
      try {
        const winner = await liveChildOf(trx, primary.id);
        if (winner) return winner;
      } catch (readErr) {
        logger.warn(`[package-followup] winner read failed for ${primary.id}: ${errTag(readErr)}`);
      }
    }
    logger.error(`[package-followup] visit 2 not booked for ${primary.id}; primary booking kept: ${errTag(err)}`);
    await cardForUnbookedCleanout(trx, primary);
    return null;
  }
}

// Two visits of one customer: at the same home unless their properties, or else their street addresses, say otherwise.
function mayShareHome(a, b) {
  if (a.property_id && b.property_id) return String(a.property_id) === String(b.property_id);
  const [street, other] = [a, b].map((visit) => String(visit.service_address_line1 || '').trim().toLowerCase());
  return !street || !other || street === other;
}

// A German roach cleanout owes visit 2 only by its estimate, so one linked to its estimate after it was booked is asked again
// here, in the caller's transaction. The office may have booked visit 2 by hand by then: another open cleanout visit at the same
// home on or after visit 1 stops it, and the office checks. The other packages got theirs with visit 1. Never throws.
async function bookCleanoutFollowUpOnEstimateLink({ trx, primary }) {
  const due = await trx.transaction(async (sp) => {
    const row = await resolvePackageCatalogRow(sp, primary);
    if (row?.service_key !== 'german_roach') return null;
    const others = await sp('scheduled_services').where({ customer_id: primary.customer_id, service_id: row.id })
      .where('scheduled_date', '>=', dateOnly(primary.scheduled_date)).whereNot({ id: primary.id })
      .whereNotIn('status', FOLLOWUP_CHILD_INACTIVE_STATUSES).select('property_id', 'service_address_line1');
    return others.some((other) => mayShareHome(primary, other)) ? 'check' : 'book';
  }).catch((err) => { logger.error(`[package-followup] visit 2 check after the estimate link failed for ${primary?.id}: ${errTag(err)}`); return 'check'; });
  if (due === 'check') await cardForUnbookedCleanout(trx, primary);
  return due === 'book' ? ensurePackageFollowUpVisit({ trx, primary }) : null;
}

// The same for a visit 1 already saved, locked so a cancel or a move cannot land between the read and visit 2.
async function bookFollowUpAfterEstimateLink(conn, visitId) {
  try {
    return await conn.transaction(async (trx) => bookCleanoutFollowUpOnEstimateLink({
      trx, primary: await trx('scheduled_services').where({ id: visitId }).forUpdate().first(),
    }));
  } catch (err) {
    logger.error(`[package-followup] visit 2 after the estimate link failed for ${visitId}: ${errTag(err)}`);
    return null;
  }
}

async function bookInSavepoint(sp, outerTrx, primary, cols) {
  const catalogRow = await resolvePackageCatalogRow(sp, primary);
  if (!catalogRow) return null;
  // Any child ever linked to this visit 1 is the idempotency marker: a live
  // one is returned, and one that was cancelled, skipped or missed on
  // purpose is never replaced by a retry.
  const prior = await sp('scheduled_services').where({ followup_source_service_id: primary.id }).first('id', 'status');
  if (prior) return FOLLOWUP_CHILD_INACTIVE_STATUSES.includes(String(prior.status)) ? null : liveChildOf(sp, primary.id);
  const date = packageFollowUpDate(primary.scheduled_date, catalogRow.follow_up_interval_days);
  if (!date) return null;
  const columns = cols || await sp('scheduled_services').columnInfo();
  if (!columns.followup_source_service_id || !columns.followup_included || !columns.parent_service_id || !columns.source_action) {
    logger.warn('[package-followup] scheduled_services lacks the follow-up link columns; skipping auto-book');
    return null;
  }
  // Inherit the primary's tech; one no longer assignable on the child's
  // day lands the child unassigned (same posture as the closeout CTA).
  let technicianId = primary.technician_id || null;
  const insertData = buildChildInsert(primary, catalogRow, columns, { date, technicianId, now: new Date() });
  if (technicianId) {
    try {
      const { assertAssignableTechnician } = require('./technician-eligibility');
      const { rowBlockMinutes } = require('./scheduling/window-rules');
      // `hours` (GATE_TECH_SHIFT_HOURS): the block visit 2 will carry (visit 1's window; with no
      // stored end, visit 1's length or else the catalog's). A shift on the child's day that
      // does not hold it lands the child unassigned, as a day off does.
      await assertAssignableTechnician(technicianId, { conn: sp, date, workDays: true, hours: rowBlockMinutes(insertData) });
    } catch (eligErr) {
      if (eligErr.code !== 'TECH_NOT_ASSIGNABLE') throw eligErr;
      logger.warn(`[package-followup] technician ${technicianId} not assignable on ${date}; booking visit 2 unassigned`);
      technicianId = null;
      insertData.technician_id = null;
    }
  }
  // Bounded try-only fence on the child's own tech-day, in its own savepoint.
  let fenceMissed = false;
  try {
    const { fenceBookingDay } = require('./scheduling/occupancy');
    const fence = await sp.transaction((fenceSp) => fenceBookingDay(fenceSp, { date, techId: technicianId }));
    fenceMissed = !fence || !fence.acquired;
  } catch (fenceErr) {
    fenceMissed = true;
    logger.warn(`[package-followup] day fence failed for visit 2 of ${primary.id} on ${date} (booking unfenced): ${errTag(fenceErr)}`);
  }
  // A 23505 (lost the one-live-child race) propagates: the savepoint must
  // roll back before the winner can be read (ensurePackageFollowUpVisit).
  const child = await createScheduledService({
    trx: sp, insertData, cols: columns,
    source: { sourceAction: PACKAGE_FOLLOWUP_SOURCE_ACTION },
  });
  if (!child) return null;
  // Tech-facing "new visit" card: this writer inserts the assigned row
  // itself; rides the OUTER trx so it waits for the caller's commit.
  // Gate-dark, never awaited.
  if (child.technician_id) {
    void require('./tech-visit-notifications').notifyTechVisitChange({
      visitId: child.id, kind: 'assigned', technicianId: child.technician_id, actorId: null,
      snapshot: { date, windowStart: child.window_start || null, windowEnd: child.window_end || null },
      trx: outerTrx,
    });
  }
  await warnOnOverlap(sp, { child: { ...child, scheduled_date: date }, customerId: primary.customer_id, outerTrx, fenceMissed });
  // Route check on saves (owner 2026-10-29): number visit 2's technician
  // day in the dispatcher's order, on the child's savepoint. Silent, never fails
  // the booking, a no-op while arrival-window routing is off.
  await placeAutoSavedVisit(sp, { visit: child, source: 'package_followup' });
  logger.info(`[package-followup] visit 2 ${child.id} booked for ${date} from ${catalogRow.service_key} visit ${primary.id}`);
  return child;
}

// Estimate acceptance stamps visit 1's property + service address AFTER the
// booking commits (estimate-property-linkage linkAcceptedEstimateProperty).
// Visit 2 was written with visit 1, so it copied the fields as they were
// then — empty, or a fallback address the linkage has since replaced: copy
// the stamp onto every live package child of this estimate's visits whose
// property or address differs from its parent's. Never throws; runs with
// the gate on or off.
async function mirrorPrimaryAddressOntoPackageChildren({ database, estimateId } = {}) {
  // Not gated: a child booked while the gate was on stays on the schedule
  // after it is turned off, and still needs the right address.
  if (!database || !estimateId) return 0;
  try {
    const result = await database.raw(
      `UPDATE scheduled_services AS c
          SET property_id = p.property_id, lat = p.lat, lng = p.lng,
              service_address_line1 = p.service_address_line1, service_address_line2 = p.service_address_line2,
              service_address_city = p.service_address_city, service_address_state = p.service_address_state,
              service_address_zip = p.service_address_zip, updated_at = NOW()
         FROM scheduled_services AS p
        WHERE c.parent_service_id = p.id
          AND c.followup_source_service_id = p.id
          AND c.source_action = ?
          AND p.source_estimate_id = ?
          AND p.service_address_line1 IS NOT NULL
          AND (c.property_id IS DISTINCT FROM p.property_id
            OR c.service_address_line1 IS DISTINCT FROM p.service_address_line1
            OR c.service_address_line2 IS DISTINCT FROM p.service_address_line2
            OR c.service_address_city IS DISTINCT FROM p.service_address_city
            OR c.service_address_state IS DISTINCT FROM p.service_address_state
            OR c.service_address_zip IS DISTINCT FROM p.service_address_zip
            OR c.lat IS DISTINCT FROM p.lat
            OR c.lng IS DISTINCT FROM p.lng)
          AND c.status NOT IN ('completed', 'cancelled', 'canceled', 'skipped', 'no_show')`,
      [PACKAGE_FOLLOWUP_SOURCE_ACTION, estimateId],
    );
    return (result && result.rowCount) || 0;
  } catch (err) {
    logger.warn(`[package-followup] address mirror failed for estimate ${estimateId}: ${errTag(err)}`);
    return 0;
  }
}

// Whether any of these visits has a live package visit 2. The Intelligence
// Bar move tools refuse such a visit: their confirm card cannot show visit 2.
// Reads regardless of the gate: a child booked while it was on still exists.
async function hasLivePackageChild(conn, parentIds = []) {
  const ids = parentIds.filter(Boolean).map(String);
  if (!ids.length) return false;
  const row = await conn('scheduled_services')
    .whereIn('parent_service_id', ids)
    .where({ source_action: PACKAGE_FOLLOWUP_SOURCE_ACTION })
    .whereIn('status', ['pending', 'confirmed', 'rescheduled'])
    .first('id');
  return !!row;
}

// The same check, made atomic with a move: lock the parent rows FOR UPDATE
// (a child INSERT's foreign-key check on parent_service_id takes FOR KEY
// SHARE on the parent, which conflicts), then re-read. A child committed
// first is seen; one being written waits for this move. Call right before
// the parent row write, after the caller's wider locks. Throws an
// operational 409 the Intelligence Bar executors surface as the tool error.
async function assertNoLivePackageChildLocked(trx, parentIds = [], message) {
  const ids = parentIds.filter(Boolean).map(String);
  if (!ids.length) return;
  await trx('scheduled_services').whereIn('id', ids).orderBy('id').forUpdate().select('id');
  if (await hasLivePackageChild(trx, ids)) {
    throw Object.assign(new Error(message), { statusCode: 409, code: 'PACKAGE_CHILD_PRESENT', isOperational: true });
  }
}

module.exports = {
  resolvePackageCatalogRow,
  ensurePackageFollowUpVisit,
  bookCleanoutFollowUpOnEstimateLink, bookFollowUpAfterEstimateLink,
  hasLivePackageChild,
  assertNoLivePackageChildLocked,
  mirrorPrimaryAddressOntoPackageChildren,
  warnOnOverlap,
  isPackageFollowUpServiceKey,
  packageFollowUpDate,
  buildChildInsert,
  PACKAGE_FOLLOWUP_SERVICE_KEYS,
  PACKAGE_FOLLOWUP_SOURCE_ACTION,
  DEFAULT_PACKAGE_FOLLOWUP_DAYS,
};
