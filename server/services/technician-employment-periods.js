'use strict';

/**
 * Authoritative technician employment intervals for commission post-exit cutoff (Offer Letter v6/v7).
 *
 * Invariants:
 *  - Every transition leaving 'active' (active -> inactive OR active -> prospective) closes the open
 *    employment period and preserves gap history across later rehires.
 *  - First activation starts at hire_date (not today); rehires open a new period >= last ended_on.
 *  - Inconsistent admin edits (setting employmentEndedOn while active, or clearing it while inactive) fail 400.
 *  - Always called inside a transaction holding lockPayrollMutations BEFORE lockTechnicianMutations.
 */
const { etDateString } = require('../utils/datetime-et');
const { dateOnlyString, validDateOnly } = require('../utils/date-only');
const { lockStaffIdentityWrites } = require('../utils/staff-identity');
const { lockPayrollMutations } = require('./payroll-lock');

class EmploymentPeriodError extends Error {
  constructor(message) {
    super(message);
    this.name = 'EmploymentPeriodError';
    this.statusCode = 400;
  }
}

function failPeriod(message) {
  throw new EmploymentPeriodError(message);
}

function parseEmploymentEndedOnInput(raw) {
  if (raw === undefined) return { provided: false, value: undefined };
  if (raw === null || raw === '') return { provided: true, value: null };
  if (typeof raw !== 'string' || !validDateOnly(raw.trim())) {
    return { provided: true, error: 'employmentEndedOn must be a valid YYYY-MM-DD date or null' };
  }
  return { provided: true, value: raw.trim() };
}

function validateEndedOnConsistency(nextStatus, parsedEndedOn) {
  if (!parsedEndedOn.provided) return null;
  if (nextStatus === 'active' && parsedEndedOn.value !== null) {
    return 'Cannot set employmentEndedOn while the technician is active';
  }
  if (nextStatus === 'inactive' && parsedEndedOn.value === null) {
    return 'An inactive technician requires an employment end date; reactivate the account instead';
  }
  return null;
}

async function latestPeriodOf(trx, technicianId) {
  return trx('technician_employment_periods')
    .where({ technician_id: technicianId })
    .orderBy('started_on', 'desc')
    .orderBy('created_at', 'desc')
    .first('id', trx.raw("to_char(started_on, 'YYYY-MM-DD') as started_on"), trx.raw("to_char(ended_on, 'YYYY-MM-DD') as ended_on"));
}

async function openPeriodOf(trx, technicianId) {
  return trx('technician_employment_periods')
    .where({ technician_id: technicianId })
    .whereNull('ended_on')
    .first('id', trx.raw("to_char(started_on, 'YYYY-MM-DD') as started_on"));
}

async function previousClosedPeriodOf(trx, technicianId, excludeId = null) {
  const q = trx('technician_employment_periods')
    .where({ technician_id: technicianId })
    .whereNotNull('ended_on');
  if (excludeId) q.whereNot('id', excludeId);
  return q
    .orderBy('ended_on', 'desc')
    .orderBy('started_on', 'desc')
    .first('id', trx.raw("to_char(started_on, 'YYYY-MM-DD') as started_on"), trx.raw("to_char(ended_on, 'YYYY-MM-DD') as ended_on"));
}

function fallbackStartDate({ hireDate, createdAt, capDate, today }) {
  const cleanHire = dateOnlyString(hireDate);
  if (validDateOnly(cleanHire) && (!capDate || cleanHire <= capDate)) return cleanHire;
  const createdOn = createdAt ? etDateString(new Date(createdAt)) : null;
  if (validDateOnly(createdOn) && (!capDate || createdOn <= capDate)) return createdOn;
  return capDate || today;
}

async function syncOpenPeriodHireDate(trx, technicianId, open, cleanHire) {
  if (!validDateOnly(cleanHire) || cleanHire === open.started_on) return;
  const prevClosed = await previousClosedPeriodOf(trx, technicianId, open.id);
  if (!prevClosed || cleanHire > prevClosed.ended_on) {
    await trx('technician_employment_periods')
      .where({ id: open.id })
      .update({ started_on: cleanHire, updated_at: trx.fn.now() });
  }
}

