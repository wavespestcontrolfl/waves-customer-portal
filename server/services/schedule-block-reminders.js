/**
 * Mid-day schedule blocks + phone/bell reminders (owner ruling 2026-12-04).
 *
 * Writes standard `block_type = 'blocked'` rows into `tech_schedule_blocks` so
 * auto-dispatch, day-replan, and capacity-mode scheduling respect the blocked
 * window automatically, and fires a native iPhone/Web push banner + portal bell
 * before the block starts for both admins and technicians.
 */
const db = require('../models/db');
const logger = require('./logger');
const { recordAuditEvent } = require('./audit-log');
const { etDateString, parseETDateTime } = require('../utils/datetime-et');
const { occupiedRows } = require('./scheduling/visit-capacity');
const { acquireOccupancyLock } = require('./scheduling/occupancy');
const { bookedVisitOrLiveHold } = require('./scheduling/reservation-occupancy');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?$/;
const CLOSED_VISIT_STATUSES = ['cancelled', 'completed', 'skipped', 'no_show', 'rescheduled'];
const CLAIM_LIMIT = 50;

class ScheduleBlockError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    Object.assign(this, extra);
  }
}

function isRealDate(ymd) {
  const m = DATE_RE.exec(String(ymd || ''));
  if (!m) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

function parseTimeToMinutes(raw) {
  const m = TIME_RE.exec(String(raw || '').trim());
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}

function normalizeTime(raw) {
  const m = TIME_RE.exec(String(raw || '').trim());
  if (!m) return null;
  return `${m[1]}:${m[2]}:${m[3] || '00'}`;
}

function formatTime12(raw) {
  const m = TIME_RE.exec(String(raw || '').trim());
  if (!m) return String(raw || '');
  const h24 = Number(m[1]);
  const min = m[2];
  const suffix = h24 >= 12 ? 'PM' : 'AM';
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  return `${h12}:${min} ${suffix}`;
}

function formatDateOnly(val) {
  if (!val) return null;
  if (typeof val === 'string') return val.slice(0, 10);
  if (val instanceof Date) return val.toISOString().slice(0, 10);
  return String(val).slice(0, 10);
}

async function countOverlappingVisits(conn, technicianId, date, startMin, endMin) {
  const rows = await conn('scheduled_services')
    .where({ scheduled_date: date })
    .where((q) => q.where('technician_id', technicianId).orWhereNull('technician_id'))
    .whereNotIn('status', CLOSED_VISIT_STATUSES)
    .where(bookedVisitOrLiveHold)
    .select(
      'id', 'customer_id', 'technician_id', 'scheduled_date',
      'window_start', 'window_end', 'estimated_duration_minutes', 'reservation_service_mix',
    );

  let conflicts = 0;
  for (const r of occupiedRows(rows)) {
    if (r.startMin === null || r.endMin === null) continue;
    if (r.startMin < endMin && r.endMin > startMin) conflicts += 1;
  }
  return conflicts;
}

function parseReminderMinutes(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 1440) {
    throw new ScheduleBlockError(400, 'Reminder lead time must be between 0 and 1440 minutes.');
  }
  return parsed;
}

function validateBlockInput({ technicianId, date, startTime, endTime, title, notes, reminderMinutesBefore }) {
  if (!UUID_RE.test(String(technicianId || ''))) {
    throw new ScheduleBlockError(400, 'Please pick a valid staff member.');
  }
  if (!isRealDate(date)) {
    throw new ScheduleBlockError(400, 'Please enter a valid date (YYYY-MM-DD).');
  }
  if (date < etDateString(new Date())) {
    throw new ScheduleBlockError(400, 'Cannot create a schedule block in the past.');
  }
  const startMin = parseTimeToMinutes(startTime);
  const endMin = parseTimeToMinutes(endTime);
  if (startMin === null || endMin === null || endMin <= startMin) {
    throw new ScheduleBlockError(400, 'End time must be after start time.');
  }
  const normStart = normalizeTime(startTime);
  if (parseETDateTime(`${date}T${normStart}`) <= new Date()) {
    throw new ScheduleBlockError(400, 'Start time must be in the future.');
  }
  const cleanTitle = String(title || '').trim();
  if (!cleanTitle || cleanTitle.length > 80) {
    throw new ScheduleBlockError(400, 'Title is required and must be 80 characters or fewer.');
  }
  const trimmedNotes = notes == null ? '' : String(notes).trim();
  return {
    startMin,
    endMin,
    normStart,
    normEnd: normalizeTime(endTime),
    cleanTitle,
    cleanNotes: trimmedNotes ? trimmedNotes.slice(0, 255) : null,
    remMins: parseReminderMinutes(reminderMinutesBefore),
  };
}

