/**
 * Equipment Maintenance & Fleet Tracking Service
 *
 * Handles maintenance scheduling, cost analysis,
 * and alert generation for the Waves equipment fleet.
 */
const db = require('../models/db');
const logger = require('./logger');
const { v4: uuidv4 } = require('uuid');
const { etDateString, etYearStart, etCalendarDaysUntil, etCalendarDayOf, addETDays, parseETDateTime } = require('../utils/datetime-et');
const { recordAuditEvent } = require('./audit-log');
const { truckUse, oneTruck } = require('./vehicle-mileage');
const { addDateOnlyDays, addMonthsSameDay, validDateOnly } = require('../utils/date-only');

// Overdue or due soon, by date, miles or hours, whichever comes first. `current_miles` and
// `current_hours` are the equipment's own readings. `nearest` is the reading that says so: { unit, left }.
function dueStateOf({ next_due_at: at, next_due_miles: miles, next_due_hours: hours, notify_days_before: notice, current_miles: milesNow, current_hours: hoursNow }) {
  const due = [
    ['days', at ? etCalendarDaysUntil(at) : Infinity, notice || 7],
    ['miles', miles && milesNow ? miles - milesNow : Infinity, 500],
    ['hours', hours && hoursNow ? parseFloat(hours) - parseFloat(hoursNow) : Infinity, 10],
  ].filter(([, left, soon]) => left <= soon).sort((a, b) => a[1] / a[2] - b[1] / b[2]);
  const nearest = due.length ? { unit: due[0][0], left: due[0][1] } : null;
  const isOverdue = Boolean(nearest) && nearest.left <= 0;
  return { isOverdue, isDueSoon: Boolean(nearest) && !isOverdue, nearest };
}

// The service one truck is due for, as its technician reads it: [{ task, unit, left }], the most urgent first.
async function servicesDueOn(equipmentId, conn = db) {
  const schedules = await conn('maintenance_schedules')
    .join('equipment', 'maintenance_schedules.equipment_id', 'equipment.id')
    .where({ 'maintenance_schedules.is_active': true, 'equipment.id': equipmentId })
    .orderBy('maintenance_schedules.task_name')
    .select('maintenance_schedules.*', 'equipment.current_miles', 'equipment.current_hours');
  return schedules.map((schedule) => ({ task: schedule.task_name, ...dueStateOf(schedule).nearest }))
    .filter(({ unit }) => unit)
    .sort((a, b) => Number(a.left > 0) - Number(b.left > 0));
}

// ─── Nightly Maintenance Check ───────────────────────────────────
/**
 * Check all active maintenance schedules and flag overdue items.
 * Called nightly by equipment-crons.js.
 */
async function checkMaintenanceDue(now = new Date()) {
  const tag = '[equipment-maintenance] checkMaintenanceDue';
  try {
    const schedules = await db('maintenance_schedules')
      .join('equipment', 'maintenance_schedules.equipment_id', 'equipment.id')
      .where('maintenance_schedules.is_active', true)
      .whereIn('equipment.status', ['active', 'maintenance', 'in_service'])
      .select(
        'maintenance_schedules.*',
        'equipment.name as equipment_name',
        'equipment.asset_tag',
        'equipment.current_miles',
        'equipment.current_hours',
        'equipment.category'
      );

    // Due dates are ET calendar days; the server clock is UTC, which put
    // "today" a day ahead from 8 PM ET (operations audit OP-15).
    const today = etDateString();
    let overdueCount = 0;
    let dueSoonCount = 0;
    const openBefore = new Set(await db('maintenance_alerts').whereIn('status', ['new', 'acknowledged']).pluck('id'));
    const due = [];

    for (const schedule of schedules) {
      const { isOverdue, isDueSoon } = dueStateOf(schedule);

      // Update overdue flag
      if (isOverdue !== schedule.is_overdue) {
        await db('maintenance_schedules')
          .where('id', schedule.id)
          .update({ is_overdue: isOverdue, updated_at: db.fn.now() });
      }

      // Generate alerts
      if (isOverdue) {
        overdueCount++;
        due.push({ alert: await generateMaintenanceAlert(schedule, true), schedule, isOverdue });
      } else if (isDueSoon) {
        dueSoonCount++;
        due.push({ alert: await generateMaintenanceAlert(schedule, false), schedule, isOverdue });
      }
    }

    const wasOpen = ({ alert }) => openBefore.has(alert.id);
    await require('./service-due-bell').noteServiceDue(due.filter((item) => !wasOpen(item)), due.filter(wasOpen), now);

    // Check for follow-ups due
    const followUps = await db('maintenance_records')
      .where('follow_up_needed', true)
      .where('follow_up_date', '<=', today)
      .whereNotExists(function () {
        this.select('id').from('maintenance_alerts')
          .whereRaw('maintenance_alerts.equipment_id = maintenance_records.equipment_id')
          .where('alert_type', 'follow_up_due')
          .where('status', 'new')
          .whereRaw("maintenance_alerts.title LIKE '%' || maintenance_records.task_name || '%'");
      });

    for (const fu of followUps) {
      const equipment = await db('equipment').where('id', fu.equipment_id).first();
      if (equipment) {
        await db('maintenance_alerts').insert({
          id: uuidv4(),
          equipment_id: fu.equipment_id,
          alert_type: 'follow_up_due',
          severity: 'medium',
          title: `Follow-up Due: ${fu.task_name} — ${equipment.name} ${equipment.asset_tag || ''}`.trim(),
          description: followUpText(fu),
          status: 'new',
          created_at: db.fn.now(),
          updated_at: db.fn.now(),
        });
      }
    }

    logger.info(`${tag} Complete: ${overdueCount} overdue, ${dueSoonCount} due soon, ${followUps.length} follow-ups`);
    return { overdueCount, dueSoonCount, followUpCount: followUps.length };
  } catch (err) {
    logger.error(`${tag} Error:`, err);
    throw err;
  }
}

