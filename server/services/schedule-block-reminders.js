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
const { etDateString, etParts, parseETDateTime } = require('../utils/datetime-et');
const { validDateOnly, dateOnlyString } = require('../utils/date-only');
const { occupiedRows } = require('./scheduling/visit-capacity');
const { acquireOccupancyLock } = require('./scheduling/occupancy');
const { bookedVisitOrLiveHold } = require('./scheduling/reservation-occupancy');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?$/;
const CLOSED_VISIT_STATUSES = ['cancelled', 'completed', 'skipped', 'no_show', 'rescheduled'];
const CLAIM_LIMIT = 50;
const LEAD_CALLBACK_SOURCE = 'lead_callback';
const LEAD_CALLBACK_BLOCK_TYPE = 'reminder';
const CALLBACK_BLOCK_DURATION_MIN = 15;

class ScheduleBlockError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    Object.assign(this, extra);
  }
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

// `keepsStart`: an edit that leaves the start alone, so a block that has begun can still get a new end or title.
function validateBlockInput({ technicianId, date, startTime, endTime, title, notes, reminderMinutesBefore }, keepsStart = false) {
  if (!UUID_RE.test(String(technicianId || ''))) {
    throw new ScheduleBlockError(400, 'Please pick a valid staff member.');
  }
  if (!validDateOnly(date)) {
    throw new ScheduleBlockError(400, 'Please enter a valid date (YYYY-MM-DD).');
  }
  const startMin = parseTimeToMinutes(startTime);
  const endMin = parseTimeToMinutes(endTime);
  if (startMin === null || endMin === null || endMin <= startMin) {
    throw new ScheduleBlockError(400, 'End time must be after start time.');
  }
  const normStart = normalizeTime(startTime);
  if (!keepsStart && parseETDateTime(`${date}T${normStart}`) <= new Date()) {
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

async function activeStaffMember(trx, technicianId) {
  const tech = await trx('technicians')
    .where({ id: technicianId, active: true })
    .first('id', 'name', 'role');
  if (!tech) {
    throw new ScheduleBlockError(404, 'Active staff member not found.');
  }
  return tech;
}

async function refuseOverVisits(trx, tech, date, { startMin, endMin }) {
  const conflictCount = await countOverlappingVisits(trx, tech.id, date, startMin, endMin);
  if (conflictCount > 0) {
    throw new ScheduleBlockError(
      409,
      `${tech.name} already has ${conflictCount} scheduled ${conflictCount === 1 ? 'visit' : 'visits'} during this window. Move or reschedule first.`,
      { code: 'OVERLAPS_SCHEDULED_VISITS', conflictCount },
    );
  }
}

// The columns a create and an edit both write.
const blockColumns = (trx, { technicianId, date }, { normStart, normEnd, cleanTitle, cleanNotes, remMins }) => ({
  technician_id: technicianId,
  date,
  start_time: normStart,
  end_time: normEnd,
  title: cleanTitle,
  notes: cleanNotes,
  reminder_minutes_before: remMins,
  reminder_at: remMins === null
    ? null
    : trx.raw("((?::date + ?::time) AT TIME ZONE 'America/New_York') - make_interval(mins => ?)", [date, normStart, remMins]),
});

const blockAnswer = (row, tech) => ({ ...row, date: dateOnlyString(row.date), technician_name: tech.name, technician_role: tech.role });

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
  const clean = validateBlockInput({
    technicianId, date, startTime, endTime, title, notes, reminderMinutesBefore,
  });

  const doCreate = async (trx) => {
    if (typeof conn.transaction === 'function') {
      await acquireOccupancyLock(trx, date);
    }
    const tech = await activeStaffMember(trx, technicianId);
    await refuseOverVisits(trx, tech, date, clean);

    const [inserted] = await trx('tech_schedule_blocks')
      .insert({ ...blockColumns(trx, { technicianId, date }, clean), block_type: 'blocked' })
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
    metadata: { technician_id: technicianId, date, start_time: clean.normStart, end_time: clean.normEnd, reminder_minutes_before: clean.remMins },
  });

  return blockAnswer(inserted, tech);
}

