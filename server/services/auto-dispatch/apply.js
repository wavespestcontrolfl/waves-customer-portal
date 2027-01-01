/**
 * Apply an auto-dispatch move.
 *
 * Reuses the canonical reschedule primitive (SmartRebooker.reschedule) — which
 * is transactional, overlap-checked, writes reschedule_log, and (critically)
 * sends NO customer comms by itself. Then stamps the auto-dispatch bookkeeping
 * columns. Customer notification is a deferred hook: per spec, v1 does not text
 * customers automatically — it builds the AppointmentAutoDispatchChanged payload
 * and only logs it, leaving a single place to wire real comms later.
 *
 * Note: the move keeps the visit's status inside its transaction (keepStatus;
 * a rewound live lifecycle still lands 'confirmed') and resets the track token;
 * the pre/post status is returned so the caller can record it in the audit log.
 */
const db = require('../../models/db');
const SmartRebooker = require('../rebooker');
const logger = require('../logger');
const { toDateStr, shiftDateStr } = require('./dates');
const { resolveGeo } = require('./geo');
const routeTiers = require('./route-tiers');
const flexTier = require('./flex-tier');
const moveLimit = require('./move-limit');
const bounceGuard = require('./bounce-guard');
const preferences = require('./preferences');
const { classifyServiceCategory } = require('./service-category');
const { assertCapabilitiesActive } = require('../technician-capabilities');
const { etDateString, parseETDateTime } = require('../../utils/datetime-et');
const { violatesPreferredTime, skipsWeekendDay, _internals: { isSaturday } } = require('./candidate-slots');
const { isEligibleForAutoDispatch, isRecurringPlanActive, isPersonPlacedVisit } = require('./eligibility');
const { autoDispatchSharedModelLive } = require('../../config/feature-gates');
const { assertScoredStartPoints } = require('./start-point-fence');
const { techChangeBlocked } = require('./keep-tech');
const reminderOff = require('./reminder-off');
const { checkHardDateBounds, hasSameHousePartner } = require('./placement-guards');

// GATE_AUTO_DISPATCH_SHARED_MODEL (owner-approved 2026-09-26, dispatch
// backlog item 3): total placements tried per visit, including the first —
// the finder's writer-agreement pre-filter (candidate-slots.js) already
// drops most conflicts, so a SLOT_TAKEN here means the schedule moved
// between scoring and apply; a small bounded retry against the next-best
// still-valid candidate captures that case without an unbounded loop. Gate
// off ⇒ exactly 1 attempt, byte-identical to before this lane.
const MAX_APPLY_ATTEMPTS = 3;

// Location belongs to the scored placement as much as its date and time do.
// Reuse this field set in the preflight read and the atomic rebooker predicate.
const LOCATION_FIELDS = [
  'property_id', 'service_address_line1', 'service_address_line2',
  'service_address_city', 'service_address_state', 'service_address_zip', 'lat', 'lng',
];

const norm = (t) => (t ? String(t).slice(0, 5) : null);

/**
 * Re-read the scored visit and decide whether its pass-1 placement is still
 * live. Shared by two callers:
 *   • applyAutoDispatchMove below — authoritative: it throws on a stale result
 *     and then an atomic `expect` inside the rebooker re-asserts the same row
 *     state inside the move transaction; and
 *   • the orchestrator's pass-2 reporting — so a cap-held / no-longer-eligible
 *     audit row reflects the CURRENT row, not the stale pass-1 snapshot. Without
 *     this, an operator who locks/cancels/moves a visit during the run window
 *     could see it logged as a "valid move held" cap-held recommendation.
 *
 * ok=false means the visit was locked/excluded, cancelled/rescheduled, or had
 * its date/window/tech changed since it was scored — i.e. superseded mid-run.
 * Returns the freshly-read row so the apply path builds its expect from the
 * same read. One indexed point-read; callers stay O(pending).
 */
async function revalidatePlacement(service) {
  const fresh = await db('scheduled_services')
    .where({ id: service.id })
    .first('scheduled_date', 'window_start', 'window_end', 'technician_id', 'status',
      'auto_dispatch_locked', 'auto_dispatch_excluded', 'visit_id', 'recurring_dispatch_due_date',
      'recurring_pattern', 'estimated_duration_minutes', 'is_recurring', 'recurring_parent_id', ...LOCATION_FIELDS);
  if (!fresh) {
    return { ok: false, fresh: null, code: 'STALE_PLACEMENT', reason: 'Service no longer exists' };
  }
  if (fresh.auto_dispatch_locked === true || fresh.auto_dispatch_excluded === true) {
    return { ok: false, fresh, code: 'STALE_PLACEMENT', reason: 'Visit was locked/excluded from auto-dispatch after scoring' };
  }
  const eligMod = require('./eligibility');
  if (eligMod.isMultiHourDedicatedBlock(fresh)) {
    return { ok: false, fresh, code: 'STALE_PLACEMENT', reason: 'Dedicated multi-hour block (>2h) is locked from auto-dispatch' };
  }
  if (eligMod.isRecurringFirstVisit(fresh)) {
    return { ok: false, fresh, code: 'STALE_PLACEMENT', reason: 'First visit of a recurring plan is locked from auto-dispatch' };
  }
  // A customer reschedule request flips status→'rescheduled' (which the rebooker
  // still treats as movable) without changing the date/window. Require it to
  // still be a live pending/confirmed visit before moving.
  if (!['pending', 'confirmed'].includes(String(fresh.status))) {
    return { ok: false, fresh, code: 'STALE_PLACEMENT', reason: `Visit status changed to '${fresh.status}' after scoring` };
  }
  const changed = toDateStr(fresh.recurring_dispatch_due_date) !== toDateStr(service.recurring_dispatch_due_date)
    || toDateStr(fresh.scheduled_date) !== toDateStr(service.scheduled_date)
    || norm(fresh.window_start) !== norm(service.window_start)
    || norm(fresh.window_end) !== norm(service.window_end)
    || String(fresh.technician_id || '') !== String(service.technician_id || '');
  const locationChanged = LOCATION_FIELDS.some((field) =>
    String(fresh[field] ?? '') !== String(service[field] ?? ''));
  if (changed || locationChanged) {
    return { ok: false, fresh, code: 'STALE_PLACEMENT', reason: 'Placement changed since it was scored' };
  }
  return { ok: true, fresh, code: null, reason: null };
}

/**
 * Deferred customer-notification hook. Builds the event payload; only attempts a
 * send when config.notifyCustomers is true. v1 keeps the send unwired (logs the
 * intent) so apply mode stays silent and is not coupled to template plumbing.
 */
async function emitAutoDispatchChanged(service, best, runId, config) {
  const payload = {
    event: 'AppointmentAutoDispatchChanged',
    appointment_id: service.id,
    customer_id: service.customer_id,
    old_date: toDateStr(service.scheduled_date),
    old_time_window: service.window_start ? `${service.window_start}-${service.window_end || ''}` : null,
    new_date: best.date,
    new_time_window: `${best.start_time}-${best.end_time}`,
    reason: 'auto_dispatch_optimization',
    auto_dispatch_run_id: runId,
  };
  if (config && config.notifyCustomers) {
    // Intentionally not sending in v1 — the customer-facing reschedule SMS is
    // gated and template-coupled; wire it here when notifications are enabled.
    logger.info(`[auto-dispatch] notify (deferred) ${service.id}: ${JSON.stringify(payload)}`);
  }
  return payload;
}

/**
 * Grouped-visit member guard for the unit mover (codex #3609 r13 P1): the
 * apply-time HARD guards are evaluated for the tapped row only — the 72h
 * reminder freeze is queried by that one id, the candidate technician's
 * capability by that row's category, and revalidatePlacement reads that one
 * row. A grouped move drags every sibling through the same reschedule, so
 * each locked member must pass the same guards or the automatic move is
 * refused before the first write. Runs INSIDE the unit mover's plan
 * transaction, under the stop lock, on the FOR UPDATE member rows.
 *   - status: live pending/confirmed only ('rescheduled' is a customer
 *     request the mover would otherwise treat as movable)
 *   - per-row eligibility (local audit): the SAME isEligibleForAutoDispatch
 *     gate the orchestrator applies to the tapped row (recurring child, not
 *     a parent template, live status, not locked/excluded, outside the
 *     lock/tier window, active non-archived customer, usable geo) plus the
 *     active-plan check — a one-time/booster/template/lapsed sibling is
 *     never dragged through an automatic move
 *   - reminder freeze (route tiers OR flex tier on): any sibling inside the
 *     sendable band, or an unreadable check, refuses (fail closed) — flex
 *     tier ALSO checks each sibling's own schedule directly (a sibling with
 *     no reminder row at all is invisible to the evidence check alone)
 *   - drift / tier legality (route tiers on) OR flex-window legality (flex
 *     tier on): each sibling's OWN durable anchor and tier radius (tiers),
 *     or its OWN freshly re-read series-neighbor window (flex — never a
 *     reused snapshot, so a sibling occurrence inserted or edited since is
 *     still caught), must admit best.date (the orchestrator checks the
 *     tapped row only); unreadable evidence refuses (fail closed)
 *   - technician reassignment: the chosen tech must not be DEACTIVATED for
 *     a sibling's service category (the scorer's hard filter)
 *   - preferred time (codex r16 P1): each sibling's DERIVED start (the plan
 *     shifts siblings by the primary's offset) must sit inside the
 *     customer's explicit preferred_time_window — the candidate filter
 *     checked the primary's start only
 *   - skip_weekends (codex r15 P1): a sibling whose series skips weekends
 *     never lands on a Saturday (the candidate generator's HARD filter,
 *     evaluated for the tapped row only)
 *   - same-series date (codex r14 P1): the target date must not already
 *     hold another occurrence of a sibling's recurring series (the scorer's
 *     HARD candidate-date exclusion, evaluated for the tapped row only) —
 *     the rebooker checks time/technician occupancy, so a different-time
 *     duplicate of the series would otherwise commit
 */
// Per-row fence run on the transaction that commits each row's placement:
// the rebooker calls it for the row it moves (standalone, or each grouped
// member — the unit mover forwards it), and the unit mover calls it again in
// the transaction that assigns each member to the destination technician (the
// member guard ran under the planning lock, released by then). The row checked
// is the one the caller hands over; the tech checked is the DESTINATION — the
// placement's technician (the unit mover strips technicianId from member
// moves, so the rebooker's "kept" tech is the OLD one there and would both
// block a valid move away from an Off category and miss the destination).
// FLEX-TIER series fence: a plain re-read on `trx` does NOT serialize against
// a concurrent series writer — READ COMMITTED never shows its uncommitted
// insert/edit, and nothing here blocks it from committing right after this
// row's move, crossing the bound we just checked. Every writer that reads-
// then-writes a recurring series (top-up/auto-extend, rebooker series moves,
// dispatch series cancel, recurring-alert actions) takes the canonical
// `recurring-series-maintenance` advisory lock keyed by the series parent
// (admin-schedule.js acquireRecurringSeriesMaintenanceLock — key derivation
// kept byte-identical, as that helper requires). Taking it here before the
// neighbor read makes the bounds hold through this row's commit. TRY-lock,
// never wait: this runs after the move's row locks, so a blocking wait could
// invert lock order against a writer holding the fence; a busy series is
// simply refused (fail closed — the 04:10 pass retries tomorrow).
// Parents sorted so multi-series grouped moves acquire in a stable order.
// A plan's first visit (the parent row) fences its own series; a one-time
// visit has none (flexTier.seriesKeyOf).
async function fenceFlexSeries(trx, rows, refuse) {
  const parents = [...new Set(rows.map((r) => flexTier.seriesKeyOf(r)).filter(Boolean).map(String))].sort();
  for (const parentId of parents) {
    const result = await trx.raw(
      'SELECT pg_try_advisory_xact_lock(hashtext(?), hashtext(?::text)) AS locked',
      ['recurring-series-maintenance', parentId],
    );
    if (result?.rows?.[0]?.locked !== true) {
      const row = rows.find((r) => String(flexTier.seriesKeyOf(r)) === parentId);
      throw refuse(row.id, 'has a series update in progress (no move, fail closed)');
    }
  }
}

// The flex window for each of `rows`, read fresh on `trx` under the series
// fence: series neighbors (loadSeriesNeighbors, row-locked — see its `lock`
// note: the fence alone never stops an ordinary single-occurrence
// reschedule of a neighbor) and the durable drift anchor (route-tiers'
// loadAnchorMap/resolveAnchor — the earliest pre-auto-dispatch date on
// record), so the plan's range (flex-tier.js PLAN_MOVE_RULES) is measured from the visit's original date and an
// earlier night's move never resets it. Refuses (fail closed) on an
// unreadable or busy read, an unknown anchor or neighbor set, or best.date
// outside a window.
function effectiveTodayForFlex({ today, rainTerm73hFloor, now, best, destination, firstRowId, refuse }) {
  if (rainTerm73hFloor !== true) return today;
  const floorMs = now.getTime() + flexTier.FLEX_TIER_FREEZE_HOURS * 3600 * 1000;
  const destDate = toDateStr((destination && destination.date) || best.date);
  const destStart = String((destination && destination.windowStart) || best.start_time || '').slice(0, 5);
  const destAt = destDate && destStart ? parseETDateTime(`${destDate}T${destStart}`) : null;
  if (!destAt || destAt.getTime() < floorMs) {
    throw refuse(firstRowId, `cannot legally move to ${destDate || best.date} ${destStart || '(no start)'} (inside the ${flexTier.FLEX_TIER_FREEZE_HOURS}-hour rain-term landing floor)`);
  }
  return shiftDateStr(etDateString(new Date(floorMs)), -routeTiers.MIN_DESTINATION_DAYS_OUT);
}

