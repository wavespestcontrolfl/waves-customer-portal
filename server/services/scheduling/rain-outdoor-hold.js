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
const { withCatalogKeys, rainFitFor } = require('./rain-fit');
const { etDateString } = require('../../utils/datetime-et');
const { dateOnlyString, validDateOnly } = require('../../utils/date-only');

const HOLD_KEY = 'schedule.rain_outdoor_holds';
const HOLD_LOCK_KEY = 'schedule.rain_outdoor_holds';
const MAX_HOLDS = 40;

function isOutdoorHoldGateLive() {
  const gates = require('../../config/feature-gates');
  if (typeof gates.rainoutBatchMoverLive === 'function') return gates.rainoutBatchMoverLive();
  return process.env.GATE_RAINOUT_BATCH_MOVER === 'true';
}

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
  if (!validDateOnly(String(h.date || ''))) return false;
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

async function withHoldLock(conn, fn) {
  const run = async (trx) => {
    if (typeof trx.raw === 'function') {
      await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?), 0)', [HOLD_LOCK_KEY]);
    }
    return fn(trx);
  };
  if (typeof conn.transaction === 'function' && !conn.isTransaction) {
    return conn.transaction(run);
  }
  return run(conn);
}

/**
 * Load active outdoor-only weather holds (>= today ET).
 * Returns [] with zero DB queries when GATE_RAINOUT_BATCH_MOVER is off.
 */
async function loadActiveOutdoorHolds({ conn = db, todayEt = etDateString() } = {}) {
  if (!isOutdoorHoldGateLive()) return [];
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
 * Serialized via pg_advisory_xact_lock so concurrent batch commits cannot clobber each other.
 */
async function saveOutdoorHold({
  date, startMin, endMin, technicianId = null, batchKey = null, actorUserId = null,
  conn = db, todayEt = etDateString(),
} = {}) {
  const next = normalizeHold({ date, startMin, endMin, technicianId, batchKey, actorUserId });
  if (!validHold(next, todayEt)) {
    throw new Error('Invalid outdoor weather hold parameters');
  }
  return withHoldLock(conn, async (trx) => {
    const existing = await trx('system_settings').where({ key: HOLD_KEY }).first('value');
    const current = parseHolds(existing?.value).filter((h) => validHold(h, todayEt)).map(normalizeHold);
    const filtered = current.filter((h) => {
      if (next.batchKey && h.batchKey === next.batchKey) return false;
      return !(h.date === next.date && h.technicianId === next.technicianId
        && h.startMin === next.startMin && h.endMin === next.endMin);
    });
    filtered.push(next);
    await writeHolds(filtered, { conn: trx });
    return next;
  });
}

/**
 * Clear matching outdoor-only holds for a date (and optional technicianId / batchKey).
 * Serialized via pg_advisory_xact_lock against concurrent saves.
 */
async function clearOutdoorHold({ date, technicianId = null, batchKey = null, conn = db, todayEt = etDateString() } = {}) {
  return withHoldLock(conn, async (trx) => {
    const existing = await trx('system_settings').where({ key: HOLD_KEY }).first('value');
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
    if (removed > 0) await writeHolds(kept, { conn: trx });
    return { removed, remaining: kept };
  });
}

function identityToBookingItem(identity) {
  if (!identity || typeof identity !== 'object') return null;
  const name = String(identity.name || identity.service_type || identity.serviceType || '').trim();
  const serviceKey = identity.catalogServiceKey || identity.serviceKey || identity.service_key || identity.key || null;
  return (name || serviceKey) ? { name, serviceKey } : null;
}

function normalizeServiceTypeEntry(entry) {
  if (entry && typeof entry === 'object') return identityToBookingItem(entry) || { name: '', serviceKey: null };
  if (typeof entry === 'string' && entry.trim()) return { name: entry.trim(), serviceKey: null };
  return null;
}

function extractBookingItems(opts = {}) {
  const items = Array.isArray(opts.serviceTypes)
    ? opts.serviceTypes.map(normalizeServiceTypeEntry).filter(Boolean)
    : [];
  const fromIdentity = identityToBookingItem(opts.serviceIdentity);
  if (fromIdentity && (!items.length || (items.length === 1 && !items[0].serviceKey))) {
    return [fromIdentity];
  }
  if (!items.length && (opts.serviceType || opts.serviceKey)) {
    items.push({ name: opts.serviceType || opts.serviceKey || '', serviceKey: opts.serviceKey || null });
  }
  return items;
}

/**
 * Synchronous check (when catalog keys are already present or no DB is available).
 */
function isOutdoorSelfBooking(opts = {}) {
  if (opts.customerFacing !== true) return false;
  const items = extractBookingItems(opts);
  if (!items.length) return true;
  return rainFitFor(items) !== 'prefer';
}

/**
 * Catalog-resolved check so plain estimate/booking labels (e.g. "Rodent Trapping Service",
 * "Termite Bait Stations") resolve their canonical catalog keys before rainFitFor runs.
 */
async function isOutdoorSelfBookingResolved(opts = {}, { conn = db, withCatalogKeysFn = withCatalogKeys } = {}) {
  if (opts.customerFacing !== true) return false;
  const items = extractBookingItems(opts);
  if (!items.length) return true;
  let resolved = items;
  if (items.some((item) => !item.serviceKey)) {
    try {
      resolved = await withCatalogKeysFn(items, conn, { gate: null });
    } catch {
      resolved = items;
    }
  }
  return rainFitFor(resolved) !== 'prefer';
}

/**
 * Load active outdoor holds applicable to a booking search.
 * Zero DB queries when gate is off or request is not customer-facing; zero catalog
 * queries when no active weather hold exists.
 */
async function loadOutdoorHoldsForBooking(opts = {}, { conn = db, todayEt = etDateString(), withCatalogKeysFn = withCatalogKeys } = {}) {
  if (!isOutdoorHoldGateLive() || opts.customerFacing !== true) return [];
  const holds = await loadActiveOutdoorHolds({ conn, todayEt });
  if (!holds.length) return [];
  const outdoor = await isOutdoorSelfBookingResolved(opts, { conn, withCatalogKeysFn });
  return outdoor ? holds : [];
}

/**
 * True when [startMin, endMin) on `date` for `technicianId` overlaps any active hold.
 */
function slotBlockedByOutdoorHold(holds, { date, technicianId, startMin, endMin }) {
  if (!Array.isArray(holds) || !holds.length) return false;
  const dateStr = dateOnlyString(date) || String(date || '');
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
  conn = db, todayEt = etDateString(), withCatalogKeysFn = withCatalogKeys,
} = {}) {
  if (!isOutdoorHoldGateLive()) return false;
  const holds = await loadActiveOutdoorHolds({ conn, todayEt });
  if (!holds.length) return false;
  const outdoor = await isOutdoorSelfBookingResolved(
    { customerFacing: true, serviceTypes, serviceType, serviceKey },
    { conn, withCatalogKeysFn },
  );
  if (!outdoor) return false;
  const startMin = parseClockMin(startHHMM);
  if (startMin == null) return false;
  const parsedEnd = parseClockMin(endHHMM);
  const endMin = parsedEnd != null && parsedEnd > startMin
    ? parsedEnd
    : startMin + (Number(durationMinutes) > 0 ? Number(durationMinutes) : 60);
  const dateStr = dateOnlyString(date) || '';
  return slotBlockedByOutdoorHold(holds, { date: dateStr, technicianId, startMin, endMin });
}

