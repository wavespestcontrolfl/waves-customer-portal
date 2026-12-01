/**
 * Outdoor-only morning self-book weather holds (GATE_RAINOUT_BATCH_MOVER).
 *
 * When the office rains out a washed-out morning (today or tomorrow), this
 * lightweight store holds those hours against NEW customer-facing OUTDOOR
 * online self-bookings while keeping INDOOR / rain-OK bookings (rainFitFor ===
 * 'prefer': assessments, WDO, termite monitoring/bait, rodent trapping/checks,
 * interior roach/bed bug, wildlife) completely open.
 *
 * Stored in `system_settings` under `schedule.rain_outdoor_holds` (zero schema
 * migration, automatically pruned past today ET). While GATE_RAINOUT_BATCH_MOVER
 * is off, reads return [] immediately with zero DB queries.
 */
const db = require('../../models/db');
const logger = require('../logger');
const { rainoutBatchMoverLive } = require('../../config/feature-gates');
const { rainFitFor } = require('./rain-fit');
const { etDateString } = require('../../utils/datetime-et');

const HOLD_KEY = 'schedule.rain_outdoor_holds';
const MAX_HOLDS = 40;

function parseHolds(raw) {
  if (Array.isArray(raw)) return raw;
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function validHold(h, todayEt) {
  if (!h || typeof h !== 'object') return false;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(h.date || ''))) return false;
  if (todayEt && String(h.date) < todayEt) return false;
  const startMin = Number(h.startMin);
  const endMin = Number(h.endMin);
  return Number.isFinite(startMin) && Number.isFinite(endMin) && endMin > startMin;
}

function normalizeHold(h) {
  return {
    date: String(h.date),
    startMin: Math.round(Number(h.startMin)),
    endMin: Math.round(Number(h.endMin)),
    technicianId: h.technicianId == null ? null : String(h.technicianId),
    batchKey: h.batchKey ? String(h.batchKey) : null,
    createdAt: h.createdAt || new Date().toISOString(),
    actorUserId: h.actorUserId == null ? null : String(h.actorUserId),
  };
}

/**
 * Load active outdoor-only weather holds (>= today ET).
 * Returns [] with zero DB queries when GATE_RAINOUT_BATCH_MOVER is off.
 */
async function loadActiveOutdoorHolds({ conn = db, todayEt = etDateString() } = {}) {
  if (!rainoutBatchMoverLive()) return [];
  try {
    const row = await conn('system_settings').where({ key: HOLD_KEY }).first('value');
    return parseHolds(row?.value)
      .filter((h) => validHold(h, todayEt))
      .map(normalizeHold);
  } catch (err) {
    logger.warn(`[rain-outdoor-hold] read failed (failing open): ${err.message}`);
    return [];
  }
}

async function writeHolds(holds, { conn = db } = {}) {
  const value = JSON.stringify(holds.slice(-MAX_HOLDS));
  await conn('system_settings')
    .insert({ key: HOLD_KEY, value, updated_at: new Date() })
    .onConflict('key')
    .merge({ value, updated_at: new Date() });
}

/**
 * Save (idempotently upsert) an outdoor-only self-book weather hold.
 */
async function saveOutdoorHold({
  date, startMin, endMin, technicianId = null, batchKey = null, actorUserId = null,
  conn = db, todayEt = etDateString(),
} = {}) {
  const next = normalizeHold({ date, startMin, endMin, technicianId, batchKey, actorUserId });
  if (!validHold(next, todayEt)) {
    throw new Error('Invalid outdoor weather hold parameters');
  }
  const existing = await conn('system_settings').where({ key: HOLD_KEY }).first('value');
  const current = parseHolds(existing?.value).filter((h) => validHold(h, todayEt)).map(normalizeHold);
  const filtered = current.filter((h) => {
    if (next.batchKey && h.batchKey === next.batchKey) return false;
    return !(h.date === next.date && h.technicianId === next.technicianId
      && h.startMin === next.startMin && h.endMin === next.endMin);
  });
  filtered.push(next);
  await writeHolds(filtered, { conn });
  return next;
}

/**
 * Clear matching outdoor-only holds for a date (and optional technicianId / batchKey).
 */
