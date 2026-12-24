'use strict';

/**
 * Calendar Reminders & Drive-Bys (30-min default schedule items).
 *
 * Stored separately from `scheduled_services` so reminders never trigger
 * customer SMS/emails, invoices, or close-out flows. Stores duration and
 * free-geocoded coordinates so scheduling and routing readers can consume them.
 * - Technicians can add reminders/drive-bys directly to their own day (`active`).
 * - Technician requests assigned to another teammate save as `pending_approval`
 *   and ring an admin bell first; the recipient never sees the request until approved.
 */

const db = require('../models/db');
const { raiseAdminAlert } = require('./admin-alert-compose');
const alertEpisodes = require('./admin-alert-episodes');
const { etDateString, dateOnlyString, parseETDateTime, formatETDayDate } = require('../utils/datetime-et');
const { validDateOnly } = require('../utils/date-only');
const { scheduleReminderGeocode } = require('./calendar-reminders-geo');

const VALID_KINDS = new Set(['reminder', 'drive_by']);
const VALID_PATCH_STATUSES = new Set(['active', 'completed', 'dismissed']);
const HHMM_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEFAULT_DURATION_MINUTES = 30;
const MIN_DURATION_MINUTES = 15;
const MAX_DURATION_MINUTES = 480;

function makeError(message, status = 400, code = 'INVALID_INPUT') {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  err.isOperational = true;
  return err;
}

function alertDedupeKey(reminderId) {
  return `calendar-reminder:approval:${String(reminderId || '').trim().toLowerCase()}`;
}

function firstNameOnly(fullName) {
  const raw = String(fullName || '').trim();
  if (!raw) return 'Teammate';
  const token = raw.split(/\s+/)[0].replace(/[^A-Za-z0-9'-]/g, '');
  return token || 'Teammate';
}

function formatTeammateName(row, isAdmin) {
  if (!row) return 'Teammate';
  if (isAdmin) return String(row.name || '').trim() || 'Teammate';
  return firstNameOnly(row.name);
}

function sameUuid(a, b) {
  return String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();
}

function parseTextField(value, { label, maxLen }) {
  if (value == null) return null;
  const text = String(value).replace(/\s+/g, ' ').trim();
  if (!text) return null;
  if (text.length > maxLen) throw makeError(`${label} must be ${maxLen} characters or less.`);
  return text;
}

function parseDurationMinutes(raw, fallback = DEFAULT_DURATION_MINUTES) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < MIN_DURATION_MINUTES || parsed > MAX_DURATION_MINUTES) {
    throw makeError(`Duration must be a whole number between ${MIN_DURATION_MINUTES} and ${MAX_DURATION_MINUTES} minutes.`);
  }
  return parsed;
}

function parseReminderTime(raw) {
  if (raw == null || String(raw).trim() === '') return null;
  const trimmed = String(raw).trim();
  if (!HHMM_RE.test(trimmed)) throw makeError('Reminder time must be HH:MM (24-hour).');
  return trimmed;
}

function parseKind(raw, fallback = null) {
  const kind = raw ? String(raw).trim() : fallback;
  if (!VALID_KINDS.has(kind)) throw makeError('Reminder kind must be reminder or drive_by.');
  return kind;
}

function parseRequiredTitle(raw) {
  const title = parseTextField(raw, { label: 'Title', maxLen: 160 });
  if (!title) throw makeError('Title is required.');
  return title;
}

function parseReminderDate(raw, fallback = null) {
  const reminderDate = raw ? String(raw).trim() : fallback;
  if (!validDateOnly(reminderDate)) throw makeError('Reminder date must be YYYY-MM-DD.');
  return reminderDate;
}

function parseAssigneeId(raw, fallback = null) {
  const assignedToId = raw ? String(raw).trim() : fallback;
  if (!UUID_RE.test(String(assignedToId || ''))) throw makeError('Assignee id is invalid.');
  return String(assignedToId);
}