async function assertFlexWindows(trx, rows, best, today, refuse, { rainTerm73hFloor = false, now = new Date(), destination = null } = {}) {
  const neighborMap = await flexTier.loadSeriesNeighbors(trx, rows, { lock: true });
  if (neighborMap === null) throw refuse(rows[0].id, 'series occurrence order is unreadable or being edited (no move, fail closed)');
  const anchorMap = await routeTiers.loadAnchorMap(trx, rows.map((r) => r.id));
  if (anchorMap === null) throw refuse(rows[0].id, 'drift-anchor evidence is unreadable (no move, fail closed)');
  const effectiveToday = effectiveTodayForFlex({ today, rainTerm73hFloor, now, best, destination, firstRowId: rows[0].id, refuse });
  const floorDesc = rainTerm73hFloor === true
    ? `the ${flexTier.FLEX_TIER_FREEZE_HOURS}-hour rain-term landing floor`
    : `the ${routeTiers.MIN_DESTINATION_DAYS_OUT}-day destination floor`;
  for (const r of rows) {
    const anchor = routeTiers.resolveAnchor(r, anchorMap);
    if (!anchor) throw refuse(r.id, 'has no derivable drift anchor (no move, fail closed)');
    const neighbors = neighborMap.get(r.id);
    if (!neighbors) throw refuse(r.id, 'is missing from its own series read (no move, fail closed)');
    const radius = neighbors.radiusDays;
    const window = flexTier.flexTierMoveWindow({
      origDate: r.scheduled_date, anchorDate: anchor, today: effectiveToday, neighbors, radiusDays: radius,
    });
    if (!flexTier.flexWindowAdmits(window, r.scheduled_date, best.date)) {
      throw refuse(r.id, `cannot legally move to ${best.date} (outside its ±${radius}-day flex window of its current and original date ${anchor}, ${floorDesc}, clamped by its series' other visits)`);
    }
  }
}

// The unplaced due-date shape (a recurring_dispatch_due_date visit with no
// window_start yet) is a first placement, not a day-move: it has no
// appointment time to freeze on and no scheduled slot to bound. Its own
// due-date ±3-day and eligibility guards still apply (checkMemberEligibility).
function isUnplacedDueDate(row) {
  return Boolean(row.recurring_dispatch_due_date && !row.window_start);
}

// FLEX-TIER (Codex pre-push P1): the series' adjacent-occurrence bounds are
// not pinned by the rebooker's `expect` CAS on this row (which covers only
// this row's own columns) — a sibling occurrence can be inserted or edited
// any time before THIS row's own commit. So the freeze (from the canonical
// arrival), the series neighbors and the drift anchor are all re-read fresh,
// on `trx` — the SAME transaction this row's own write commits in, under the
// series fence (fenceFlexSeries) — right before that commit, through the
// same assertFlexWindows the grouped-sibling check uses. Extracted so
// makeMoveGuard's closure never grows from this. No-ops outside flex mode,
// for a non-recurring-child row, or the unplaced due-date shape.
// The row must also clear the freeze at its DESTINATION
// (flexTier.destinationFrozen — a same-day re-time to an earlier hour can
// land inside it): `destination` is the placement the rebooker is about to
// write for THIS row, in this transaction — the tapped row's, or a grouped
// member's own derived window — so the check is as late as the write itself
// (the member guard's earlier planning-time check alone could go stale while
// the members before it move).
//
// `lock24h` (the run always passes true; owner 2026-11-03): the freeze is 25 hours
// instead of 73, so the refusal text names the hours actually enforced (flexFreezeHoursFor).
async function checkFlexOwnBounds(trx, row, best, guardMode, refuse, destination, lock24h = false, { rainTerm73hFloor = false } = {}) {
  // Every visit the run moves gets the freeze and the band: a plan visit, a
  // plan's first visit and a one-time visit (owner 2026-11-26). Only a
  // booster-month row (never loaded; eligibility.js) and the unplaced
  // due-date shape skip it.
  if (guardMode !== 'flex' || (row.is_recurring !== true && row.recurring_parent_id != null)
    || isUnplacedDueDate(row)) return;
  const now = new Date();
  const hours = flexTier.flexFreezeHoursFor(lock24h);
  if (await flexTier.ownScheduleFrozen(trx, row, now, lock24h)) {
    throw refuse(row.id, `is within ${hours} hours of its own scheduled time (frozen, independent of reminder evidence)`);
  }
  if (destination && flexTier.destinationFrozen(row, destination.date, destination.windowStart, now, lock24h)) {
    throw refuse(row.id, `would start within ${hours} hours at its destination (${destination.date} ${destination.windowStart || 'no start'}) — frozen`);
  }
  await fenceFlexSeries(trx, [row], refuse);
  await assertFlexWindows(trx, [row], best, etDateString(now), refuse, { rainTerm73hFloor, now, destination });
}

// A move that skipped the score bar and the drive floor because the visit
// was in conflict (move-rules.js mustMove) is only still that move while the
// conflict stands. The other stop can move or cancel, or the owner can reopen
// the day, between the evaluation and this transaction; the row's own CAS
// cannot see either. Re-read the conflict here, on the move transaction, with
// the reader the evaluation used; gone means refuse, and the next run scores
// the visit on the normal bar (Codex #6207 r1 P2). A read failure refuses too.
// Hold what the conflict is made of until this move commits: the rebooker
// locks only the DESTINATION date, so without this the other stop could be
// moved or cancelled, or the closed day reopened, right after the re-read
// below (Codex #6207 r3 P2). A closed day takes the shared closure-state
// fence (blackout-dates.js lockClosureState, the counterpart of the admin
// endpoints' exclusive lock; it covers one-off dates and weekly days off).
// An overlap takes FOR SHARE on the other stops' rows, and on the
// job_applications row behind a booked interview (`interview:<id>`), which
// blocks their update or delete (r4). A mowing day (mowing-days.js) takes FOR
// SHARE on the customer's property_preferences row, so the saved mowing and
// preferred days cannot change before the move commits. A preferred_day or an
// customer_blackout conflict takes the same row lock.
const INTERVIEW_ID = /^interview:(.+)$/;
async function fenceSourceConflict(trx, sourceConflict, service) {
  if (sourceConflict.kind === 'closed_day') {
    await require('../scheduling/blackout-dates').lockClosureState(trx);
    return;
  }
  if (sourceConflict.kind === 'mowing_day' || sourceConflict.kind === 'preferred_day' || sourceConflict.kind === 'customer_blackout') {
    await trx('property_preferences').where('customer_id', service.customer_id).forShare().select('id');
    return;
  }
  const ids = (sourceConflict.with || []).map(String);
  const interviews = ids.map((id) => (INTERVIEW_ID.exec(id) || [])[1]).filter(Boolean);
  const stops = ids.filter((id) => !INTERVIEW_ID.test(id));
  if (stops.length) await trx('scheduled_services').whereIn('id', stops).forShare().select('id');
  if (interviews.length) await trx('job_applications').whereIn('id', interviews).forShare().select('id');
}

// Read ONCE per move, before the first row is written: the unit mover runs
// this guard for each member in turn, and after the first member has left,
// the rest of the unit no longer shows the conflict it is moving away from
// (pre-push P1). `check.heldBy` carries the first answer to the later members.
async function assertSourceConflictHolds(trx, service, sourceConflict, refuse, check) {
  // Held for THIS transaction only: the rebooker retries the move on a
  // deadlock with the same guard, and the aborted transaction's locks are
  // gone, so the retry fences and reads again (Codex #6207 r10 P2).
  if (!sourceConflict || check.heldBy === trx) return;
  const { _internals: { readCurrentConflict } } = require('./candidate-slots');
  // Fence, then re-read. The re-read may name a DIFFERENT conflict than the
  // one fenced (the first stop left and another now overlaps): that one is
  // not held yet, so fence it and read once more. A conflict that is gone,
  // or still not the fenced one after the second read, refuses the move.
  let fenced = sourceConflict;
  for (let round = 0; round < 2; round += 1) {
    await fenceSourceConflict(trx, fenced, service);
    const still = await readCurrentConflict(service, { db: trx, conflictMoves: true });
    if (!still) break;
    if (coveredBy(still, fenced)) { check.heldBy = trx; return; }
    fenced = still;
  }
  throw refuse(service.id, 'no longer overlaps another stop or sits on a closed day, inside the customer\'s blackout dates, on a mowing day or off the saved day');
}

// Every row the re-read conflict rests on is already held by the fence.
function coveredBy(still, fenced) {
  if (still.kind !== fenced.kind) return false;
  // A closed day, away dates, a mowing day or a saved day is held whole by its fence.
  if (still.kind !== 'overlap') return true;
  const held = new Set((fenced.with || []).map(String));
  return (still.with || []).every((id) => held.has(String(id)));
}

async function assertLockedPreferencesUnchanged(trx, row, config, refuse) {
  if (config.assertPreferencesUnchanged !== true || !config.prefs || !row || !row.customer_id) return;
  await trx('customers').where('id', row.customer_id).forShare().first('id');
  const livePrefs = await preferences.getCustomerSchedulingPreferences(
    row.customer_id,
    row.service_type,
    trx,
    { serviceId: row.service_id, serviceKey: row.service_key_snapshot, propertyId: row.property_id || null, lock: true },
  );
  const { preferencesPrint } = require('./proofreader/nightly');
  if (preferencesPrint(livePrefs) !== preferencesPrint(config.prefs)) {
    throw refuse(row.id, 'scheduling preferences changed before commit');
  }
}

// GATE_AUTO_DISPATCH_RAIN_TERM='true': re-verify on the move transaction that
// the visit is still outdoor work (e.g. a spray add-on was not removed since
// scoring). Fails closed on an unreadable service list.
async function assertRainTermOutdoor(trx, row, refuse) {
  const { rainFitFor, bookingRainPlan } = require('../scheduling/rain-fit');
  let plan;
  try {
    plan = await bookingRainPlan({
      bestRows: true, serviceType: row.service_type, serviceTypes: [], serviceKeys: [], serviceId: row.id, moveAlone: false, strict: true,
    }, trx);
  } catch {
    throw refuse(row.id, 'service list is unreadable for rain term (no move, fail closed)');
  }
  if (rainFitFor(plan.services) !== 'avoid') {
    throw refuse(row.id, 'is no longer an outdoor visit for rain term');
  }
}

// GATE_AUTO_DISPATCH_RAIN_TERM='true': recheck same-house partners across ALL
// technicians inside the move transaction so a concurrent cross-tech booking at
// the same house before commit cannot be split across two days. Fails closed.
async function assertRainTermNoSameHousePartner(trx, row, best, destination, refuse) {
  if (!destination || !best) return;
  let fullRow;
  let rows;
  let customer;
  try {
    fullRow = await loadRowForCoVisitGuard(trx, row);
    const sourceDate = fullRow ? toDateStr(fullRow.scheduled_date) : null;
    if (!fullRow || fullRow.customer_id == null || !sourceDate || sourceDate === toDateStr(best.date)) return;
    const { TERMINAL_ROW_STATUSES } = require('../visit-context/statuses');
    rows = await require('../visit-hold').excludeHeld(trx('scheduled_services')
      .where({ customer_id: fullRow.customer_id, scheduled_date: sourceDate })
      .whereNot('id', fullRow.id)
      .where((q) => q.whereNull('status').orWhereNotIn('status', TERMINAL_ROW_STATUSES)), 'scheduled_services')
      .orderBy('id', 'asc')
      .forShare()
      .select(...CO_VISIT_STOP_COLUMNS);
    const custById = await loadCustomersById(trx, [fullRow.customer_id]);
    customer = custById.get(String(fullRow.customer_id));
  } catch {
    throw refuse(row && row.id, 'same-house source check is unreadable for rain term (no move, fail closed)');
  }
  const moving = withCustomerGeoFields(fullRow, customer);
  const siblings = (rows || []).map((r) => withCustomerGeoFields(r, customer));
  if (hasSameHousePartner(moving, siblings)) {
    throw refuse(fullRow.id, 'now shares a same-house visit on its current day');
  }
}

async function assertRainTermEligible(trx, row, best, destination, refuse) {
  await assertRainTermOutdoor(trx, row, refuse);
  await assertRainTermNoSameHousePartner(trx, row, best, destination, refuse);
}

const CO_VISIT_STOP_COLUMNS = [
  'scheduled_services.id', 'scheduled_services.customer_id', 'scheduled_services.property_id',
  'scheduled_services.visit_id', 'scheduled_services.technician_id', 'scheduled_services.status',
  'scheduled_services.scheduled_date', 'scheduled_services.window_start', 'scheduled_services.window_end',
  'scheduled_services.estimated_duration_minutes', 'scheduled_services.service_type',
  'scheduled_services.route_order', 'scheduled_services.created_at', 'scheduled_services.time_window',
  'scheduled_services.is_recurring', 'scheduled_services.is_callback',
  'scheduled_services.followup_included', 'scheduled_services.notes',
  'scheduled_services.reservation_expires_at', 'scheduled_services.lat', 'scheduled_services.lng',
  'scheduled_services.service_address_line1', 'scheduled_services.service_address_line2',
  'scheduled_services.service_address_city', 'scheduled_services.service_address_zip',
];

