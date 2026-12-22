'use strict';

/**
 * Unified day-blocks loader: `tech_schedule_blocks` + timed `calendar_reminders`.
 *
 * Keeps `calendar_reminders` strictly separate from `scheduled_services` (no
 * synthetic `rem:` ids ever enter `scheduled_services` queries, `route_order`,
 * `FOR UPDATE` locks, or stop/pay counts) while exposing active timed reminders
 * — with optional `lat`/`lng` coordinates — to every scheduling, routing,
 * day-replan, and auto-dispatch consumer through one shared block contract.
 */

const { dateOnlyString } = require('../../utils/date-only');

const DEFAULT_REMINDER_DURATION_MIN = 30;
const LOCATED_BLOCK_ARRIVAL_GRACE_MIN = 10;
// Schedule-block types that never occupy technician route/booking capacity.
// `'available'` marks explicit open availability; `'reminder'` marks non-blocking
// reminders (such as booked lead callbacks) surfaced under Block Time and on the calendar.
const NON_BLOCKING_SCHEDULE_BLOCK_TYPES = Object.freeze(['available', 'reminder']);
const NON_BLOCKING_SCHEDULE_BLOCK_TYPE_SET = new Set(NON_BLOCKING_SCHEDULE_BLOCK_TYPES);

function isNonBlockingScheduleBlock(block) {
  const type = block?.block_type ?? block?.blockType;
  return typeof type === 'string' && NON_BLOCKING_SCHEDULE_BLOCK_TYPE_SET.has(type);
}

function excludeNonBlockingScheduleBlocks(query) {
  let q = query.whereNot('block_type', 'available');
  if (q && typeof q.whereNot === 'function') {
    for (const type of NON_BLOCKING_SCHEDULE_BLOCK_TYPES) {
      if (type !== 'available') q = q.whereNot('block_type', type);
    }
  }
  return q;
}

function parseMinute(value) {
  const m = String(value || '').match(/^(\d{1,2}):(\d{2})/);
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (!Number.isInteger(h) || !Number.isInteger(min) || h < 0 || h > 23 || min < 0 || min > 59) return null;
  return h * 60 + min;
}

