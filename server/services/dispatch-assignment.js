const db = require('../models/db');
const { getIo } = require('../sockets');
const { pingTechnicianRooms } = require('../sockets/tech-rooms');
const logger = require('./logger');
const { etDateString } = require('../utils/datetime-et');
const { stampedDivergesSql, stampedLine2Sql } = require('./stamped-address');
const { assertAssignableTechnician } = require('./technician-eligibility');
const visitHold = require('./visit-hold');
const { techShiftHoursLive } = require('../config/feature-gates');

const ADMIN_ROOM = 'dispatch:admins';
const ADMIN_EVENT = 'dispatch:job_update';
const TERMINAL_STATUSES = ['completed', 'cancelled', 'skipped', 'no_show'];
const BOARD_HIDDEN_STATUSES = ['cancelled', 'rescheduled'];
const TERMINAL_RACE = 'TERMINAL_STATUS_RACE';
const ASSIGNMENT_RACE = 'ASSIGNMENT_RACE';

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function dateOnly(value) {
  if (!value) return null;
  if (typeof value === 'string') return value.slice(0, 10);
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value).slice(0, 10);
}

function addressFromRow(row) {
  if (!row?.address_line1) return '';
  const line2 = row.address_line2 ? ` ${row.address_line2}` : '';
  const city = row.city ? `, ${row.city}` : '';
  const stateZip = row.state ? `, ${row.state}${row.zip ? ` ${row.zip}` : ''}` : '';
  return `${row.address_line1}${line2}${city}${stateZip}`.trim();
}

function customerDisplayName(row) {
  const first = row?.first_name || '';
  const lastInitial = row?.last_name ? row.last_name.trim().charAt(0).toUpperCase() : '';
  if (first && lastInitial) return `${first} ${lastInitial}.`;
  return first || null;
}

async function buildDispatchJobUpdatePayload(jobId, actorId) {
  const row = await db('scheduled_services as s')
    .leftJoin('technicians as t', 's.technician_id', 't.id')
    .leftJoin('customers as c', 's.customer_id', 'c.id')
    .where('s.id', jobId)
    .first(
      's.id as job_id',
      's.customer_id',
      's.technician_id as tech_id',
      // Same stamped-address rules as the board hydration query — these
      // payloads MERGE into board state on every assignment/status/reschedule
      // broadcast, so a plain c.* here would overwrite the corrected rental
      // address/pin with the primary home (codex round-7 P1).
      db.raw(`COALESCE(s.lat, CASE WHEN NOT ${stampedDivergesSql('s', 'c')} THEN c.latitude END) AS lat`),
      db.raw(`COALESCE(s.lng, CASE WHEN NOT ${stampedDivergesSql('s', 'c')} THEN c.longitude END) AS lng`),
      's.status',
      's.service_type',
      's.scheduled_date',
      's.window_start',
      's.window_end',
      's.notes',
      's.internal_notes',
      's.updated_at',
      't.name as tech_full_name',
      'c.first_name as cust_first_name',
      'c.first_name',
      'c.last_name',
      db.raw('COALESCE(s.service_address_line1, c.address_line1) as address_line1'),
      db.raw(`${stampedLine2Sql('s', 'c')} as address_line2`),
      db.raw('COALESCE(s.service_address_city, c.city) as city'),
      db.raw('COALESCE(s.service_address_state, c.state) as state'),
      db.raw('COALESCE(s.service_address_zip, c.zip) as zip'),
      ...visitHold.heldColumn('s.')
    );

  if (!row) return null;
  const scheduledDate = dateOnly(row.scheduled_date);
  const boardVisible = scheduledDate === etDateString()
    && !BOARD_HIDDEN_STATUSES.includes(row.status)
    && !visitHold.rowIsHeld(row);

  return {
    job_id: row.job_id,
    customer_id: row.customer_id,
    cust_first_name: row.cust_first_name,
    customer_name: customerDisplayName(row),
    address: addressFromRow(row),
    lat: row.lat == null ? null : Number(row.lat),
    lng: row.lng == null ? null : Number(row.lng),
    status: row.status,
    from_status: row.status,
    tech_id: row.tech_id,
    tech_full_name: row.tech_full_name,
    service_type: row.service_type,
    scheduled_date: scheduledDate,
    window_start: row.window_start,
    window_end: row.window_end,
    notes: row.notes,
    internal_notes: row.internal_notes,
    transitioned_by: actorId || null,
    updated_at: row.updated_at,
    board_visible: boardVisible,
  };
}