// ─── Record Maintenance ──────────────────────────────────────────
// The day the work was done, and the moment to store. Work logged for today keeps the clock time;
// a past day is stored at noon ET, so no time zone moves it to the day before.
function serviceDay(performedAt) {
  const today = etDateString();
  if (!performedAt) return { day: today, at: db.fn.now() };
  const parsed = Number.isNaN(new Date(performedAt).getTime()) ? null : etCalendarDayOf(performedAt);
  const problem = !validDateOnly(parsed) ? 'The service date is not a real date' : parsed > today ? 'The service date is in the future' : null;
  if (problem) throw Object.assign(new Error(problem), { isOperational: true, statusCode: 400 });
  return { day: parsed, at: parsed === today ? db.fn.now() : parseETDateTime(`${parsed}T12:00`) };
}

// When a task is due again, counted from the day it was done. Work logged for today with no reading
// uses the one on file; past work with no reading has no mile or hour point, only its date.
function nextDueAfter(schedule, day, equipment, { miles, hours }) {
  const reading = (given, onFile) => Number(given || (day === etDateString() && onFile) || 0);
  const milesDone = reading(miles, equipment?.current_miles);
  const hoursDone = reading(hours, equipment?.current_hours);
  const due = {};
  if (milesDone) due.last_performed_miles = Math.trunc(milesDone);
  if (hoursDone) due.last_performed_hours = hoursDone;
  if (schedule.interval_days) due.next_due_at = addDateOnlyDays(day, schedule.interval_days);
  else if (schedule.interval_months) due.next_due_at = addMonthsSameDay(day, schedule.interval_months);
  if (schedule.interval_miles) due.next_due_miles = milesDone ? Math.trunc(milesDone) + schedule.interval_miles : null;
  if (schedule.interval_hours) due.next_due_hours = hoursDone ? hoursDone + schedule.interval_hours : null;
  return due;
}

// The item's readings before an entry, so deleting the entry can put them back.
async function keepReadings(recordId, equipmentId) {
  const metadata = await db('equipment').where('id', equipmentId).first('current_miles', 'current_hours');
  await recordAuditEvent({ actor_type: 'system', action: 'service_entry_readings', resource_type: 'maintenance_records', resource_id: recordId, metadata });
}

// The schedule an entry counts for: the one picked, or the item's one schedule with the task's very
// name (owner 2026-12-30). Null is a person's "None" and stands. Two of one name could be either, so neither.
async function scheduleFor(equipmentId, picked, taskName) {
  if (picked !== undefined) return picked;
  const ids = await db('maintenance_schedules').where({ equipment_id: equipmentId, is_active: true })
    .whereRaw('LOWER(TRIM(task_name)) = LOWER(TRIM(?))', [String(taskName || '')]).limit(2).pluck('id');
  return ids.length === 1 ? ids[0] : null;
}

/**
 * Record a completed maintenance event, update schedule, update equipment condition.
 */
async function recordMaintenance({
  equipmentId, scheduleId: pickedSchedule, maintenanceType, taskName, description,
  performedBy, performedAt, vendorName, milesAtService, hoursAtService,
  conditionBefore, conditionAfter, partsCost = 0, laborCost = 0,
  vendorCost = 0, partsUsed, downtimeHours = 0, followUpNeeded = false,
  followUpNotes, followUpDate, warrantyClaim = false, receiptUrl,
}) {
  const tag = '[equipment-maintenance] recordMaintenance';
  try {
    const { day, at } = serviceDay(performedAt);
    const totalCost = parseFloat(partsCost || 0) + parseFloat(laborCost || 0) + parseFloat(vendorCost || 0);
    const scheduleId = await scheduleFor(equipmentId, pickedSchedule, taskName);
    const recordId = uuidv4();
    const [inserted] = await db('maintenance_records').insert({
      id: recordId,
      equipment_id: equipmentId,
      schedule_id: scheduleId || null,
      maintenance_type: maintenanceType || 'scheduled',
      task_name: taskName,
      description: description || null,
      performed_at: at,
      performed_by: performedBy || null,
      vendor_name: vendorName || null,
      miles_at_service: milesAtService || null,
      hours_at_service: hoursAtService || null,
      condition_before: conditionBefore || null,
      condition_after: conditionAfter || null,
      parts_cost: partsCost || 0,
      labor_cost: laborCost || 0,
      vendor_cost: vendorCost || 0,
      total_cost: totalCost,
      receipt_url: receiptUrl || null,
      downtime_hours: downtimeHours || 0,
      equipment_was_down: downtimeHours > 0,
      parts_used: partsUsed ? JSON.stringify(partsUsed) : null,
      follow_up_needed: followUpNeeded,
      follow_up_notes: followUpNotes || null,
      follow_up_date: followUpDate || null,
      warranty_claim: warrantyClaim,
      warranty_claim_status: warrantyClaim ? 'submitted' : null,
      created_at: db.fn.now(), updated_at: db.fn.now(),
    }).returning('*');
    await keepReadings(recordId, equipmentId);

    // Update equipment condition
    const equipmentUpdates = { updated_at: db.fn.now() };
    if (conditionAfter) equipmentUpdates.condition_rating = conditionAfter;
    // Work logged late carries an older reading: the truck's miles never go down for it.
    if (milesAtService) equipmentUpdates.current_miles = db.raw('GREATEST(COALESCE(current_miles, 0), ?::int)', [parseInt(milesAtService, 10)]);
    // Hours too, but a reading taken today stands as typed: a new engine starts again at zero.
    if (hoursAtService) equipmentUpdates.current_hours = day === etDateString() ? hoursAtService : db.raw('GREATEST(COALESCE(current_hours, 0), ?::numeric)', [hoursAtService]);
    await db('equipment').where('id', equipmentId).update(equipmentUpdates);

    // Update schedule if linked
    if (scheduleId) {
      const schedule = await db('maintenance_schedules').where('id', scheduleId).first();
      // An older job logged after a newer one is history: it never moves the due point back.
      if (schedule && !(schedule.last_performed_at && etCalendarDayOf(schedule.last_performed_at) > day)) {
        const equipment = await db('equipment').where('id', equipmentId).first();
        const scheduleUpdates = {
          last_performed_at: at,
          last_performed_by: performedBy || null,
          updated_at: db.fn.now(),
          ...nextDueAfter(schedule, day, equipment, { miles: milesAtService, hours: hoursAtService }),
        };
        // Past work can already be due again.
        scheduleUpdates.is_overdue = dueStateOf({ ...equipment, ...schedule, ...scheduleUpdates }).isOverdue;

        await db('maintenance_schedules').where('id', scheduleId).update(scheduleUpdates);

        // Resolve any related alerts, unless the task is still overdue
        await db('maintenance_alerts')
          .where('schedule_id', scheduleId)
          .whereIn('status', scheduleUpdates.is_overdue ? [] : ['new', 'acknowledged'])
          .update({
            status: 'resolved',
            resolved_at: db.fn.now(),
            resolved_by: performedBy || 'system',
            updated_at: db.fn.now(),
          });
      }
    }

    // Log downtime if equipment was down
    if (downtimeHours > 0) {
      await db('equipment_downtime_log').insert({
        id: uuidv4(),
        equipment_id: equipmentId,
        maintenance_record_id: recordId,
        reason: taskName,
        started_at: db.fn.now(),
        ended_at: db.fn.now(),
        duration_hours: downtimeHours,
        created_at: db.fn.now(),
        updated_at: db.fn.now(),
      });
    }

    logger.info(`${tag} Recorded: ${taskName} on ${equipmentId}, cost: $${totalCost}`);
    return inserted;
  } catch (err) {
    logger.error(`${tag} Error:`, err);
    throw err;
  }
}