async function loadRowForCoVisitGuard(trx, row) {
  if (!row || !row.id) return null;
  if (row.customer_id) return row;
  const loaded = await trx('scheduled_services').where('scheduled_services.id', row.id).first(...CO_VISIT_STOP_COLUMNS);
  return loaded ? { ...row, ...loaded } : row;
}

function withCustomerGeoFields(row, customer) {
  return {
    ...row,
    customer_address_line1: customer ? customer.address_line1 : (row.customer_address_line1 ?? null),
    customer_address_line2: customer ? customer.address_line2 : (row.customer_address_line2 ?? null),
    customer_city: customer ? customer.city : (row.customer_city ?? null),
    customer_state: customer ? customer.state : (row.customer_state ?? null),
    customer_zip: customer ? customer.zip : (row.customer_zip ?? null),
    customer_latitude: customer ? customer.latitude : (row.customer_latitude ?? null),
    customer_longitude: customer ? customer.longitude : (row.customer_longitude ?? null),
  };
}

function queryDestinationRouteStops(trx, fullRow, best, receiving, allTechDayStops) {
  const query = require('../visit-hold').excludeHeld(trx('scheduled_services')
    .where('scheduled_services.scheduled_date', best.date)
    .where((q) => {
      if (allTechDayStops) q.where('scheduled_services.technician_id', receiving).orWhereNull('scheduled_services.technician_id');
      else q.where('scheduled_services.technician_id', receiving);
    })
    .whereNot('scheduled_services.id', fullRow.id)
    .whereNotIn('scheduled_services.status', ['cancelled', 'completed', 'skipped', 'rescheduled']), 'scheduled_services')
    .whereNotNull('scheduled_services.window_start');
  if (!allTechDayStops) query.where('scheduled_services.customer_id', fullRow.customer_id);
  if (fullRow.visit_id != null) {
    query.where((q) => q.whereNull('scheduled_services.visit_id').orWhereNot('scheduled_services.visit_id', fullRow.visit_id));
  }
  return query.orderBy('scheduled_services.id', 'asc').forShare().select(...CO_VISIT_STOP_COLUMNS);
}

async function loadCustomersById(trx, ids) {
  const unique = [...new Set((ids || []).filter(Boolean))];
  if (!unique.length) return new Map();
  const cols = ['id', 'address_line1', 'address_line2', 'city', 'state', 'zip', 'latitude', 'longitude'];
  if (unique.length === 1) {
    const row = await trx('customers').where('id', unique[0]).first(...cols);
    return row ? new Map([[String(row.id || unique[0]), row]]) : new Map();
  }
  const rows = await trx('customers').whereIn('id', unique).select(...cols);
  return new Map((rows || []).map((c) => [String(c.id), c]));
}

async function loadDestinationRouteAndMoving(trx, fullRow, best, receiving) {
  const { _internals: { rowToDayStop, serviceToRouteStop, candidateRouteOrder, hhmmToMin } } = require('./candidate-slots');
  const { isActiveRouteStop } = require('./overlap-predicate');
  const stopRows = await queryDestinationRouteStops(trx, fullRow, best, receiving, true);
  const custById = await loadCustomersById(trx, [fullRow.customer_id, ...(stopRows || []).map((r) => r.customer_id)]);
  const moving = withCustomerGeoFields(fullRow, custById.get(String(fullRow.customer_id)));
  const geo = resolveGeo(moving);
  const startMin = hhmmToMin(best.start_time || fullRow.window_start);
  if (!geo || startMin == null) return null;
  const dayStops = (stopRows || [])
    .map((r) => ({ ...rowToDayStop(withCustomerGeoFields(r, custById.get(String(r.customer_id)))), technician_id: r.technician_id ?? null }))
    .filter(isActiveRouteStop);
  const visitStop = serviceToRouteStop(moving, geo, startMin, [], candidateRouteOrder(moving, best), false, null);
  return { moving, geo, dayStops, visitStop };
}

async function assertAdjacentCoVisitPartnerActive(trx, fullRow, best, receiving, refuse) {
  const { _internals: { hasAdjacentSameTechCoVisit } } = require('./candidate-slots');
  const { routeCost } = require('./route-model');
  const ctx = await loadDestinationRouteAndMoving(trx, fullRow, best, receiving);
  if (!ctx) throw refuse(fullRow.id, 'no longer has an adjacent same-tech partner stop at the destination');
  const cost = routeCost(ctx.dayStops, ctx.visitStop);
  if (!hasAdjacentSameTechCoVisit(ctx.moving, receiving, ctx.dayStops, ctx.visitStop, cost)) {
    throw refuse(fullRow.id, 'no longer has an adjacent same-tech partner stop at the destination');
  }
}

async function assertAdjacentNearbyPartnerActive(trx, fullRow, best, receiving, refuse) {
  const { _internals: { hasAdjacentNearbyMultiProperty } } = require('./candidate-slots');
  const ctx = await loadDestinationRouteAndMoving(trx, fullRow, best, receiving);
  if (!ctx || !hasAdjacentNearbyMultiProperty(ctx.moving, receiving, ctx.dayStops, ctx.visitStop)) {
    throw refuse(fullRow.id, 'no longer has an adjacent nearby multi-property partner stop at the destination');
  }
}

async function loadMatchingPartners(trx, fullRow, best, receiving, predicate) {
  const { isActiveRouteStop } = require('./overlap-predicate');
  const partners = await queryDestinationRouteStops(trx, fullRow, best, receiving, false);
  const custById = await loadCustomersById(trx, [fullRow.customer_id]);
  const customer = custById.get(String(fullRow.customer_id));
  const moving = withCustomerGeoFields(fullRow, customer);
  const movingGeo = resolveGeo(moving);
  const matching = (partners || [])
    .filter(isActiveRouteStop)
    .map((p) => withCustomerGeoFields(p, customer))
    .filter((p) => predicate(moving, receiving, p, movingGeo));
  return { moving, movingGeo, matching };
}

// Owner 2026-11-28 (same-tech co-visit pairing): a move whose legality relies
// on pairing with an existing same-tech stop at the same premise must re-verify
// that partner inside the move transaction (FOR SHARE) before committing — if
// staff cancelled, completed, held, retimed, or reassigned the partner since
// scoring, refuse the move (fail closed).
async function assertCoVisitPartnerActive(trx, row, best, receiving, refuse, config = null) {
  if (!best || best.co_visit_pairing_required !== true) return;
  const fullRow = await loadRowForCoVisitGuard(trx, row);
  if (!receiving || !fullRow || !fullRow.customer_id) {
    throw refuse(row && row.id, 'no longer has an active same-tech partner stop at the destination');
  }
  const expected = expectedNeighboursFor(fullRow, best, config);
  if (best.co_visit_adjacency_required === true && !expected && best.co_visit_same_hour_required !== true) {
    await assertAdjacentCoVisitPartnerActive(trx, fullRow, best, receiving, refuse);
    return;
  }
  const { _internals: { isSameTechCoVisitPartner, sameCoords } } = require('./candidate-slots');
  const { movingGeo, matching } = await loadMatchingPartners(trx, fullRow, best, receiving, isSameTechCoVisitPartner);
  if (!matching.length) {
    throw refuse(fullRow.id, 'no longer has an active same-tech partner stop at the destination');
  }
  const hhmm = (v) => (v ? String(v).slice(0, 5) : null);
  if (best.co_visit_same_hour_required === true) {
    const targetStart = hhmm(best.start_time || fullRow.window_start);
    const hasSameHourPartner = matching.some((p) => hhmm(p.window_start) === targetStart
      && sameCoords(movingGeo, resolveGeo(p)));
    if (!hasSameHourPartner) {
      throw refuse(fullRow.id, 'no longer has a same-hour same-tech partner stop at the destination');
    }
  }
  if (best.co_visit_adjacency_required === true && expected) {
    const expectedIds = new Set([expected.prevId, expected.nextId].filter(Boolean).map(String));
    const hasCertifiedZeroDetourNeighbor = matching.some((p) => expectedIds.has(String(p.id))
      && sameCoords(movingGeo, resolveGeo(p)));
    if (!hasCertifiedZeroDetourNeighbor) {
      throw refuse(fullRow.id, 'no longer has an adjacent same-tech partner stop at the destination');
    }
  }
}

function hasExpectedAdjacentNearbyNeighbor(matching, expected, targetStart, hhmmToMin) {
  if (targetStart == null) return false;
  const expectedIds = new Set([expected.prevId, expected.nextId].filter(Boolean).map(String));
  return matching.some((p) => {
    const pStart = hhmmToMin(p.window_start);
    return expectedIds.has(String(p.id)) && pStart != null && Math.abs(pStart - targetStart) === 60;
  });
}

async function assertNearbyMultiPropertyPartnerActive(trx, row, best, receiving, refuse, config = null) {
  if (!best || best.nearby_multi_property_pairing_required !== true) return;
  const fullRow = await loadRowForCoVisitGuard(trx, row);
  if (!receiving || !fullRow || !fullRow.customer_id) {
    throw refuse(row && row.id, 'no longer has an active nearby multi-property partner stop at the destination');
  }
  const expected = expectedNeighboursFor(fullRow, best, config);
  if (best.nearby_multi_property_adjacency_required === true && !expected) {
    await assertAdjacentNearbyPartnerActive(trx, fullRow, best, receiving, refuse);
    return;
  }
  const { _internals: { isNearbyMultiPropertyPartner, hhmmToMin } } = require('./candidate-slots');
  const { matching } = await loadMatchingPartners(trx, fullRow, best, receiving, isNearbyMultiPropertyPartner);
  if (!matching.length) {
    throw refuse(fullRow.id, 'no longer has an active nearby multi-property partner stop at the destination');
  }
  const targetStart = hhmmToMin(best.start_time || fullRow.window_start);
  if (best.nearby_multi_property_adjacency_required === true && expected
    && !hasExpectedAdjacentNearbyNeighbor(matching, expected, targetStart, hhmmToMin)) {
    throw refuse(fullRow.id, 'no longer has an adjacent nearby multi-property partner stop at the destination');
  }
}

async function assertAnyDestinationPartnerActive(trx, row, best, receiving, refuse) {
  if (!best || best.any_pairing_partner_required !== true) return null;
  const fullRow = await loadRowForCoVisitGuard(trx, row);
  if (!receiving || !fullRow || !fullRow.customer_id) {
    throw refuse(row && row.id, 'no longer has an active pairing partner stop at the destination');
  }
  const { _internals: { isSameTechCoVisitPartner, isNearbyMultiPropertyPartner } } = require('./candidate-slots');
  const { moving, matching } = await loadMatchingPartners(
    trx,
    fullRow,
    best,
    receiving,
    (m, techId, p) => isSameTechCoVisitPartner(m, techId, p) || isNearbyMultiPropertyPartner(m, techId, p),
  );
  if (!matching.length) {
    throw refuse(fullRow.id, 'no longer has an active pairing partner stop at the destination');
  }
  const samePremise = matching.some((p) => isSameTechCoVisitPartner(moving, receiving, p));
  return {
    samePremise,
    nearby: matching.some((p) => isNearbyMultiPropertyPartner(moving, receiving, p)),
  };
}

function sourceMoveTarget(row, best, receiving) {
  if (!row || !row.customer_id || !row.technician_id || !row.scheduled_date) return null;
  const sourceDate = toDateStr(row.scheduled_date);
  const changed = sourceDate !== best.date || String(row.technician_id) !== String(receiving || '');
  return changed ? sourceDate : null;
}

function sourcePairingAllowance(best, destVerified = null) {
  if (!best) return { verifiedSamePremise: false, allowSourceNearby: false };
  const verifiedSamePremise = best.co_visit_pairing_required === true
    || Boolean(destVerified && destVerified.samePremise === true);
  const verifiedNearby = best.nearby_multi_property_pairing_required === true
    || Boolean(destVerified && (destVerified.samePremise === true || destVerified.nearby === true))
    || (!destVerified && best.any_pairing_partner_required === true);
  return {
    verifiedSamePremise,
    allowSourceNearby: verifiedNearby && best.nearby_multi_property_pairing_applied !== true,
  };
}

// Protect pairs formed AFTER scoring (e.g. staff added a matching same-tech
// visit on the source day while proofreading ran): an ordinary date/tech move
// to an unpaired destination must not silently split the newly formed pair.
async function assertDoesNotBreakSourceCoVisit(trx, row, best, receiving, refuse, config, destination, destVerified = null) {
  if (!config || config.sourceCoVisitCheck !== true || !destination) return;
  if (config.sourceConflict || (row && row.recurring_dispatch_due_date && !row.window_start)) return;
  const { verifiedSamePremise, allowSourceNearby } = sourcePairingAllowance(best, destVerified);
  if (verifiedSamePremise) return;
  const fullRow = await loadRowForCoVisitGuard(trx, row);
  const sourceDate = sourceMoveTarget(fullRow, best, receiving);
  if (!sourceDate) return;
  const { _internals: { hasSameTechCoVisit, hasNearbyMultiProperty } } = require('./candidate-slots');
  const { moving, matching } = await loadMatchingPartners(
    trx,
    fullRow,
    { date: sourceDate },
    fullRow.technician_id,
    () => true,
  );
  if (hasSameTechCoVisit(moving, fullRow.technician_id, matching)) {
    throw refuse(fullRow.id, 'now shares a same-tech co-visit on its current day');
  }
  if (!allowSourceNearby && hasNearbyMultiProperty(moving, fullRow.technician_id, matching)) {
    throw refuse(fullRow.id, 'now shares a nearby multi-property pair on its current day');
  }
}

