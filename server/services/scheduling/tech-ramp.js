/**
 * Technician Month-1 ramp buffer (`technicians.ramp_extra_minutes`, 0..60,
 * default 0). Added on top of planned/expected stop minutes for that
 * technician across arrival-route (find-time + slot-reservation), hour-mode
 * travel-gap, and auto-dispatch route-model so slow onboarding stops hold
 * realistic route capacity while existing technicians (0) keep byte-identical
 * behavior. Zero extra GATE_* env vars.
 */

const RAMP_EXTRA_MIN = 0;
const RAMP_EXTRA_MAX = 60;
const RAMP_ERROR = 'rampExtraMinutes must be a whole number from 0 to 60';

function normalizeRampMinutes(raw) {
  if (raw == null || raw === '') return 0;
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isInteger(n) || n < RAMP_EXTRA_MIN || n > RAMP_EXTRA_MAX) return 0;
  return n;
}

function validateRampMinutesInput(value) {
  if (value === undefined) return { patch: {} };
  if (value === null || value === '') return { patch: { ramp_extra_minutes: 0 } };
  if (typeof value !== 'number' || !Number.isInteger(value) || value < RAMP_EXTRA_MIN || value > RAMP_EXTRA_MAX) {
    return { error: RAMP_ERROR };
  }
  return { patch: { ramp_extra_minutes: value } };
}

function techIdKey(technicianId) {
  return technicianId == null ? '' : String(technicianId).toLowerCase();
}

function rampFromMap(rampMap, technicianId) {
  if (!rampMap || technicianId == null) return 0;
  return rampMap.get(techIdKey(technicianId)) || 0;
}

/**
 * Load one technician's normalized ramp buffer (0..60). Guards against thin
 * unit-test mock connections that do not stub `technicians` lookups, while
 * propagating real database errors when Postgres is active.
 */
async function loadTechRampMinutes(conn, technicianId) {
  if (!conn || typeof conn !== 'function' || !technicianId) return 0;
  const query = conn('technicians');
  if (!query || typeof query.where !== 'function') return 0;
  const scoped = query.where({ id: technicianId });
  if (!scoped || typeof scoped.first !== 'function') return 0;
  const row = await scoped.first('ramp_extra_minutes');
  return normalizeRampMinutes(row?.ramp_extra_minutes);
}

/**
 * Resolve preloaded ramp buffer when provided, otherwise load once from DB.
 */
async function resolveTechRampMinutes(conn, technicianId, overrideRamp) {
  if (overrideRamp !== undefined) return normalizeRampMinutes(overrideRamp);
  return loadTechRampMinutes(conn, technicianId);
}

/**
 * Load ramp buffers for a list of scheduled_services rows plus an optional
 * candidate travel descriptor or top-level candidate technicianId.
 */
async function loadRowRampMap(conn, rows = [], travel = null, candidateTechnicianId = null) {
  const ids = [];
  const candidateTechId = (travel && travel.technicianId) || candidateTechnicianId;
  if (candidateTechId) ids.push(candidateTechId);
  for (const row of rows) {
    if (row && row.technician_id) ids.push(row.technician_id);
  }
  return ids.length ? loadTechRampMap(conn, ids) : new Map();
}

/**
 * Add the candidate technician's ramp minutes onto candidate.expectedMinutes
 * in place when finite travel timing was supplied, capped at windowMinutes.
 */
function applyCandidateRampMinutes(candidate, travel, rampMap, candidateWindowMinutes, candidateTechnicianId = null) {
  const techId = (travel && travel.technicianId) || candidateTechnicianId;
  const ramp = rampFromMap(rampMap, techId);
  if (ramp <= 0 || !travel || !Number.isFinite(travel.expectedMinutes)) return;
  candidate.expectedMinutes = Math.min(candidateWindowMinutes, travel.expectedMinutes + ramp);
}

/**
 * Stamp `ramp_extra_minutes` onto each stop object in place from a loaded
 * technician ramp map.
 */
function annotateStopsWithRamp(stops = [], rampMap = null) {
  for (const stop of stops) {
    if (stop) stop.ramp_extra_minutes = rampFromMap(rampMap, stop.technician_id);
  }
  return stops;
}

/**
 * Load technician ramp buffers for a list of scheduled_services rows and
 * annotate `ramp_extra_minutes` onto each row in place.
 */
async function annotateRowRamps(conn, rows = []) {
  if (!Array.isArray(rows) || !rows.length) return rows;
  const rampMap = await loadRowRampMap(conn, rows);
  return annotateStopsWithRamp(rows, rampMap);
}

/**
 * Stamp one technician's normalized ramp buffer onto a list of stop rows.
 */
function stampRampMinutes(stops = [], ramp = 0) {
  const normalized = normalizeRampMinutes(ramp);
  for (const stop of stops) {
    if (stop) stop.ramp_extra_minutes = normalized;
  }
  return stops;
}

/**
 * Cap candidate expectedMinutes after adding technician ramp buffer at windowMinutes.
 */
function capExpectedMinutesWithRamp(expectedMinutes, rampExtraMinutes, windowMinutes) {
  const ramp = normalizeRampMinutes(rampExtraMinutes);
  const base = Number.isFinite(expectedMinutes) ? expectedMinutes : windowMinutes;
  const sum = base + ramp;
  return Number.isFinite(windowMinutes) ? Math.min(sum, windowMinutes) : sum;
}

/**
 * Spread-friendly property carrier when ramp > 0 (omitted at 0 for shape parity).
 */
function withRampField(rampExtraMinutes) {
  const ramp = normalizeRampMinutes(rampExtraMinutes);
  return ramp > 0 ? { ramp_extra_minutes: ramp } : {};
}

/**
 * Batched lookup returning Map<lowercaseTechId, normalizedRampMinutes>.
 */
async function loadTechRampMap(conn, technicianIds = null) {
  const out = new Map();
  if (!conn || typeof conn !== 'function') return out;
  const ids = technicianIds ? [...new Set(technicianIds.filter(Boolean))] : null;
  if (ids && !ids.length) return out;
  let query = conn('technicians');
  if (!query) return out;
  if (ids && typeof query.whereIn === 'function') query = query.whereIn('id', ids);
  if (!query || typeof query.select !== 'function') return out;
  const rows = await query.select('ramp_extra_minutes', 'id');
  if (!Array.isArray(rows)) return out;
  for (const row of rows) {
    if (!row || row.id == null) continue;
    const ramp = normalizeRampMinutes(row.ramp_extra_minutes);
    if (ramp > 0) out.set(techIdKey(row.id), ramp);
  }
  return out;
}

module.exports = {
  RAMP_EXTRA_MIN,
  RAMP_EXTRA_MAX,
  RAMP_ERROR,
  normalizeRampMinutes,
  validateRampMinutesInput,
  rampFromMap,
  loadTechRampMinutes,
  resolveTechRampMinutes,
  loadTechRampMap,
  loadRowRampMap,
  applyCandidateRampMinutes,
  annotateStopsWithRamp,
  annotateRowRamps,
  stampRampMinutes,
  capExpectedMinutesWithRamp,
  withRampField,
};
