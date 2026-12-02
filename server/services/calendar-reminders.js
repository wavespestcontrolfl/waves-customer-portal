'use strict';

/**
 * Non-blocking Calendar Reminders & Drive-Bys (V1).
 *
 * Completely separate from `scheduled_services`:
 * - Never blocks booking availability or sends customer SMS/emails.
 * - Technicians can add reminders/drive-bys directly to their own day (`active`).
 * - Technician requests assigned to another teammate save as `pending_approval`
 *   and ring an admin bell first; the recipient never sees the request until approved.
 */

const db = require('../models/db');
const logger = require('./logger');
const { raiseAdminAlert } = require('./admin-alert-compose');
const alertEpisodes = require('./admin-alert-episodes');
const { etDateString, dateOnlyString, parseETDateTime, formatETDayDate } = require('../utils/datetime-et');

const VALID_KINDS = new Set(['reminder', 'drive_by']);
const VALID_PATCH_STATUSES = new Set(['active', 'completed', 'dismissed']);
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const HHMM_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isValidIsoDate(value) {
  if (!ISO_DATE_RE.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function makeError(message, status = 400, code = 'INVALID_INPUT') {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  err.isOperational = true;
  return err;
}

function alertDedupeKey(reminderId) {
  return `calendar-reminder:approval:${reminderId}`;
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

function trimOptionalText(value, maxLen) {
  if (value == null) return null;
  const text = String(value).replace(/\s+/g, ' ').trim();
  if (!text) return null;
  return text.slice(0, maxLen);
}

function validateCreateInput(input, actor) {
  const kind = input?.kind ? String(input.kind).trim() : 'reminder';
  if (!VALID_KINDS.has(kind)) throw makeError('Reminder kind must be reminder or drive_by.');

  const title = trimOptionalText(input?.title, 160);
  if (!title) throw makeError('Title is required.');

  const notes = trimOptionalText(input?.notes, 500);
  const address = trimOptionalText(input?.address, 240);

  const reminderDate = input?.reminderDate ? String(input.reminderDate).trim() : etDateString();
  if (!isValidIsoDate(reminderDate)) throw makeError('Reminder date must be YYYY-MM-DD.');

  let reminderTime = null;
  if (input?.reminderTime != null && String(input.reminderTime).trim() !== '') {
    reminderTime = String(input.reminderTime).trim();
    if (!HHMM_RE.test(reminderTime)) throw makeError('Reminder time must be HH:MM (24-hour).');
  }

  const assignedToId = input?.assignedToId ? String(input.assignedToId).trim() : String(actor.id);
  if (!UUID_RE.test(assignedToId)) throw makeError('Assignee id is invalid.');

  return { kind, title, notes, address, reminderDate, reminderTime, assignedToId };
}

function serializeReminder(row, isAdmin) {
  return {
    id: row.id,
    kind: row.kind,
    title: row.title,
    notes: row.notes || null,
    reminderDate: dateOnlyString(row.reminder_date),
    reminderTime: row.reminder_time || null,
    address: row.address || null,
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
      link: `/admin/dispatch?tab=board&date=${reminder.reminderDate}`,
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
  if (rawDate && !isValidIsoDate(rawDate)) throw makeError('Reminder date must be YYYY-MM-DD.');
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

async function createReminder({ input, actor }) {
  const isAdmin = actor?.role === 'admin';
  const clean = validateCreateInput(input, actor);

  const assignee = await db('technicians')
    .where({ id: clean.assignedToId, active: true })
    .select('id', 'name', 'role')
    .first();
  if (!assignee) throw makeError('Selected teammate was not found.', 404, 'TEAMMATE_NOT_FOUND');

  const needsApproval = !isAdmin && String(clean.assignedToId) !== String(actor.id);
  const now = new Date();
  const initialStatus = needsApproval ? 'pending_approval' : 'active';

  const [inserted] = await db('calendar_reminders')
    .insert({
      kind: clean.kind,
      title: clean.title,
      notes: clean.notes,
      reminder_date: clean.reminderDate,
      reminder_time: clean.reminderTime,
      address: clean.address,
      assigned_to_id: clean.assignedToId,
      created_by_id: actor.id,
      status: initialStatus,
      approved_by_id: isAdmin ? actor.id : null,
      approved_at: isAdmin ? now : null,
      created_at: now,
      updated_at: now,
    })
    .returning('*');

  const serialized = serializeReminder({
    ...inserted,
    assigned_to_name: assignee.name,
    created_by_name: actor.name,
  }, isAdmin);

  if (needsApproval) {
    try {
      const { spec, opts } = buildReminderApprovalSpec({
        reminder: serialized,
        actor,
        assignee,
      });
      await raiseAdminAlert('schedule', spec, opts);
    } catch (err) {
      logger.warn(`[calendar-reminders] failed to raise approval bell for ${serialized.id}: ${err.message}`);
    }
  }

  return serialized;
}

async function closeApprovalBellSafe(reminderId, resolution) {
  try {
    await alertEpisodes.closeAdminAlertKeys(db, [alertDedupeKey(reminderId)], 'reminder_reviewed', { resolution });
  } catch (err) {
    logger.warn(`[calendar-reminders] failed to close approval bell for ${reminderId}: ${err.message}`);
  }
}

async function approveReminder({ reminderId, decision, actor }) {
  if (actor?.role !== 'admin') throw makeError('Admin access required.', 403, 'FORBIDDEN');
  if (!UUID_RE.test(String(reminderId || ''))) throw makeError('Reminder id is invalid.');
  if (decision !== 'approve' && decision !== 'decline') {
    throw makeError('Decision must be approve or decline.');
  }

  const nextStatus = decision === 'approve' ? 'active' : 'dismissed';
  const now = new Date();
  const [updated] = await db('calendar_reminders')
    .where({ id: reminderId, status: 'pending_approval' })
    .update({
      status: nextStatus,
      approved_by_id: actor.id,
      approved_at: now,
      updated_at: now,
    })
    .returning('*');

  if (!updated) {
    const existing = await db('calendar_reminders').where({ id: reminderId }).first();
    if (!existing) throw makeError('Reminder not found.', 404, 'NOT_FOUND');
    throw makeError('Reminder request was already reviewed.', 409, 'ALREADY_REVIEWED');
  }

  await closeApprovalBellSafe(
    reminderId,
    decision === 'approve' ? 'Cleared: reminder request approved' : 'Cleared: reminder request declined'
  );

  return loadSerializedById(updated.id, true);
}

async function updateReminderStatus({ reminderId, status, actor }) {
  if (!UUID_RE.test(String(reminderId || ''))) throw makeError('Reminder id is invalid.');
  if (!VALID_PATCH_STATUSES.has(status)) {
    throw makeError('Status must be active, completed, or dismissed.');
  }

  const existing = await db('calendar_reminders').where({ id: reminderId }).first();
  if (!existing) throw makeError('Reminder not found.', 404, 'NOT_FOUND');

  const isAdmin = actor?.role === 'admin';
  const isOwnerAssignee = String(existing.assigned_to_id) === String(actor.id)
    && (existing.status === 'active' || existing.status === 'completed');
  const isCreatorWithdrawingPending = String(existing.created_by_id) === String(actor.id)
    && existing.status === 'pending_approval'
    && status === 'dismissed';

  if (!isAdmin && !isOwnerAssignee && !isCreatorWithdrawingPending) {
    throw makeError('Cannot update another teammate reminder.', 403, 'FORBIDDEN');
  }

  const now = new Date();
  await db('calendar_reminders')
    .where({ id: reminderId })
    .update({
      status,
      completed_at: status === 'completed' ? now : null,
      updated_at: now,
    });

  if (existing.status === 'pending_approval') {
    await closeApprovalBellSafe(reminderId, 'Cleared: pending reminder request closed');
  }

  return loadSerializedById(reminderId, isAdmin);
}

async function loadSerializedById(id, isAdmin) {
  const row = await db('calendar_reminders as cr')
    .leftJoin('technicians as assignee', 'assignee.id', 'cr.assigned_to_id')
    .leftJoin('technicians as creator', 'creator.id', 'cr.created_by_id')
    .select('cr.*', 'assignee.name as assigned_to_name', 'creator.name as created_by_name')
    .where('cr.id', id)
    .first();
  return row ? serializeReminder(row, isAdmin) : null;
}

module.exports = {
  alertDedupeKey,
  buildReminderApprovalSpec,
  listTeammates,
  listReminders,
  createReminder,
  approveReminder,
  updateReminderStatus,
};