// Jobs the office linked by hand are one visit, also at two homes (owner 2026-12-30: overnight never splits a linked pair to
// save driving): one of them never leaves the other's day. Jobs linked by themselves share a home and technician, which
// assertDoesNotBreakSourceCoVisit keeps. A failed read throws, so nothing moves.
async function assertKeepsHandLinkedJobs(trx, row, best, destination, refuse) {
  if (!destination || !require('../../config/feature-gates').linkedVisitsTogetherLive()) return;
  const { RETAINED_HISTORY_STATUSES } = require('../visit-context/statuses');
  const { placedOrLegacySql } = require('../stops-ahead');
  const partner = trx('linked_day_choices as mine')
    .join('linked_day_choices as theirs', 'theirs.visit_group', 'mine.visit_group')
    .join('scheduled_services as me', 'me.id', 'mine.scheduled_service_id')
    .join('scheduled_services as other', 'other.id', 'theirs.scheduled_service_id')
    .where('me.id', row.id).whereNot('other.id', row.id).whereNot('me.scheduled_date', best.date)
    .whereRaw('other.scheduled_date = me.scheduled_date AND other.customer_id = me.customer_id AND mine.unlinked IS NOT TRUE AND theirs.unlinked IS NOT TRUE')
    .where((q) => q.whereNull('other.status').orWhereNotIn('other.status', RETAINED_HISTORY_STATUSES))
    .whereRaw(`${placedOrLegacySql('me')} AND ${placedOrLegacySql('other')}`); // one still waiting for its time is no stop yet
  require('../visit-hold').excludeHeld(partner, 'other'); // a visit on hold is not that day's work (linked-day-jobs.js dayRows)
  const left = await partner.first('other.id');
  if (left) throw refuse(row.id, 'is linked by the office with another job that day');
}

function makeMoveGuard({ service, best, config = {} }) {
  const refuse = (rowId, why) => Object.assign(
    new Error(`Cannot auto-move this stop: service ${rowId} ${why}`),
    { statusCode: 409, code: 'VISIT_AUTO_DISPATCH_CAPABILITY_GUARD', isOperational: true },
  );
  const sourceCheck = { heldBy: null };
  return async ({
    trx, technicianId, service: movingRow, destination,
  }) => {
    const row = movingRow || service;
    if (require('./eligibility').isRecurringFirstVisit(row)) {
      throw refuse(row.id, 'is the first visit of a recurring plan (locked from auto-dispatch)');
    }
    // Recheck hard date bounds under the write lock so a concurrent change to
    // recurring_dispatch_due_date or recurring_pattern (lawn_rounds_9) cannot slip past.
    if (destination) {
      const hardBound = checkHardDateBounds(row, best.date);
      if (!hardBound.ok) {
        throw Object.assign(new Error(hardBound.message), {
          statusCode: 409,
          code: hardBound.code,
          isOperational: true,
        });
      }
    }
    // At most N automatic day moves per visit, counted on this transaction so a
    // move another run landed minutes ago is seen (move-limit.js).
    await moveLimit.assertUnderLimit(trx, [row], config, refuse);
    // Anti-oscillation cooldown: refuse bouncing back onto a date auto-dispatch
    // moved this visit off of recently (bounce-guard.js; conflict moves exempt).
    await bounceGuard.assertNotBouncingBack(trx, [row], best.date, config, refuse);
    // Serialize against in-flight 72h/24h reminder sends (appointment-reminders.js
    // withReminderSendFence holds lockCustomerComms for the full delivery).
    // Taken before assertStillApproved (customer-comms -> customers lock order).
    await fenceCustomerCommsForMove(trx, row, refuse);
    // GATE_AUTO_DISPATCH_PROOFREADER: what the approval stood on still stands.
    await require('./proofreader/nightly').assertStillApproved(trx, service, config, refuse, row);
    if (config.rainTermOutdoorCheck === true) await assertRainTermEligible(trx, row, best, destination, refuse);
    await assertLockedPreferencesUnchanged(trx, row, config, refuse);
    await checkFlexOwnBounds(trx, row, best, config.guardMode, refuse, destination, true, {
      rainTerm73hFloor: config.rainTerm73hFloor === true,
    });
    await assertSourceConflictHolds(trx, service, config.sourceConflict, refuse, sourceCheck);
    // The destination against the customer's blackout dates and mowing rule as saved now.
    await preferences.assertDestinationClear(trx, row, best.date, refuse, [row.service_type]);
    const receiving = best.technician_id || technicianId || row.technician_id || null;
    await assertCoVisitPartnerActive(trx, row, best, receiving, refuse, config);
    await assertNearbyMultiPropertyPartnerActive(trx, row, best, receiving, refuse, config);
    const destVerified = await assertAnyDestinationPartnerActive(trx, row, best, receiving, refuse);
    await assertDoesNotBreakSourceCoVisit(trx, row, best, receiving, refuse, config, destination, destVerified);
    await assertKeepsHandLinkedJobs(trx, row, best, destination, refuse);
    await assertCapabilitiesActive(trx, receiving, [row], refuse);
    // GATE_TERRITORY_NIGHT_RUN: the moving visit lands only in its own territory, read at apply (a ZIP can
    // change hands, or the visit's address change, after the run scored the move).
    await assertInOwnTerritory([row], receiving, refuse);
    // GATE_TECH_START_POINTS: the start points the move was scored from still
    // stand — an unassigned visit's current day included (sourceDayTechnicianId).
    await assertScoredStartPoints(trx, [service.technician_id, config.sourceDayTechnicianId, receiving], config.startPointFor);
    // Staff may have locked this visit, or the customer picked or asked for its
    // slot, since pass 1 (even back onto the same slot, which the field CAS
    // cannot see). The row handed in is the pre-transaction snapshot, so the
    // check re-reads the row's own lock and intent columns and its history on
    // the move transaction (Codex #6055 r5, r7).
    const placed = await isPersonPlacedVisit(row, trx, { refresh: true });
    if (placed.degraded) throw new Error(`service ${row.id}: ${placed.reason_description}`);
    if (placed.placed) throw refuse(row.id, `is held (${placed.reason_description})`);
    // Night told-lock (owner 2026-11-05, "D1 a"): a promise delivered after the pass-1 re-check (scoring can take minutes) still stops the
    // move. Read on the move transaction; a failed read throws, so nothing moves (fail closed).
    await assertNotToldOnMove(trx, row, refuse);
    // REMINDERS-OFF LOCK (owner 2026-11-07, reminder-off.js): the 24-hour reminder is the customer's only notice of
    // this move, so a row whose reminder will not go out never moves. Read on the move transaction; fails closed.
    // Only on the call that writes this row's placement (the rebooker passes `destination`): the unit mover's later
    // technician assignment (visit-groups alignMember) runs this guard again after the slot committed, with no
    // destination. That step changes no day or hour, and the fresh row it reads already shows the new slot, so a
    // first placement would read as a move and be left on its old technician (Codex #7767 r1 P2).
    if (destination) await reminderOff.assertRemindersOn(trx, [row], refuse);
    // Last, after every refusal: a plan's first visit moving to another technician keeps the plan's technician.
    await keepPlanTechnician(trx, [row], receiving);
  };
}

// A plan's FIRST visit (the parent row) is also the plan's technician template: a new plan visit takes
// recurring_technician_id, else the parent's own technician_id (admin-schedule.js recurringTemplateTechnicianId). Since
// owner 2026-11-26 the night run may move a first visit, to another technician too; that is a one-visit change, so the
// plan's technician is pinned first, as the office's "this visit only" assignment does (admin-schedule.js
// assignScheduleJobs). One UPDATE on the move transaction, before this row's technician changes: it pins the technician
// the row carries NOW (read by the database, never the pass-1 snapshot) and only when nothing is pinned yet, so a plan
// already pinned, or pinned by staff since, keeps its own. A plan visit, a one-time visit and a same-technician move
// write nothing. `receiving` is the technician the move lands the visit on (null = unassigned).
async function keepPlanTechnician(trx, rows, receiving) {
  for (const r of rows) {
    if (r.is_recurring !== true || r.recurring_parent_id != null) continue;
    if (String(r.technician_id || '') === String(receiving || '')) continue;
    await trx('scheduled_services').where({ id: r.id })
      .where(function notPinned() { this.whereNull('recurring_technician_override').orWhere({ recurring_technician_override: false }); })
      .update({ recurring_technician_id: trx.raw('COALESCE(recurring_technician_id, technician_id)'), recurring_technician_override: true });
  }
}

// Non-blocking per-customer comms fence inside the move transaction: closes
// the race where checkAndSendReminders (withReminderSendFence) is mid-delivery
// of a 72h/24h text/email for the old time while auto-dispatch checks
// loadToldVisitIds and commits a move. Non-blocking because rebooker already
// holds row/date locks; a busy comms lock refuses this move so the next run
// re-checks after the send finishes.
async function fenceCustomerCommsForMove(trx, row, refuse) {
  if (!row || !row.customer_id || !trx || !trx.isTransaction || typeof trx.raw !== 'function') return;
  const { tryLockCustomerComms } = require('../../utils/customer-comms-lock');
  const locked = await tryLockCustomerComms(trx, row.customer_id);
  if (!locked) throw refuse(row.id, 'has a customer reminder or comms send in progress (no move, fail closed)');
}

// Night told-lock (owner 2026-11-05, "D1 a"; W20 owner 2026-11-26), the moving visit's own
// told-time check inside its move transaction (makeMemberGuard covers the siblings, never the primary).
async function assertNotToldOnMove(trx, row, refuse) {
  const { loadToldVisitIds, NIGHT_FREEZE_ANY_PROMISE } = require('./told-visits');
  const told = await loadToldVisitIds(trx, [row.id], new Date(), { anyPromise: NIGHT_FREEZE_ANY_PROMISE === true });
  if (told.has(String(row.id)) || told.has(row.id)) throw refuse(row.id, 'has a time the customer was already told (frozen)');
}

// makeMemberGuard's own status/preferred-time pre-checks, extracted (Codex
// pre-push P1) so adding the flex-tier sibling checks below never raises
// the closure's already over-budget complexity — every extraction here is
// the SAME logic, byte for byte, just relocated.
function checkMemberStatusAndTiming(siblings, targets, config, refuse) {
  for (const m of siblings) {
    if (!['pending', 'confirmed'].includes(String(m.status || ''))) throw refuse(m.id, `is ${m.status}`);
  }
  if (config.prefs && config.prefs.preferred_time_window) {
    for (const t of (targets || [])) {
      if (t.isPrimary || !t.startHHMM) continue;
      if (violatesPreferredTime(t.startHHMM, config.prefs)) throw refuse(t.id, `would start at ${t.startHHMM}, outside the customer's preferred time window`);
    }
  }
}

// eligibility.js's ctx for a grouped member check under the active guard
// mode — mirrors index.js's buildEligCtx (apply.js cannot import it without
// a circular require, so the same small, pure mapping is kept here too).
function buildMemberEligCtx(guardMode, config, today) {
  const base = { today, lockBoundary: config.lockBoundary, lockWindowDays: config.lockWindowDays };
  if (guardMode === 'tiers') return { ...base, routeTiers: { enabled: true, today } };
  if (guardMode === 'flex') return { ...base, flexTier: { enabled: true } };
  return base;
}

// Per-sibling due-date drift, archived-customer, eligibility and active-plan
// checks — extracted from makeMemberGuard's closure (see
// checkMemberStatusAndTiming above).
async function checkMemberEligibility(rows, best, eligCtx, trx, refuse) {
  for (const r of rows) {
    const dateBound = checkHardDateBounds(r, best.date);
    if (!dateBound.ok) throw refuse(r.id, dateBound.memberReason);
    if (r.customer_deleted_at) throw refuse(r.id, 'belongs to an archived customer');
    const elig = isEligibleForAutoDispatch(r, eligCtx);
    if (!elig.eligible) throw refuse(r.id, `is not auto-dispatchable (${elig.reason_code}: ${elig.reason_description})`);
    const plan = await isRecurringPlanActive(r, trx);
    if (!plan.active) throw refuse(r.id, `is on an inactive plan (${plan.reason_code})`);
    // A grouped move drags every member, so a member staff locked or the
    // customer holds protects the whole visit, whichever member the run evaluated.
    const placed = await isPersonPlacedVisit(r, trx);
    // An unreadable history is a failure, not a refusal: it must reach the
    // run's failed count (previewGroupMove rethrows any non-409 error).
    if (placed.degraded) throw new Error(`grouped service ${r.id}: ${placed.reason_description}`);
    if (placed.placed) throw refuse(r.id, `is held (${placed.reason_code}: ${placed.reason_description})`);
  }
}

// Shared with index.js freezeReadArgs (W20 owner 2026-11-26: day-only confirmations are not frozen).
function freezeOpts() {
  const { NIGHT_FREEZE_ANY_PROMISE } = require('./told-visits');
  return { lock24h: true, toldLock: true, anyPromise: NIGHT_FREEZE_ANY_PROMISE === true };
}

