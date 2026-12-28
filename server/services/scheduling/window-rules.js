/**
 * Admin appointment-window rules — the single validator every ADMIN write
 * path (schedule create / edit / bulk move / dispatch reschedule) runs a
 * window through before persisting it.
 *
 * Rules (owner rulings):
 *   - every appointment is a 60-minute slot that starts ON THE HOUR (HH:00)
 *     — same rule admin-leads' schedule-appointment route already enforces;
 *   - end > start, end <= 20:00 — the admin dispatch grid's day end
 *     (TimeGridDay DAY_END_HOUR); the customer slot finder stops at 18:00
 *     but admins book evening visits the self-booking path never offers.
 *
 * There is deliberately NO earliest-start floor (owner ruling 2026-08-27:
 * the former "no client appointments before 08:00" 422 blocked real saves
 * and was removed outright — an early start is the operator's call).
 *
 * Overlap (probeSlotOverlap) reuses the shared occupancy mechanism
 * (scheduling/occupancy.js — findConflictingVisits under the date-wide
 * advisory lock) exactly as routes/booking.js createSelfBooking does. It is
 * tech-blind unless the caller passes `technicianId` AND
 * techScopedConfirmActive() (GATE_MULTI_TECH_CONFIRM, hour or capacity mode,
 * off in production): then only unassigned rows and that technician's own route
 * count. Callers pass the technician the row is SAVED with: the office bulk
 * edit, the Intelligence Bar create/move tools (and the create card's
 * preview pin), the completion follow-up write, the new-caller booking.
 * It runs unconditionally: a hit is ADVISORY (owner ruling 2026-08-25
 * — staff-side saves never block on schedule conflicts), so the probe
 * returns the conflicts for the caller to surface via slotOverlapWarning
 * and never throws. (The former GATE_ADMIN_SLOT_OVERLAP_GUARD dark gate was
 * removed on PR #3486 once the probe stopped blocking.)
 */
const { findConflictingVisits, acquireOccupancyLock, acquireOccupancyLocks } = require('./occupancy');
const { SHIFT, capacityEnabled, placementFitsShift } = require('./policy');
const { warningDate } = require('./route-warning-detail');

// Admin day END is the dispatch grid's bound (TimeGridDay DAY_END_HOUR = 20),
// not the customer slot-finder's 18:00: operators legitimately book/move
// evening visits the self-booking path never offers. There is no start
// bound — any on-the-hour start from 00:00 is accepted.
const ADMIN_DAY_END_HOUR = 20;
const ADMIN_DAY_END_MINUTES = ADMIN_DAY_END_HOUR * 60;
const DEFAULT_DURATION_MINUTES = 60;

function httpError(status, message, extra = {}) {
  const err = new Error(message);
  err.status = status;
  err.statusCode = status;
  err.isOperational = true;
  return Object.assign(err, extra);
}

// Accepts H:MM / HH:MM / HH:MM:SS(.fff) (pg TIME) — anything else is null.
function parseHHMM(value) {
  const m = String(value ?? '').trim().match(/^(\d{1,2}):(\d{2})(?::\d{2}(?:\.\d+)?)?$/);
  if (!m) return null;
  const hh = parseInt(m[1], 10);
  const mm = parseInt(m[2], 10);
  if (hh > 23 || mm > 59) return null;
  return hh * 60 + mm;
}