function validateCreateInput(input = {}, actor) {
  return {
    kind: parseKind(input.kind, 'reminder'),
    title: parseRequiredTitle(input.title),
    notes: parseTextField(input.notes, { label: 'Notes', maxLen: 500 }),
    address: parseTextField(input.address, { label: 'Address', maxLen: 240 }),
    reminderDate: parseReminderDate(input.reminderDate, etDateString()),
    reminderTime: parseReminderTime(input.reminderTime),
    durationMinutes: parseDurationMinutes(input.durationMinutes),
    assignedToId: parseAssigneeId(input.assignedToId, String(actor.id)),
  };
}

function serializeReminder(row, isAdmin) {
  const lat = row.lat != null && Number.isFinite(Number(row.lat)) ? Number(row.lat) : null;
  const lng = row.lng != null && Number.isFinite(Number(row.lng)) ? Number(row.lng) : null;
  return {
    id: row.id,
    kind: row.kind,
    title: row.title,
    notes: row.notes || null,
    reminderDate: dateOnlyString(row.reminder_date),
    reminderTime: row.reminder_time || null,
    durationMinutes: Number(row.duration_minutes) || DEFAULT_DURATION_MINUTES,
    address: row.address || null,
    googlePlaceId: row.google_place_id || null,
    lat,
    lng,
    geocodeAttemptedAt: row.geocode_attempted_at || null,
    assignedToId: row.assigned_to_id,
    assignedToName: formatTeammateName({ name: row.assigned_to_name }, isAdmin),
    createdById: row.created_by_id,
    createdByName: formatTeammateName({ name: row.created_by_name }, isAdmin),
    status: row.status,
    approvedAt: row.approved_at || null,
    completedAt: row.completed_at || null,
    createdAt: row.created_at,
  };
}

function buildReminderApprovalSpec({ reminder, actor, assignee }) {
  const actorFirst = firstNameOnly(actor?.name);
  const assigneeFirst = firstNameOnly(assignee?.name);
  const kindLabel = reminder.kind === 'drive_by' ? 'drive-by' : 'reminder';
  const dayLabel = formatETDayDate(parseETDateTime(`${reminder.reminderDate}T12:00`));
  const rawAction = `Approve ${actorFirst} ${kindLabel} for ${assigneeFirst}`;
  const action = rawAction.slice(0, 48).trim();
  const why = `${actorFirst} asked to add a ${kindLabel} for ${assigneeFirst} on ${dayLabel}.`.slice(0, 110);

  return {
    spec: {
      area: 'Schedule',
      action,
      why,
      severity: 'needs-you',
      link: `/admin/dispatch?tab=schedule&date=${reminder.reminderDate}`,
      subject: { type: 'check', id: String(reminder.id) },
      doneWhen: 'calendar_reminder_reviewed',
      who: 'person',
    },
    opts: {
      dedupeKey: alertDedupeKey(reminder.id),
      bellDefault: true,
      detail: `${actorFirst} requested a ${kindLabel} for ${assigneeFirst} on ${dayLabel}: ${reminder.title}`,
      metadata: {
        calendar_reminder_id: reminder.id,
        assigned_to_id: reminder.assignedToId,
        created_by_id: reminder.createdById,
      },
    },
  };
}

async function listTeammates({ isAdmin = false } = {}) {
  const rows = await db('technicians')
    .where({ active: true })
    .select('id', 'name', 'role')
    .orderBy('name', 'asc');
  return rows.map((row) => ({
    id: row.id,
    name: formatTeammateName(row, isAdmin),
    role: row.role,
  }));
}