function reminderWindowText(lock24h) {
  if (lock24h) return 'is inside its 24-hour reminder window or the customer was already told its time (frozen)';
  return 'is inside its 72-hour reminder window (frozen)';
}

// ROUTE-TIERS sibling legality (extracted, unchanged behavior): each
// sibling's OWN durable anchor and tier radius must admit best.date.
// `lock24h` (the run always passes true; owner 2026-11-03): the freeze is the
// 24-hour reminder's band and sent flag instead of the 72-hour one.
// With `lock24h` a sibling the customer was already told a time for (owner 2026-11-05, "D1 a", a known-slot
// promise) is frozen too.
async function checkTiersSiblingBounds(trx, siblings, rows, best, today, refuse, lock24h = false) {
  const freeze = await routeTiers.loadReminderFreeze(trx, siblings.map((m) => m.id), new Date(), ...(lock24h ? [undefined, freezeOpts()] : []));
  if (freeze.failed) throw refuse(siblings[0].id, 'reminder-sent status is unreadable (frozen, fail closed)');
  const frozen = siblings.find((m) => freeze.frozen.has(m.id));
  if (frozen) throw refuse(frozen.id, reminderWindowText(lock24h));
  // Same legality math as the orchestrator's pass-1/apply-time checks, per
  // SIBLING: its own anchor (durable evidence, fail closed), its own
  // days-out tier radius, the destination floor — best.date must fall
  // inside the sibling's window or the grouped move is refused.
  const anchorMap = await routeTiers.loadAnchorMap(trx, rows.map((r) => r.id));
  if (anchorMap === null) throw refuse(siblings[0].id, 'drift-anchor evidence is unreadable (no move, fail closed)');
  for (const r of rows) {
    const anchor = routeTiers.resolveAnchor(r, anchorMap);
    if (!anchor) throw refuse(r.id, 'has no derivable drift anchor (no move, fail closed)');
    const daysOut = routeTiers.daysBetween(today, toDateStr(r.scheduled_date));
    const radius = routeTiers.tierRadiusForDaysOut(daysOut);
    const window = radius > 0 ? routeTiers.tierMoveWindow({ origDate: r.scheduled_date, anchorDate: anchor, today, radius }) : null;
    if (!window || best.date < window.dateFrom || best.date > window.dateTo) {
      throw refuse(r.id, `cannot legally move to ${best.date} (${daysOut} days out, tier radius ±${radius}, drift budget ±${routeTiers.DRIFT_BUDGET_DAYS} of anchor ${anchor})`);
    }
  }
}

// FLEX-TIER sibling legality (Codex pre-push P1): the SAME rules as the
// tapped row (makeMoveGuard) — the 73h freeze (reminder evidence, fail
// closed on an unreadable read, OR-ed with each sibling's OWN canonical
// arrival since a sibling can equally lack a reminder row) and its own
// anchored series-neighbor window, re-read fresh here under the series
// fence (fenceFlexSeries) — never reused from any earlier snapshot, so a
// sibling occurrence inserted or edited since is still caught, and none can
// land before this move commits. Each sibling's DESTINATION must clear the
// freeze too: best.date + that member's own derived start from the unit
// mover's `targets` (a member with no target fails closed).
async function checkFlexSiblingBounds(trx, siblings, rows, best, today, refuse, targets, lock24h = false) {
  const now = new Date();
  const hours = flexTier.flexFreezeHoursFor(lock24h);
  const freeze = await routeTiers.loadReminderFreeze(trx, siblings.map((m) => m.id), now, ...(lock24h ? [hours, freezeOpts()] : [hours]));
  if (freeze.failed) throw refuse(siblings[0].id, 'reminder-sent status is unreadable (frozen, fail closed)');
  const frozen = siblings.find((m) => freeze.frozen.has(m.id));
  if (frozen) throw refuse(frozen.id, `is inside its ${hours}-hour reminder window (frozen)`);
  // Same exemption as checkFlexOwnBounds: an unplaced due-date sibling has
  // no time to freeze on or slot to bound (Codex pre-push P1).
  const placed = rows.filter((r) => !isUnplacedDueDate(r));
  if (!placed.length) return;
  for (const r of placed) {
    if (await flexTier.ownScheduleFrozen(trx, r, now, lock24h)) {
      throw refuse(r.id, `is within ${hours} hours of its own scheduled time (frozen, independent of reminder evidence)`);
    }
    const target = (targets || []).find((t) => String(t.id) === String(r.id));
    const start = target ? target.startHHMM : null;
    if (flexTier.destinationFrozen(r, best.date, start, now, lock24h)) {
      throw refuse(r.id, `would start within ${hours} hours at its destination (${best.date} ${start || 'no start'}) — frozen`);
    }
  }
  await fenceFlexSeries(trx, placed, refuse);
  await assertFlexWindows(trx, placed, best, today, refuse);
}

// The target date must not already hold another occurrence of a sibling's
// recurring series (extracted, unchanged behavior).
async function checkSameSeriesClash(trx, rows, best, memberIds, refuse) {
  for (const r of rows) {
    if (!r.recurring_parent_id && r.is_recurring !== true) continue;
    const parentId = r.recurring_parent_id || r.id;
    // Mirrors candidate-slots' sibling-date exclusion: every non-cancelled,
    // non-request row (including reschedule holds for due placement),
    // except the members moving together.
    const clash = await trx('scheduled_services')
      .where(function () { this.where('id', parentId).orWhere('recurring_parent_id', parentId); })
      .whereNotIn('id', memberIds)
      .whereNotIn('status', r.recurring_dispatch_due_date ? ['cancelled'] : ['cancelled', 'rescheduled'])
      .where('scheduled_date', best.date)
      .first('id');
    if (clash) throw refuse(r.id, `already has another visit of its series on ${best.date}`);
  }
}

function makeMemberGuard({ service, best, config = {}, techChanged = false }) {
  const refuse = (memberId, why) => Object.assign(
    new Error(`Cannot auto-move this stop: grouped service ${memberId} ${why}`),
    { statusCode: 409, code: 'VISIT_MEMBER_AUTO_DISPATCH_GUARD', memberId, isOperational: true },
  );
  return async ({ trx, members, targets }) => {
    // GATE_AUTO_DISPATCH_PROOFREADER: a proofread move never moves a grouped stop.
    require('./proofreader/nightly').assertNotGrouped(members, config.proofread, refuse, service.id);
    if (config.rejectGrouped === true && (members || []).length >= 2) {
      throw refuse(service.id, 'is a grouped stop and cannot be moved by rain term');
    }
    const siblings = (members || []).filter((m) => String(m.id) !== String(service.id));
    if (!siblings.length) return;
    checkMemberStatusAndTiming(siblings, targets, config, refuse);
    const rows = await trx('scheduled_services as ss')
      .leftJoin('customers as c', 'ss.customer_id', 'c.id')
      .whereIn('ss.id', siblings.map((m) => m.id))
      .select('ss.*', 'c.active as customer_active', 'c.deleted_at as customer_deleted_at',
        'c.address_line1 as customer_address_line1', 'c.city as customer_city', 'c.zip as customer_zip',
        'c.latitude as customer_latitude', 'c.longitude as customer_longitude');
    const memberIds = (members || []).map((m) => m.id);
    const today = etDateString(new Date());
    const { guardMode } = config;
    const eligCtx = buildMemberEligCtx(guardMode, config, today);
    await checkMemberEligibility(rows, best, eligCtx, trx, refuse);
    // REMINDERS-OFF LOCK: a grouped sibling whose 24-hour reminder will not go out holds the whole visit.
    await reminderOff.assertRemindersOn(trx, rows, refuse);
    // A grouped unit moves only if every member is under the move limit and clear of bounce cooldown.
    await moveLimit.assertUnderLimit(trx, rows, config, refuse);
    await bounceGuard.assertNotBouncingBack(trx, rows, best.date, config, refuse);
    for (const row of rows.filter((r) => skipsWeekendDay(r, best.date))) {
      const picked = await preferences.getCustomerSchedulingPreferences(row.customer_id, row.service_type, trx, { lock: true, propertyId: row.property_id });
      if (skipsWeekendDay(row, best.date, picked)) throw refuse(row.id, `skips weekends and ${best.date} is a ${isSaturday(best.date) ? 'Saturday' : 'Sunday'}`);
    }
    if (guardMode === 'tiers') {
      await checkTiersSiblingBounds(trx, siblings, rows, best, today, refuse, true);
    } else if (guardMode === 'flex') {
      await checkFlexSiblingBounds(trx, siblings, rows, best, today, refuse, targets, true);
    }
    await checkSameSeriesClash(trx, rows, best, memberIds, refuse);
    // Hold the unit to the customer's blackout dates and (when a Lawn Care Service member is present) mowing rule as saved now.
    await preferences.assertUnitDestinationClear(trx, service, rows, best.date, refuse);
    // Every sibling against the receiving tech, committed rows, tech changed
    // or not (see assertCapabilitiesActive).
    await assertCapabilitiesActive(trx, best.technician_id || service.technician_id || null, rows, refuse);
    // GATE_TERRITORY_NIGHT_RUN: an unassigned pest / termite sibling lands only in its own territory.
    await assertInOwnTerritory(rows, best.technician_id || service.technician_id || null, refuse);
    // A grouped first visit the unit hands to another technician keeps the plan's technician (keepPlanTechnician).
    if (best.technician_id) await keepPlanTechnician(trx, rows, best.technician_id);
  };
}

// The candidate side restricts the whole unit (candidate-slots unitTerritory); this re-checks the
// rows at apply (the moving visit in makeMoveGuard, its committed siblings in makeMemberGuard), so a move
// never gives a visit another territory's technician (its line's cover technician may take it). No receiving technician: nobody gets the visit.
async function assertInOwnTerritory(rows, targetTechId, refuse) {
  // Gate off: no read at all (read off the module: a partial feature-gates mock reads off).
  const gates = require('../../config/feature-gates');
  if (!targetTechId || typeof gates.territoryNightRunLive !== 'function' || !gates.territoryNightRunLive()) return;
  const { territoryTechnicianForVisit, territoryCoverForVisit } = require('./candidate-slots');
  for (const row of rows) {
    const own = await territoryTechnicianForVisit(row, resolveGeo(row));
    if (!own || String(own) === String(targetTechId)) continue;
    // The line's cover technician may take it too (the territory technician's day off; candidate-slots admits him then).
    const cover = await territoryCoverForVisit(row, resolveGeo(row));
    if (!cover || String(cover) !== String(targetTechId)) throw refuse(row.id, 'belongs to another technician\'s territory');
  }
}

// A run can move 100 rows, so a reminder store that fails for every one of
// them must not ring 100 times: the notice shares the auto-dispatch lanes'
// 24-hour budget (audit.ringsLeft; Codex #6208 r6 P1).
const REMINDER_SYNC_KEY = 'auto-dispatch-reminder-sync:';

// True when this visit's notice may ring: it already stands (a re-raise spends
// nothing) or the 24-hour budget has room. An unreadable budget rings: a wrong
// reminder time reaches a customer, a spare bell does not.
async function reminderSyncMayRing(dedupeKey) {
  try {
    const audit = require('./audit');
    const keys = await audit.recentBudgetKeys();
    return keys.has(dedupeKey) || keys.size < audit.NEW_NOTICES_PER_RUN;
  } catch (err) {
    logger.warn(`[auto-dispatch] reminder-sync budget read failed: ${err.message}`);
    return true;
  }
}

// Past the budget the failure is one standing Activity row for the day, not a
// bell for each visit: the cause is the reminder store, and staff fix it once.
async function flagReminderSyncOverflow(service, best) {
  const today = etDateString(new Date());
  logger.warn(`[auto-dispatch] reminder did not update for moved visit ${service.id} (${best.date}); over the daily notice budget`);
  await require('../admin-alert-compose').raiseAdminAlert('schedule_conflict', {
    area: 'Schedule',
    action: 'check the reminders on today\'s moved visits',
    why: 'Auto-dispatch moved more visits whose reminder did not update than the daily notice limit shows.',
    severity: 'needs-you',
    link: '/admin/dispatch?tab=schedule',
    subject: { type: 'check', id: 'auto-dispatch-reminder-sync' },
    doneWhen: 'reminder_times_checked',
    who: 'person',
  }, {
    // bell: true only so the row is written (a bell:false notice inserts
    // nothing under GATE_ADMIN_BELL_POLICY). feed 'activity' keeps it off the
    // bell list and its unread count: a standing count, never an eleventh
    // ring (Codex #6208 r7 P2; the call-commitments backlog row does the same).
    bell: true,
    dedupeKey: `auto-dispatch-reminder-sync-overflow:${today}`,
    metadata: { day: today, feed: 'activity' },
  });
}