async function openNewEmploymentPeriod(trx, { technicianId, previousStatus = null, hireDate, hireDateChanged = false, today }) {
  const open = await openPeriodOf(trx, technicianId);
  const cleanHire = dateOnlyString(hireDate);
  if (open) {
    if (hireDateChanged) await syncOpenPeriodHireDate(trx, technicianId, open, cleanHire);
    return { ok: true, employmentEndedOn: null };
  }
  const latest = await latestPeriodOf(trx, technicianId);
  let startedOn;
  if (!latest) {
    // Legacy inactive staff with unknown exit dates have no closed period rows. Never backdate
    // their reactivation across an unknown separation gap to their original pre-exit hire_date.
    const allowBackdateHire = previousStatus !== 'inactive';
    startedOn = validDateOnly(cleanHire) && (allowBackdateHire || cleanHire >= today) ? cleanHire : today;
  } else {
    const candidate = validDateOnly(cleanHire) && cleanHire > latest.ended_on ? cleanHire : today;
    startedOn = candidate < latest.ended_on ? latest.ended_on : candidate;
  }
  await trx('technician_employment_periods').insert({
    technician_id: technicianId,
    started_on: startedOn,
    ended_on: null,
  });
  return { ok: true, employmentEndedOn: null };
}

function resolveImplicitSeparationDate({ paidWeekMinimumLastDay, minStart, today }) {
  const recorded = dateOnlyString(paidWeekMinimumLastDay);
  if (validDateOnly(recorded) && (!minStart || recorded >= minStart)) return recorded;
  return today;
}

async function closeActiveEmploymentPeriod(trx, {
  technicianId, hireDate, createdAt = null, endedOn, explicitEndedOn = false, paidWeekMinimumLastDay = null, today,
}) {
  const open = await openPeriodOf(trx, technicianId);
  if (open) {
    const sepDate = explicitEndedOn
      ? endedOn
      : resolveImplicitSeparationDate({ paidWeekMinimumLastDay, minStart: open.started_on, today });
    // Future-dated hire revoked before starting: cancel the unstarted period cleanly so credential/session
    // revocation succeeds and any earlier closed employment periods remain untouched.
    if (open.started_on > today && (!explicitEndedOn || sepDate < open.started_on)) {
      await trx('technician_employment_periods').where({ id: open.id }).del();
      const remaining = await latestPeriodOf(trx, technicianId);
      return { ok: true, employmentEndedOn: remaining?.ended_on || null, cancelledUnstarted: true };
    }
    if (sepDate < open.started_on) {
      return { error: `employmentEndedOn (${sepDate}) cannot be before the employment period start (${open.started_on})` };
    }
    await trx('technician_employment_periods')
      .where({ id: open.id })
      .update({ ended_on: sepDate, updated_at: trx.fn.now() });
    return { ok: true, employmentEndedOn: sepDate };
  }
  const cleanHire = dateOnlyString(hireDate);
  const sepDate = explicitEndedOn
    ? endedOn
    : resolveImplicitSeparationDate({ paidWeekMinimumLastDay, minStart: validDateOnly(cleanHire) ? cleanHire : null, today });
  const startDate = fallbackStartDate({ hireDate, createdAt, capDate: sepDate, today });
  await trx('technician_employment_periods').insert({
    technician_id: technicianId,
    started_on: startDate,
    ended_on: sepDate,
  });
  return { ok: true, employmentEndedOn: sepDate };
}

async function updateClosedEndDate(trx, { technicianId, hireDate, createdAt = null, endedOn, today }) {
  const latest = await latestPeriodOf(trx, technicianId);
  if (!latest) {
    const cleanHire = dateOnlyString(hireDate);
    if (validDateOnly(cleanHire) && endedOn < cleanHire) {
      return { error: `employmentEndedOn (${endedOn}) cannot be before the hire date (${cleanHire})` };
    }
    const startDate = fallbackStartDate({ hireDate, createdAt, capDate: endedOn, today });
    await trx('technician_employment_periods').insert({
      technician_id: technicianId,
      started_on: startDate,
      ended_on: endedOn,
    });
    return { ok: true, employmentEndedOn: endedOn };
  }
  if (endedOn < latest.started_on) {
    return { error: `employmentEndedOn (${endedOn}) cannot be before the employment period start (${latest.started_on})` };
  }
  await trx('technician_employment_periods')
    .where({ id: latest.id })
    .update({ ended_on: endedOn, updated_at: trx.fn.now() });
  return { ok: true, employmentEndedOn: endedOn };
}