async function listReminders({ date, assignedToId = null, status = null, actor }) {
  const isAdmin = actor?.role === 'admin';
  const rawDate = date == null ? '' : String(date).trim();
  if (rawDate && !validDateOnly(rawDate)) throw makeError('Reminder date must be YYYY-MM-DD.');
  const targetDate = rawDate || etDateString();

  const query = db('calendar_reminders as cr')
    .leftJoin('technicians as assignee', 'assignee.id', 'cr.assigned_to_id')
    .leftJoin('technicians as creator', 'creator.id', 'cr.created_by_id')
    .select(
      'cr.*',
      'assignee.name as assigned_to_name',
      'creator.name as created_by_name'
    )
    .orderByRaw("CASE cr.status WHEN 'pending_approval' THEN 0 WHEN 'active' THEN 1 WHEN 'completed' THEN 2 ELSE 3 END")
    .orderByRaw('cr.reminder_time IS NULL ASC')
    .orderBy('cr.reminder_time', 'asc')
    .orderBy('cr.created_at', 'asc');

  if (isAdmin) {
    if (status) {
      if (String(status) !== 'pending_approval') {
        query.where('cr.reminder_date', targetDate);
      }
      query.where('cr.status', String(status));
    } else {
      query.where((qb) => {
        qb.where('cr.reminder_date', targetDate).whereNot('cr.status', 'dismissed');
        qb.orWhere('cr.status', 'pending_approval');
      });
    }
    if (assignedToId && UUID_RE.test(String(assignedToId))) {
      query.where('cr.assigned_to_id', String(assignedToId));
    }
  } else {
    query.where((qb) => {
      qb.where((own) => {
        own.where('cr.reminder_date', targetDate)
          .where('cr.assigned_to_id', actor.id)
          .whereIn('cr.status', ['active', 'completed']);
      });
      qb.orWhere((pending) => pending.where('cr.created_by_id', actor.id).where('cr.status', 'pending_approval'));
    });
  }

  const rows = await query;
  return rows.map((row) => serializeReminder(row, isAdmin));
}

// The columns of a stop added from the Truck page (truck-stops.js), which has already found its place.
const placeColumns = (place) => (place ? { stop_key: place.stopKey, google_place_id: place.placeId, lat: place.lat, lng: place.lng } : {});

// `place`: never from a request body. The person's own words go in `input`.
async function createReminder({ input, actor, place = null, conn = db }) {
  const isAdmin = actor?.role === 'admin';
  const clean = validateCreateInput(input, actor);

  const assignee = await conn('technicians')
    .where({ id: clean.assignedToId, active: true })
    .select('id', 'name', 'role')
    .first();
  if (!assignee) throw makeError('Selected teammate was not found.', 404, 'TEAMMATE_NOT_FOUND');

  const needsApproval = !isAdmin && !sameUuid(assignee.id, actor.id);
  const now = new Date();
  const initialStatus = needsApproval ? 'pending_approval' : 'active';

  const serialized = await conn.transaction(async (trx) => {
    const [inserted] = await trx('calendar_reminders')
      .insert({
        kind: clean.kind,
        title: clean.title,
        notes: clean.notes,
        reminder_date: clean.reminderDate,
        reminder_time: clean.reminderTime,
        duration_minutes: clean.durationMinutes,
        address: clean.address,
        assigned_to_id: assignee.id,
        created_by_id: actor.id,
        status: initialStatus,
        approved_by_id: isAdmin ? actor.id : null,
        approved_at: isAdmin ? now : null,
        created_at: now,
        updated_at: now,
        ...placeColumns(place),
      })
      .returning('*');

    const out = serializeReminder({
      ...inserted,
      assigned_to_name: assignee.name,
      created_by_name: actor.name,
    }, isAdmin);

    if (needsApproval) {
      const { spec, opts } = buildReminderApprovalSpec({
        reminder: out,
        actor,
        assignee,
      });
      const alert = await raiseAdminAlert('schedule', spec, { ...opts, trx });
      if (!alert?.id || alert?.suppressed) {
        throw makeError('Could not ring the office bell for approval.', 503, 'ALERT_UNAVAILABLE');
      }
    }

    return out;
  }).catch((err) => {
    if (err.code === '23505' && err.constraint === 'calendar_reminders_one_live_stop') throw makeError('Already added.', 409, 'ALREADY_ADDED');
    throw err;
  });

  if (serialized.address && !place) {
    scheduleReminderGeocode({ id: serialized.id, address: serialized.address });
  }
  return serialized;
}