async function createBlock({
  technicianId,
  date,
  startTime,
  endTime,
  title,
  notes = null,
  reminderMinutesBefore = 15,
  actorId = null,
}, conn = db) {
  const { startMin, endMin, normStart, normEnd, cleanTitle, cleanNotes, remMins } = validateBlockInput({
    technicianId, date, startTime, endTime, title, notes, reminderMinutesBefore,
  });

  const doCreate = async (trx) => {
    if (typeof conn.transaction === 'function') {
      await acquireOccupancyLock(trx, date);
    }
    const tech = await trx('technicians')
      .where({ id: technicianId, active: true })
      .first('id', 'name', 'role');
    if (!tech) {
      throw new ScheduleBlockError(404, 'Active staff member not found.');
    }

    const conflictCount = await countOverlappingVisits(trx, technicianId, date, startMin, endMin);
    if (conflictCount > 0) {
      throw new ScheduleBlockError(
        409,
        `${tech.name} already has ${conflictCount} scheduled ${conflictCount === 1 ? 'visit' : 'visits'} during this window. Move or reschedule first.`,
        { code: 'OVERLAPS_SCHEDULED_VISITS', conflictCount },
      );
    }

    const reminderExpr = remMins === null
      ? null
      : trx.raw("((?::date + ?::time) AT TIME ZONE 'America/New_York') - make_interval(mins => ?)", [date, normStart, remMins]);

    const [inserted] = await trx('tech_schedule_blocks')
      .insert({
        technician_id: technicianId,
        date,
        start_time: normStart,
        end_time: normEnd,
        block_type: 'blocked',
        title: cleanTitle,
        notes: cleanNotes,
        reminder_minutes_before: remMins,
        reminder_at: reminderExpr,
      })
      .returning('*');

    return { inserted, tech };
  };

  const { inserted, tech } = typeof conn.transaction === 'function'
    ? await conn.transaction(doCreate)
    : await doCreate(conn);

  await recordAuditEvent({
    actor_type: 'admin',
    actor_id: actorId,
    action: 'schedule_block.created',
    resource_type: 'tech_schedule_block',
    resource_id: inserted.id,
    metadata: { technician_id: technicianId, date, start_time: normStart, end_time: normEnd, reminder_minutes_before: remMins },
  });

  return {
    ...inserted,
    date: formatDateOnly(inserted.date),
    technician_name: tech.name,
    technician_role: tech.role,
  };
}

async function listBlocks({ from, to, technicianId } = {}, conn = db) {
  const fromDate = isRealDate(from) ? from : etDateString(new Date());
  let q = conn('tech_schedule_blocks as b')
    .join('technicians as t', 'b.technician_id', 't.id')
    .whereNotNull('b.title')
    .where('b.date', '>=', fromDate)
    .orderBy('b.date', 'asc')
    .orderBy('b.start_time', 'asc')
    .select(
      'b.id', 'b.technician_id', 'b.date', 'b.start_time', 'b.end_time',
      'b.block_type', 'b.title', 'b.notes', 'b.reminder_minutes_before',
      'b.reminder_at', 'b.reminder_sent_at', 'b.created_at',
      't.name as technician_name', 't.role as technician_role',
    );
  if (isRealDate(to)) q = q.where('b.date', '<=', to);
  if (technicianId && UUID_RE.test(String(technicianId))) q = q.where('b.technician_id', technicianId);
  const rows = await q.limit(200);
  return rows.map((r) => ({ ...r, date: formatDateOnly(r.date) }));
}

async function listActiveStaff(conn = db) {
  return conn('technicians')
    .where({ active: true })
    .orderBy('name', 'asc')
    .select('id', 'name', 'role');
}

async function deleteBlock(id, actorId = null, conn = db) {
  if (!UUID_RE.test(String(id || ''))) {
    throw new ScheduleBlockError(400, 'Invalid block ID.');
  }
  const [deleted] = await conn('tech_schedule_blocks')
    .where({ id })
    .whereNotNull('title')
    .del()
    .returning('*');
  if (!deleted) {
    throw new ScheduleBlockError(404, 'Schedule block not found.');
  }
  await recordAuditEvent({
    actor_type: 'admin',
    actor_id: actorId,
    action: 'schedule_block.deleted',
    resource_type: 'tech_schedule_block',
    resource_id: deleted.id,
    metadata: { technician_id: deleted.technician_id, date: formatDateOnly(deleted.date) },
  });
  return { ...deleted, date: formatDateOnly(deleted.date) };
}