// ─── Edit and delete a service entry ────────────────────────────
// The entry's columns by the name the form sends. An edit saves only the names it was sent.
const ENTRY_COLUMNS = {
  scheduleId: 'schedule_id', maintenanceType: 'maintenance_type', taskName: 'task_name', description: 'description',
  performedBy: 'performed_by', vendorName: 'vendor_name', milesAtService: 'miles_at_service', hoursAtService: 'hours_at_service',
  partsCost: 'parts_cost', laborCost: 'labor_cost', vendorCost: 'vendor_cost', downtimeHours: 'downtime_hours',
  followUpNeeded: 'follow_up_needed', followUpNotes: 'follow_up_notes', followUpDate: 'follow_up_date', warrantyClaim: 'warranty_claim',
};
const refuse = (message, statusCode = 400) => { throw Object.assign(new Error(message), { isOperational: true, statusCode }); };

function entryChanges(entry, body) {
  const sent = Object.keys(ENTRY_COLUMNS).filter((key) => body[key] !== undefined);
  const changes = Object.fromEntries(sent.map((key) => [ENTRY_COLUMNS[key], body[key]]));
  if (changes.task_name !== undefined && !String(changes.task_name || '').trim()) refuse('Task is required');
  if (body.performedAt) {
    const { day, at } = serviceDay(body.performedAt);
    // The same day keeps the clock time it was logged with.
    if (day !== etCalendarDayOf(entry.performed_at)) changes.performed_at = at;
  }
  const after = { ...entry, ...changes };
  changes.total_cost = ['parts_cost', 'labor_cost', 'vendor_cost'].reduce((sum, key) => sum + (parseFloat(after[key]) || 0), 0);
  changes.equipment_was_down = Number(after.downtime_hours) > 0;
  if (Boolean(after.warranty_claim) !== Boolean(entry.warranty_claim)) changes.warranty_claim_status = after.warranty_claim ? 'submitted' : null;
  return changes;
}

// The task's last-done and next-due points, counted again from the newest entry left on it.
// `day` is the latest day the changed entry stood on: a task done after that is not its doing.
// With no entry left, the task is due from that day. `cleared` says which readings the office just took off which entry.
async function recountSchedule(trx, scheduleId, day, cleared = {}) {
  const schedule = await trx('maintenance_schedules').where({ id: scheduleId }).forUpdate().first();
  if (!schedule || (schedule.last_performed_at && etCalendarDayOf(schedule.last_performed_at) > day)) return;
  const equipment = await trx('equipment').where({ id: schedule.equipment_id }).first();
  const newest = await trx('maintenance_records').where({ schedule_id: scheduleId }).orderBy([{ column: 'performed_at', order: 'desc' }, { column: 'created_at', order: 'desc' }]).first();
  const updates = { last_performed_at: null, last_performed_by: null, last_performed_miles: null, last_performed_hours: null, next_due_at: day, next_due_miles: null, next_due_hours: null };
  if (newest) {
    // An entry logged without a reading counted from the one on file that day: keep that count, or find it again.
    const counted = schedule.last_performed_at && new Date(schedule.last_performed_at).getTime() === new Date(newest.performed_at).getTime() ? schedule : {};
    const sameDay = etCalendarDayOf(newest.created_at) === etCalendarDayOf(newest.performed_at);
    const [miles, hours] = await Promise.all([['miles', 'current_miles'], ['hours', 'current_hours']].map(async ([unit, column]) => newest[`${unit}_at_service`]
      || (!(cleared[unit] && cleared.id === newest.id) && (counted[`last_performed_${unit}`] || (sameDay && await standingBefore(trx, newest, column, `${unit}_at_service`))))));
    Object.assign(updates, { next_due_at: schedule.next_due_at, last_performed_at: newest.performed_at, last_performed_by: newest.performed_by },
      nextDueAfter(schedule, etCalendarDayOf(newest.performed_at), equipment, { miles, hours }));
  }
  updates.is_overdue = dueStateOf({ ...equipment, ...schedule, ...updates }).isOverdue;
  await trx('maintenance_schedules').where({ id: scheduleId }).update({ ...updates, updated_at: trx.fn.now() });
  if (newest && !updates.is_overdue) {
    await trx('maintenance_alerts').where({ schedule_id: scheduleId }).whereIn('status', ['new', 'acknowledged'])
      .update({ status: 'resolved', resolved_at: trx.fn.now(), resolved_by: 'system', updated_at: trx.fn.now() });
  }
}