async function syncSingleClosedHireDate(trx, technicianId, hireDate, maxEndedOn = null) {
  const cleanHire = dateOnlyString(hireDate);
  if (!validDateOnly(cleanHire)) return;
  const rows = await trx('technician_employment_periods')
    .where({ technician_id: technicianId })
    .select('id', trx.raw("to_char(started_on, 'YYYY-MM-DD') as started_on"), trx.raw("to_char(ended_on, 'YYYY-MM-DD') as ended_on"));
  if (rows.length !== 1 || !rows[0].ended_on) return;
  const cap = maxEndedOn && validDateOnly(maxEndedOn) && maxEndedOn < rows[0].ended_on ? maxEndedOn : rows[0].ended_on;
  if (cleanHire <= cap && cleanHire !== rows[0].started_on) {
    await trx('technician_employment_periods')
      .where({ id: rows[0].id })
      .update({ started_on: cleanHire, updated_at: trx.fn.now() });
  }
}

async function mirrorEmploymentEndedOn(trx, technicianId, nextValue, currentValue) {
  if (currentValue !== undefined && currentValue === nextValue) return;
  await trx('technicians').where({ id: technicianId }).update({ employment_ended_on: nextValue });
}

function normalizeSyncOptions(opts) {
  return {
    technicianId: opts.technicianId,
    previousStatus: opts.previousStatus ?? null,
    nextStatus: opts.nextStatus,
    hireDate: opts.hireDate ?? null,
    hireDateChanged: Boolean(opts.hireDateChanged),
    createdAt: opts.createdAt ?? null,
    paidWeekMinimumLastDay: opts.paidWeekMinimumLastDay ?? null,
    currentEmploymentEndedOn: opts.currentEmploymentEndedOn,
    parsedEndedOn: opts.parsedEndedOn || { provided: false, value: undefined },
    today: opts.today || etDateString(new Date()),
  };
}

async function syncNonActivePeriodUpdate(trx, opts, explicitEnd) {
  const { technicianId, previousStatus, nextStatus, hireDate, hireDateChanged, createdAt, currentEmploymentEndedOn, today } = opts;
  if (explicitEnd) {
    if (hireDateChanged) await syncSingleClosedHireDate(trx, technicianId, hireDate, explicitEnd);
    const res = await updateClosedEndDate(trx, { technicianId, hireDate, createdAt, endedOn: explicitEnd, today });
    if (res.error) failPeriod(res.error);
    await mirrorEmploymentEndedOn(trx, technicianId, res.employmentEndedOn, currentEmploymentEndedOn);
    return res;
  }
  // Prevent laundering an unknown historical separation gap by moving legacy inactive -> prospective -> active.
  if (previousStatus === 'inactive' && nextStatus === 'prospective' && !(await latestPeriodOf(trx, technicianId))) {
    failPeriod('Record a verified employmentEndedOn date before moving an inactive technician to prospective');
  }
  if (nextStatus === 'inactive' && hireDateChanged) await syncSingleClosedHireDate(trx, technicianId, hireDate);
  return { ok: true, employmentEndedOn: undefined };
}

/**
 * Synchronizes technician_employment_periods and returns { ok, employmentEndedOn } or { error }.
 * Call after updating technicians status (or mirror employmentEndedOn onto technicians).
 */
async function syncEmploymentPeriods(trx, rawOpts) {
  const opts = normalizeSyncOptions(rawOpts);
  const {
    technicianId, previousStatus, nextStatus, hireDate, hireDateChanged, createdAt,
    paidWeekMinimumLastDay, currentEmploymentEndedOn, parsedEndedOn, today,
  } = opts;
  if (parsedEndedOn.error) failPeriod(parsedEndedOn.error);
  const bad = validateEndedOnConsistency(nextStatus, parsedEndedOn);
  if (bad) failPeriod(bad);

  if (nextStatus === 'active') {
    const res = await openNewEmploymentPeriod(trx, { technicianId, previousStatus, hireDate, hireDateChanged, today });
    await mirrorEmploymentEndedOn(trx, technicianId, null, currentEmploymentEndedOn);
    return res;
  }

  const explicitEnd = parsedEndedOn.provided ? parsedEndedOn.value : null;

  if (previousStatus === 'active') {
    if (hireDateChanged) {
      const open = await openPeriodOf(trx, technicianId);
      if (open) await syncOpenPeriodHireDate(trx, technicianId, open, dateOnlyString(hireDate));
    }
    const res = await closeActiveEmploymentPeriod(trx, {
      technicianId, hireDate, createdAt, endedOn: explicitEnd || today,
      explicitEndedOn: Boolean(explicitEnd), paidWeekMinimumLastDay, today,
    });
    if (res.error) failPeriod(res.error);
    await mirrorEmploymentEndedOn(trx, technicianId, res.employmentEndedOn, currentEmploymentEndedOn);
    return res;
  }

  return syncNonActivePeriodUpdate(trx, opts, explicitEnd);
}