function emitScopedHoldJobUpdate(io, payload, previousTechnicianId) {
  const { techRoom, technicianRoomsLive } = require('../sockets/tech-rooms');
  const techPing = { job_id: payload.job_id, status: payload.status, tech_id: payload.tech_id || null };
  const targetTechs = new Set([payload.tech_id, previousTechnicianId].filter(Boolean).map(String));
  const sockets = io.sockets?.sockets?.values?.();
  if (sockets) {
    for (const socket of sockets) {
      if (socket?.disconnected) continue;
      if (socket.userType === 'admin') socket.emit(ADMIN_EVENT, payload);
      else if (socket.userType === 'technician' && targetTechs.has(String(socket.userId))) socket.emit(ADMIN_EVENT, techPing);
    }
    return;
  }
  if (technicianRoomsLive()) io.to(ADMIN_ROOM).emit(ADMIN_EVENT, payload);
  for (const id of targetTechs) io.to(techRoom(id)).emit(ADMIN_EVENT, techPing);
}

// `previousTechnicianId`: the technician who held the visit before this change
// (null = it was unassigned). A caller that reassigns passes it so the old
// technician's own screen hears the stop left. Left out (undefined), the emit
// point cannot tell, so with GATE_TECH_LOGIN_PRIVACY on every other connected
// technician room gets a ping with no payload (sockets/tech-rooms.js).
async function emitDispatchJobUpdate({ jobId, actorId, previousDate, previousTechnicianId, qualityDates = null, verifiedAdminsOnly = false }) {
  const payload = await buildDispatchJobUpdatePayload(jobId, actorId);
  if (!payload) return null;

  const io = getIo();
  if (!io) {
    logger.warn('[dispatch-assignment] io not initialized; skipping dispatch:job_update');
  } else if (verifiedAdminsOnly) {
    emitScopedHoldJobUpdate(io, payload, previousTechnicianId);
  } else {
    io.to(ADMIN_ROOM).emit(ADMIN_EVENT, payload);
    // GATE_TECH_LOGIN_PRIVACY: ADMIN_ROOM is office-only with the gate on. The
    // technician(s) on the visit get ids and status only, no customer data.
    pingTechnicianRooms(io, ADMIN_EVENT, {
      payload: { job_id: payload.job_id, status: payload.status, tech_id: payload.tech_id || null },
      techIds: [payload.tech_id, previousTechnicianId],
      pingOthers: previousTechnicianId === undefined,
    });
  }
  // Publish the job payload before doing additional reads so measurement
  // latency cannot delay an older board update behind a newer one.
  //
  // `qualityDates`: a caller that mutates a BATCH of rows passes one Set
  // here and calls flushDispatchQualityDates once after its loop. With the
  // quality gates on, each refresh repairs and remeasures whole routes, so
  // a 100-row bulk action refreshing per row would run ~100 near-duplicate
  // passes serially and could time out the response after the schedule rows
  // already committed. Single-row callers keep the inline refresh.
  if (qualityDates) {
    for (const date of [previousDate, payload.scheduled_date]) if (date) qualityDates.add(date);
    return payload;
  }
  await require('./scheduling/quality-after-change').refreshScheduleQualityAfterChange({
    jobId, dates: [previousDate, payload.scheduled_date],
  });
  return payload;
}

// One refresh for every date a batch touched. No-op for an empty set (the
// gates are dark, or nothing moved), and it never rejects — the refresh
// reports its own failures, and the batch has already committed.
async function flushDispatchQualityDates(qualityDates) {
  const dates = [...(qualityDates || [])].filter(Boolean);
  if (!dates.length) return null;
  // A flushed set is spent: a request that shares one Set between the
  // rebooker, a series-effects pass and its own final flush must not refresh
  // the same dates twice (codex #4295 r2 P2).
  if (typeof qualityDates.clear === 'function') qualityDates.clear();
  return require('./scheduling/quality-after-change').refreshScheduleQualityAfterChange({ dates });
}

// The columns a job's own block is read from (window-rules rowBlockMinutes):
// what the shift check judges, and what the assignment write then pins.
const SHIFT_BLOCK_COLUMNS = ['window_start', 'window_end', 'estimated_duration_minutes'];