// The hours out of use that came with the entry. Logging one stores them with no length of its own
// (start and end are the same moment); downtime entered by hand is left alone.
async function saveEntryDowntime(trx, entry, hours) {
  const own = () => trx('equipment_downtime_log').where({ maintenance_record_id: entry.id }).whereRaw('started_at = ended_at');
  if (!(hours > 0)) return own().del();
  if (await own().update({ duration_hours: hours, reason: entry.task_name, started_at: entry.performed_at, ended_at: entry.performed_at, updated_at: trx.fn.now() })) return undefined;
  return trx('equipment_downtime_log').insert({
    id: uuidv4(), equipment_id: entry.equipment_id, maintenance_record_id: entry.id, reason: entry.task_name,
    started_at: entry.performed_at, ended_at: entry.performed_at, duration_hours: hours,
  });
}

// The item's reading once an entry's own went from `was` to `is` (0: cleared, or the entry deleted). `later` is the most
// a later entry says, `prior` what stood before this one (null: logged before that was kept). Only an entry that had set
// the reading takes it down, and miles never drop below either. Hours can start again at zero, so a later entry's stand.
function readingAfter({ now, was, is, later, prior, miles }) {
  if (now !== was) return miles || !later ? Math.max(now, is) : now;
  if (!is && prior === null) return now;
  return miles ? Math.max(is, later, prior) : is || later || prior;
}

const keptReadings = async (trx, entryId) => (await trx('audit_log')
  .where({ action: 'service_entry_readings', resource_type: 'maintenance_records', resource_id: entryId }).first('metadata'))?.metadata;

// What stood before an entry, with nothing taken from a reading since corrected or deleted: that one gives way to
// what its own entry says now and what stood before it. `seen` are the entries already followed.
async function standingBefore(trx, entry, column, reading, seen = []) {
  const kept = await keptReadings(trx, entry.id);
  if (!kept) return null;
  const value = Number(kept[column]) || 0;
  const followed = [...seen, entry.id];
  const change = value && await trx('audit_log').where({ resource_type: 'maintenance_records' }).whereIn('action', ['service_entry_edited', 'service_entry_deleted'])
    .whereNotIn('resource_id', followed).whereRaw("metadata->>'equipment_id' = ?", [entry.equipment_id])
    .whereRaw("(metadata->'before'->>?)::numeric = ?", [reading, value]).orderBy('created_at', 'desc').first('resource_id');
  if (!change) return value;
  const source = await trx('maintenance_records').where({ id: change.resource_id }).first(reading);
  const own = Number(source?.[reading]) || 0;
  const prior = await standingBefore(trx, { id: change.resource_id, equipment_id: entry.equipment_id }, column, reading, followed) || 0;
  return column === 'current_miles' ? Math.max(own, prior) : own || prior;
}

async function correctReadings(trx, before, saved) {
  const item = () => trx('equipment').where({ id: before.equipment_id });
  const equipment = await item().forUpdate().first('current_miles', 'current_hours');
  const updates = {};
  for (const [column, reading] of [['current_miles', 'miles_at_service'], ['current_hours', 'hours_at_service']]) {
    const { later } = await trx('maintenance_records').where({ equipment_id: before.equipment_id }).whereNot({ id: before.id })
      .where('created_at', '>=', before.created_at).max({ later: reading }).first();
    const [now, was, is] = [equipment[column], before[reading], saved?.[reading]].map(Number).map((value) => value || 0);
    const next = readingAfter({ now, was, is, later: Number(later), prior: await standingBefore(trx, before, column, reading), miles: column === 'current_miles' });
    if (was !== is && next !== now) updates[column] = next || null;
  }
  if (Object.keys(updates).length) await item().update({ ...updates, updated_at: trx.fn.now() });
}

// Closes the follow-up alert this entry raised (checkMaintenanceDue ties the two by the task's name alone), unless
// another entry for that task still asks for it. A follow-up that is only moved is raised again on its new day.
const openFollowUp = (trx, entry) => trx('maintenance_alerts').where({ equipment_id: entry.equipment_id, alert_type: 'follow_up_due' })
  .whereIn('status', ['new', 'acknowledged']).whereRaw('starts_with(title, ?)', [`Follow-up Due: ${entry.task_name} — `]);
const followUpText = (entry) => entry.follow_up_notes || `Follow-up inspection due for ${entry.task_name}`;
async function closeFollowUp(trx, entry) {
  const asking = await trx('maintenance_records').where({ equipment_id: entry.equipment_id, task_name: entry.task_name, follow_up_needed: true })
    .where('follow_up_date', '<=', etDateString()).first('id');
  if (asking) return;
  await openFollowUp(trx, entry).update({ status: 'resolved', resolved_at: trx.fn.now(), resolved_by: 'system', updated_at: trx.fn.now() });
}