async function clearOutdoorHold({ date, technicianId = null, batchKey = null, conn = db, todayEt = etDateString() } = {}) {
  const existing = await conn('system_settings').where({ key: HOLD_KEY }).first('value');
  const current = parseHolds(existing?.value).filter((h) => validHold(h, todayEt)).map(normalizeHold);
  const kept = current.filter((h) => {
    if (batchKey && h.batchKey === String(batchKey)) return false;
    if (date && h.date === String(date)) {
      if (technicianId == null) return false;
      if (h.technicianId === String(technicianId)) return false;
    }
    return true;
  });
  const removed = current.length - kept.length;
  if (removed > 0) await writeHolds(kept, { conn });
  return { removed, remaining: kept };
}

/**
 * True when a find-time request is a customer-facing OUTDOOR self-booking that
 * must respect active rain-out outdoor holds.
 *
 * Indoor / rain-OK bookings (rainFitFor === 'prefer') return false so online
 * indoor bookings stay open during washed-out mornings. Staff/internal callers
 * (customerFacing !== true) always return false.
 */
function isOutdoorSelfBooking(opts = {}) {
  if (opts.customerFacing !== true) return false;
  const items = [];
  if (Array.isArray(opts.serviceTypes) && opts.serviceTypes.length) {
    for (const s of opts.serviceTypes) {
      if (s && typeof s === 'object') items.push({ name: s.name || s.service_type || '', serviceKey: s.serviceKey || s.service_key || null });
      else if (typeof s === 'string' && s.trim()) items.push(s.trim());
    }
  } else if (opts.serviceType || opts.serviceKey) {
    items.push({ name: opts.serviceType || opts.serviceKey || '', serviceKey: opts.serviceKey || null });
  }
  if (!items.length) return true;
  return rainFitFor(items) !== 'prefer';
}

/**
 * True when [startMin, endMin) on `date` for `technicianId` overlaps any active hold.
 */
function slotBlockedByOutdoorHold(holds, { date, technicianId, startMin, endMin }) {
  if (!Array.isArray(holds) || !holds.length) return false;
  const dateStr = String(date || '');
  const techStr = technicianId == null ? null : String(technicianId);
  return holds.some((h) => (
    h.date === dateStr
    && (h.technicianId == null || (techStr != null && h.technicianId === techStr))
    && startMin < h.endMin
    && h.startMin < endMin
  ));
}

function holdMinutesToHHMM(min) {
  const h = Math.floor(min / 60);
  const m = min % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

function parseClockMin(hhmm) {
  const m = /^(\d{1,2}):(\d{2})/.exec(String(hhmm || ''));
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

/**
 * Commit-time re-check for customer self-booking and estimate reservations.
 * Returns false with zero DB reads while GATE_RAINOUT_BATCH_MOVER is OFF or
 * when the service is indoor/rain-OK (rainFitFor === 'prefer').
 */
async function isCommitBlockedByOutdoorHold({
  date, startHHMM, endHHMM = null, durationMinutes = 60, technicianId = null,
  serviceTypes = null, serviceType = null, serviceKey = null,
  conn = db, todayEt = etDateString(),
} = {}) {
  if (!rainoutBatchMoverLive()) return false;
  if (!isOutdoorSelfBooking({ customerFacing: true, serviceTypes, serviceType, serviceKey })) return false;
  const startMin = parseClockMin(startHHMM);
  if (startMin == null) return false;
  const parsedEnd = parseClockMin(endHHMM);
  const endMin = parsedEnd != null && parsedEnd > startMin
    ? parsedEnd
    : startMin + (Number(durationMinutes) > 0 ? Number(durationMinutes) : 60);
  const dateStr = date instanceof Date ? date.toISOString().slice(0, 10) : String(date || '').slice(0, 10);
  const holds = await loadActiveOutdoorHolds({ conn, todayEt });
  return slotBlockedByOutdoorHold(holds, { date: dateStr, technicianId, startMin, endMin });
}

/**
 * Convert active outdoor holds into schedule-block rows for legacy findAvailableSlots.
 */
function outdoorHoldsAsScheduleBlocks(holds) {
  if (!Array.isArray(holds) || !holds.length) return [];
  return holds.map((h, idx) => ({
    id: `weather_outdoor_hold:${h.batchKey || idx}:${h.date}:${h.startMin}`,
    date: h.date,
    technician_id: h.technicianId,
    start_time: holdMinutesToHHMM(h.startMin),
    end_time: holdMinutesToHHMM(h.endMin),
  }));
}

module.exports = {
  HOLD_KEY,
  loadActiveOutdoorHolds,
  saveOutdoorHold,
  clearOutdoorHold,
  isOutdoorSelfBooking,
  slotBlockedByOutdoorHold,
  isCommitBlockedByOutdoorHold,
  outdoorHoldsAsScheduleBlocks,
};