async function claimDueBlocks(conn = db) {
  const result = await conn.raw(`
    UPDATE tech_schedule_blocks
    SET reminder_sent_at = NOW(), updated_at = NOW()
    WHERE id IN (
      SELECT id
      FROM tech_schedule_blocks
      WHERE title IS NOT NULL
        AND technician_id IS NOT NULL
        AND reminder_at IS NOT NULL
        AND reminder_sent_at IS NULL
        AND reminder_at <= NOW()
        AND ((date + end_time) AT TIME ZONE 'America/New_York') > NOW()
        AND (
          ((date + start_time) AT TIME ZONE 'America/New_York') > NOW()
          OR (reminder_minutes_before = 0 AND reminder_at >= NOW() - interval '15 minutes')
        )
      ORDER BY reminder_at ASC
      LIMIT ?
      FOR UPDATE SKIP LOCKED
    )
    RETURNING *
  `, [CLAIM_LIMIT]);
  return result.rows || [];
}

async function deliverBlockReminder(block, deps = {}) {
  const conn = deps.db || db;
  const PushService = deps.PushService || require('./push-notifications');
  const NotificationService = deps.NotificationService || require('./notification-service');

  const tech = await conn('technicians')
    .where({ id: block.technician_id, active: true })
    .first('id', 'name', 'role');
  if (!tech) return { skipped: 'inactive_staff' };

  const startLabel = formatTime12(block.start_time);
  const endLabel = formatTime12(block.end_time);
  const pushTitle = `${block.title} at ${startLabel}`;
  const pushBody = `${startLabel}–${endLabel} ET${block.notes ? ` · ${block.notes}` : ''}`;
  const link = '/admin/dispatch?tab=schedule';
  const tag = `schedule-block-reminder:${block.id}`;

  if (tech.role === 'admin') {
    await NotificationService.notifyAdmin('system', pushTitle, pushBody, {
      bell: true,
      dedupeKey: tag,
      link,
      metadata: { opsWho: 'person', blockId: block.id },
    });
  } else {
    await conn('tech_notifications').insert({
      technician_id: tech.id,
      type: 'schedule_block_reminder',
      message: pushBody,
      payload: {
        headline: pushTitle,
        block_id: block.id,
        date: formatDateOnly(block.date),
        start_time: block.start_time,
        end_time: block.end_time,
      },
    });
  }

  try {
    await PushService.sendToAdminUser(tech.id, {
      title: pushTitle,
      body: pushBody,
      url: link,
      tag,
    });
  } catch (pushErr) {
    logger.warn(`[schedule-block-reminders] push failed for block ${block.id} (${pushErr.code || pushErr.name})`);
  }

  return { delivered: true, role: tech.role };
}

async function processDueScheduleBlockReminders(deps = {}) {
  const conn = deps.db || db;
  const claimed = await claimDueBlocks(conn);
  if (!claimed.length) return { claimed: 0, delivered: 0, errors: 0 };

  let delivered = 0;
  let errors = 0;
  for (const block of claimed) {
    try {
      const res = await deliverBlockReminder(block, deps);
      if (res.delivered) delivered += 1;
    } catch (err) {
      errors += 1;
      logger.error(`[schedule-block-reminders] delivery failed for block ${block.id} (${err.code || err.name})`);
      try {
        await conn('tech_schedule_blocks').where({ id: block.id }).update({ reminder_sent_at: null });
      } catch (releaseErr) {
        logger.warn(`[schedule-block-reminders] claim release failed for block ${block.id} (${releaseErr.code || releaseErr.name})`);
      }
    }
  }
  logger.info(`[schedule-block-reminders] claimed=${claimed.length} delivered=${delivered} errors=${errors}`);
  return { claimed: claimed.length, delivered, errors };
}

module.exports = {
  ScheduleBlockError,
  createBlock,
  listBlocks,
  listActiveStaff,
  deleteBlock,
  claimDueBlocks,
  deliverBlockReminder,
  processDueScheduleBlockReminders,
  formatTime12,
};