function minutesToHHMM(min) {
  return `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;
}

function invalidWindow(message) {
  return httpError(422, message, { code: 'INVALID_APPOINTMENT_WINDOW' });
}

/**
 * @returns {{ window_start: 'HH:MM', window_end: 'HH:MM' }} normalized window
 * @throws 422 INVALID_APPOINTMENT_WINDOW
 */
function assertAdminAppointmentWindow({ windowStart, windowEnd, durationMinutes } = {}) {
  const startMin = parseHHMM(windowStart);
  if (startMin == null) {
    throw invalidWindow(`Appointment start must be a 24h HH:MM time — got "${String(windowStart ?? '')}" (use e.g. "08:00")`);
  }
  if (startMin % 60 !== 0) {
    throw invalidWindow(`Appointment windows start on the hour — got "${minutesToHHMM(startMin)}"; use "${minutesToHHMM(startMin - (startMin % 60))}"`);
  }
  let endMin;
  if (windowEnd != null && windowEnd !== '') {
    endMin = parseHHMM(windowEnd);
    if (endMin == null) {
      throw invalidWindow(`Appointment end must be a 24h HH:MM time — got "${String(windowEnd)}"`);
    }
  } else {
    const dur = Number.parseInt(durationMinutes, 10);
    // The row keeps the one-hour promise in both modes (owner 2026-10-30): capacity mode used to
    // write 30 here (the 2026-10-05 failure); only the PLAN uses minutes (planning-minutes.js).
    // A short job holds the full hour too (owner 2026-12-27): 45 minutes of work is a one-hour slot.
    endMin = startMin + Math.max(Number.isInteger(dur) ? dur : 0, DEFAULT_DURATION_MINUTES);
  }
  if (endMin <= startMin) {
    throw invalidWindow(`Appointment end must be after its start — got ${minutesToHHMM(startMin)}-${minutesToHHMM(endMin)}`);
  }
  if (capacityEnabled() && !placementFitsShift(startMin, endMin)) {
    throw invalidWindow(`Appointment arrival windows and work must fit between ${minutesToHHMM(SHIFT.startMinutes)} and ${minutesToHHMM(SHIFT.endMinutes)}`);
  }
  if (!capacityEnabled() && endMin > ADMIN_DAY_END_MINUTES) {
    throw invalidWindow(`Appointment must end by ${minutesToHHMM(ADMIN_DAY_END_MINUTES)} — got an end of ${minutesToHHMM(endMin)}`);
  }
  return { window_start: minutesToHHMM(startMin), window_end: minutesToHHMM(endMin) };
}

/**
 * Rung 1 for a writer that will insert/move rows on SEVERAL dates in one
 * trx (series create / re-seed): every date's occupancy lock, deduped and
 * sorted via occupancy.js acquireOccupancyLocks — taken up front, before any
 * row lock. Returns the locked date set so the writer can fail CLOSED on a
 * date it derives later that was not pre-locked.
 */
async function acquireAdminSlotLocks({ trx, dates = [] } = {}) {
  const locked = new Set();
  if (!trx) return locked;
  const clean = (dates || []).filter(Boolean).map((d) => String(d).split('T')[0]);
  await acquireOccupancyLocks(trx, clean);
  for (const d of clean) locked.add(d);
  return locked;
}

// Statuses that do NOT occupy a slot for ADMIN overlap probes: the
// rebooker's set (cancelled + completed) plus the two the edit path
// classifies as terminal/non-occupying (skipped + no_show) — a skipped or
// no-show future visit keeps its window on the row but has freed it on the
// calendar (Codex #3443 P2). ONE copy here; routes/admin-schedule.js
// imports it, and probeSlotOverlap defaults to it so a freed slot never
// draws a false double-booking warning.
const ADMIN_OCCUPANCY_EXCLUDE_STATUSES = ['cancelled', 'completed', 'skipped', 'no_show', 'rescheduled'];

// One copy of the advisory-overlap warning every staff surface shows —
// dates only, no customer data.
function slotOverlapWarning(date) {
  return `Overlaps another appointment${date ? ` on ${warningDate(String(date).split('T')[0])}` : ''}.`;
}

/**
 * Shared overlap probe for admin writes — unconditional (owner directive on
 * PR #3486: it can only warn, never block, so there is nothing left to dark-
 * ship behind a gate; the former GATE_ADMIN_SLOT_OVERLAP_GUARD is removed).
 * Takes the date-wide occupancy lock on `trx` first (rung 1 of occupancy.js's
 * ORDERING CONTRACT — callers must invoke this before any other lock in the
 * transaction), then runs findConflictingVisits (tech-blind when
 * `technicianId` is omitted or the technician gate is off). A hit
 * is ADVISORY: the conflicting rows are RETURNED for the caller to surface
 * via slotOverlapWarning; nothing throws.
 */
async function probeSlotOverlap({
  trx, date, windowStart, windowEnd, excludeServiceIds = [],
  excludeStatuses = ADMIN_OCCUPANCY_EXCLUDE_STATUSES,
  arrivalWindow,
  technicianId = null,
} = {}) {
  if (!trx || !date || !windowStart || !windowEnd) return [];
  const dateStr = String(date).split('T')[0];
  await acquireOccupancyLock(trx, dateStr);
  const clash = await findConflictingVisits({
    db: trx,
    date: dateStr,
    windowStart,
    windowEnd,
    excludeServiceIds,
    excludeStatuses,
    arrivalWindow,
    // Only when given: an omitted technician reaches the probe exactly as it
    // did before this argument existed.
    ...(technicianId != null && technicianId !== '' ? { technicianId } : {}),
  });
  return clash.map((row) => ({
    id: row.id,
    scheduled_date: row.scheduled_date,
    window_start: row.window_start,
    window_end: row.window_end,
    status: row.status,
    technician_id: row.technician_id || null,
    service_type: row.service_type || null,
  }));
}

// The occupied block a row carries, derived exactly the way the parent move
// probe derives it (window_end, else window_start + duration, default 60).
// null for windowless rows — they carry no occupancy and skip the probe.
// Moved here from routes/admin-schedule.js so every plan writer shares it
// (the recurring seeder's taken-hour hand-off, plan-taken-hour.js).
function occupancyBlockFor(row) {
  const startMin = parseHHMM(row?.window_start);
  if (startMin == null) return null;
  let endMin = parseHHMM(row?.window_end);
  if (endMin == null || endMin <= startMin) {
    endMin = Math.min(startMin + (parseInt(row?.estimated_duration_minutes, 10) || 60), 23 * 60 + 59);
  }
  return { start: minutesToHHMM(startMin), end: minutesToHHMM(endMin) };
}

// A visit row's own block in MINUTES after midnight: the `hours` of the technician shift check
// (assertAssignableTechnician and shiftExcluding, technician-eligibility.js). Its end is its start
// plus `minutes` (a length resolved now) when given. Otherwise it is the LATER of its stored end
// and its start plus its stored length: a writer may store a one-hour window for a longer job, and
// the job must still end inside the shift. With neither, the job is 60 minutes. The end is never
// wrapped or clamped at midnight, so a long job late in the day still ends after it starts: a
// stored end before the start was wrapped when it was written (16:00 to 00:00) and is the next
// day's. A start that cannot be read gives nulls, and the shift check then leaves the row to the
// caller's other checks. occupancyBlockFor above is the clock form for the overlap probes (the
// stored end first; it clamps at 23:59).
// PostgreSQL's TIME also holds 24:00:00, the end of the day; parseHHMM does not read it.
const END_OF_DAY = /^24:00(?::00(?:\.0+)?)?$/;

// A window bound that is there but is no clock time rowBlockMinutes reads exactly: a start parseHHMM
// cannot read, an end it reads neither as a clock time nor as 24:00, or a time whose seconds are not
// zero. A request can carry one, and PostgreSQL's TIME stores what parseHHMM does not read (24:00:00
// as a start) or drops (it keeps 12:00:30 and reads 12:00:60 as 12:01), so a write can store a time
// the shift check did not judge.
const WHOLE_MINUTE = /^\d{1,2}:\d{2}(?::00(?:\.0+)?)?$/;
function unreadableBound(value, isEnd = false) {
  if (value == null || value === '') return false;
  const text = String(value).trim();
  if (isEnd && END_OF_DAY.test(text)) return false;
  return parseHHMM(text) == null || !WHOLE_MINUTE.test(text);
}

// Does a write of `update` ({ window_start, window_end }) change `row`'s hours, start or end, to the
// minute? Each value is read as its clock minute. One the shift check cannot read exactly
// (unreadableBound) stays text, and text never equals a minute: PostgreSQL can still store "10:00 PM",
// which begins like a stored "10:00" and is 22:00, and it keeps the seconds of "10:00:30".
function hoursChangedBy(update, row) {
  const text = (value) => (value ? String(value).slice(0, 5) : null);
  const read = (value, isEnd) => (unreadableBound(value, isEnd) ? String(value) : parseHHMM(value) ?? text(value));
  return read(update.window_start) !== read(row.window_start) || read(update.window_end, true) !== read(row.window_end, true);
}

// The block a shift judges for a row a move writes (GATE_TECH_SHIFT_HOURS), in minutes. A start or an
// end that is there but is no clock time the check reads exactly (unreadableBound) gives no block to
// trust, and the write can still store it. Such a row is judged as a block no shift holds: one minute
// longer than a day (a shift can be the whole day: a midnight clock-in on the March clock-change
// Sunday with 23 set hours).
const NO_SHIFT_HOLDS = { startMin: 0, endMin: 24 * 60 + 1 };
function shiftBlockMinutes(row) {
  return unreadableBound(row.window_start) || unreadableBound(row.window_end, true) ? NO_SHIFT_HOLDS : rowBlockMinutes(row);
}

function rowBlockMinutes(row, minutes = null) {
  const startMin = parseHHMM(row?.window_start);
  if (startMin == null) return { startMin: null, endMin: null };
  if (Number(minutes) > 0) return { startMin, endMin: startMin + Number(minutes) };
  const storedEnd = END_OF_DAY.test(String(row?.window_end ?? '').trim()) ? 1440 : parseHHMM(row?.window_end);
  const windowEnd = storedEnd == null ? 0 : (storedEnd < startMin ? storedEnd + 1440 : storedEnd);
  const lengthEnd = Number(row?.estimated_duration_minutes) > 0 ? startMin + Number(row.estimated_duration_minutes) : 0;
  const endMin = Math.max(windowEnd, lengthEnd);
  return { startMin, endMin: endMin > startMin ? endMin : startMin + 60 };
}

// Best-effort destination probe for the plan writers' candidate dates: the
// rows `template`'s own block would overlap on `date`, through the shared
// tech-blind occupancy check with the admin status set. Probe-only, no lock
// (routes/admin-schedule.js walkExtensionCandidates: the date is known only
// mid-trx, and taking rung 1 then would invert occupancy.js's ORDERING
// CONTRACT). Tech-blind always (a caller that scopes by technician filters
// the rows itself). Options, off for the existing callers (the taken-hour
// hand-off, scheduling/plan-taken-hour.js, sets both):
//   excludeStatuses    the statuses that are no stop (default: the admin set);
//   includeInterviews  the owner's booked interviews hold the hour too.
async function seriesCandidateDateClashRows(conn, template, date, {
  excludeStatuses = ADMIN_OCCUPANCY_EXCLUDE_STATUSES, includeInterviews = false,
} = {}) {
  const block = occupancyBlockFor(template);
  if (!block) return [];
  return findConflictingVisits({
    db: conn,
    date,
    windowStart: block.start,
    windowEnd: block.end,
    excludeStatuses,
    ...(includeInterviews ? { includeInterviews: true } : {}),
  });
}

module.exports = {
  parseHHMM,
  occupancyBlockFor,
  rowBlockMinutes,
  shiftBlockMinutes,
  unreadableBound,
  hoursChangedBy,
  seriesCandidateDateClashRows,
  minutesToHHMM,
  assertAdminAppointmentWindow,
  probeSlotOverlap,
  slotOverlapWarning,
  acquireAdminSlotLocks,
  ADMIN_OCCUPANCY_EXCLUDE_STATUSES,
  ADMIN_DAY_END_MINUTES,
};