const auditEntry = (trx, action, entry, actorId, metadata) => recordAuditEvent({
  actor_type: 'admin', actor_id: actorId || null, action, resource_type: 'maintenance_records', resource_id: entry.id,
  metadata: { equipment_id: entry.equipment_id, ...metadata }, critical: true, trx,
});
const lockEntry = async (trx, equipmentId, entryId) => await trx('maintenance_records').where({ id: entryId, equipment_id: equipmentId }).forUpdate().first()
  || refuse('That service entry is gone. Reload the list.', 404);

async function updateMaintenance({ equipmentId, entryId, body, actorId }) {
  return db.transaction(async (trx) => {
    const entry = await lockEntry(trx, equipmentId, entryId);
    const changes = entryChanges(entry, body);
    if (changes.schedule_id && !(await trx('maintenance_schedules').where({ id: changes.schedule_id, equipment_id: equipmentId }).first('id'))) refuse('That schedule belongs to another item');
    const [saved] = await trx('maintenance_records').where({ id: entryId }).update({ ...changes, updated_at: trx.fn.now() }).returning('*');
    const changed = (...keys) => keys.some((key) => String(saved[key]) !== String(entry[key]));
    if (changed('miles_at_service', 'hours_at_service')) await correctReadings(trx, entry, saved);
    if (changed('downtime_hours', 'performed_at', 'task_name')) await saveEntryDowntime(trx, saved, Number(saved.downtime_hours));
    if (entry.follow_up_needed && changed('follow_up_needed', 'follow_up_date', 'task_name')) await closeFollowUp(trx, entry);
    if (changed('follow_up_notes')) await openFollowUp(trx, entry).where({ description: followUpText(entry) }).update({ description: followUpText(saved), updated_at: trx.fn.now() });
    if (changed('schedule_id', 'performed_at', 'miles_at_service', 'hours_at_service')) {
      const day = [entry, saved].map((row) => etCalendarDayOf(row.performed_at)).sort().pop();
      const cleared = { id: saved.id, miles: entry.miles_at_service && !saved.miles_at_service, hours: entry.hours_at_service && !saved.hours_at_service };
      for (const id of new Set([entry.schedule_id, saved.schedule_id].filter(Boolean))) await recountSchedule(trx, id, day, cleared);
    }
    const valuesOf = (row) => Object.fromEntries(Object.keys(changes).map((key) => [key, row[key]]));
    await auditEntry(trx, 'service_entry_edited', entry, actorId, { before: valuesOf(entry), after: valuesOf(saved) });
    return saved;
  });
}

async function deleteMaintenance({ equipmentId, entryId, actorId }) {
  return db.transaction(async (trx) => {
    const entry = await lockEntry(trx, equipmentId, entryId);
    await saveEntryDowntime(trx, entry, 0);
    await correctReadings(trx, entry, null);
    await trx('maintenance_records').where({ id: entryId }).del();
    if (entry.follow_up_needed) await closeFollowUp(trx, entry);
    if (entry.schedule_id) await recountSchedule(trx, entry.schedule_id, etCalendarDayOf(entry.performed_at));
    // The whole entry stays in the audit log, so a wrong delete can be put back.
    await auditEntry(trx, 'service_entry_deleted', entry, actorId, { before: entry });
  });
}

// ─── Add, edit and delete a maintenance schedule ───────────────
const SCHEDULE_NUMBERS = { interval_miles: 'Miles', interval_hours: 'Hours', interval_days: 'Days', interval_months: 'Months', next_due_miles: 'Next due miles', next_due_hours: 'Next due hours', estimated_cost: 'Estimated cost' };
const SCHEDULE_FIELDS = ['task_name', 'description', 'priority', 'next_due_at', 'notify_days_before', 'notify_technician', 'notify_admin', 'estimated_downtime_hours', 'is_active', ...Object.keys(SCHEDULE_NUMBERS)];
const DUE_POINTS = { next_due_at: ['interval_days', 'interval_months'], next_due_miles: ['interval_miles'], next_due_hours: ['interval_hours'] };

function scheduleChanges(body) {
  const changes = Object.fromEntries(SCHEDULE_FIELDS.filter((key) => body[key] !== undefined).map((key) => [key, body[key] === '' ? null : body[key]]));
  for (const [key, label] of Object.entries(SCHEDULE_NUMBERS)) {
    if (changes[key] == null) continue;
    const value = Number(changes[key]);
    const whole = !['estimated_cost', 'next_due_hours'].includes(key);
    if (!(value >= 0 && value < 1e7) || (whole && !Number.isInteger(value))) refuse(`${label} must be a ${whole ? 'whole ' : ''}number`);
    changes[key] = value || null;
  }
  if (changes.next_due_at && !validDateOnly(changes.next_due_at)) refuse('The next due date is not a real date');
  return changes;
}

// A due point typed by the office stands. One left as it was is counted again when its interval changed, one left
// blank always: from the last time the task was done, or from today when it never was. Past work with no reading has
// no mile or hour point until the office types one.
function duePoints(before, after, equipment) {
  const day = after.last_performed_at ? etCalendarDayOf(after.last_performed_at) : etDateString();
  const counted = nextDueAfter(after, day, equipment, { miles: after.last_performed_miles, hours: after.last_performed_hours });
  // A meter still at zero counts its first interval from there.
  const fromZero = (key, [interval]) => (!after.last_performed_at && key !== 'next_due_at' && after[interval]) || null;
  const plain = (row, key) => (key === 'next_due_at' ? row[key] && etCalendarDayOf(row[key]) : Number(row[key])) || null;
  const due = Object.entries(DUE_POINTS).map(([key, intervals]) => {
    const typed = plain(after, key) !== plain(before, key);
    const recount = !typed && intervals.some((interval) => (after[interval] || null) !== (before[interval] || null));
    return [key, plain(after, key) && !recount ? plain(after, key) : counted[key] ?? fromZero(key, intervals)];
  });
  return Object.fromEntries(due);
}