function slotWindowBoundsMin(slot, fallbackMinutes) {
  const startMin = parseClockMin(slot?.windowStart || slot?.start_time || slot?.startTime);
  if (startMin == null) return null;
  const parsedEnd = parseClockMin(slot?.windowEnd || slot?.end_time || slot?.endTime);
  const endMin = parsedEnd != null && parsedEnd > startMin ? parsedEnd : startMin + fallbackMinutes;
  return { startMin, endMin };
}

function slotTechIdOf(slot) {
  return slot?.techId ?? slot?.technicianId ?? slot?.technician_id ?? slot?.technician?.id ?? null;
}

/**
 * Filter a list of candidate slots (find-time, estimate ASAP, or coordinate-fallback)
 * against active outdoor weather holds for customer-facing outdoor services.
 * Accepts optional preloaded `holds` to avoid duplicate DB reads when the caller
 * already loaded them for cache keying.
 */
async function filterOutdoorHeldSlots(slots, {
  serviceTypes = null, serviceType = null, serviceKey = null, durationMinutes = 60,
  holds = null, conn = db, todayEt = etDateString(), withCatalogKeysFn = withCatalogKeys,
} = {}) {
  if (!Array.isArray(slots) || !slots.length || !isOutdoorHoldGateLive()) return slots;
  const activeHolds = Array.isArray(holds) ? holds : await loadActiveOutdoorHolds({ conn, todayEt });
  if (!activeHolds.length) return slots;
  const outdoor = await isOutdoorSelfBookingResolved(
    { customerFacing: true, serviceTypes, serviceType, serviceKey },
    { conn, withCatalogKeysFn },
  );
  if (!outdoor) return slots;
  const fallbackMinutes = Number(durationMinutes) > 0 ? Number(durationMinutes) : 60;
  return slots.filter((slot) => {
    const bounds = slotWindowBoundsMin(slot, fallbackMinutes);
    if (!bounds) return true;
    return !slotBlockedByOutdoorHold(activeHolds, {
      date: slot?.date,
      technicianId: slotTechIdOf(slot),
      startMin: bounds.startMin,
      endMin: bounds.endMin,
    });
  });
}

function outdoorHoldsCacheKey(holds) {
  if (!Array.isArray(holds) || !holds.length) return 'rain-hold:none';
  return `rain-hold:${holds.map((h) => `${h.date}:${h.technicianId || '*'}:${h.startMin}-${h.endMin}`).join(',')}`;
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
  HOLD_LOCK_KEY,
  isOutdoorHoldGateLive,
  loadActiveOutdoorHolds,
  loadOutdoorHoldsForBooking,
  saveOutdoorHold,
  clearOutdoorHold,
  isOutdoorSelfBooking,
  isOutdoorSelfBookingResolved,
  slotBlockedByOutdoorHold,
  isCommitBlockedByOutdoorHold,
  filterOutdoorHeldSlots,
  outdoorHoldsCacheKey,
  outdoorHoldsAsScheduleBlocks,
};