const blockTimes = (row) => ({ technician_id: row.technician_id, date: dateOnlyString(row.date), start_time: row.start_time, end_time: row.end_time, reminder_minutes_before: row.reminder_minutes_before });

// Saves an edited block. A booked callback's row follows the callback itself, so it is not edited here.
async function updateBlock({ id, actorId = null, ...input }, conn = db) {
  if (!UUID_RE.test(String(id || ''))) throw new ScheduleBlockError(400, 'Invalid block ID.');
  return conn.transaction(async (trx) => {
    // The day's lock before the row, as every other writer of the day takes them.
    if (validDateOnly(input.date)) await acquireOccupancyLock(trx, input.date);
    const saved = await trx('tech_schedule_blocks').where({ id }).whereNotNull('title').forUpdate().first();
    if (!saved) throw new ScheduleBlockError(404, 'Schedule block not found.');
    if (saved.block_type !== 'blocked') throw new ScheduleBlockError(409, 'This is a booked callback. Change the callback instead.');
    const before = blockTimes(saved);
    const clean = validateBlockInput(input, input.date === before.date && normalizeTime(input.startTime) === before.start_time);
    const tech = await activeStaffMember(trx, input.technicianId);
    const columns = blockColumns(trx, input, clean);
    const changed = (...keys) => keys.some((key) => columns[key] !== before[key]);
    if (changed('technician_id', 'date', 'start_time', 'end_time')) await refuseOverVisits(trx, tech, input.date, clean);
    // A new time, person or lead time alerts again; anything else leaves a sent alert sent.
    if (changed('technician_id', 'date', 'start_time', 'reminder_minutes_before')) columns.reminder_sent_at = null;
    const [row] = await trx('tech_schedule_blocks').where({ id }).update({ ...columns, updated_at: trx.fn.now() }).returning('*');
    await recordAuditEvent({
      actor_type: 'admin', actor_id: actorId, action: 'schedule_block.updated', resource_type: 'tech_schedule_block', resource_id: id,
      metadata: { before, after: blockTimes(row) }, critical: true, trx,
    });
    return blockAnswer(row, tech);
  });
}

async function listBlocks({ from, to, technicianId } = {}, conn = db) {
  const fromDate = validDateOnly(from) ? from : etDateString(new Date());
  let q = conn('tech_schedule_blocks as b')
    .join('technicians as t', 'b.technician_id', 't.id')
    .whereNotNull('b.title')
    .where('b.date', '>=', fromDate)
    .orderBy('b.date', 'asc')
    .orderBy('b.start_time', 'asc')
    .select(
      'b.id', 'b.technician_id', 'b.date', 'b.start_time', 'b.end_time',
      'b.block_type', 'b.title', 'b.notes', 'b.reminder_minutes_before',
      'b.reminder_at', 'b.reminder_sent_at', 'b.source', 'b.source_id', 'b.created_at',
      't.name as technician_name', 't.role as technician_role',
    );
  if (validDateOnly(to)) q = q.where('b.date', '<=', to);
  if (technicianId && UUID_RE.test(String(technicianId))) q = q.where('b.technician_id', technicianId);
  const rows = await q.limit(200);
  return rows.map((r) => ({ ...r, date: dateOnlyString(r.date) }));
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
    metadata: { technician_id: deleted.technician_id, date: dateOnlyString(deleted.date) },
  });
  return { ...deleted, date: dateOnlyString(deleted.date) };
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

// One alert per person and time: a retry is the same alert, a block moved after it alerted is a new one.
const alertKey = (block) => `schedule-block-reminder:${block.id}:${block.technician_id}:${new Date(block.reminder_at).getTime()}`;