const lockSchedule = async (trx, scheduleId) => await trx('maintenance_schedules').where({ id: scheduleId }).forUpdate().first()
  || refuse('That schedule is gone. Reload the list.', 404);
const closeScheduleAlerts = (trx, scheduleId) => trx('maintenance_alerts').where({ schedule_id: scheduleId }).whereIn('status', ['new', 'acknowledged'])
  .update({ status: 'resolved', resolved_at: trx.fn.now(), resolved_by: 'system', updated_at: trx.fn.now() });
const auditSchedule = (trx, action, schedule, actorId, metadata) => recordAuditEvent({
  actor_type: 'admin', actor_id: actorId || null, action, resource_type: 'maintenance_schedules', resource_id: schedule.id,
  metadata: { equipment_id: schedule.equipment_id, ...metadata }, critical: true, trx,
});

// Adds a schedule to an item, or with `scheduleId` saves the fields it was sent.
async function saveSchedule({ equipmentId, scheduleId, body, actorId }) {
  return db.transaction(async (trx) => {
    const before = scheduleId ? await lockSchedule(trx, scheduleId) : { equipment_id: equipmentId };
    const equipment = await trx('equipment').where({ id: before.equipment_id }).first() || refuse('Equipment not found', 404);
    const changes = scheduleChanges(body);
    const after = { ...before, ...changes };
    if (!String(after.task_name || '').trim()) refuse('Task is required');
    Object.assign(changes, duePoints(before, after, equipment));
    if (!Object.entries(DUE_POINTS).flat(2).some((key) => ({ ...after, ...changes })[key])) refuse('Enter how often, or when it is next due');
    changes.is_overdue = dueStateOf({ ...equipment, ...after, ...changes }).isOverdue;
    const table = trx('maintenance_schedules');
    const [saved] = await (scheduleId ? table.where({ id: scheduleId }).update({ ...changes, updated_at: trx.fn.now() }) : table.insert({ ...changes, equipment_id: equipmentId })).returning('*');
    const moved = scheduleId && Object.keys(DUE_POINTS).some((key) => String(saved[key]) !== String(before[key]));
    if (moved && !saved.is_overdue) await closeScheduleAlerts(trx, scheduleId);
    await auditSchedule(trx, scheduleId ? 'maintenance_schedule_edited' : 'maintenance_schedule_added', saved, actorId, { before: scheduleId ? before : null, after: saved });
    return saved;
  });
}

// Past work keeps its own task name and stays in the history.
async function deleteSchedule({ scheduleId, actorId }) {
  return db.transaction(async (trx) => {
    const schedule = await lockSchedule(trx, scheduleId);
    await closeScheduleAlerts(trx, scheduleId);
    const entries = await trx('maintenance_records').where({ schedule_id: scheduleId }).pluck('id');
    await trx('maintenance_schedules').where({ id: scheduleId }).del();
    // The whole schedule and the entries tied to it stay in the audit log, so a wrong delete can be put back.
    await auditSchedule(trx, 'maintenance_schedule_deleted', schedule, actorId, { before: schedule, entries });
  });
}

// ─── Cost of Ownership ──────────────────────────────────────────
/**
 * Calculate total cost of ownership for an equipment item. `useOf` answers an item's miles and fuel; a list passes one read of all the trucks.
 */
async function costOfOwnership(equipmentId, useOf = oneTruck) {
  const tag = '[equipment-maintenance] costOfOwnership';
  try {
    const equipment = await db('equipment').where('id', equipmentId).first();
    if (!equipment) throw new Error('Equipment not found');

    // Total maintenance cost
    const maintenanceAgg = await db('maintenance_records')
      .where('equipment_id', equipmentId)
      .select(
        db.raw('COALESCE(SUM(total_cost), 0) as total_maintenance'),
        db.raw('COUNT(*) as record_count'),
        db.raw('COALESCE(SUM(downtime_hours), 0) as total_downtime_hours')
      )
      .first();

    const use = await useOf(equipmentId);

    const purchasePrice = parseFloat(equipment.purchase_price || 0);
    const totalMaintenance = parseFloat(maintenanceAgg.total_maintenance);
    const totalFuel = use.total_fuel_cost;
    const totalCost = purchasePrice + totalMaintenance + totalFuel;

    // Age in months
    const purchaseDate = equipment.purchase_date ? new Date(equipment.purchase_date) : new Date(equipment.created_at);
    const now = new Date();
    const ageMonths = Math.max(1, (now.getFullYear() - purchaseDate.getFullYear()) * 12 + (now.getMonth() - purchaseDate.getMonth()));
    const monthlyCost = Math.round((totalCost / ageMonths) * 100) / 100;

    const totalMiles = use.total_miles;
    const milesDriven = Number(equipment.current_miles) || totalMiles; // the odometer: trips are only known since the tracker went in
    const costPerMile = milesDriven > 0 ? Math.round((totalCost / milesDriven) * 100) / 100 : null;

    return {
      equipment_id: equipmentId,
      equipment_name: equipment.name,
      asset_tag: equipment.asset_tag,
      category: equipment.category,
      purchase_price: purchasePrice,
      purchase_date: equipment.purchase_date,
      age_months: ageMonths,
      total_maintenance: totalMaintenance,
      maintenance_count: parseInt(maintenanceAgg.record_count),
      total_fuel: totalFuel,
      total_cost: totalCost,
      monthly_cost: monthlyCost,
      cost_per_mile: costPerMile,
      total_miles: totalMiles,
      total_business_miles: use.business_miles,
      total_irs_deduction: use.total_irs_deduction,
      total_downtime_hours: parseFloat(maintenanceAgg.total_downtime_hours),
      condition_rating: equipment.condition_rating,
      salvage_value: parseFloat(equipment.salvage_value || 0),
    };
  } catch (err) {
    logger.error(`${tag} Error:`, err);
    throw err;
  }
}