async function loadCapabilityWarningsWithAddons(conn, jobId, job, newTechId) {
  if (!newTechId || (job.technician_id || null) === newTechId) return [];
  let addonRows = [];
  try {
    const queryAddonRows = (c) => c('scheduled_service_addons')
      .where({ scheduled_service_id: jobId })
      .select('service_name as service_type', 'service_id');
    addonRows = conn.isTransaction && typeof conn.transaction === 'function'
      ? await conn.transaction((sp) => queryAddonRows(sp))
      : await queryAddonRows(conn);
  } catch {
    addonRows = [];
  }
  return require('./technician-eligibility').capabilityOffWarningsFor(
    newTechId,
    [job, ...(Array.isArray(addonRows) ? addonRows : [])],
    { conn },
  );
}

async function autoResolveStaleTechLateAlerts(trx, { jobId, fromTechId, newTechId, actorId }) {
  if (!fromTechId || String(fromTechId) === String(newTechId || '')) return;
  try {
    const run = async (c) => {
      const dispatchAlerts = require('./dispatch-alerts');
      const staleLate = await c('dispatch_alerts')
        .where({ type: 'tech_late', job_id: jobId, tech_id: fromTechId })
        .whereNull('resolved_at')
        .select('id');
      for (const { id } of staleLate) {
        await dispatchAlerts.resolveAlert({ id, resolvedBy: actorId, trx: c, auto: true });
      }
    };
    if (trx.isTransaction && typeof trx.transaction === 'function') {
      await trx.transaction((sp) => run(sp));
    } else {
      await run(trx);
    }
  } catch (err) {
    // Minimal scheduling test DBs omit dispatch_alerts (42P01) or full chain builders.
    if (err && err.code === '42P01') return;
    logger.warn(`[dispatch-assignment] stale tech_late auto-resolve skipped for ${jobId}: ${err.message}`);
  }
}