/**
 * Loads employment periods and technician separation metadata for a batch of technician IDs.
 */
// What syncEmploymentPeriods would record, from the function itself: it runs in a transaction that is always rolled back.
// It takes the staff writers' locks in their order (payroll, then staff), so it cannot deadlock with a real save.
async function previewEmploymentPeriods(conn, opts) {
  const trx = await conn.transaction();
  try {
    await lockPayrollMutations(trx);
    await lockStaffIdentityWrites(trx);
    const result = await syncEmploymentPeriods(trx, opts);
    return { ...result, latest: await latestPeriodOf(trx, opts.technicianId) };
  } finally {
    await trx.rollback();
  }
}

async function loadEmploymentStateByTech(trx, technicianIds) {
  const ids = [...new Set((technicianIds || []).filter(Boolean))];
  const byTech = new Map();
  if (!ids.length) return byTech;

  const techs = await trx('technicians')
    .whereIn('id', ids)
    .select(
      'id',
      'employment_status',
      'active',
      trx.raw("to_char(hire_date, 'YYYY-MM-DD') as hire_date"),
      trx.raw("to_char(employment_ended_on, 'YYYY-MM-DD') as employment_ended_on"),
      trx.raw("to_char(paid_week_minimum_last_day, 'YYYY-MM-DD') as paid_week_minimum_last_day"),
    );
  for (const t of techs) {
    byTech.set(t.id, {
      status: t.employment_status || (t.active ? 'active' : 'inactive'),
      hireDate: t.hire_date || null,
      employmentEndedOn: t.employment_ended_on || null,
      paidWeekMinimumLastDay: t.paid_week_minimum_last_day || null,
      periods: [],
    });
  }

  const periods = await trx('technician_employment_periods')
    .whereIn('technician_id', ids)
    .orderBy('started_on', 'asc')
    .select(
      'technician_id',
      trx.raw("to_char(started_on, 'YYYY-MM-DD') as started_on"),
      trx.raw("to_char(ended_on, 'YYYY-MM-DD') as ended_on"),
    );
  for (const p of periods) {
    const entry = byTech.get(p.technician_id);
    if (entry) entry.periods.push({ started_on: p.started_on, ended_on: p.ended_on || null });
  }
  return byTech;
}

/**
 * True iff the technician was employed on `dateYmd` (YYYY-MM-DD in ET).
 * Uses technician_employment_periods when present, honoring a verified paid_week_minimum_last_day
 * recorded for the current open stint (ignoring prior-stint dates < started_on) even before deactivation.
 * Falls back to employment_ended_on / paid_week_minimum_last_day / status only for direct-fixture rows without periods.
 */
function isEmployedOnDate(state, dateYmd) {
  if (!state || !validDateOnly(dateYmd)) return false;
  const recordedLast = validDateOnly(state.paidWeekMinimumLastDay) ? state.paidWeekMinimumLastDay : null;
  if (Array.isArray(state.periods) && state.periods.length > 0) {
    return state.periods.some((p) => {
      if (dateYmd < p.started_on) return false;
      const effectiveEnd = p.ended_on !== null
        ? p.ended_on
        : (recordedLast && recordedLast >= p.started_on ? recordedLast : null);
      return effectiveEnd === null || dateYmd <= effectiveEnd;
    });
  }
  if (state.employmentEndedOn) return dateYmd <= state.employmentEndedOn;
  if (state.status !== 'active') return false;
  if (recordedLast && (!state.hireDate || recordedLast >= state.hireDate)) return dateYmd <= recordedLast;
  return true;
}

module.exports = {
  EmploymentPeriodError,
  isValidYmd: validDateOnly,
  parseEmploymentEndedOnInput,
  validateEndedOnConsistency,
  syncEmploymentPeriods,
  previewEmploymentPeriods,
  loadEmploymentStateByTech,
  isEmployedOnDate,
};