// The move is committed but appointment_reminders still names the old slot, so
// the 72h/24h reminder could go out for the wrong time. A log line nobody reads
// is not enough: tell staff to check that visit's reminder. Best-effort — the
// notice is raised after the move and must never fail it.
// `service` is the moved row ({ id, customer_id }: the tapped visit or a grouped
// sibling) and `best` its committed slot ({ date, start_time }).
async function flagReminderSyncFailed(service, best) {
  try {
    // One notice per failed slot: a later move of the visit to another time
    // on the same date is a new failure, not the one staff already closed.
    const dedupeKey = `${REMINDER_SYNC_KEY}${service.id}:${best.date}:${best.start_time || 'none'}`;
    if (!(await reminderSyncMayRing(dedupeKey))) { await flagReminderSyncOverflow(service, best); return; }
    const { shortDateET } = require('../admin-alert-names');
    await require('../admin-alert-compose').raiseAdminAlert('schedule_conflict', {
      area: 'Schedule',
      action: await require('./audit').namedVisitAction(service.customer_id,
        [(who) => `check ${who}'s reminder time after a move`, (who) => `check ${who}'s reminder time`],
        'check the reminder time on a moved visit'),
      why: `Auto-dispatch moved the visit to ${shortDateET(`${best.date}T12:00:00Z`)} but its reminder did not update.`,
      severity: 'needs-you',
      link: `/admin/dispatch?tab=schedule&date=${best.date}&appointment=${encodeURIComponent(service.id)}`,
      subject: { type: 'visit', id: String(service.id) },
      doneWhen: 'reminder_time_checked',
      who: 'person',
    }, {
      bell: true,
      dedupeKey,
      // A visit can leave this slot and come back to it: a new failure there
      // reopens the notice staff already closed (Codex #6208 r11 P2).
      refreshOnDedupe: true,
      metadata: { scheduledServiceId: service.id, customerId: service.customer_id, newDate: best.date },
    });
  } catch (err) {
    logger.warn(`[auto-dispatch] reminder-sync notice failed for ${service && service.id}: ${err.message}`);
  }
}

// handleReschedule catches its own errors and returns null, as it does for a
// visit with no reminder row. Tell the two apart by the row itself.
// { skippedStale: true }: a newer move holds another slot now, and that
// writer syncs its own reminder — nothing to ring or close for this one.
async function flagQuietSyncFailure(AppointmentReminders, reminderRecord, service, best) {
  if (reminderRecord && reminderRecord.skippedStale === true) return;
  if (reminderRecord) { await closeReminderSyncNotices(service.id); return; }
  await checkMovedReminder(AppointmentReminders, service, best);
}

// The reminder of a moved row against its committed slot: off raises the
// notice; in step (or unable to send) closes any notice an earlier move left
// open for this visit.
async function checkMovedReminder(AppointmentReminders, service, slot) {
  if (await reminderOffNewSlot(AppointmentReminders, service)) await flagReminderSyncFailed(service, slot);
  else await closeReminderSyncNotices(service.id);
}

// A later move whose sync succeeded repaired the reminder: close the open
// reminder-sync notices of this visit, whatever slot they named (Codex #6208
// r25 P2). The day's overflow notice has its own key and stays. Best-effort.
const REMINDER_SYNC_RESOLVED_TITLE = 'Reminder time alert resolved';
async function closeReminderSyncNotices(serviceId) {
  try {
    await db('notifications')
      .where({ recipient_type: 'admin', category: 'schedule_conflict' })
      // Not "open only": a notice staff marked Done is rewritten too (its
      // Done state kept), so a new failure on the same slot is a changed
      // refresh and reopens it (r26 P2). An already resolved row is left.
      .whereNot('title', REMINDER_SYNC_RESOLVED_TITLE)
      .whereRaw("metadata->>'dedupeKey' LIKE ?", [`${REMINDER_SYNC_KEY}${serviceId}:%`])
      .update({
        ...require('../notification-service')._private.doneColumns({
          by: 'auto-dispatch', resolution: 'A later move updated the reminder', at: new Date(), keepExisting: true, conn: db,
        }),
        title: REMINDER_SYNC_RESOLVED_TITLE,
        body: 'The reminder for this visit now names its current time.',
        detail: null,
      });
  } catch (err) {
    logger.warn(`[auto-dispatch] reminder-sync notice close failed for ${serviceId}: ${err.message}`);
  }
}

// The time the reminder should name: the committed row's canonical arrival
// (reservation_arrival_start for a sequentially allocated member), the same
// source handleReschedule and the DB trigger use, not the candidate's start.
async function committedReminderTime(AppointmentReminders, service) {
  const row = await db('scheduled_services')
    .where({ id: service.id })
    .first('id', 'scheduled_date', 'window_start', 'reservation_service_mix');
  if (!row) throw new Error('the moved visit could not be read');
  const start = await require('../reservation-arrival').arrivalStartForService(db, row);
  return AppointmentReminders.composeScheduledApptTime({ scheduled_date: toDateStr(row.scheduled_date), window_start: start || '08:00' });
}

function timeOf(date) { return date ? date.getTime() : null; }

// The reminder send loop's own skip list (terminal statuses and the pending
// 'rescheduled' marker), read from that module, not copied (r23 P2).
async function visitStillOpen(AppointmentReminders, service) {
  const visit = await db('scheduled_services').where({ id: service.id }).first('status');
  return !visit || !AppointmentReminders.REMINDER_BLOCKING_STATUSES.has(String(visit.status || '').toLowerCase());
}

// After a sync that returned nothing: whether a reminder row exists for the
// visit and still names a time other than the one the committed visit holds.
// No row is not a failure (nothing can go out for the old slot).
// A check that cannot be read or computed counts as off: every caller is
// looking at a sync that returned nothing or threw, so staff must review
// (Codex #6208 r5 P2).
async function reminderOffNewSlot(AppointmentReminders, service) {
  try {
    // The visit is read before and after the reminder. A visit that changed
    // between the two reads was rescheduled by someone else in that instant;
    // that writer syncs its own reminder, and a compare of the old reminder
    // with the new visit would ring for nothing (Codex #6208 r20 P2).
    const before = await committedReminderTime(AppointmentReminders, service);
    const row = await db('appointment_reminders').where({ scheduled_service_id: service.id }).first('appointment_time', 'cancelled', 'suppressed_by_sibling', 'windows_preclosed');
    // A reminder that cannot go out (cancelled, sibling-suppressed, pre-closed
    // placeholder: the reminder job's own rule), or one for a visit that is no
    // longer open: its stale time needs no check (r22, r24 P2).
    if (!AppointmentReminders.reminderRowCanSend(row) || !(await visitStillOpen(AppointmentReminders, service))) return false;
    const expected = await committedReminderTime(AppointmentReminders, service);
    if (timeOf(before) !== timeOf(expected)) return false;
    const actual = new Date(row.appointment_time).getTime();
    return !expected || Number.isNaN(actual) || actual !== expected.getTime();
  } catch (err) {
    logger.warn(`[auto-dispatch] reminder row could not be read after the move of ${service.id}: ${err.message}`);
    return true;
  }
}

// A grouped move also moves sibling rows, and their reminder sync runs inside
// the unit move, where a quiet failure is only logged. Compare each moved
// sibling's persisted reminder with its committed slot, like the tapped row's.
function siblingSlot(sib, best) {
  const landed = sib.landed || {};
  return { date: landed.scheduled_date ? toDateStr(landed.scheduled_date) : best.date, start_time: landed.window_start || best.start_time };
}

async function flagSiblingReminders(AppointmentReminders, service, best, siblingMembers) {
  for (const sib of siblingMembers) {
    try {
      const row = { id: sib.id, customer_id: sib.customer_id || service.customer_id };
      await checkMovedReminder(AppointmentReminders, row, siblingSlot(sib, best));
    } catch (err) {
      logger.warn(`[auto-dispatch] reminder check for grouped sibling ${sib && sib.id} failed: ${err.message}`);
    }
  }
}

// Keep appointment_reminders aligned with the new date/time — otherwise the
// 72h/24h reminder cron can still fire for the OLD slot. Non-notifying sync
// (same as the dispatch reschedule path); best-effort, then the same check for
// every moved sibling.
async function syncMovedReminders(service, best, moveResult, siblingMembers) {
  const partialFailed = Array.isArray(moveResult?.visitMove?.failed) ? moveResult.visitMove.failed : [];
  const AppointmentReminders = require('../appointment-reminders');
  try {
    const reminderRecord = await AppointmentReminders.handleReschedule(
      service.id,
      `${best.date}T${best.start_time || '08:00'}`,
      {
        sendNotification: false,
        // Auto-dispatch sends no reschedule notice, so a still-pending
        // creation confirmation stays pending in the same write, for the
        // deferred sendConfirmation to deliver. A re-arm after this call
        // raced a send in between and could send it twice (audit 11-01).
        keepPendingConfirmation: true,
        // The sync is skipped (skippedStale) when a newer move holds another
        // slot: that writer owns the reminder.
        expectSchedule: { date: best.date, ...(best.start_time ? { windowStart: best.start_time } : {}) },
        // preserveMoveHold only on INCOMPLETE outcomes (codex on-merge
        // round): a full success no longer releases inside the mover — this
        // sync is the fenced finalizer and its repair-release clears the
        // cohort; a partial/failed-retarget move keeps the hold for staff.
        preserveMoveHold: partialFailed.length > 0 || moveResult?.visitMove?.parentRetargetFailed === true,
      },
    );
    await flagQuietSyncFailure(AppointmentReminders, reminderRecord, service, best);
  } catch (remErr) {
    logger.warn(`[auto-dispatch] reminder sync failed for ${service.id} (move already applied): ${remErr.message}`);
    // Tell staff only when the persisted reminder is really off the new slot
    // (an unreadable row counts as off: the sync itself threw).
    await checkMovedReminder(AppointmentReminders, service, best);
  }
  await flagSiblingReminders(AppointmentReminders, service, best, siblingMembers);
}

// Post-move bookkeeping for one moved row, fenced on the exact slot and the
// status this move landed (local codex audit): a staff confirm or a newer
// move landing after the commit is newer state — never rewound to pending,
// never stamped as this run's (a stale stamp would attribute the operator's
// placement to auto-dispatch and skew drift/cooldown). A fence miss skips ALL
// bookkeeping for the row. Resolves with the status the row holds: the
// landed status, or 'pending' only after a restore that wrote the row. A row
// whose landed slot or status is unknown cannot be fenced: no bookkeeping, null.
async function stampMovedRow({ id, slot, previousStatus, landedStatus, runId, label }) {
  if (!slot || !landedStatus) {
    logger.warn(`[auto-dispatch] post-move bookkeeping skipped for ${label}: the move reported no landed slot or status to fence on`);
    return null;
  }
  // keepStatus lands the pre-move status inside the move transaction; only a
  // rewound live lifecycle lands a pending visit on 'confirmed'. Restore
  // pending there: the recurring-lifecycle code counts only PENDING rows for
  // plan-extend / plan_ending. customer_confirmed=false (codex r17): a
  // confirm landing after the commit keeps status + slot but flips the marker.
  const restore = previousStatus === 'pending' && landedStatus === 'confirmed';
  let persisted = landedStatus;
  try {
    const stamp = {
      last_auto_dispatch_at: db.fn.now(),
      last_auto_dispatch_run_id: runId,
      auto_dispatch_change_count: db.raw('COALESCE(auto_dispatch_change_count, 0) + 1'),
      updated_at: db.fn.now(),
    };
    const stamped = await db('scheduled_services')
      .where({ id, status: landedStatus, ...slot, ...(restore ? { customer_confirmed: false } : {}) })
      .update(restore ? { ...stamp, status: 'pending' } : stamp);
    if (Number(stamped) !== 1) {
      logger.warn(`[auto-dispatch] post-move bookkeeping skipped for ${label}: the row changed after the move (newer state kept)`);
    } else if (restore) {
      persisted = 'pending';
      // The rebooker just logged pending→confirmed; record the compensating
      // confirmed→pending so the job_status_history timeline stays consistent.
      await db('job_status_history').insert({
        job_id: id, from_status: 'confirmed', to_status: 'pending', transitioned_by: null,
      });
    }
  } catch (stampErr) {
    // The move already committed; a stamp failure must NOT flip the result
    // to "failed" (that loses the move in run totals and skips the stability
    // stamp). Best-effort.
    logger.error(`[auto-dispatch] post-move bookkeeping stamp failed for ${label} (move already applied): ${stampErr.message}`);
  }
  return persisted;
}

/**
 * One placement attempt against a specific candidate `best` — the ENTIRE
 * original applyAutoDispatchMove body, parameterized on the candidate and
 * the `fresh` row the caller revalidated immediately before THIS attempt
 * (revalidatePlacement's lock/exclude/drift guard runs before every attempt;
 * the rebooker's atomic `expect` CAS re-asserts the row inside the move
 * transaction as well). Throws SLOT_TAKEN (or any other rebooker refusal)
 * exactly as before this lane's retry wrapper was added.
 */
// Expected prev/next stop IDs around the moved visit from the arrival search's
// certified route order, for ordinary optimization moves (forced conflict /
// unplaced due-date moves always commit regardless of neighbor drift).
function expectedNeighboursFor(service, best, config) {
  if (!Array.isArray(best && best.route_order_ids)) return null;
  const forced = Boolean((config && config.sourceConflict) || (service && service.recurring_dispatch_due_date && !service.window_start));
  if (forced) return null;
  const ids = best.route_order_ids;
  const at = ids.indexOf('__candidate__');
  if (at < 0) return null;
  return { prevId: at > 0 ? ids[at - 1] : null, nextId: at < ids.length - 1 ? ids[at + 1] : null };
}

