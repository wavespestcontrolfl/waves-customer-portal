'use strict';

/**
 * Schedule Day & Week feed enrichment for Calendar Reminders, Drive-Bys,
 * and Schedule Blocks (`GET /api/admin/schedule` & `GET /api/admin/schedule/week`).
 *
 * Keeps `services` strictly `scheduled_services` (stop counts, pay, close-out,
 * and audit untouched) while merging active timed reminders (plus today's
 * completed reminders for mid-day geometry preservation) into planned-arrival
 * simulation, drive-leg chains, and one server-computed `dayDriveMinutes` total.
 */

const { dateOnlyString } = require('../../utils/date-only');
const { listReminders } = require('../calendar-reminders');
const { attachDriveLegs } = require('./stop-drive-legs');
const { attachPlannedBlocks } = require('./planned-blocks');
const { blockedIntervalsFor } = require('./arrival-route');
const { loadDayBlocks, hasBlockCoords } = require('./day-blocks');
const { capacityEnabled } = require('./policy');

function actorFromReq(req) {
  return {
    id: req?.technicianId || null,
    role: req?.techRole || null,
    name: req?.technician?.name || '',
  };
}

function isAdminReq(req) {
  return req?.techRole === 'admin';
}

function isTechScoped(req) {
  return !isAdminReq(req);
}

function serializeScheduleBlock(row) {
  return {
    id: row.id,
    technicianId: row.technician_id || null,
    date: dateOnlyString(row.date),
    startTime: String(row.start_time || '').slice(0, 5),
    endTime: String(row.end_time || '').slice(0, 5),
    blockType: row.block_type || null,
    source: row.source || null,
    sourceId: row.source_id || null,
    title: row.title || null,
    notes: row.notes || null,
  };
}

async function loadRawScheduleBlocks(conn, { dates, req }) {
  const dateList = Array.isArray(dates) ? dates.filter(Boolean) : [];
  if (!dateList.length) return [];
  if (isTechScoped(req) && !req?.technicianId) return [];
  const q = conn('tech_schedule_blocks')
    .whereNot('block_type', 'available');
  if (dateList.length === 1) q.where('date', dateList[0]);
  else q.whereIn('date', dateList);
  if (isTechScoped(req)) {
    q.where((qb) => qb.where('technician_id', req.technicianId).orWhereNull('technician_id'));
  }
  const rows = await q.select('id', 'date', 'technician_id', 'start_time', 'end_time', 'block_type', 'source', 'source_id', 'title', 'notes');
  return Array.isArray(rows) ? rows.map(serializeScheduleBlock) : [];
}

function remindersForTechDriveChain(calendarReminders, techId, legsToday) {
  return (calendarReminders || []).filter((r) => (
    r
    && r.reminderTime
    && hasBlockCoords(r)
    && String(r.assignedToId) === String(techId)
    && (r.status === 'active' || (legsToday && r.status === 'completed'))
  ));
}

function applyReminderPlans(calendarReminders, planMap) {
  if (!planMap || !planMap.size) return;
  for (const r of calendarReminders || []) {
    const plan = planMap.get(String(r.id));
    if (!plan) continue;
    r.plannedArrivalMin = plan.plannedArrivalMin;
    r.plannedMinutes = plan.plannedMinutes;
  }
}

function collectScheduleTechIds(byTech, calendarReminders, legsToday) {
  const techIds = new Set(Object.keys(byTech || {}));
  for (const r of calendarReminders || []) {
    const activeForDay = r.status === 'active' || (legsToday && r.status === 'completed');
    if (r.reminderTime && r.assignedToId && activeForDay) techIds.add(String(r.assignedToId));
  }
  return [...techIds];
}

async function resolveStartPoints(conn, allTechIds, providedStartPoints, loadTechStartPoints) {
  if (providedStartPoints) return providedStartPoints;
  if (!allTechIds.length || typeof loadTechStartPoints !== 'function') return new Map();
  return loadTechStartPoints(conn, allTechIds).catch(() => new Map());
}

async function loadDayFeedInputs({ conn, date, req, legsToday, listRemindersFn }) {
  const actor = actorFromReq(req);
  const techScoped = isTechScoped(req);
  const scopedTechId = techScoped ? (req?.technicianId || null) : null;
  if (techScoped && !scopedTechId) {
    return { calendarReminders: [], scheduleBlocks: [], dayBlocks: [] };
  }
  const [calendarReminders, scheduleBlocks, dayBlocks] = await Promise.all([
    listRemindersFn({ date, actor }).then((rows) => (rows || []).filter((r) => r.reminderDate === date)).catch(() => []),
    loadRawScheduleBlocks(conn, { dates: [date], req }).catch(() => []),
    loadDayBlocks(conn, {
      date,
      technicianId: scopedTechId,
      includeScheduleBlocks: capacityEnabled(),
      includeReminders: true,
      includeCompletedReminders: legsToday,
      keepInvalid: true,
    }).catch(() => []),
  ]);
  return { calendarReminders, scheduleBlocks, dayBlocks };
}

async function loadScheduleDayReminderInputs({
  conn,
  date,
  req,
  byTech,
  legsToday,
  loadTechStartPoints,
  startPoints: providedStartPoints,
  listRemindersFn = listReminders,
}) {
  const { calendarReminders, scheduleBlocks, dayBlocks } = await loadDayFeedInputs({
    conn, date, req, legsToday, listRemindersFn,
  });
  const allTechIds = collectScheduleTechIds(byTech, calendarReminders, legsToday);
  const startPoints = await resolveStartPoints(conn, allTechIds, providedStartPoints, loadTechStartPoints);
  return { calendarReminders, scheduleBlocks, dayBlocks, startPoints };
}

