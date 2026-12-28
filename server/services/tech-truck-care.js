'use strict';

/**
 * Truck care in the monthly score (owner 2026-12-28): the share of the month's truck tasks done on time. A task is the
 * weekly truck check or one of the month's two photo sets. What a check finds never moves the score.
 *
 * It counts from the first full month after the technician signs the letter that says so (tech_truck_care_terms).
 * A task the technician was never asked for is not counted: no shift clocked, the check not due yet on a day they
 * worked, no truck, or excused by the owner.
 */
const db = require('../models/db');
const { recordAuditEvent } = require('./audit-log');
const { truckForTechnician, kitForTruck, CHECK_INTERVAL_DAYS } = require('./truck-kit');
const { etDateString, validCalendarDate } = require('../utils/datetime-et');
const { addDateOnlyDays, dateOnlyAtNoonUtc, dateOnlyString, dateOnlyWeekday, diffDateOnlyDays, formatDateOnly } = require('../utils/date-only');

const LETTER_MAX = 60;
const LOOKBACK_DAYS = 40;
const UUID_RE = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

class TruckCareError extends Error {
  constructor(message, statusCode = 400) { super(message); this.statusCode = statusCode; }
}

const shortDay = (day) => formatDateOnly(day, { month: 'short', day: 'numeric', year: undefined });

// The first of the month, or the first of the next one when the letter was signed later in it.
function startsOnFor(signedOn) {
  if (signedOn.endsWith('-01')) return signedOn;
  const [year, month] = signedOn.split('-').map(Number);
  return month === 12 ? `${year + 1}-01-01` : `${year}-${String(month + 1).padStart(2, '0')}-01`;
}

// A week (Monday to Sunday) belongs to the month its Sunday is in.
function monthTasks({ from, to }, startsOn) {
  const month = from.slice(0, 7);
  const photos = [[from, `${month}-15`, 1], [`${month}-16`, to, 2]].map(([first, last, half]) => ({
    key: `photos:${month}-${half}`, kind: 'photos', from: first, to: last, label: `Photos, ${shortDay(first)} to ${shortDay(last)}`,
  }));
  const checks = [];
  for (let sunday = addDateOnlyDays(from, (7 - dateOnlyWeekday(from)) % 7); sunday <= to; sunday = addDateOnlyDays(sunday, 7)) {
    const monday = addDateOnlyDays(sunday, -6);
    if (monday >= startsOn) checks.push({ key: `check:${sunday}`, kind: 'check', from: monday, to: sunday, label: `Check, ${shortDay(monday)} to ${shortDay(sunday)}` });
  }
  return [...checks, ...photos];
}

// The page asks for a check once the last one is a week old. It was asked for on `day` if it was due before that day began.
function checkAskedOn(day, checkDays) {
  const last = checkDays.filter((d) => d < day).pop();
  return !last || diffDateOnlyDays(last, day) > CHECK_INTERVAL_DAYS;
}

function taskState(task, { today, excused, worked, checkDays, photoDays, asksChecks, asksPhotos }) {
  const within = (day) => day >= task.from && day <= task.to;
  const check = task.kind === 'check';
  const shifts = worked.filter(within);
  // Off the whole time: what somebody else did to the truck is no credit either.
  if (!shifts.length) return task.to >= today ? 'open' : 'not_asked';
  if ((check ? checkDays : photoDays).some(within)) return 'done';
  if (excused.has(task.key)) return 'excused';
  const asked = check ? asksChecks && shifts.some((day) => checkAskedOn(day, checkDays)) : asksPhotos;
  if (task.to >= today) return 'open';
  return asked ? 'missed' : 'not_asked';
}

// { done, due, tasks } and the score, from days alone.
function scoreTruckCare({ window, startsOn, ...facts }) {
  const tasks = monthTasks(window, startsOn).map((task) => ({ ...task, state: taskState(task, facts) }));
  const done = tasks.filter(({ state }) => state === 'done').length;
  const due = done + tasks.filter(({ state }) => state === 'missed').length;
  return {
    status: due ? 'scored' : 'low_volume', score: due ? Math.round((done * 10000) / due) / 100 : null,
    done, due, tasks: tasks.map(({ key, label, state }) => ({ key, label, state })),
  };
}

async function readTerms(technicianId, conn = db) {
  const row = await conn('tech_truck_care_terms').where({ technician_id: technicianId }).first('letter', 'signed_on');
  if (!row) return null;
  const signedOn = dateOnlyString(row.signed_on);
  return { letter: row.letter, signedOn, startsOn: startsOnFor(signedOn) };
}

const etDays = (rows, column) => rows.map((row) => etDateString(new Date(row[column]))).sort();

// The technician's own, or anyone's on the truck they have now: the page asks nobody for what the truck already has.
const theirs = (technicianId, truck) => (q) => {
  q.where({ technician_id: technicianId });
  if (truck) q.orWhere({ vehicle_id: truck.id });
};