async function approveReminder({ reminderId, decision, actor }) {
  if (actor?.role !== 'admin') throw makeError('Admin access required.', 403, 'FORBIDDEN');
  if (!UUID_RE.test(String(reminderId || ''))) throw makeError('Reminder id is invalid.');
  if (decision !== 'approve' && decision !== 'decline') {
    throw makeError('Decision must be approve or decline.');
  }

  const nextStatus = decision === 'approve' ? 'active' : 'dismissed';
  const now = new Date();

  const result = await db.transaction(async (trx) => {
    const [updated] = await trx('calendar_reminders')
      .where({ id: reminderId, status: 'pending_approval' })
      .update({
        status: nextStatus,
        approved_by_id: actor.id,
        approved_at: now,
        updated_at: now,
      })
      .returning('*');

    if (!updated) {
      const existing = await trx('calendar_reminders').where({ id: reminderId }).first();
      if (!existing) throw makeError('Reminder not found.', 404, 'NOT_FOUND');
      throw makeError('Reminder request was already reviewed.', 409, 'ALREADY_REVIEWED');
    }

    await alertEpisodes.closeAdminAlertKeys(
      trx,
      [alertDedupeKey(updated.id)],
      'reminder_reviewed',
      { resolution: decision === 'approve' ? 'Cleared: reminder request approved' : 'Cleared: reminder request declined' }
    );
    return loadSerializedById(updated.id, true, trx);
  });

  if (decision === 'approve' && result?.address && result.lat == null) {
    scheduleReminderGeocode({ id: result.id, address: result.address });
  }
  return result;
}

const EDITABLE_PATCH_KEYS = ['kind', 'title', 'notes', 'reminderDate', 'reminderTime', 'durationMinutes', 'address', 'assignedToId'];

const PATCH_PARSERS = [
  ['status', 'status', (v) => {
    if (!VALID_PATCH_STATUSES.has(v)) throw makeError('Status must be active, completed, or dismissed.');
    return v;
  }],
  ['kind', 'kind', (v) => parseKind(v)],
  ['title', 'title', (v) => parseRequiredTitle(v)],
  ['notes', 'notes', (v) => parseTextField(v, { label: 'Notes', maxLen: 500 })],
  ['reminderDate', 'reminder_date', (v) => parseReminderDate(v)],
  ['reminderTime', 'reminder_time', (v) => parseReminderTime(v)],
  ['durationMinutes', 'duration_minutes', (v) => parseDurationMinutes(v)],
  ['address', 'address', (v) => parseTextField(v, { label: 'Address', maxLen: 240 })],
  ['assignedToId', 'assigned_to_id', (v) => parseAssigneeId(v)],
];

function parsePatchFields(patch = {}) {
  const updates = {};
  for (const [key, col, parse] of PATCH_PARSERS) {
    if (patch[key] !== undefined) updates[col] = parse(patch[key]);
  }
  if (!Object.keys(updates).length) throw makeError('No reminder updates were provided.');
  return updates;
}

function assertPatchPermissions({ existing, updates, isAdmin, actor, hasFieldEdits }) {
  if (isAdmin && existing.status === 'pending_approval') {
    throw makeError('Use approve or decline to review pending reminder requests.', 409, 'USE_APPROVE_ENDPOINT');
  }
  const isOwnerAssignee = sameUuid(existing.assigned_to_id, actor.id)
    && (existing.status === 'active' || existing.status === 'completed');
  const isCreatorWithdrawingPending = sameUuid(existing.created_by_id, actor.id)
    && existing.status === 'pending_approval'
    && updates.status === 'dismissed'
    && !hasFieldEdits;
  if (!isAdmin && !isOwnerAssignee && !isCreatorWithdrawingPending) {
    throw makeError('Cannot update another teammate reminder.', 403, 'FORBIDDEN');
  }
  if (!isAdmin && updates.assigned_to_id && !sameUuid(updates.assigned_to_id, existing.assigned_to_id)) {
    throw makeError('Only admins can reassign reminders to another teammate.', 403, 'FORBIDDEN');
  }
  return { isOwnerAssignee };
}