function placeInRouteOptsFor(service, best, config) {
  const expectedNeighbours = expectedNeighboursFor(service, best, config);
  return {
    autoDispatchPlace: true,
    startPoints: true,
    ...(config && Number.isFinite(config.departureMinutes) ? { vanDepartureMin: config.departureMinutes } : {}),
    ...(expectedNeighbours ? { expectedNeighbours } : {}),
  };
}

function applyPlaceInRouteOptions(options, service, best, config) {
  if (best && best.co_visit_same_hour === true) {
    options.allowCoVisitSameHour = true;
    return;
  }
  if (!Array.isArray(best && best.route_order_ids) || !best.route_order_ids.length) return;
  options.placeInRoute = true;
  options.placeInRouteOpts = placeInRouteOptsFor(service, best, config);
}

function buildSingleMoveSpec(service, best, fresh, config) {
  const newWindow = { start: best.start_time, end: best.end_time };
  const options = {};
  if (Number.isFinite(config.remainingChanges)) options.maxUnitSize = Math.max(0, config.remainingChanges);
  const techChanged = Boolean(best.technician_id)
    && String(best.technician_id) !== String(service.technician_id ?? '');
  if (techChanged) {
    if (config.keepTech === true && service.technician_id) throw techChangeBlocked();
    options.technicianId = best.technician_id;
  }
  options.memberGuard = makeMemberGuard({ service, best, config, techChanged });
  options.moveGuard = makeMoveGuard({ service, best, config });
  const boundTarget = { ...fresh, recurring_pattern: fresh.recurring_pattern ?? service.recurring_pattern };
  const dateBound = checkHardDateBounds(boundTarget, best.date);
  if (!dateBound.ok) {
    throw Object.assign(new Error(dateBound.message), { code: dateBound.code });
  }
  options.expect = {
    auto_dispatch_locked: false,
    auto_dispatch_excluded: false,
    status: fresh.status,
    scheduled_date: toDateStr(fresh.scheduled_date),
    window_start: fresh.window_start,
    window_end: fresh.window_end,
    technician_id: fresh.technician_id,
    ...Object.fromEntries(['estimated_duration_minutes', 'recurring_dispatch_due_date', 'recurring_pattern', 'is_recurring', 'recurring_parent_id', ...LOCATION_FIELDS]
      .map((field) => [field, fresh[field] ?? null])),
  };
  options.seriesPolicy = 'single';
  options.keepStatus = true;
  // The guard reads both days (a same-house partner, an hour the office shared): neither may change before the commit.
  options.lockSourceDate = true;
  applyPlaceInRouteOptions(options, service, best, config);
  return { newWindow, options, techChanged };
}

async function finalizeCommittedSingleMove({ service, best, fresh, runId, config, techChanged, moveResult }) {
  const visitMove = moveResult.visitMove || {};
  const postStatus = await stampMovedRow({
    id: service.id,
    slot: { scheduled_date: best.date, window_start: best.start_time, window_end: best.end_time },
    previousStatus: fresh.status,
    landedStatus: moveResult.landedStatus,
    runId,
    label: service.id,
  });
  const partialFailed = visitMove.failed || [];
  const siblingMembers = (visitMove.members || []).filter((m) => m && !m.isPrimary && String(m.id) !== String(service.id));
  for (const sib of siblingMembers) {
    await stampMovedRow({
      id: sib.id, slot: sib.landed, previousStatus: sib.previousStatus, landedStatus: sib.landedStatus, runId, label: `grouped sibling ${sib.id}`,
    });
  }
  await syncMovedReminders(service, best, moveResult, siblingMembers);
  const movedCount = 1 + siblingMembers.length;
  if (partialFailed.length) {
    throw Object.assign(
      new Error(`grouped visit only partly moved — ${partialFailed.map((f) => `${f.id}: ${f.reason}`).join('; ')}`),
      { code: 'VISIT_PARTIAL_MOVE', movedCount, failedMembers: partialFailed.map((f) => f.id) },
    );
  }
  if (visitMove.parentRetargetFailed) {
    throw Object.assign(
      new Error(`grouped visit moved but its visit record could not be retargeted — ${(moveResult.warnings || []).join('; ')}`),
      { code: 'VISIT_PARENT_RETARGET_FAILED', movedCount },
    );
  }
  let notification = null;
  try {
    notification = await emitAutoDispatchChanged(service, best, runId, config);
  } catch (err) {
    logger.error(`[auto-dispatch] notify hook failed for ${service.id}: ${err.message}`);
  }
  return {
    ok: true, pre_status: fresh.status, post_status: postStatus, technician_changed: techChanged, notification, movedCount, applied: best,
  };
}

async function attemptApplyAutoDispatchMove(service, best, fresh, runId, config) {
  const { newWindow, options, techChanged } = buildSingleMoveSpec(service, best, fresh, config);
  const moveResult = (await SmartRebooker.reschedule(service.id, best.date, newWindow, 'auto_dispatch', 'auto_dispatch', options)) || {};
  return finalizeCommittedSingleMove({ service, best, fresh, runId, config, techChanged, moveResult });
}

async function lockSchedulingDays(trx, { sourceTechId, sourceDate, destinations }) {
  const { acquireOccupancyLock } = require('../scheduling/occupancy');
  const { lockTechDays } = require('../scheduling/tech-day-lock');
  const dates = [...new Set([sourceDate, ...destinations.map((b) => b.date)].filter(Boolean))].sort();
  for (const date of dates) await acquireOccupancyLock(trx, date);
  const techDays = [
    { techId: sourceTechId, date: sourceDate }, { techId: null, date: sourceDate },
    ...destinations.flatMap((b) => [{ techId: b.technician_id || sourceTechId, date: b.date }, { techId: null, date: b.date }]),
  ];
  await lockTechDays(trx, techDays);
}

/**
 * Commit a 1-stop light-day clearing move inside ONE transaction that locks source
 * and destination tech-days, re-verifies source/destination/cap under lock, and runs
 * SmartRebooker's full move/promise/flex guards.
 */
async function applyAutoDispatchLoneStopMove({ service, best, config }, runId, { sourceTechId, sourceDate, verifySourceInTrx, onCommittedInTrx } = {}) {
  const live = await revalidatePlacement(service);
  if (!live.ok) throw Object.assign(new Error(live.reason), { code: live.code });
  const spec = buildSingleMoveSpec(service, best, live.fresh, config);
  if (service.customer_id != null) spec.options.expect.customer_id = service.customer_id;
  spec.options.expect.estimated_duration_minutes = service.estimated_duration_minutes ?? null;
  const moveResult = await db.transaction(async (trx) => {
    await lockSchedulingDays(trx, { sourceTechId, sourceDate, destinations: [best] });
    if (typeof verifySourceInTrx === 'function' && !(await verifySourceInTrx(trx))) {
      throw Object.assign(new Error('Source 1-stop day or destination changed before commit'), { statusCode: 409, code: 'ROUTE_ORDER_CHANGED' });
    }
    const res = (await SmartRebooker.reschedule(
      service.id, best.date, spec.newWindow, 'auto_dispatch', 'auto_dispatch', { ...spec.options, trx },
    )) || {};
    if (typeof onCommittedInTrx === 'function') await onCommittedInTrx(trx, res);
    return res;
  });
  if (typeof moveResult.postCommit === 'function') {
    try { await moveResult.postCommit(); } catch (err) {
      logger.warn(`[auto-dispatch] lone-stop post-commit cleanup failed for ${service.id}: ${err.message}`);
    }
  }
  try {
    return await finalizeCommittedSingleMove({ service, best, fresh: live.fresh, runId, config, techChanged: spec.techChanged, moveResult });
  } catch (err) {
    logger.error(`[auto-dispatch] lone-stop post-commit finalization failed for ${service.id}: ${err.message}`);
    return { ok: true, pre_status: live.fresh.status, post_status: moveResult.landedStatus || live.fresh.status, technician_changed: spec.techChanged, notification: null, movedCount: 1, applied: best, postCommitError: err.message };
  }
}

async function lockPairSchedulingDays(trx, { sourceTechId, sourceDate, bestA, bestB }) {
  return lockSchedulingDays(trx, { sourceTechId, sourceDate, destinations: [bestA, bestB] });
}

async function reschedulePairLeg(pair, spec, trx, extraOptions = {}) {
  try {
    return (await SmartRebooker.reschedule(
      pair.service.id, pair.best.date, spec.newWindow, 'auto_dispatch', 'auto_dispatch', { ...spec.options, ...extraOptions, trx },
    )) || {};
  } catch (err) {
    if (err && typeof err === 'object') err.failedServiceId = String(pair.service.id);
    throw err;
  }
}

/**
 * Commit both visits of a 2-stop light-day clearing move or a 2-way cross-day
 * swap atomically inside ONE transaction. Locks all affected dates/tech-days
 * in canonical order, rechecks live state under the lock, and commits both
 * moves or rolls both back together so a failure on B can never leave A
 * stranded. When `excludePartnerIds` is true (cross-day swap), each leg
 * excludes its partner from occupancy checks because both trade slots in the
 * same transaction.
 */
async function applyAutoDispatchPairMove(pairA, pairB, runId, { sourceTechId, sourceDate, verifySourceInTrx, excludePartnerIds = false } = {}) {
  const [liveA, liveB] = await Promise.all([
    revalidatePlacement(pairA.service),
    revalidatePlacement(pairB.service),
  ]);
  if (!liveA.ok) throw Object.assign(new Error(liveA.reason), { code: liveA.code, failedServiceId: String(pairA.service.id) });
  if (!liveB.ok) throw Object.assign(new Error(liveB.reason), { code: liveB.code, failedServiceId: String(pairB.service.id) });
  const specA = buildSingleMoveSpec(pairA.service, pairA.best, liveA.fresh, pairA.config);
  const specB = buildSingleMoveSpec(pairB.service, pairB.best, liveB.fresh, pairB.config);
  if (pairA.service.customer_id != null) specA.options.expect.customer_id = pairA.service.customer_id;
  if (pairB.service.customer_id != null) specB.options.expect.customer_id = pairB.service.customer_id;
  specA.options.expect.estimated_duration_minutes = pairA.service.estimated_duration_minutes ?? null;
  specB.options.expect.estimated_duration_minutes = pairB.service.estimated_duration_minutes ?? null;

  const { moveResultA, moveResultB } = await db.transaction(async (trx) => {
    await lockPairSchedulingDays(trx, { sourceTechId, sourceDate, bestA: pairA.best, bestB: pairB.best });
    if (typeof verifySourceInTrx === 'function' && !(await verifySourceInTrx(trx))) {
      throw Object.assign(new Error('Source 2-stop day changed before commit'), { statusCode: 409, code: 'ROUTE_ORDER_CHANGED', failedServiceId: null });
    }
    const deferPlaceA = excludePartnerIds && specA.options.placeInRoute === true;
    const extraA = excludePartnerIds
      ? { excludeServiceIds: [String(pairB.service.id)], ...(deferPlaceA ? { placeInRoute: false } : {}) }
      : {};
    const extraB = excludePartnerIds ? { excludeServiceIds: [String(pairA.service.id)] } : {};
    const resA = await reschedulePairLeg(pairA, specA, trx, extraA);
    const resB = await reschedulePairLeg(pairB, specB, trx, extraB);
    if (deferPlaceA) {
      try {
        await require('../scheduling/arrival-route').placeMovedVisit(trx, {
          serviceId: pairA.service.id,
          ...specA.options.placeInRouteOpts,
        });
      } catch (err) {
        if (err && typeof err === 'object') err.failedServiceId = String(pairA.service.id);
        throw err;
      }
    }
    return { moveResultA: resA, moveResultB: resB };
  });

  for (const [label, res] of [[pairA.service.id, moveResultA], [pairB.service.id, moveResultB]]) {
    if (typeof res.postCommit === 'function') {
      try { await res.postCommit(); } catch (err) {
        logger.warn(`[auto-dispatch] pair post-commit cleanup failed for ${label}: ${err.message}`);
      }
    }
  }
  const finalizePairLeg = async (pair, fresh, spec, moveResult) => {
    try {
      return await finalizeCommittedSingleMove({
        service: pair.service, best: pair.best, fresh, runId, config: pair.config, techChanged: spec.techChanged, moveResult,
      });
    } catch (err) {
      logger.error(`[auto-dispatch] pair post-commit finalization failed for ${pair.service.id}: ${err.message}`);
      return {
        ok: true,
        pre_status: fresh.status,
        post_status: moveResult.landedStatus || fresh.status,
        technician_changed: spec.techChanged,
        notification: null,
        movedCount: 1,
        applied: pair.best,
        postCommitError: err.message,
      };
    }
  };
  const resultA = await finalizePairLeg(pairA, liveA.fresh, specA, moveResultA);
  const resultB = await finalizePairLeg(pairB, liveB.fresh, specB, moveResultB);
  return { ok: true, resultA, resultB };
}

// The attempts list after a SLOT_TAKEN on attempt `triedCount` (Codex r1):
// the refusal means the schedule moved since this visit was scored, so the
// remaining alternates are re-evaluated against it (`config.rescore`, the
// orchestrator's evaluatePlacement for this visit) before any is applied —
// the tried prefix plus the fresh ranked candidates not yet tried, still
// bounded at MAX_APPLY_ATTEMPTS. A re-evaluation that no longer qualifies,
// or that fails, ends the retries (nothing verified to try). Without a
// `rescore` hook the existing list is kept. Each fresh candidate is recorded
// in `authorizedBy` against the re-evaluation that offered it, so the
// caller audits it against THAT evaluation's current placement and scores.
function retryAttemptKey(cand, retryCode) {
  const base = `${cand.date}|${cand.start_time}|${cand.technician_id}`;
  if (retryCode !== 'ROUTE_ORDER_CHANGED') return base;
  const ids = Array.isArray(cand.route_order_ids) ? cand.route_order_ids : [];
  const at = ids.indexOf('__candidate__');
  const prev = at > 0 ? ids[at - 1] : '';
  const next = at >= 0 && at < ids.length - 1 ? ids[at + 1] : '';
  return `${base}|${prev}>${next}`;
}