// A technician's own reminder while technician alerts are off (tech-alerts.js): the office is told instead.
async function tellOfficeOfBlock(tech, block) {
  const told = await require('./tech-alerts').tellOffice({
    technicianId: tech.id, key: alertKey(block), detail: block.notes,
    say: (_who, name) => `${name}, ${block.title} at ${formatTime12(block.start_time)}`,
    why: (name) => `${name}'s route is blocked ${formatTime12(block.start_time)} to ${formatTime12(block.end_time)}`,
  });
  // Thrown, the block's claim is released and the next run tries again.
  if (!told) throw new Error('the admin notification was not saved');
  return { delivered: true, role: tech.role };
}

async function deliverBlockReminder(block, deps = {}) {
  const conn = deps.db || db;
  const PushService = deps.PushService || require('./push-notifications');
  const { raiseAdminAlert, breaksAlertRules, cutAtWord } = deps.AdminAlert || require('./admin-alert-compose');

  const tech = await conn('technicians')
    .where({ id: block.technician_id, active: true })
    .first('id', 'name', 'role');
  if (!tech) return { skipped: 'inactive_staff' };
  if (tech.role === 'technician' && !require('./tech-alerts').techAlertsOn()) return tellOfficeOfBlock(tech, block);

  const startLabel = formatTime12(block.start_time);
  const endLabel = formatTime12(block.end_time);
  const pushTitle = `${block.title} at ${startLabel}`;
  const pushBody = `${startLabel}–${endLabel} ET${block.notes ? ` · ${block.notes}` : ''}`;
  const link = '/admin/dispatch?tab=schedule';
  const tag = alertKey(block);

  const { alertRef } = require('./shown-alerts');
  let ref;
  if (tech.role === 'admin') {
    const safeAction = breaksAlertRules(pushTitle) ? `Reminder at ${startLabel}` : cutAtWord(pushTitle, 48);
    const safeWhy = breaksAlertRules(pushBody) ? `Blocked ${startLabel} to ${endLabel} ET` : cutAtWord(pushBody, 110);
    const bell = await raiseAdminAlert('system', {
      area: 'Schedule',
      severity: 'needs-you',
      who: 'person',
      action: safeAction,
      why: safeWhy,
      link,
      doneWhen: 'schedule_block_started',
      subject: { type: 'visit', id: block.id },
    }, {
      bell: true,
      dedupeKey: tag,
      metadata: { blockId: block.id },
    });
    ref = alertRef('bell', [bell?.id].filter(Boolean));
  } else {
    const cardId = require('node:crypto').randomUUID();
    ref = alertRef('card', cardId);
    await conn('tech_notifications').insert({
      id: cardId,
      technician_id: tech.id,
      type: 'schedule_block_reminder',
      message: pushBody,
      payload: {
        headline: pushTitle,
        block_id: block.id,
        date: dateOnlyString(block.date),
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
      techAlert: 'tech_block',
      adminAlert: tech.role === 'admin',
      alertRef: ref,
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

function formatCallbackPhone(raw) {
  const digits = String(raw || '').replace(/\D/g, '').slice(-10);
  if (digits.length === 10) return `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}`;
  return String(raw || '').trim() || null;
}

function buildCallbackBlockWindow(scheduledFor) {
  const dt = scheduledFor instanceof Date ? scheduledFor : new Date(scheduledFor);
  if (Number.isNaN(dt.getTime())) return null;
  const date = etDateString(dt);
  const { hour, minute } = etParts(dt);
  const startMin = hour * 60 + minute;
  const endMin = Math.min(23 * 60 + 59, startMin + CALLBACK_BLOCK_DURATION_MIN);
  const fmt = (total) => `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}:00`;
  return { date, startTime: fmt(startMin), endTime: fmt(endMin) };
}

async function resolveAdamTechnicianId(conn = db) {
  const configured = String(process.env.ADAM_TECHNICIAN_ID || '').trim();
  if (UUID_RE.test(configured)) {
    const match = await conn('technicians').where({ id: configured, active: true }).first('id');
    if (match?.id) return match.id;
  }
  const admins = await conn('technicians')
    .where({ active: true, role: 'admin' })
    .orderBy('created_at', 'asc')
    .orderBy('id', 'asc')
    .select('id', 'name');
  if (!Array.isArray(admins) || admins.length === 0) return null;
  const adam = admins.find((a) => {
    const n = String(a?.name || '').trim().toLowerCase();
    return n === 'adam' || n.startsWith('adam ');
  });
  return adam?.id || admins[0].id;
}

/**
 * Upsert a non-blocking `block_type = 'reminder'` row under Block Time for a
 * booked lead callback (`source = 'lead_callback'`, `source_id = requestId`).
 * Leaves `reminder_at` NULL so `lead-callback-scheduler.js` stays the sole
 * T-15 alert emitter (portal bell + native iPhone push, zero double bells).
 */
async function upsertLeadCallbackReminderBlock({
  requestId,
  customerName = null,
  phone = null,
  scheduledFor,
}, conn = db) {
  if (!UUID_RE.test(String(requestId || ''))) return null;
  const win = buildCallbackBlockWindow(scheduledFor);
  if (!win) return null;
  const technicianId = await resolveAdamTechnicianId(conn);
  if (!technicianId) {
    logger.warn(`[schedule-block-reminders] no active admin found for lead callback ${requestId}`);
    return null;
  }
  const cleanName = String(customerName || '').replace(/\s+/g, ' ').trim();
  const title = (cleanName ? `Callback: ${cleanName}` : 'Booked lead callback').slice(0, 80);
  const phoneLabel = formatCallbackPhone(phone);
  const notes = [
    'Booked lead callback',
    phoneLabel,
    `Auto-rings at ${formatTime12(win.startTime)}`,
  ].filter(Boolean).join(' · ').slice(0, 255);

  const res = await conn.raw(`
    INSERT INTO tech_schedule_blocks (
      technician_id, date, start_time, end_time, block_type, title, notes,
      reminder_minutes_before, reminder_at, source, source_id
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)
    ON CONFLICT (source, source_id) WHERE source IS NOT NULL AND source_id IS NOT NULL
    DO UPDATE SET
      technician_id = EXCLUDED.technician_id,
      date = EXCLUDED.date,
      start_time = EXCLUDED.start_time,
      end_time = EXCLUDED.end_time,
      block_type = EXCLUDED.block_type,
      title = EXCLUDED.title,
      notes = EXCLUDED.notes,
      reminder_minutes_before = NULL,
      reminder_at = NULL,
      updated_at = NOW()
    RETURNING *
  `, [
    technicianId, win.date, win.startTime, win.endTime,
    LEAD_CALLBACK_BLOCK_TYPE, title, notes,
    LEAD_CALLBACK_SOURCE, requestId,
  ]);
  const row = res?.rows?.[0] || null;
  if (!row) return null;
  await recordAuditEvent({
    actor_type: 'system',
    actor_id: null,
    action: 'schedule_block.callback_synced',
    resource_type: 'tech_schedule_block',
    resource_id: row.id,
    metadata: {
      request_id: requestId,
      technician_id: technicianId,
      date: win.date,
      start_time: win.startTime,
      end_time: win.endTime,
    },
  }).catch(() => null);
  return { ...row, date: dateOnlyString(row.date) };
}

async function deleteLeadCallbackReminderBlocks(requestIds, conn = db) {
  const list = Array.isArray(requestIds) ? requestIds : [requestIds];
  const ids = [...new Set(list.map((id) => String(id || '').trim()).filter((id) => UUID_RE.test(id)))];
  if (!ids.length) return 0;
  return conn('tech_schedule_blocks')
    .where({ source: LEAD_CALLBACK_SOURCE })
    .whereIn('source_id', ids)
    .del();
}

module.exports = {
  LEAD_CALLBACK_SOURCE,
  LEAD_CALLBACK_BLOCK_TYPE,
  CALLBACK_BLOCK_DURATION_MIN,
  ScheduleBlockError,
  createBlock,
  updateBlock,
  listBlocks,
  listActiveStaff,
  deleteBlock,
  resolveAdamTechnicianId,
  upsertLeadCallbackReminderBlock,
  deleteLeadCallbackReminderBlocks,
  claimDueBlocks,
  deliverBlockReminder,
  processDueScheduleBlockReminders,
  formatTime12,
};