// ─── Generate Maintenance Alert ──────────────────────────────────
async function resolveSupersededDueAlerts(scheduleId) {
  await db('maintenance_alerts')
    .where('schedule_id', scheduleId)
    .where('alert_type', 'maintenance_due')
    .whereIn('status', ['new', 'acknowledged'])
    .update({
      status: 'resolved',
      resolved_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
}

/**
 * Create a maintenance alert, deduplicating by schedule + type.
 * When a schedule escalates to overdue, resolve any open due-soon alert for it
 * so the same task never stays open twice.
 */
async function generateMaintenanceAlert(schedule, isOverdue) {
  try {
    const alertType = isOverdue ? 'maintenance_overdue' : 'maintenance_due';
    const severity = isOverdue
      ? (schedule.priority === 'critical' ? 'critical' : 'high')
      : (schedule.priority === 'high' ? 'medium' : 'low');

    // Check for existing unresolved alert for this schedule
    const existing = await db('maintenance_alerts')
      .where('schedule_id', schedule.id)
      .where('alert_type', alertType)
      .whereIn('status', ['new', 'acknowledged'])
      .first();

    if (existing) {
      if (isOverdue) await resolveSupersededDueAlerts(schedule.id);
      return existing;
    }

    const prefix = isOverdue ? 'OVERDUE' : 'DUE SOON';
    const title = `${prefix}: ${schedule.task_name} — ${schedule.equipment_name} ${schedule.asset_tag || ''}`.trim();

    let description = '';
    if (schedule.next_due_at) {
      // A DATE arrives as UTC midnight; formatted in ET it read one day early.
      // Anchor its own calendar day at noon UTC before formatting.
      const dueDate = new Date(`${etCalendarDayOf(schedule.next_due_at)}T12:00:00Z`);
      description += `Due date: ${dueDate.toLocaleDateString('en-US', { timeZone: 'America/New_York' })}. `;
    }
    if (schedule.next_due_miles) description += `Due at ${schedule.next_due_miles.toLocaleString()} miles. `;
    if (schedule.next_due_hours) description += `Due at ${schedule.next_due_hours} hours. `;
    if (schedule.estimated_cost) description += `Est. cost: $${schedule.estimated_cost}. `;

    const alert = {
      id: uuidv4(),
      equipment_id: schedule.equipment_id,
      schedule_id: schedule.id,
      alert_type: alertType,
      severity,
      title,
      description: description.trim(),
      status: 'new',
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    };

    const [inserted] = await db('maintenance_alerts').insert(alert).returning('*');
    if (isOverdue) await resolveSupersededDueAlerts(schedule.id);
    logger.info(`[equipment-maintenance] Alert created: ${title}`);
    return inserted;
  } catch (err) {
    logger.error('[equipment-maintenance] generateMaintenanceAlert error:', err);
    throw err;
  }
}

// ─── Fleet Overview ──────────────────────────────────────────────
/**
 * Get fleet health stats for the dashboard.
 */
async function getFleetOverview() {
  try {
    const totalAssets = await db('equipment')
      .whereNotIn('status', ['retired', 'sold', 'lost'])
      .count('id as count')
      .first();

    const overdueSchedules = await db('maintenance_schedules')
      .where('is_overdue', true)
      .where('is_active', true)
      .count('id as count')
      .first();

    // The ET business year: UTC rolled YTD into the new year at 7 PM ET on
    // Dec 31 (operations audit OP-15).
    const yearStart = etYearStart();

    // performed_at is a timestamp: start at midnight ET on Jan 1, not UTC
    // midnight (7 PM ET on Dec 31).
    const ytdMaintenance = await db('maintenance_records')
      .where('performed_at', '>=', parseETDateTime(`${yearStart}T00:00`))
      .select(db.raw('COALESCE(SUM(total_cost), 0) as total'))
      .first();

    const { trucks, fuelCost } = await truckUse({ from: yearStart });
    const ytd = (field) => trucks.reduce((sum, truck) => sum + truck[field], 0);

    const activeDowntime = await db('equipment_downtime_log')
      .whereNull('ended_at')
      .count('id as count')
      .first();

    const alerts = await db('maintenance_alerts')
      .where('status', 'new')
      .count('id as count')
      .first();

    const lowCondition = await db('equipment')
      .where('condition_rating', '<=', 5)
      .whereNotIn('status', ['retired', 'sold', 'lost'])
      .count('id as count')
      .first();

    return {
      total_assets: parseInt(totalAssets.count),
      overdue_maintenance: parseInt(overdueSchedules.count),
      ytd_maintenance_spend: parseFloat(ytdMaintenance.total),
      ytd_total_miles: ytd('total_miles'),
      ytd_business_miles: ytd('business_miles'),
      ytd_fuel_cost: fuelCost,
      ytd_fuel_gallons: ytd('total_fuel_gallons'),
      ytd_irs_deduction: ytd('total_irs_deduction'),
      active_downtime: parseInt(activeDowntime.count),
      open_alerts: parseInt(alerts.count),
      low_condition_count: parseInt(lowCondition.count),
    };
  } catch (err) {
    logger.error('[equipment-maintenance] getFleetOverview error:', err);
    throw err;
  }
}

// ─── Report Equipment Issue (Tech PWA) ───────────────────────────
/**
 * Technician reports an equipment issue from the field. The truck check
 * (services/truck-kit.js) reuses it with its own alert type and title; a
 * missing tool passes adjustCondition false, since it has no condition to judge.
 */
async function reportEquipmentIssue({ equipmentId, technicianId, description, severity = 'medium', alertType = 'condition_low', title = null, adjustCondition = true, conn = db }) {
  const tag = '[equipment-maintenance] reportEquipmentIssue';
  try {
    const equipment = await conn('equipment').where('id', equipmentId).first();
    if (!equipment) throw new Error('Equipment not found');

    let techName = 'Unknown Tech';
    if (technicianId) {
      const tech = await conn('technicians').where('id', technicianId).first();
      if (tech) techName = tech.name;
    }

    const alert = {
      id: uuidv4(),
      equipment_id: equipmentId,
      alert_type: alertType,
      severity,
      title: title || `Issue Reported: ${equipment.name} ${equipment.asset_tag || ''} — by ${techName}`.trim(),
      description: description || 'Equipment issue reported from the field.',
      status: 'new',
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    };

    const [inserted] = await conn('maintenance_alerts').insert(alert).returning('*');

    // Lower condition rating if severity is high/critical
    if (adjustCondition && (severity === 'high' || severity === 'critical')) {
      const newRating = Math.max(1, (equipment.condition_rating || 5) - 2);
      await conn('equipment').where('id', equipmentId).update({
        condition_rating: newRating,
        updated_at: db.fn.now(),
      });
    }

    // Ids only: a field note may name a customer or an address (AGENTS.md: no PII in logs).
    logger.info(`${tag} Issue reported on equipment ${equipmentId} (${alertType}, ${severity}) by technician ${technicianId || 'unknown'}`);
    return inserted;
  } catch (err) {
    logger.error(`${tag} Error:`, err);
    throw err;
  }
}

// ─── Check Warranty Expirations ──────────────────────────────────
/**
 * Check for warranties expiring within 30 days. Called weekly.
 */
const WARRANTY_MILES_NOTICE = 1000;

// A truck whose warranty ends by miles is alerted once, and that one rings: it is the last chance for a free repair.
async function warnMilesWarranties() {
  const ending = await db('equipment').where({ category: 'vehicle' }).whereNotIn('status', ['retired', 'sold', 'lost'])
    .whereRaw('warranty_miles > current_miles AND warranty_miles - current_miles <= ?', [WARRANTY_MILES_NOTICE])
    .whereNotExists(db('maintenance_alerts').whereRaw('maintenance_alerts.equipment_id = equipment.id').where('alert_type', 'warranty_miles'))
    .select('id', 'name', 'current_miles', 'warranty_miles');
  for (const truck of ending) {
    const left = truck.warranty_miles - truck.current_miles;
    const [alert] = await db('maintenance_alerts').insert({
      equipment_id: truck.id, alert_type: 'warranty_miles', severity: 'high', status: 'new',
      title: `Warranty ends soon: ${truck.name}`,
      description: `Warranty ends at ${truck.warranty_miles.toLocaleString('en-US')} miles, ${left.toLocaleString('en-US')} from now.`,
    }).returning('*');
    await require('./service-due-bell').noteWarrantyEnding({ alert, truck, left });
  }
  return ending.length;
}

async function checkWarrantyExpirations() {
  const tag = '[equipment-maintenance] checkWarrantyExpirations';
  try {
    const today = etDateString();
    const futureDate = etDateString(addETDays(new Date(), 30));

    const expiringWarranties = await db('equipment')
      .whereNotNull('warranty_expiration')
      .where('warranty_expiration', '>=', today)
      .where('warranty_expiration', '<=', futureDate)
      .whereNot('status', 'retired');

    let alertCount = 0;
    for (const eq of expiringWarranties) {
      // Deduplicate
      const existing = await db('maintenance_alerts')
        .where('equipment_id', eq.id)
        .where('alert_type', 'warranty_expiring')
        .whereIn('status', ['new', 'acknowledged'])
        .first();

      if (existing) continue;

      await db('maintenance_alerts').insert({
        id: uuidv4(),
        equipment_id: eq.id,
        alert_type: 'warranty_expiring',
        severity: 'medium',
        title: `Warranty Expiring: ${eq.name} ${eq.asset_tag || ''} — ${new Date(eq.warranty_expiration).toLocaleDateString('en-US', { timeZone: 'America/New_York' })}`.trim(),
        description: `Warranty expires on ${new Date(eq.warranty_expiration).toLocaleDateString('en-US', { timeZone: 'America/New_York' })}. ${eq.warranty_details || ''}`.trim(),
        status: 'new',
        created_at: db.fn.now(),
        updated_at: db.fn.now(),
      });
      alertCount++;
    }

    alertCount += await warnMilesWarranties();
    logger.info(`${tag} ${alertCount} warranty expiration alerts generated`);
    return { alertCount };
  } catch (err) {
    logger.error(`${tag} Error:`, err);
    throw err;
  }
}

module.exports = {
  checkMaintenanceDue,
  recordMaintenance,
  updateMaintenance,
  deleteMaintenance,
  saveSchedule,
  deleteSchedule,
  costOfOwnership,
  generateMaintenanceAlert,
  getFleetOverview,
  reportEquipmentIssue,
  checkWarrantyExpirations,
  servicesDueOn,
};