async function attemptsAfterSlotTaken(config, attempts, triedCount, serviceId, authorizedBy, retryCode = 'SLOT_TAKEN') {
  if (typeof config.rescore !== 'function') return attempts;
  const tried = attempts.slice(0, triedCount);
  try {
    const refreshed = await config.rescore();
    if (!refreshed || refreshed.kind !== 'move' || !Array.isArray(refreshed.rankedCandidates)) return tried;
    const triedKeys = new Set(tried.map((c) => retryAttemptKey(c, retryCode)));
    const fresh = refreshed.rankedCandidates.filter((c) => c && !triedKeys.has(retryAttemptKey(c, retryCode)));
    fresh.forEach((c) => authorizedBy.set(c, refreshed));
    return [...tried, ...fresh].slice(0, MAX_APPLY_ATTEMPTS);
  } catch (rescoreErr) {
    logger.warn(`[auto-dispatch] re-evaluation after ${retryCode} failed for ${serviceId}: ${rescoreErr.message}`);
    return tried;
  }
}

// The config for one attempt. A fallback candidate was authorized by a fresh
// evaluation, so its move guard re-reads THAT evaluation's conflict: a
// conflict found only on the rescore is fenced too, and a conflict that had
// cleared by the rescore does not refuse a move that passed the normal bar
// (pre-push P1). Its start-point fence covers THAT evaluation's current day.
function attemptConfig(config, evaluation) {
  if (!evaluation) return config;
  const current = evaluation.current || {};
  const activeConflict = current.conflict || null;
  return { ...config, sourceConflict: activeConflict, sourceDayTechnicianId: current.day_technician_id || null };
}

/**
 * Apply an auto-dispatch move, with a bounded next-best fallback on a
 * SLOT_TAKEN refusal (GATE_AUTO_DISPATCH_SHARED_MODEL, owner-approved
 * 2026-09-26 dispatch backlog item 3): the finder's pre-filter already
 * screens candidates with the rebooker's own conflict probe, but the live
 * schedule can still move between scoring and this apply call (another run,
 * an operator edit).
 * `config.alternateCandidates` (set by the orchestrator from its ranked
 * scoring pass, gate on only) supplies the next-best still-scored
 * candidates; each is re-checked exactly like the first (moveGuard,
 * memberGuard, the atomic `expect` CAS) — never a loosened check. After a
 * SLOT_TAKEN, `config.rescore` re-evaluates the visit against the
 * now-current schedule before the next attempt (attemptsAfterSlotTaken) —
 * still at most MAX_APPLY_ATTEMPTS overall.
 *
 * Gate off: exactly one attempt against `best`, byte-identical to this
 * function before the retry wrapper existed.
 *
 * Resolves with `{ ok, pre_status, post_status, technician_changed,
 * notification, movedCount, applied, attempts }` — `applied` is the
 * candidate object that actually landed (may differ from `best` after a
 * fallback) and `attempts` is how many were tried (ids/numbers only), so a
 * caller can build its own audit entry from the candidate that really moved.
 * `evaluation` is set when the landed candidate came from a re-evaluation
 * after a SLOT_TAKEN — the evaluation that authorized it. Gate on, a
 * failure's error carries `lastAttempted` (the candidate object of the final
 * attempt), `attemptsTried` and `lastEvaluation` (null when the caller's own
 * evaluation authorized it), so the failure audit describes what was
 * actually tried last, not always `best` (Codex r1).
 */
async function applyAutoDispatchMove(service, best, runId, config = {}) {
  const sharedModelOn = autoDispatchSharedModelLive();
  const alternates = sharedModelOn && Array.isArray(config.alternateCandidates)
    ? config.alternateCandidates.filter((c) => c && c !== best)
    : [];
  let attempts = [best, ...alternates].slice(0, MAX_APPLY_ATTEMPTS);
  // candidate -> the re-evaluation that authorized it (retries only; the
  // caller's own evaluation authorized `best` and the original alternates).
  const authorizedBy = new Map();

  for (let i = 0; i < attempts.length; i += 1) {
    // Stale-recommendation guard, re-run before EVERY attempt (Codex pre-push
    // P1 — staff control): the row was loaded + scored earlier this run.
    // reschedule() reloads it but only guards status — if staff locked/
    // excluded it or moved its date/window/tech since (including between a
    // SLOT_TAKEN and the next fallback), do NOT overwrite that newer state.
    // Same re-read the orchestrator's pass-2 reporting uses, so apply +
    // report agree; a refusal ends the attempts with the same error the
    // first attempt's guard throws. Gate off there is only one attempt, so
    // this is the one read it always made.
    const check = await revalidatePlacement(service);
    if (!check.ok) {
      throw Object.assign(new Error(check.reason), { code: check.code });
    }
    try {
      // Bounded (MAX_APPLY_ATTEMPTS): each attempt must complete or fail
      // before trying the next, so a sequential await here is intentional.
      const applied = await attemptApplyAutoDispatchMove(service, attempts[i], check.fresh, runId, attemptConfig(config, authorizedBy.get(attempts[i])));
      // attempts (ids/numbers only): how many candidates were tried before
      // this one landed — 1 when the first attempt succeeded, so a caller
      // never has to infer it from `applied === best`.
      const evaluation = authorizedBy.get(attempts[i]);
      return { ...applied, attempts: i + 1, ...(evaluation ? { evaluation } : {}) };
    } catch (err) {
      const retryable = sharedModelOn && err && (err.code === 'SLOT_TAKEN' || err.code === 'ROUTE_ORDER_CHANGED') && i + 1 < MAX_APPLY_ATTEMPTS;
      if (retryable) attempts = await attemptsAfterSlotTaken(config, attempts, i + 1, service.id, authorizedBy, err.code);
      if (!retryable || i + 1 >= attempts.length) {
        // Gate on: name the candidate that actually failed last, for the
        // failure audit. Gate off: the error propagates untouched.
        if (sharedModelOn && err) {
          Object.assign(err, { lastAttempted: attempts[i], attemptsTried: i + 1, lastEvaluation: authorizedBy.get(attempts[i]) || null });
        }
        throw err;
      }
      logger.warn(`[auto-dispatch] ${err.code} for ${service.id} on attempt ${i + 1}/${attempts.length} — trying next-best candidate`);
    }
  }
  // Unreachable: `attempts` always holds `best`, and the loop returns or throws.
  throw Object.assign(new Error('No candidate to attempt'), { code: 'NO_VALID_SLOT' });
}

/**
 * How many scheduled_services rows an auto-dispatch move of `service` would
 * change: 1, or every live member of its visit group (moveVisitAsUnit moves
 * them together). The orchestrator reserves this many changes against
 * maxChangesPerRun BEFORE applying (codex #3609 r7). Fail-safe: a lookup
 * error counts as 1 (the tapped row) so the cap is never a reason to skip
 * on a transient read failure — the apply path revalidates everything.
 */
async function unitMoveSize(service, best = null) {
  try {
    const row = await db('scheduled_services').where({ id: service.id }).first('visit_id');
    if (!row || !row.visit_id) return 1;
    const members = await require('../visit-groups').openMembers(db, row.visit_id);
    if (!best) return Math.max(1, members.length);
    // Only members the unit plan would actually CHANGE count (codex #3609
    // r22 P2) — the same already-at-target rule moveVisitAsUnit applies
    // under its lock: a member stays put when it is already on the target
    // date, already on the requested technician (when one is requested),
    // and either windowless (it keeps no window on a same-day move) or the
    // move shifts no window. The tapped row always changes.
    const newDate = String(best.date || '').slice(0, 10);
    const wantTech = best.technician_id && String(best.technician_id) !== String(service.technician_id || '') ? String(best.technician_id) : null;
    const hhmm = (v) => (v ? String(v).slice(0, 5) : null);
    const windowShifts = !!best.start_time && hhmm(best.start_time) !== hhmm(service.window_start);
    const changing = members.filter((m) => {
      if (String(m.id) === String(service.id)) return true;
      if (String(m.scheduled_date instanceof Date ? m.scheduled_date.toISOString() : m.scheduled_date || '').slice(0, 10) !== newDate) return true;
      if (wantTech && String(m.technician_id || '') !== wantTech) return true;
      if (!m.window_start) return false;
      return windowShifts;
    });
    return Math.max(1, changing.length);
  } catch (err) {
    logger.warn(`[auto-dispatch] unit size lookup failed for ${service.id}: ${err.message}`);
    return 1;
  }
}

/**
 * Pass-1 preview of the grouped-member guard for the flexible tier (Codex
 * #4995 r4 P2). makeMemberGuard otherwise first runs in apply mode, inside
 * the unit mover — so a dry-run night could recommend a grouped move that
 * apply refuses (a sibling inside its own 73 h, or outside its own anchored
 * window), and the owner reviews exactly that dry run before switching to
 * apply. This runs the SAME guard against the visit's open members and their
 * predicted destination starts (visit-groups predictMemberWindows — the unit
 * mover's own planning, from the same member fields it reads), reading only.
 * Returns null when the move would pass or the visit is not grouped, else
 * { code, description } for a refusal or an unplannable unit, which
 * suppresses the recommendation; a read failure throws (the run records it).
 */
async function previewGroupMove(service, best, config, conn = db) {
  if (!service.visit_id) return null;
  try {
    const { predictMemberWindows } = require('../visit-groups');
    const { TERMINAL_ROW_STATUSES } = require('../visit-context/statuses');
    const members = await conn('scheduled_services').where({ visit_id: service.visit_id })
      .whereNotIn('status', TERMINAL_ROW_STATUSES)
      .select('id', 'status', 'technician_id', 'scheduled_date', 'window_start', 'window_end', 'estimated_duration_minutes');
    if (members.length < 2) return null;
    const visit = await conn('service_visits').where({ id: service.visit_id }).first('window_start');
    const predicted = predictMemberWindows({
      members, primaryId: service.id, visitWindowStart: visit ? visit.window_start : null,
      requestedStart: best.start_time, requestedEnd: best.end_time, newDateStr: best.date,
    });
    if (!predicted.ok) {
      return { code: 'GROUP_MEMBER_GUARD', description: `Grouped visit cannot move as a unit to this slot (${predicted.code})` };
    }
    // Each member's start as the unit mover derives it (its target, else its own window).
    const targets = predicted.targets.map((t, i) => ({
      id: members[i].id, isPrimary: t.isPrimary, startHHMM: norm(t.start) || norm(members[i].window_start),
    }));
    const techChanged = !!best.technician_id && String(best.technician_id) !== String(service.technician_id || '');
    await makeMemberGuard({ service, best, config, techChanged })({ trx: conn, members, targets });
    return null;
  } catch (err) {
    // A guard refusal (409) suppresses the recommendation; any other error —
    // an unreadable group or evidence read — propagates, so the run records
    // the failure instead of passing it off as an ordinary refusal.
    if (err && err.statusCode === 409) {
      return { code: 'GROUP_MEMBER_GUARD', description: `Grouped visit would be refused at apply — ${err.message}` };
    }
    throw err;
  }
}

module.exports = {
  applyAutoDispatchMove, applyAutoDispatchPairMove, applyAutoDispatchLoneStopMove, emitAutoDispatchChanged, revalidatePlacement, unitMoveSize, makeMemberGuard, makeMoveGuard, previewGroupMove,
  // Exported for direct unit tests of the flex-tier apply-time guards (Codex
  // pre-push P1) — otherwise only reachable through the full member/move
  // guard closures.
  checkFlexOwnBounds, checkFlexSiblingBounds, checkTiersSiblingBounds, keepPlanTechnician,
};
// Own line: the primary visit's told-time check (night told-lock), exported for its unit tests.
module.exports.assertNotToldOnMove = assertNotToldOnMove;
// Own lines: the day re-plan writer (services/day-replan/apply.js) runs the same silent reminder sync and pins the same fields.
module.exports.syncMovedReminders = syncMovedReminders;
module.exports.LOCATION_FIELDS = LOCATION_FIELDS;
module.exports.assertCoVisitPartnerActive = assertCoVisitPartnerActive;
module.exports.assertKeepsHandLinkedJobs = assertKeepsHandLinkedJobs;
module.exports.assertNearbyMultiPropertyPartnerActive = assertNearbyMultiPropertyPartnerActive;
module.exports.assertAnyDestinationPartnerActive = assertAnyDestinationPartnerActive;
module.exports.assertDoesNotBreakSourceCoVisit = assertDoesNotBreakSourceCoVisit;
module.exports.assertRainTermNoSameHousePartner = assertRainTermNoSameHousePartner;
// Own lines: full-day repack atomic writer reuses the single-move spec and post-commit finalizer.
module.exports.buildSingleMoveSpec = buildSingleMoveSpec;
module.exports.finalizeCommittedSingleMove = finalizeCommittedSingleMove;