function scopeReminderUpdate(trx, { reminderId, existing, isAdmin, isOwnerAssignee, actor }) {
  const scoped = trx('calendar_reminders');
  if (isAdmin) {
    scoped.where({ id: reminderId, status: existing.status });
  } else if (isOwnerAssignee) {
    scoped.where({ id: reminderId, assigned_to_id: actor.id }).whereIn('status', ['active', 'completed']);
  } else {
    scoped.where({ id: reminderId, created_by_id: actor.id, status: 'pending_approval' });
  }
  return scoped;
}

function buildUpdatePatch(updates, existing, now) {
  const dbPatch = { ...updates, updated_at: now };
  if (updates.status !== undefined) {
    dbPatch.completed_at = updates.status === 'completed' ? now : null;
  }
  const addressChanged = updates.address !== undefined && updates.address !== (existing.address || null);
  if (addressChanged) {
    dbPatch.lat = null;
    dbPatch.lng = null;
    dbPatch.geocode_attempted_at = null;
  }
  return { dbPatch, regeocodeAddress: addressChanged ? updates.address : null };
}

async function lockReminderForUpdate(trx, reminderId) {
  const q = trx('calendar_reminders').where({ id: reminderId });
  if (typeof q.forUpdate === 'function') q.forUpdate();
  return q.first();
}

async function updateReminder({ reminderId, patch = {}, actor }) {
  if (!UUID_RE.test(String(reminderId || ''))) throw makeError('Reminder id is invalid.');
  const updates = parsePatchFields(patch);
  const hasFieldEdits = EDITABLE_PATCH_KEYS.some((key) => patch[key] !== undefined);
  const isAdmin = actor?.role === 'admin';
  let regeocodeAddress = null;

  const result = await db.transaction(async (trx) => {
    const existing = await lockReminderForUpdate(trx, reminderId);
    if (!existing) throw makeError('Reminder not found.', 404, 'NOT_FOUND');

    const { isOwnerAssignee } = assertPatchPermissions({ existing, updates, isAdmin, actor, hasFieldEdits });

    if (updates.assigned_to_id && !sameUuid(updates.assigned_to_id, existing.assigned_to_id)) {
      const assignee = await trx('technicians').where({ id: updates.assigned_to_id, active: true }).first('id');
      if (!assignee) throw makeError('Selected teammate was not found.', 404, 'TEAMMATE_NOT_FOUND');
    }

    const scoped = scopeReminderUpdate(trx, { reminderId, existing, isAdmin, isOwnerAssignee, actor });
    const built = buildUpdatePatch(updates, existing, new Date());
    regeocodeAddress = built.regeocodeAddress;

    const [updated] = await scoped.update(built.dbPatch).returning('*');
    if (!updated) throw makeError('Reminder status changed concurrently.', 409, 'CONCURRENT_UPDATE');

    if (existing.status === 'pending_approval') {
      await alertEpisodes.closeAdminAlertKeys(
        trx,
        [alertDedupeKey(updated.id)],
        'reminder_reviewed',
        { resolution: 'Cleared: pending reminder request closed' }
      );
    }
    // Serialize inside the same locked transaction so a post-commit admin
    // reassignment can never expose another teammate's new details on reload.
    return loadSerializedById(updated.id, isAdmin, trx);
  });

  if (regeocodeAddress) {
    scheduleReminderGeocode({ id: reminderId, address: regeocodeAddress });
  }
  return result;
}

async function loadSerializedById(id, isAdmin, conn = db) {
  const row = await conn('calendar_reminders as cr')
    .leftJoin('technicians as assignee', 'assignee.id', 'cr.assigned_to_id')
    .leftJoin('technicians as creator', 'creator.id', 'cr.created_by_id')
    .select('cr.*', 'assignee.name as assigned_to_name', 'creator.name as created_by_name')
    .where('cr.id', id)
    .first();
  return row ? serializeReminder(row, isAdmin) : null;
}

module.exports = {
  DEFAULT_DURATION_MINUTES,
  alertDedupeKey,
  buildReminderApprovalSpec,
  listTeammates,
  listReminders,
  createReminder,
  approveReminder,
  updateReminder,
};