async function assignDispatchJob({ jobId, technicianId, actorId, emit = true, trx = null, skipVisitSeam = false, expectTechnicianId, noticeSnapshot = null, noticeActorId, noticePrevious = null, place, shiftHours } = {}) {
  if (!jobId) throw httpError(400, 'jobId is required');
  if (technicianId === undefined) throw httpError(400, 'technicianId required');
  if (technicianId !== null && typeof technicianId !== 'string') {
    throw httpError(400, 'technicianId must be a UUID string or null');
  }
  const newTechId = technicianId || null;
  const conn = trx || db;

  const job = await conn('scheduled_services').where({ id: jobId }).first();
  if (!job) throw httpError(404, 'Job not found');
  if (TERMINAL_STATUSES.includes(job.status)) {
    throw httpError(409, `Cannot reassign a ${job.status} job`);
  }
  // Planned-baseline fence (codex #3609 local audit): a caller that planned
  // this reassignment from an earlier read (the unit mover's locked plan)
  // passes the technician it expected to find; a newer operator assignment
  // must not be overwritten with the older plan. The in-trx CAS below then
  // pins that same baseline through the locks.
  if (expectTechnicianId !== undefined && (job.technician_id || null) !== (expectTechnicianId || null)) {
    throw Object.assign(httpError(409, 'Job was reassigned concurrently - the planned technician is stale'), { code: 'ASSIGNMENT_STALE' });
  }

  // Save-time eligibility (422 TECH_NOT_ASSIGNABLE): a stale board that still
  // offers a tech who has since gone prospective/inactive/office-only, or one
  // marked out for this job's date (technician_absences), cannot complete
  // the assignment.
  // Read on the CALLER'S connection (its trx when it hands one in): a read
  // on the plain pool from inside a caller-owned transaction would check out
  // a second connection per call and, under a saturated pool, wait on the
  // very transaction holding the first (pre-push auditor P1 on #4678). The
  // FOR SHARE this takes inside a trx no longer orders against anything:
  // tech-out's mark-out holds only the tech-day fence and never locks the
  // technician row. The authoritative, locked re-check still runs after the
  // fence inside applyAssignment.
  //
  // `noticeSnapshot?.date`: a caller whose SAME transaction is about to move
  // the visit to a new date (the edit modal: tech + date in one save) passes
  // that destination date here, so eligibility is checked against the day
  // the tech will actually be on, not the row's stale stored date. Falls
  // back to the row's own date when no snapshot date is given.
  const eligibilityDate = dateOnly(noticeSnapshot?.date) || dateOnly(job.scheduled_date);
  const tech = newTechId ? await assertAssignableTechnician(newTechId, { conn, date: eligibilityDate }) : null;
  const capabilityLines = await loadCapabilityWarningsWithAddons(conn, jobId, job, newTechId);

  if ((job.technician_id || null) === newTechId) {
    return {
      job: { ...job, technician_id: newTechId },
      technicianName: tech?.name || null,
      changed: false,
    };
  }

  const fromTechId = job.technician_id || null;
  let updatedRow;
  const applyAssignment = async (assignmentTrx) => {
    // Tech-day membership fence (scheduling/tech-day-lock.js): reassignment
    // moves the stop between two tech-days on the same date — the nightly
    // reorder's membership read is only safe against writers holding the
    // same 'slot-reserve' lock. Date key comes from Postgres itself
    // (to_char) so it collides with the other holders' keys regardless of
    // how the driver parses DATE columns. route_order: null drops the OLD
    // tech's sequence number — consumers append NULLs last; carrying the
    // stale number would interleave it into the new tech's run.
    //
    // Read BEFORE the re-checked eligibility assert below so that assert can
    // thread this same date into its technician_absences check (a tech
    // marked out for the job's actual day cannot receive it here either).
    const { lockTechDays } = require('./scheduling/tech-day-lock');
    const dayRow = await assignmentTrx('scheduled_services')
      .where({ id: jobId })
      .first(assignmentTrx.raw("to_char(scheduled_date, 'YYYY-MM-DD') as day"), ...SHIFT_BLOCK_COLUMNS);
    if (dayRow?.day) {
      await lockTechDays(assignmentTrx, [
        { techId: fromTechId, date: dayRow.day },
        { techId: newTechId, date: dayRow.day },
      ]);
    }
    // Re-checked FOR SHARE on the writing trx, AFTER the fence: a Team-tab
    // offboarding or field-eligibility removal (FOR UPDATE) cannot slip
    // between the read above and this commit, and a mark-out that committed
    // while we waited on the fence is seen here (tech-out's mark-out takes
    // the fence and never the technician row, so there is no order to keep).
    //
    // Same noticeSnapshot?.date override as the pre-check above: the locked
    // re-check must agree with the pre-check on which day is authoritative,
    // or a caller moving the date could pass the pre-check against the new
    // day and then get silently re-checked against the old one here.
    //
    // Shift hours (GATE_TECH_SHIFT_HOURS, D4): `shiftHours` is passed by an
    // AUTOMATIC assignment only (a grouped stop's unit move that the office
    // did not start). The same re-check then also refuses a technician whose
    // shift that day does not hold the job's own block, as the row has it now
    // (422 TECH_NOT_ASSIGNABLE with `outsideShift`). The write below pins that
    // block, so an edit of the hours or the length that landed after the day
    // read above is a concurrent change, never an unjudged assignment. Office
    // paths never pass it. Not passed, or with the gate off: nothing is
    // judged, no hours are read and nothing more is pinned (the day read
    // returns the row's three block columns either way).
    const shiftBlock = shiftHours && techShiftHoursLive() ? dayRow : null;
    if (newTechId) {
      await assertAssignableTechnician(newTechId, {
        conn: assignmentTrx, date: dateOnly(noticeSnapshot?.date) || dayRow?.day,
        hours: shiftBlock ? require('./scheduling/window-rules').rowBlockMinutes(shiftBlock) : undefined,
      });
    }
    // CAS on the PRE-LOCK tech + day (uncapped audit r29 P1): job and
    // fromTechId were read before the advisory locks, so a writer that
    // committed while we waited may have already assigned this job (its
    // fresh route_order must NOT be cleared by our stale no-op) or moved it
    // to a third tech/day whose fence we never took. A miss below is a
    // conflict, never a silent apply.
    const rows = await assignmentTrx('scheduled_services')
      .where({ id: jobId })
      .whereNotIn('status', TERMINAL_STATUSES)
      .whereRaw('technician_id IS NOT DISTINCT FROM ?', [fromTechId])
      .modify((q) => { if (dayRow?.day) q.whereRaw("to_char(scheduled_date, 'YYYY-MM-DD') = ?", [dayRow.day]); })
      .modify((q) => { if (shiftBlock) SHIFT_BLOCK_COLUMNS.forEach((column) => q.whereRaw('?? IS NOT DISTINCT FROM ?', [column, shiftBlock[column] ?? null])); })
      .update({ technician_id: newTechId, route_order: null, updated_at: assignmentTrx.fn.now() })
      .returning('*');
    if (rows.length === 0) {
      const live = await assignmentTrx('scheduled_services')
        .where({ id: jobId })
        .first('status');
      if (!live || TERMINAL_STATUSES.includes(live.status)) {
        throw Object.assign(new Error('terminal status race'), { code: TERMINAL_RACE });
      }
      throw Object.assign(new Error('assignment race'), { code: ASSIGNMENT_RACE });
    }
    updatedRow = rows[0];

    if (!fromTechId && newTechId) {
      await require('./dispatch-alerts').autoResolveUnassignedAlertsForJob({ jobId, resolvedBy: actorId, trx: assignmentTrx });
    }
    await autoResolveStaleTechLateAlerts(assignmentTrx, { jobId, fromTechId, newTechId, actorId });
    // Route check on saves: the update above dropped the old stop
    // number; an office board assign (`place: true`, only PUT /jobs/:id/assign)
    // numbers the visit on the new technician's day in this same transaction,
    // under the fences taken above (the advisory lock re-enters in one
    // session). Other callers write their own route_order and never place.
    // Gate off: touches nothing. Never throws; stop numbers only.
    if (place === true && newTechId) await require('./scheduling/staff-save-route-check').placeAssignedVisit(assignmentTrx, { serviceId: jobId });
    await require('./scheduling/same-hour-tie-order').reconcileSameHourTiesAfterReassign(assignmentTrx, { dayRow, fromTechId, newTechId });
  };

  try {
    if (trx) await applyAssignment(trx);
    else await db.transaction(applyAssignment);
  } catch (err) {
    if (err && err.code === TERMINAL_RACE) {
      throw httpError(409, 'Cannot reassign - job transitioned to a terminal state concurrently');
    }
    if (err && err.code === ASSIGNMENT_RACE) {
      throw httpError(409, 'Job was reassigned or rescheduled concurrently - reload and retry');
    }
    throw err;
  }

  // Tech-facing notice (tech-visit-notifications.js): the previous holder
  // hears the stop left their route, the new one hears it arrived. Runs after
  // the outermost commit, best-effort; silent for the actor's own move, for a
  // non-assignable recipient, and while GATE_TECH_VISIT_NOTIFICATIONS is off.
  // `noticeSnapshot`: a caller whose SAME transaction also rewrites the
  // schedule after this call (the edit modal: tech + date in one save)
  // passes the final date/window it is about to write, so the new tech's
  // card names the schedule that will commit, not the row as it stood here.
  // `noticeActorId`: who the CARD names when that is not the staff row in
  // `actorId` — a customer moving a grouped stop online (visit-groups).
  // `actorId` also stamps dispatch_alerts.resolved_by and the broadcast, so
  // a system label must never ride it (codex r9 P2).
  const rowSnapshot = { date: updatedRow.scheduled_date, windowStart: updatedRow.window_start, windowEnd: updatedRow.window_end };
  const overrides = Object.fromEntries(Object.entries(noticeSnapshot || {}).filter(([, v]) => v !== undefined));
  void require('./tech-visit-notifications').notifyAssignmentChange({
    visitId: jobId, fromTechId, toTechId: newTechId, actorId: noticeActorId === undefined ? actorId : noticeActorId, trx,
    snapshot: { ...rowSnapshot, ...overrides },
    // The card's previous day, so a move off today/tomorrow stays a
    // today/tomorrow change: a caller whose row ALREADY moved names the old
    // slot (noticePrevious — a grouped unit move); a same-save schedule change
    // (noticeSnapshot) moves the visit off the row's slot (Codex #5783/#5786).
    previous: noticePrevious || (Object.keys(overrides).length ? rowSnapshot : null),
  });
  recordTechnicianAssignmentAudit({ jobId, fromTechId, newTechId, actorId, trx });
  // Work days (GATE_TECH_WORK_DAYS): an office assignment or board drag onto a
  // day the technician does not work is allowed; the result carries one plain
  // warning line for the route to return. Gate off: no read, no `warnings` key.
  // Shift hours (GATE_TECH_SHIFT_HOURS): on a day the technician works, the same
  // read says when the shift does not hold the visit (dayWarningFor). The visit is
  // the row the write returned, with the day and the hours the caller's same
  // transaction is about to write (`noticeSnapshot`): an edit of the day, the hours or
  // the length that landed before this write is in the line. An unassign asks nothing.
  const landed = { ...rowSnapshot, ...overrides };
  const dayLine = newTechId
    ? await require('./technician-eligibility').dayWarningFor(newTechId, dateOnly(noticeSnapshot?.date) || dateOnly(updatedRow.scheduled_date), {
      conn, block: { window_start: landed.windowStart, window_end: landed.windowEnd, estimated_duration_minutes: updatedRow.estimated_duration_minutes },
    })
    : null;
  const assignWarnings = [dayLine, ...capabilityLines].filter(Boolean);

  if (emit) {
    const emitUpdate = () => emitDispatchJobUpdate({ jobId, actorId, previousTechnicianId: fromTechId })
      .catch((err) => logger.error(`[dispatch-assignment] broadcast failed for ${jobId}: ${err.message}`));
    // Hooks wait for the OUTERMOST commit — a savepoint's own promise
    // resolves at savepoint release (codex #3590 r14).
    const { commitPromiseOf } = require('../utils/trx-commit-promise');
    const commitPromise = commitPromiseOf(trx);
    if (commitPromise) {
      commitPromise.then(emitUpdate).catch((err) => logger.error(`[dispatch-assignment] transaction failed before broadcast for ${jobId}: ${err.message}`));
    } else await emitUpdate();
  }

  // Visit-group seam (visit-group-scope.md §2, rev-5 item 6): the visit
  // owns the technician — a routine single-row reassignment that now
  // conflicts with its visit's tech detaches the row (full visit-level
  // assignment lands with the grouped route card PR). Best-effort,
  // post-commit; skipped inside a caller trx (uncommitted row invisible
  // to the helper's own transaction) — those callers re-run assignment
  // through this writer on commit paths that matter.
  const runVisitSeam = () => require('./visit-groups').handleChildStopChanged(jobId)
    .catch((vgErr) => logger.warn(`[dispatch-assignment] visit-group seam failed for ${jobId}: ${vgErr.message}`));
  // skipVisitSeam (codex #3609 r16): the unit mover re-points EVERY member
  // and the parent itself, then runs the seam once per member after the
  // retarget — a per-row seam here would observe a half-reassigned visit
  // (mixed technicians) and detach the first sibling for good.
  // Assignment-only cohort repair (codex #3609 on-merge r2): fixing a
  // straggler's technician changes no slot, so no handleReschedule
  // finalizer runs — without this, a repaired stop's retained reminder
  // hold outlived the fix until the 24h TTL. The shared verified release
  // (one-stop + parent-tuple checks inside) is a no-op when no hold or an
  // unrepaired cohort exists. Best-effort, post-commit.
  const runHoldRepair = () => require('./appointment-reminders').releaseMoveHoldIfRepaired(jobId)
    .catch((hrErr) => logger.warn(`[dispatch-assignment] move-hold repair check failed for ${jobId}: ${hrErr.message}`));
  const seamCommitPromise = skipVisitSeam ? null : require('../utils/trx-commit-promise').commitPromiseOf(trx);
  if (skipVisitSeam) {
    // no seam — the caller owns it (the unit mover's own finalizers run)
  } else if (seamCommitPromise) {
    // Transactional callers (admin-schedule assign) — run after THEIR
    // outermost commit, same pattern as the broadcast above (codex #3590
    // r4: the canonical schedule-assignment route always passes a trx;
    // r14: savepoint callers hook the enclosing transaction).
    seamCommitPromise.then(runVisitSeam).then(runHoldRepair).catch(() => {});
  } else {
    await runVisitSeam();
    await runHoldRepair();
  }

  return {
    job: updatedRow,
    technicianName: tech?.name || null,
    changed: true,
    ...(assignWarnings.length ? { warnings: assignWarnings } : {}),
    // The job-type lines alone, for a caller that warns for some visits itself
    // (assignScheduleJobs' series siblings). Gate off: [] and no key.
    ...(capabilityLines.length ? { capabilityWarnings: capabilityLines } : {}),
  };
}

function recordTechnicianAssignmentAudit({ jobId, fromTechId, newTechId, actorId, trx }) {
  const write = () => require('./audit-log').auditDispatchTechnicianAssigned({
    actor_id: actorId || null,
    service_id: jobId,
    from_technician_id: fromTechId || null,
    to_technician_id: newTechId || null,
  });
  const commitPromise = require('../utils/trx-commit-promise').commitPromiseOf(trx);
  if (commitPromise) commitPromise.then(write).catch(() => {});
  else void write();
}

module.exports = {
  assignDispatchJob,
  emitDispatchJobUpdate,
  flushDispatchQualityDates,
  buildDispatchJobUpdatePayload,
  _test: {
    dateOnly,
    addressFromRow,
    customerDisplayName,
  },
};