async function truckOrNone(technicianId, conn) {
  try {
    return await truckForTechnician(technicianId, conn);
  } catch (err) {
    if (err.code === 'ambiguous_truck') return null; // the page refuses the check until the office fixes it
    throw err;
  }
}

// One month of truck care; null before it counts for this technician.
async function readTruckCare(technicianId, window, { now = new Date() } = {}, conn = db) {
  const terms = await readTerms(technicianId, conn);
  if (!terms || window.from < terms.startsOn) return null;
  const since = dateOnlyAtNoonUtc(addDateOnlyDays(window.from, -LOOKBACK_DAYS));
  const truck = await truckOrNone(technicianId, conn);
  const kit = truck ? await kitForTruck(truck.id, conn) : [];
  const checks = await conn('equipment_checks').where('checked_at', '>=', since).andWhere(theirs(technicianId, truck)).select('checked_at');
  const sets = await conn('truck_photo_sets').where('taken_at', '>=', since).andWhere(theirs(technicianId, truck)).select('taken_at');
  const shifts = await conn('time_entry_daily_summary').where({ technician_id: technicianId }).where('total_shift_minutes', '>', 0)
    .whereBetween('work_date', [addDateOnlyDays(window.from, -6), window.to]).select('work_date');
  const excuses = await conn('tech_truck_care_excuses').where({ technician_id: technicianId }).pluck('task_key');
  return {
    ...terms,
    ...scoreTruckCare({
      window, startsOn: terms.startsOn, today: etDateString(now), excused: new Set(excuses),
      worked: shifts.map((row) => dateOnlyString(row.work_date)), checkDays: etDays(checks, 'checked_at'), photoDays: etDays(sets, 'taken_at'),
      asksChecks: kit.length > 0, asksPhotos: Boolean(truck),
    }),
  };
}

async function lockTechnicianRow(trx, technicianId) {
  const tech = UUID_RE.test(technicianId) && await trx('technicians').where({ id: technicianId }).forUpdate().first('id');
  if (!tech) throw new TruckCareError('Technician not found.', 404);
}

function readTermsInput(body, today) {
  const letter = typeof body?.letter === 'string' ? body.letter.trim().replace(/\s+/g, ' ') : '';
  if (!letter || letter.length > LETTER_MAX) throw new TruckCareError(`Enter the letter's name, up to ${LETTER_MAX} characters.`);
  const signedOn = validCalendarDate(body.signedOn);
  if (!signedOn || signedOn > today) throw new TruckCareError('Enter the day they signed. It cannot be in the future.');
  if (signedOn < '2026-12-28') throw new TruckCareError('Truck care was added on December 28, 2026. An earlier letter does not have it.');
  return { letter, signedOn };
}

// The first save sets when truck care starts to count. Once it counts, the day cannot move.
async function saveTerms(technicianId, body, { actorId = null, now = new Date() } = {}, conn = db) {
  const today = etDateString(now);
  const next = readTermsInput(body, today);
  return conn.transaction(async (trx) => {
    await lockTechnicianRow(trx, technicianId);
    const before = await readTerms(technicianId, trx);
    if (before && before.startsOn <= today) throw new TruckCareError('Truck care already counts for them, so this cannot change.', 409);
    const row = { letter: next.letter, signed_on: next.signedOn, recorded_by: actorId, recorded_at: now };
    await trx('tech_truck_care_terms').insert({ technician_id: technicianId, ...row }).onConflict('technician_id').merge(row);
    await recordAuditEvent({
      trx, critical: true, actor_type: 'admin', actor_id: actorId, action: 'tech_scorecard.truck_care_signed',
      resource_type: 'technician', resource_id: technicianId, metadata: { before, after: next },
    });
    return readTerms(technicianId, trx);
  });
}

async function excuseTask(technicianId, taskKey, { actorId = null } = {}, conn = db) {
  if (typeof taskKey !== 'string' || !/^(check:\d{4}-\d{2}-\d{2}|photos:\d{4}-\d{2}-[12])$/.test(taskKey)) throw new TruckCareError('That truck task was not found.');
  return conn.transaction(async (trx) => {
    await lockTechnicianRow(trx, technicianId);
    const [added] = await trx('tech_truck_care_excuses').insert({ technician_id: technicianId, task_key: taskKey, excused_by: actorId })
      .onConflict(['technician_id', 'task_key']).ignore().returning('task_key');
    if (added) {
      await recordAuditEvent({
        trx, critical: true, actor_type: 'admin', actor_id: actorId, action: 'tech_scorecard.truck_task_excused',
        resource_type: 'technician', resource_id: technicianId, metadata: { task: taskKey },
      });
    }
    return { excused: taskKey };
  });
}

module.exports = { readTruckCare, readTerms, saveTerms, excuseTask };