function formatHHMMSS(minutes) {
  const clamped = Math.max(0, Math.min(24 * 60 - 1, Math.round(minutes)));
  const h = Math.floor(clamped / 60);
  const m = clamped % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00`;
}

function hasBlockCoords(block) {
  if (!block || block.lat == null || block.lng == null) return false;
  const lat = Number(block.lat);
  const lng = Number(block.lng);
  return Number.isFinite(lat) && Number.isFinite(lng) && lat !== 0 && lng !== 0;
}

function resolveMinuteField(numVal, textVal) {
  return Number.isFinite(numVal) ? Number(numVal) : parseMinute(textVal);
}

function formatOrKeepTime(textVal, minuteVal) {
  if (textVal) return textVal;
  return Number.isFinite(minuteVal) ? formatHHMMSS(minuteVal) : null;
}

function positiveSpan(startMin, endMin) {
  return Number.isFinite(startMin) && Number.isFinite(endMin) && endMin > startMin ? endMin - startMin : null;
}

function normalizeScheduleBlock(row) {
  const startMin = resolveMinuteField(row.startMin, row.start_time);
  const endMin = resolveMinuteField(row.endMin, row.end_time);
  const located = hasBlockCoords(row);
  return {
    id: row.id ?? null,
    source: row.source || 'schedule_block',
    technician_id: row.technician_id ?? null,
    date: row.date ? dateOnlyString(row.date) : null,
    start_time: formatOrKeepTime(row.start_time, startMin),
    end_time: formatOrKeepTime(row.end_time, endMin),
    startMin,
    endMin,
    durationMinutes: positiveSpan(startMin, endMin),
    lat: located ? Number(row.lat) : null,
    lng: located ? Number(row.lng) : null,
    title: row.title || null,
    kind: row.kind || null,
    reminderId: row.reminderId ?? null,
    reminderStartMin: Number.isFinite(row.reminderStartMin) ? Number(row.reminderStartMin) : null,
    status: row.status || null,
    updated_at: row.updated_at || null,
  };
}

function normalizeReminderBlock(row) {
  const startMin = parseMinute(row.reminder_time);
  if (startMin == null || !row.assigned_to_id) return null;
  const rawDur = Number(row.duration_minutes);
  const durationMinutes = Number.isFinite(rawDur) && rawDur >= 15 && rawDur <= 480
    ? Math.round(rawDur)
    : DEFAULT_REMINDER_DURATION_MIN;
  const endMin = Math.min(24 * 60, startMin + durationMinutes);
  if (endMin <= startMin) return null;
  const located = hasBlockCoords(row);
  return {
    id: row.id,
    reminderId: row.id,
    source: 'calendar_reminder',
    technician_id: row.assigned_to_id,
    date: row.reminder_date ? dateOnlyString(row.reminder_date) : null,
    start_time: formatHHMMSS(startMin),
    end_time: formatHHMMSS(endMin),
    startMin,
    endMin,
    reminderStartMin: startMin,
    durationMinutes,
    lat: located ? Number(row.lat) : null,
    lng: located ? Number(row.lng) : null,
    title: row.title || null,
    kind: row.kind || 'reminder',
    status: row.status || 'active',
    updated_at: row.updated_at || null,
  };
}

function validInterval(b) {
  return Boolean(b && Number.isFinite(b.startMin) && Number.isFinite(b.endMin) && b.endMin > b.startMin);
}

function sliceBlock(block, startMin, endMin) {
  return {
    ...block,
    startMin,
    endMin,
    start_time: formatHHMMSS(startMin),
    end_time: formatHHMMSS(endMin),
    durationMinutes: endMin - startMin,
  };
}

function mergeUnlocatedIntervals(blocks) {
  if (blocks.length <= 1) return blocks.map((b) => ({ ...b }));
  const sorted = [...blocks].sort((a, b) => (
    a.startMin - b.startMin
    || b.endMin - a.endMin
    || String(a.id || '').localeCompare(String(b.id || ''))
  ));
  const merged = [];
  for (const cur of sorted) {
    const prev = merged.at(-1);
    if (!prev || cur.startMin > prev.endMin) {
      merged.push({ ...cur });
      continue;
    }
    merged[merged.length - 1] = sliceBlock(prev, prev.startMin, Math.max(prev.endMin, cur.endMin));
  }
  return merged;
}

function subtractInterval(intervals, cutStart, cutEnd) {
  const out = [];
  for (const b of intervals) {
    if (cutEnd <= b.startMin || cutStart >= b.endMin) {
      out.push(b);
      continue;
    }
    if (cutStart > b.startMin) out.push(sliceBlock(b, b.startMin, cutStart));
    if (cutEnd < b.endMin) out.push(sliceBlock(b, cutEnd, b.endMin));
  }
  return out;
}

/**
 * Merge overlapping time blocks so paired schedule_blocks + calendar_reminders
 * never double-count minutes, while preserving every located reminder's exact
 * span/coordinates and every preceding/trailing unlocated unavailable slice.
 * Two overlapping located reminders keep separate located waypoints in
 * deterministic order.
 */
function mergeDayBlocks(rawBlocks) {
  const valid = (rawBlocks || [])
    .filter((b) => !isNonBlockingScheduleBlock(b))
    .map((b) => (b && b.source ? b : normalizeScheduleBlock(b)))
    .filter(validInterval);
  if (valid.length <= 1) return valid;
  const located = valid.filter(hasBlockCoords).map((b) => ({ ...b }));
  let unlocated = mergeUnlocatedIntervals(valid.filter((b) => !hasBlockCoords(b)));
  for (const loc of located) {
    unlocated = subtractInterval(unlocated, loc.startMin, loc.endMin);
  }
  return [...unlocated, ...located].sort((a, b) => (
    a.startMin - b.startMin
    || b.endMin - a.endMin
    || (hasBlockCoords(b) ? 1 : 0) - (hasBlockCoords(a) ? 1 : 0)
    || String(a.id || '').localeCompare(String(b.id || ''))
  ));
}

function stripLocatedBlockCoords(blocks) {
  return (blocks || []).map((b) => (hasBlockCoords(b) ? { startMin: b.startMin, endMin: b.endMin } : b));
}

/**
 * Compact shape for route simulators (`simulateArrivalRoute`, `day-replan/planner`).
 * Unlocated blocks stay plain `{ startMin, endMin }` (preserving exact existing
 * contract); located blocks carry `{ lat, lng, title, reminderId, ... }`.
 */
function toSimBlock(block) {
  if (!block) return null;
  const base = { startMin: block.startMin, endMin: block.endMin };
  if (!hasBlockCoords(block)) return base;
  return {
    ...base,
    lat: Number(block.lat),
    lng: Number(block.lng),
    id: block.id ?? null,
    reminderId: block.reminderId ?? block.id ?? null,
    source: block.source || 'calendar_reminder',
    title: block.title || null,
    kind: block.kind || null,
    durationMinutes: block.durationMinutes ?? (block.endMin - block.startMin),
    reminderStartMin: block.reminderStartMin ?? block.startMin,
    status: block.status || 'active',
  };
}

function blocksFingerprint(blocks) {
  return JSON.stringify(
    (blocks || [])
      .map((b) => [
        b.startMin ?? null,
        b.endMin ?? null,
        hasBlockCoords(b) ? Number(b.lat) : null,
        hasBlockCoords(b) ? Number(b.lng) : null,
      ])
      .sort((a, b) => (a[0] ?? -1) - (b[0] ?? -1) || (a[1] ?? -1) - (b[1] ?? -1) || (a[2] ?? 0) - (b[2] ?? 0)),
  );
}

function normalizeDateList(date, dates) {
  const list = Array.isArray(dates) ? dates : (date ? [date] : []);
  return [...new Set(list.filter(Boolean).map((d) => dateOnlyString(d)).filter(Boolean))];
}

function normalizeTechList(technicianId, technicianIds) {
  if (Array.isArray(technicianIds)) {
    return [...new Set(technicianIds.filter(Boolean).map(String))];
  }
  return technicianId ? [String(technicianId)] : null;
}

async function queryScheduleBlocks(conn, { dateList, techList }) {
  const q = excludeNonBlockingScheduleBlocks(conn('tech_schedule_blocks'));
  if (dateList.length === 1) q.where({ date: dateList[0] });
  else q.whereIn('date', dateList);
  if (techList) {
    q.where((qb) => {
      if (techList.length === 1) qb.where('technician_id', techList[0]).orWhereNull('technician_id');
      else if (techList.length > 1) qb.whereIn('technician_id', techList).orWhereNull('technician_id');
      else qb.whereNull('technician_id');
    });
  }
  const rows = await q.select('id', 'date', 'technician_id', 'start_time', 'end_time', 'block_type', 'title', 'updated_at');
  return Array.isArray(rows) ? rows.filter((r) => !isNonBlockingScheduleBlock(r)).map(normalizeScheduleBlock) : [];
}

async function queryTimedReminders(conn, { dateList, techList, includeCompletedReminders }) {
  if (techList && techList.length === 0) return [];
  const q = conn('calendar_reminders');
  if (!q || typeof q.whereNotNull !== 'function' || typeof q.select !== 'function') return [];
  const statuses = includeCompletedReminders ? ['active', 'completed'] : ['active'];
  q.whereNotNull('reminder_time').whereNotNull('assigned_to_id');
  if (dateList.length === 1) q.where('reminder_date', dateList[0]);
  else q.whereIn('reminder_date', dateList);
  if (statuses.length === 1) q.where('status', statuses[0]);
  else q.whereIn('status', statuses);
  if (techList) {
    if (techList.length === 1) q.where('assigned_to_id', techList[0]);
    else q.whereIn('assigned_to_id', techList);
  }
  const rows = await q.select(
    'id', 'kind', 'title', 'reminder_date', 'reminder_time',
    'duration_minutes', 'lat', 'lng', 'assigned_to_id', 'status', 'updated_at',
  );
  return Array.isArray(rows) ? rows.map(normalizeReminderBlock).filter(Boolean) : [];
}

/**
 * Load unified schedule blocks + active timed calendar reminders for one or more dates.
 * Tech-scoped reminders NEVER leak to another technician; unassigned reminders block nobody.
 */
async function loadDayBlocks(conn, {
  date = null,
  dates = null,
  technicianId = null,
  technicianIds = null,
  includeScheduleBlocks = true,
  includeReminders = true,
  includeCompletedReminders = false,
  keepInvalid = false,
} = {}) {
  const dateList = normalizeDateList(date, dates);
  if (!dateList.length || typeof conn !== 'function') return [];
  const techList = normalizeTechList(technicianId, technicianIds);
  const [schedBlocks, remBlocks] = await Promise.all([
    includeScheduleBlocks ? queryScheduleBlocks(conn, { dateList, techList }) : Promise.resolve([]),
    includeReminders ? queryTimedReminders(conn, { dateList, techList, includeCompletedReminders }) : Promise.resolve([]),
  ]);
  const combined = [...schedBlocks, ...remBlocks];
  return keepInvalid ? combined : combined.filter(validInterval);
}

/** Filter a multi-tech / multi-date block array to one tech-day and merge overlapping intervals. */
function blocksForTechDate(blocks, techId, dateStr = null) {
  const filtered = (blocks || []).filter((b) => {
    if (dateStr && b.date && dateOnlyString(b.date) !== dateStr) return false;
    if (b.source === 'calendar_reminder') {
      return techId != null && b.technician_id != null && String(b.technician_id) === String(techId);
    }
    return techId == null || b.technician_id == null || String(b.technician_id) === String(techId);
  });
  return mergeDayBlocks(filtered);
}

module.exports = {
  DEFAULT_REMINDER_DURATION_MIN,
  LOCATED_BLOCK_ARRIVAL_GRACE_MIN,
  NON_BLOCKING_SCHEDULE_BLOCK_TYPES,
  isNonBlockingScheduleBlock,
  excludeNonBlockingScheduleBlocks,
  parseMinute,
  formatHHMMSS,
  hasBlockCoords,
  normalizeScheduleBlock,
  normalizeReminderBlock,
  mergeDayBlocks,
  stripLocatedBlockCoords,
  toSimBlock,
  blocksFingerprint,
  loadDayBlocks,
  blocksForTechDate,
};