function applyScheduleDayReminders({
  inputs,
  byTech,
  legsToday,
  departureMin,
  homeFromMap,
}) {
  const { calendarReminders = [], scheduleBlocks = [], dayBlocks = [], startPoints = new Map() } = inputs || {};
  const allTechIds = collectScheduleTechIds(byTech, calendarReminders, legsToday);
  const now = legsToday ? new Date() : null;
  let totalDrive = 0;
  let anyUnknown = false;

  for (const techId of allTechIds) {
    const services = byTech[techId]?.services || [];
    const techBlocks = blockedIntervalsFor(dayBlocks, techId);
    const reminderPlans = attachPlannedBlocks(services, {
      departureMin,
      home: homeFromMap(startPoints, techId),
      blockedIntervals: techBlocks,
    });
    applyReminderPlans(calendarReminders, reminderPlans);
    const locatedReminders = remindersForTechDriveChain(calendarReminders, techId, legsToday);
    const unlocatedBlocks = techBlocks.filter((b) => !hasBlockCoords(b));
    const legSummary = attachDriveLegs(services, { now, locatedReminders, unlocatedBlocks });
    if (legSummary.driveLegUnknown) anyUnknown = true;
    else if (Number.isFinite(legSummary.dayDriveMinutes)) totalDrive += legSummary.dayDriveMinutes;
  }

  return {
    calendarReminders,
    scheduleBlocks,
    dayDriveMinutes: !anyUnknown && totalDrive > 0 ? totalDrive : null,
  };
}

async function enrichScheduleDayWithReminders({
  conn,
  date,
  req,
  byTech,
  legsToday,
  departureMin,
  loadTechStartPoints,
  startPoints: providedStartPoints,
  homeFromMap,
  listRemindersFn = listReminders,
}) {
  const inputs = await loadScheduleDayReminderInputs({
    conn, date, req, byTech, legsToday, loadTechStartPoints, startPoints: providedStartPoints, listRemindersFn,
  });
  return applyScheduleDayReminders({ inputs, byTech, legsToday, departureMin, homeFromMap });
}

function toFiniteOrNull(v) {
  return v != null && Number.isFinite(Number(v)) ? Number(v) : null;
}

function serializeWeekReminder(r, key, techScoped) {
  const assignedName = String(r.assigned_to_name || '').trim();
  const displayName = techScoped ? (assignedName.split(/\s+/)[0] || 'Teammate') : (assignedName || 'Teammate');
  return {
    id: r.id,
    kind: r.kind,
    title: r.title,
    notes: r.notes || null,
    reminderDate: key,
    reminderTime: r.reminder_time || null,
    durationMinutes: Number(r.duration_minutes) || 30,
    address: r.address || null,
    lat: toFiniteOrNull(r.lat),
    lng: toFiniteOrNull(r.lng),
    geocodeAttemptedAt: r.geocode_attempted_at || null,
    assignedToId: r.assigned_to_id,
    assignedToName: displayName,
    createdById: r.created_by_id,
    status: r.status,
    createdAt: r.created_at,
  };
}

function groupByDateKey(items, keyFn) {
  const map = new Map();
  for (const item of items || []) {
    const key = keyFn(item);
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(item);
  }
  return map;
}

async function attachWeekRemindersAndBlocks({ conn, days, req }) {
  if (!Array.isArray(days) || !days.length) return;
  const dateList = days.map((d) => d.date).filter(Boolean);
  if (!dateList.length) return;
  const techScoped = isTechScoped(req);
  if (techScoped && !req?.technicianId) {
    for (const day of days) {
      day.calendarReminders = [];
      day.scheduleBlocks = [];
    }
    return;
  }

  const [remRows, schedBlocks] = await Promise.all([
    conn('calendar_reminders as cr')
      .leftJoin('technicians as assignee', 'assignee.id', 'cr.assigned_to_id')
      .whereIn('cr.reminder_date', dateList)
      .where('cr.status', 'active')
      .modify((qb) => {
        if (techScoped) qb.where('cr.assigned_to_id', req.technicianId);
      })
      .orderByRaw('cr.reminder_time IS NULL ASC')
      .orderBy('cr.reminder_time', 'asc')
      .select(
        'cr.id', 'cr.kind', 'cr.title', 'cr.notes', 'cr.reminder_date', 'cr.reminder_time',
        'cr.duration_minutes', 'cr.address', 'cr.lat', 'cr.lng', 'cr.geocode_attempted_at',
        'cr.assigned_to_id', 'cr.created_by_id', 'cr.status', 'cr.created_at',
        'assignee.name as assigned_to_name',
      )
      .catch(() => []),
    loadRawScheduleBlocks(conn, { dates: dateList, req }).catch(() => []),
  ]);

  const serializedRems = (remRows || []).map((r) => serializeWeekReminder(r, dateOnlyString(r.reminder_date), techScoped));
  const remByDate = groupByDateKey(serializedRems, (r) => r.reminderDate);
  const blkByDate = groupByDateKey(schedBlocks, (b) => b.date);

  for (const day of days) {
    day.calendarReminders = remByDate.get(day.date) || [];
    day.scheduleBlocks = blkByDate.get(day.date) || [];
  }
}

module.exports = {
  loadScheduleDayReminderInputs,
  applyScheduleDayReminders,
  enrichScheduleDayWithReminders,
  attachWeekRemindersAndBlocks,
};
