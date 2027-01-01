/**
 * SmartRebooker.reschedule tech-blind occupancy gate (schedule-conflict
 * lane): the kept-tech overlap check is `if (keptTechId)` + a
 * technician_id-scoped WHERE, so it could never match technician-NULL rows
 * and was skipped entirely for techless visits (reachable via rain-out and
 * reschedule-sms) — the public reschedule silently double-booked. The
 * reschedule now ALSO runs the shared occupancy check (any overlapping row,
 * regardless of technician_id) and fails with the same 409/SLOT_TAKEN shape
 * the tech check uses. Batch movers (rain-out route pushes) pass
 * options.excludeServiceIds so the batch never clashes with itself.
 *
 * The check is guarded by a DATE-wide advisory lock (occupancy:<date>) taken
 * BEFORE the tech-scoped slot-reserve lock: the tech keys are per-tech, so
 * two writers with different techs (or one assigned + one unassigned) took
 * different locks, both passed the tech-blind check under READ COMMITTED,
 * and both committed an overlap. The lock helpers are jest.requireActual'd
 * (only findConflictingVisits is stubbed) so the assertions below see the
 * real lock statements on trx.raw.
 */
jest.mock('../models/db', () => jest.fn());
// The follow-up shift is a separate fenced+transactional unit with its own
// suite (call-booking-catalog.test.js) — mocked so this suite's sequential
// db-query queue models only the rebooker's own queries.
jest.mock('../services/call-booking-catalog', () => ({
  ...jest.requireActual('../services/call-booking-catalog'),
  shiftCallFollowUpsForParentMove: jest.fn().mockResolvedValue(0),
  planCallFollowUpShift: jest.fn().mockResolvedValue([]),
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/tech-status', () => ({
  clearTechCurrentJob: jest.fn().mockResolvedValue(null),
}));
jest.mock('../services/scheduling/visit-promise-chokepoint', () => ({
  ...jest.requireActual('../services/scheduling/visit-promise-chokepoint'),
  assertAutomatedVisitMovesAllowed: jest.fn().mockResolvedValue({ checked: true, changed: 1 }),
}));
jest.mock('../sockets', () => ({
  getIo: jest.fn(() => ({ to: jest.fn(() => ({ emit: jest.fn() })) })),
}));
jest.mock('../services/scheduling/occupancy', () => ({
  // Real lock helpers (they only issue trx.raw advisory-lock statements the
  // suite asserts on); only the probe itself is stubbed.
  ...jest.requireActual('../services/scheduling/occupancy'),
  findConflictingVisits: jest.fn().mockResolvedValue([]),
}));
jest.mock('../services/scheduling/day-stops', () => ({
  ...jest.requireActual('../services/scheduling/day-stops'),
  preloadServiceLocations: jest.fn().mockResolvedValue(undefined),
}));

const db = require('../models/db');
const SmartRebooker = require('../services/rebooker');
const { findConflictingVisits } = require('../services/scheduling/occupancy');
const { preloadServiceLocations } = require('../services/scheduling/day-stops');
const { parseETDateTime, addETDays, etDateString } = require('../utils/datetime-et');

// Dynamic future dates — hardcoded fixtures time-bomb the suite.
const dayOffset = (n) => etDateString(addETDays(parseETDateTime(`${etDateString()}T12:00`), n));
const BASE = dayOffset(10);
const TARGET = dayOffset(12);
const { warningDate } = require('../services/scheduling/route-warning-detail');

// An UPDATE result that resolves to the row count like knex AND answers
// `.returning([...])` with the committed row (the reschedule writer reads the
// committed technician_id off the CAS write).
function updateResult(count, rows) {
  const p = Promise.resolve(count);
  return {
    then: p.then.bind(p),
    catch: p.catch.bind(p),
    returning: jest.fn().mockResolvedValue(rows ?? (count ? [{ id: 'svc-1', technician_id: 'tech-1' }] : [])),
  };
}

function chain(overrides = {}) {
  const builder = {};
  Object.assign(builder, {
    where: jest.fn(function where(arg) {
      if (typeof arg === 'function') arg.call(builder, builder);
      return builder;
    }),
    orWhere: jest.fn().mockReturnThis(),
    whereIn: jest.fn().mockReturnThis(),
    whereNot: jest.fn().mockReturnThis(),
    whereNotIn: jest.fn().mockReturnThis(),
    whereNull: jest.fn().mockReturnThis(),
    whereRaw: jest.fn().mockReturnThis(),
    orWhereRaw: jest.fn().mockReturnThis(),
    leftJoin: jest.fn().mockReturnThis(),
    select: jest.fn().mockReturnThis(),
    first: jest.fn().mockResolvedValue(undefined),
    update: jest.fn().mockImplementation(() => updateResult(1)),
    insert: jest.fn().mockResolvedValue(),
    count: jest.fn().mockReturnThis(),
    orderBy: jest.fn().mockReturnThis(),
    orderByRaw: jest.fn().mockReturnThis(),
  });
  return Object.assign(builder, overrides);
}

function rawFactory(label) {
  return jest.fn((sql, bindings) => ({ label, sql, bindings }));
}

// Every slot-reserve advisory-lock key a transaction took, in acquisition
// order — the ordering IS the deadlock contract (date-occupancy before tech).
function slotReserveKeys(trx) {
  return trx.raw.mock.calls
    .filter((c) => Array.isArray(c[1]) && c[1][0] === 'slot-reserve')
    .map((c) => c[1][1]);
}

function service(overrides = {}) {
  return {
    id: 'svc-1',
    customer_id: 'cust-1',
    technician_id: null, // techless: the tech-scoped check never ran here
    scheduled_date: BASE,
    window_start: '09:00:00',
    window_end: '11:00:00',
    status: 'confirmed',
    ...overrides,
  };
}

function wireRescheduleMocks(svc, { absentTechRow = undefined, techWorkDays = null, techShift = null } = {}) {
  const serviceLookup = chain({ first: jest.fn().mockResolvedValue(svc) });
  const trxScheduled = chain({ update: jest.fn().mockImplementation(() => updateResult(1)) });
  const historyInsert = chain();
  const logInsert = chain();
  const logCount = chain({ first: jest.fn().mockResolvedValue({ count: '1' }) });

  const trx = jest.fn((table) => {
    if (table === 'property_preferences') return chain({ forShare: jest.fn().mockReturnThis(), first: jest.fn().mockResolvedValue(null) });
    if (table === 'scheduled_services') return trxScheduled;
    if (table === 'job_status_history') return historyInsert;
    if (table === 'reschedule_log') return logInsert;
    if (table === 'series_moves') return chain();
    // tech-out P1: the save-time eligibility re-check now also runs on a
    // retained-tech DATE move, not only an explicit tech change — a plain
    // active, non-absent default so a test with an assigned `svc.technician_id`
    // never has to wire it just to move dates. `absentTechRow` (optional):
    // a test that wants the "marked out on the new date" 422 supplies the
    // uncleared technician_absences row the real query would find.
    if (table === 'technicians') {
      return chain({ forShare: jest.fn().mockReturnThis(), first: jest.fn().mockResolvedValue({ id: svc.technician_id || 'tech-1', name: 'Tech', employment_status: 'active', field_dispatchable: true, work_days: techWorkDays }),
        // GATE_TECH_SHIFT_HOURS: loadTechShifts' own read, the set hours as a list (`techShift`: [start, end]).
        whereNotNull: jest.fn().mockReturnThis(),
        select: jest.fn().mockResolvedValue(techShift ? [{ id: svc.technician_id, shift_start: techShift[0], shift_end: techShift[1] }] : []) });
    }
    if (table === 'technician_absences') return chain({ whereNull: jest.fn().mockReturnThis(), first: jest.fn().mockResolvedValue(absentTechRow) });
    // GATE_TECH_SHIFT_HOURS: loadTechShifts reads today's clock-ins once a technician has set hours. None here.
    if (table === 'time_entries') return chain({ groupBy: jest.fn().mockReturnThis(), min: jest.fn().mockResolvedValue([]) });
    throw new Error(`Unexpected trx table ${table}`);
  });
  trx.raw = rawFactory('trx.raw');
  db.transaction = jest.fn(async (callback) => callback(trx));
  db.fn = { now: jest.fn(() => 'NOW()') };

  const dbQueries = [serviceLookup, logCount];
  db.mockImplementation((table) => {
    if (table === 'scheduled_services') return dbQueries.shift();
    if (table === 'reschedule_log') return dbQueries.shift();
    // The series writer always looks up a prior operation_key first — none here.
    if (table === 'series_moves') return chain();
    throw new Error(`Unexpected db table ${table}`);
  });

  return { trx, trxScheduled };
}

describe('reschedule — shared occupancy conflict gate', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    db.raw = rawFactory('db.raw');
    findConflictingVisits.mockReset().mockResolvedValue([]);
  });

  test.each([null, { start: '09:00', end: '11:00' }])('single move keeps its dispatch obligation until timed: %j', async (window) => {
    const { trxScheduled } = wireRescheduleMocks(service({
      window_start: null, window_end: null, recurring_dispatch_due_date: BASE,
    }));
    const result = await SmartRebooker.reschedule('svc-1', TARGET, window, 'customer_request', 'admin');
    expect(result.success).toBe(true);
    expect(trxScheduled.update).toHaveBeenCalledWith(expect.objectContaining({
      recurring_dispatch_due_date: window ? null : TARGET,
    }));
  });

  test('techless move: any overlapping row now 409s with SLOT_TAKEN (was silent)', async () => {
    wireRescheduleMocks(service());
    findConflictingVisits.mockResolvedValue([{ id: 'svc-other', technician_id: null }]);

    await expect(
      SmartRebooker.reschedule('svc-1', TARGET, { start: '09:00', end: '11:00' }, 'customer_request', 'customer_sms'),
    ).rejects.toMatchObject({ statusCode: 409, code: 'SLOT_TAKEN' });
  });

  test('overlapAdvisory (staff dispatch): the same overlap COMMITS the move and returns a warning naming the date', async () => {
    const { trxScheduled } = wireRescheduleMocks(service());
    findConflictingVisits.mockResolvedValue([{ id: 'svc-other', technician_id: null }]);

    const result = await SmartRebooker.reschedule(
      'svc-1', TARGET, { start: '09:00', end: '11:00' }, 'admin', 'admin', { overlapAdvisory: true },
    );
    expect(result.success).toBe(true);
    expect(result.warnings).toEqual([expect.stringContaining(warningDate(TARGET))]);
    expect(trxScheduled.update).toHaveBeenCalled();
  });

  test.each([null, 'tech-1'])('reviewed single move pins the observed technician %s', async (technicianId) => {
    const { trxScheduled } = wireRescheduleMocks(service({ technician_id: technicianId }));
    trxScheduled.update.mockImplementation(() => updateResult(0));
    await expect(SmartRebooker.reschedule('svc-1', TARGET, { start: '09:00', end: '11:00' },
      'customer_request', 'admin', { overlapAdvisory: true, expectConflictSnapshot: [] },
    )).rejects.toMatchObject({ statusCode: 409 });
    expect(trxScheduled.where).toHaveBeenCalledWith({ technician_id: technicianId });
  });

  describe('tech-out P1: retained-tech eligibility on a DATE move', () => {
    test('a date-only move that keeps its technician is refused when that tech is marked out on the NEW date', async () => {
      wireRescheduleMocks(service({ technician_id: 'tech-1', scheduled_date: BASE }), {
        absentTechRow: { id: 'absence-1' },
      });

      // assertAssignableSlotTechnician (unchanged wrapper) translates the
      // underlying TECH_NOT_ASSIGNABLE into the same customer-safe
      // SLOT_TAKEN 409 every other ineligible-tech slot offer surfaces as —
      // this test's job is only to prove the check now RUNS for a
      // retained-tech date move, not that it changes that translation.
      await expect(SmartRebooker.reschedule(
        'svc-1', TARGET, { start: '09:00', end: '11:00' }, 'admin', 'admin', { overlapAdvisory: true },
      )).rejects.toMatchObject({
        status: 409, statusCode: 409, code: 'SLOT_TAKEN', message: expect.stringContaining('no longer available'),
      });
    });

    // GATE_TECH_WORK_DAYS (owner 2026-10-25): the kept technician does not work
    // TARGET's weekday. A move that is not the office's is automatic and is
    // refused the same way an absence is; an office (admin) move warns and goes.
    describe('work days: the kept technician does not work the target weekday', () => {
      const targetDow = new Date(`${TARGET}T12:00:00Z`).getUTCDay();
      const worksAllButTarget = [0, 1, 2, 3, 4, 5, 6].filter((d) => d !== targetDow);
      const dayName = ['Sundays', 'Mondays', 'Tuesdays', 'Wednesdays', 'Thursdays', 'Fridays', 'Saturdays'][targetDow];
      afterEach(() => { delete process.env.GATE_TECH_WORK_DAYS; });

      test('gate on, a non-admin move (rain-out, customer, auto-dispatch) is refused SLOT_TAKEN and writes nothing', async () => {
        process.env.GATE_TECH_WORK_DAYS = 'true';
        const { trxScheduled } = wireRescheduleMocks(service({ technician_id: 'tech-1', scheduled_date: BASE }), { techWorkDays: worksAllButTarget });
        await expect(SmartRebooker.reschedule(
          'svc-1', TARGET, { start: '09:00', end: '11:00' }, 'weather_rain', 'tech', {},
        )).rejects.toMatchObject({ status: 409, statusCode: 409, code: 'SLOT_TAKEN' });
        expect(trxScheduled.update).not.toHaveBeenCalled();
      });

      test('gate on, an admin move commits and warns', async () => {
        process.env.GATE_TECH_WORK_DAYS = 'true';
        const { trxScheduled } = wireRescheduleMocks(service({ technician_id: 'tech-1', scheduled_date: BASE }), { techWorkDays: worksAllButTarget });
        const result = await SmartRebooker.reschedule(
          'svc-1', TARGET, { start: '09:00', end: '11:00' }, 'admin', 'admin', { overlapAdvisory: true },
        );
        expect(result).toMatchObject({ success: true, warnings: [`Tech does not work on ${dayName}.`] });
        expect(trxScheduled.update).toHaveBeenCalled();
      });

      test('gate on, a technician who works that day: a non-admin move commits with no warning', async () => {
        process.env.GATE_TECH_WORK_DAYS = 'true';
        wireRescheduleMocks(service({ technician_id: 'tech-1', scheduled_date: BASE }), { techWorkDays: [0, 1, 2, 3, 4, 5, 6].filter((d) => d !== (targetDow + 1) % 7) });
        const result = await SmartRebooker.reschedule(
          'svc-1', TARGET, { start: '09:00', end: '11:00' }, 'weather_rain', 'tech', {},
        );
        expect(result.success).toBe(true);
        expect(result.warnings).toBeUndefined();
      });

      test('gate off: work_days is ignored for a non-admin move too', async () => {
        wireRescheduleMocks(service({ technician_id: 'tech-1', scheduled_date: BASE }), { techWorkDays: worksAllButTarget });
        const result = await SmartRebooker.reschedule(
          'svc-1', TARGET, { start: '09:00', end: '11:00' }, 'weather_rain', 'tech', {},
        );
        expect(result.success).toBe(true);
        expect(result.warnings).toBeUndefined();
      });
    });

    // GATE_TECH_SHIFT_HOURS (D4 part 3b-2a): a non-admin move is automatic, and its kept
    // technician's shift on the target date must hold the visit as the move leaves it. The rows,
    // the hours and the races run on PostgreSQL in tech-shift-hours-move-postgres.test.js; these
    // pin what the move reads and what its write pins, with the gate on and off.
    describe('shift hours: the kept technician\'s shift and the moved visit', () => {
      const tech = { technician_id: 'tech-1', scheduled_date: BASE, estimated_duration_minutes: 45 };
      const reads = (trx, table) => trx.mock.calls.some(([name]) => name === table);
      afterEach(() => { delete process.env.GATE_TECH_SHIFT_HOURS; });

      test('gate on, a non-admin move outside the shift is refused SLOT_TAKEN and writes nothing; inside it, the move commits', async () => {
        process.env.GATE_TECH_SHIFT_HOURS = 'true';
        const outside = wireRescheduleMocks(service(tech), { techShift: ['08:00', '10:30'] });
        await expect(SmartRebooker.reschedule(
          'svc-1', TARGET, { start: '09:00', end: '11:00' }, 'weather_rain', 'tech', {},
        )).rejects.toMatchObject({ status: 409, statusCode: 409, code: 'SLOT_TAKEN' });
        expect(outside.trxScheduled.update).not.toHaveBeenCalled();

        const inside = wireRescheduleMocks(service(tech), { techShift: ['08:00', '11:00'] });
        expect(await SmartRebooker.reschedule(
          'svc-1', TARGET, { start: '09:00', end: '11:00' }, 'weather_rain', 'tech', {},
        )).toMatchObject({ success: true });
        expect(inside.trxScheduled.update).toHaveBeenCalled();
      });

      test('gate on, a non-admin move that changes only the hours is checked, and the write pins the technician and the length it judged', async () => {
        process.env.GATE_TECH_SHIFT_HOURS = 'true';
        const refused = wireRescheduleMocks(service(tech), { techShift: ['08:00', '12:00'] });
        await expect(SmartRebooker.reschedule(
          'svc-1', BASE, { start: '13:00', end: '15:00' }, 'customer_request', 'customer', {},
        )).rejects.toMatchObject({ status: 409, statusCode: 409, code: 'SLOT_TAKEN' });
        expect(refused.trxScheduled.update).not.toHaveBeenCalled();

        const { trx, trxScheduled } = wireRescheduleMocks(service(tech), { techShift: ['08:00', '16:00'] });
        expect(await SmartRebooker.reschedule(
          'svc-1', BASE, { start: '13:00', end: '15:00' }, 'customer_request', 'customer', {},
        )).toMatchObject({ success: true });
        expect(reads(trx, 'technicians')).toBe(true);
        expect(trxScheduled.where).toHaveBeenCalledWith({ technician_id: 'tech-1' });
        expect(trxScheduled.where).toHaveBeenCalledWith({ estimated_duration_minutes: 45 });
      });

      // On main a same-day, same-technician move asks nothing about the technician. With the gate on it asks
      // about the shift, and only that: the day's other rules (marked out, a day off) still do not refuse it.
      test('gate on, a move that changes only the hours is judged on the shift alone: a technician marked out and off that weekday does not refuse it', async () => {
        process.env.GATE_TECH_SHIFT_HOURS = 'true';
        process.env.GATE_TECH_WORK_DAYS = 'true';
        try {
          const baseDow = new Date(`${BASE}T12:00:00Z`).getUTCDay();
          const offThatDay = { techShift: ['08:00', '16:00'], absentTechRow: { id: 'absence-1' }, techWorkDays: [0, 1, 2, 3, 4, 5, 6].filter((d) => d !== baseDow) };
          const { trx } = wireRescheduleMocks(service(tech), offThatDay);
          expect(await SmartRebooker.reschedule(
            'svc-1', BASE, { start: '13:00', end: '15:00' }, 'customer_request', 'customer', {},
          )).toMatchObject({ success: true });
          expect(reads(trx, 'technician_absences')).toBe(false);
          // The same technician, the same day, hours outside the shift: refused.
          wireRescheduleMocks(service(tech), { ...offThatDay, techShift: ['08:00', '12:00'] });
          await expect(SmartRebooker.reschedule(
            'svc-1', BASE, { start: '13:00', end: '15:00' }, 'customer_request', 'customer', {},
          )).rejects.toMatchObject({ status: 409, statusCode: 409, code: 'SLOT_TAKEN' });
        } finally {
          delete process.env.GATE_TECH_WORK_DAYS;
        }
      });

      test('gate on, a non-admin move that changes neither the day, the technician nor the hours reads nothing and pins nothing more', async () => {
        process.env.GATE_TECH_SHIFT_HOURS = 'true';
        const { trx, trxScheduled } = wireRescheduleMocks(service(tech), { techShift: ['12:00', '16:00'] });
        expect(await SmartRebooker.reschedule(
          'svc-1', BASE, { start: '09:00', end: '11:00' }, 'customer_request', 'customer', {},
        )).toMatchObject({ success: true });
        expect(reads(trx, 'technicians')).toBe(false);
        expect(trxScheduled.where).not.toHaveBeenCalledWith({ technician_id: 'tech-1' });
        expect(trxScheduled.where).not.toHaveBeenCalledWith({ estimated_duration_minutes: 45 });
      });

      // D4 part 3c: the office decides, and is told. The line is the answer's warning. The write pins the
      // technician and the stored length the line was about (both from the unlocked first read), so the
      // line is about the row the move wrote.
      test('gate on, the office\'s own move outside the shift commits and is told the shift; the write pins the technician and the length it was told about', async () => {
        process.env.GATE_TECH_SHIFT_HOURS = 'true';
        const { trxScheduled } = wireRescheduleMocks(service(tech), { techShift: ['08:00', '10:00'] });
        const result = await SmartRebooker.reschedule(
          'svc-1', TARGET, { start: '13:00', end: '15:00' }, 'admin', 'admin', { overlapAdvisory: true },
        );
        expect(result).toMatchObject({ success: true, warnings: ["Tech's shift is 8:00 AM to 10:00 AM. This visit is outside those hours."] });
        expect(trxScheduled.update).toHaveBeenCalled();
        expect(trxScheduled.where).toHaveBeenCalledWith({ technician_id: 'tech-1' });
        expect(trxScheduled.where).toHaveBeenCalledWith({ estimated_duration_minutes: 45 });
      });

      // On main the office's own move on the same day and technician asks nothing. With the gate on it is
      // told when the new hours are outside the shift, and its write pins what the line was about.
      test('gate on, the office\'s own move that changes only the hours is told the shift, and the write pins the technician and the length', async () => {
        process.env.GATE_TECH_SHIFT_HOURS = 'true';
        const officeHours = (techShift) => {
          const wired = wireRescheduleMocks(service(tech), { techShift });
          return SmartRebooker.reschedule('svc-1', BASE, { start: '13:00', end: '15:00' }, 'admin', 'admin', { overlapAdvisory: true })
            .then((result) => ({ result, ...wired }));
        };
        const outside = await officeHours(['08:00', '12:00']);
        expect(outside.result).toMatchObject({ success: true, warnings: ["Tech's shift is 8:00 AM to 12:00 PM. This visit is outside those hours."] });
        expect(outside.trxScheduled.where).toHaveBeenCalledWith({ technician_id: 'tech-1' });
        expect(outside.trxScheduled.where).toHaveBeenCalledWith({ estimated_duration_minutes: 45 });
        const inside = await officeHours(['08:00', '16:00']);
        expect(inside.result.success).toBe(true);
        expect(inside.result.warnings).toBeUndefined();
      });

      test('gate on, the office\'s own hours-only move is told the shift alone: a technician marked out is not refused, and a day off gives no line', async () => {
        process.env.GATE_TECH_SHIFT_HOURS = 'true';
        process.env.GATE_TECH_WORK_DAYS = 'true';
        try {
          const baseDow = new Date(`${BASE}T12:00:00Z`).getUTCDay();
          const markedOut = { techShift: ['08:00', '12:00'], absentTechRow: { id: 'absence-1' } };
          const officeHours = () => SmartRebooker.reschedule('svc-1', BASE, { start: '13:00', end: '15:00' }, 'admin', 'admin', { overlapAdvisory: true });
          const { trx } = wireRescheduleMocks(service(tech), markedOut);
          expect((await officeHours()).warnings).toEqual(["Tech's shift is 8:00 AM to 12:00 PM. This visit is outside those hours."]);
          expect(reads(trx, 'technician_absences')).toBe(false);
          // The visit is on a day the technician does not work: the office put it there and was told then.
          wireRescheduleMocks(service(tech), { ...markedOut, techWorkDays: [0, 1, 2, 3, 4, 5, 6].filter((d) => d !== baseDow) });
          const offDay = await officeHours();
          expect(offDay.success).toBe(true);
          expect(offDay.warnings).toBeUndefined();
        } finally {
          delete process.env.GATE_TECH_WORK_DAYS;
        }
      });

      test('gate off, the office\'s own hours-only move reads nothing about the technician and pins nothing more', async () => {
        const { trx, trxScheduled } = wireRescheduleMocks(service(tech), { techShift: ['08:00', '12:00'] });
        const result = await SmartRebooker.reschedule('svc-1', BASE, { start: '13:00', end: '15:00' }, 'admin', 'admin', { overlapAdvisory: true });
        expect(result.success).toBe(true);
        expect(result.warnings).toBeUndefined();
        expect(reads(trx, 'technicians')).toBe(false);
        expect(trxScheduled.where).not.toHaveBeenCalledWith({ technician_id: 'tech-1' });
        expect(trxScheduled.where).not.toHaveBeenCalledWith({ estimated_duration_minutes: 45 });
      });

      test('gate on, the office\'s own move: the new hours and the stored length are what the shift is asked about', async () => {
        process.env.GATE_TECH_SHIFT_HOURS = 'true';
        // 13:00 to 13:30 with a stored 45 minutes ends at 13:45: a shift to 13:30 does not hold it, one to 13:45 does.
        const office = (techShift) => {
          wireRescheduleMocks(service(tech), { techShift });
          return SmartRebooker.reschedule('svc-1', TARGET, { start: '13:00', end: '13:30' }, 'admin', 'admin', { overlapAdvisory: true });
        };
        expect((await office(['08:00', '13:30'])).warnings).toEqual(["Tech's shift is 8:00 AM to 1:30 PM. This visit is outside those hours."]);
        expect((await office(['08:00', '13:45'])).warnings).toBeUndefined();
        expect((await office(['13:01', '18:00'])).warnings).toEqual(["Tech's shift is 1:01 PM to 6:00 PM. This visit is outside those hours."]);
        expect((await office(null)).warnings).toBeUndefined();
      });

      test('gate off, the office\'s own move outside the set hours: no line, and the hours are not read', async () => {
        const { trx } = wireRescheduleMocks(service(tech), { techShift: ['08:00', '10:00'] });
        const result = await SmartRebooker.reschedule(
          'svc-1', TARGET, { start: '13:00', end: '15:00' }, 'admin', 'admin', { overlapAdvisory: true },
        );
        expect(result.success).toBe(true);
        expect(result.warnings).toBeUndefined();
        expect(reads(trx, 'time_entries')).toBe(false);
      });

      test('both gates on, the office\'s own move onto a day off outside the shift: the day-off line alone', async () => {
        process.env.GATE_TECH_SHIFT_HOURS = 'true';
        process.env.GATE_TECH_WORK_DAYS = 'true';
        try {
          const targetDow = new Date(`${TARGET}T12:00:00Z`).getUTCDay();
          wireRescheduleMocks(service(tech), { techShift: ['08:00', '10:00'], techWorkDays: [0, 1, 2, 3, 4, 5, 6].filter((d) => d !== targetDow) });
          const result = await SmartRebooker.reschedule(
            'svc-1', TARGET, { start: '13:00', end: '15:00' }, 'admin', 'admin', { overlapAdvisory: true },
          );
          expect(result.warnings).toHaveLength(1);
          expect(result.warnings[0]).toMatch(/^Tech does not work on \w+days\.$/);
        } finally {
          delete process.env.GATE_TECH_WORK_DAYS;
        }
      });

      // A visit group moves each member through reschedule (skipVisitSeam) and judges the group as one unit.
      test('gate on, a visit group\'s member move is not judged alone: it commits with no shift read and no extra pin', async () => {
        process.env.GATE_TECH_SHIFT_HOURS = 'true';
        const { trx, trxScheduled } = wireRescheduleMocks(service(tech), { techShift: ['08:00', '10:00'] });
        expect(await SmartRebooker.reschedule(
          'svc-1', TARGET, { start: '13:00', end: '15:00' }, 'customer_request', 'customer', { visitPolicy: 'single', skipVisitSeam: true },
        )).toMatchObject({ success: true });
        expect(reads(trx, 'time_entries')).toBe(false);
        expect(trxScheduled.where).not.toHaveBeenCalledWith({ technician_id: 'tech-1' });
        expect(trxScheduled.where).not.toHaveBeenCalledWith({ estimated_duration_minutes: 45 });
      });

      // The unit's move may hand the member to another technician after this call, so the shift is not this call's to state.
      test('gate on, the office\'s own move of a visit group\'s member is not told the shift here, and the hours are not read', async () => {
        process.env.GATE_TECH_SHIFT_HOURS = 'true';
        const { trx } = wireRescheduleMocks(service(tech), { techShift: ['08:00', '10:00'] });
        const result = await SmartRebooker.reschedule(
          'svc-1', TARGET, { start: '13:00', end: '15:00' }, 'admin', 'admin', { overlapAdvisory: true, visitPolicy: 'single', skipVisitSeam: true },
        );
        expect(result.success).toBe(true);
        expect(result.warnings).toBeUndefined();
        expect(reads(trx, 'time_entries')).toBe(false);
        // The member's hours-only move: nothing is asked about the technician, as on main.
        const hoursOnly = wireRescheduleMocks(service(tech), { techShift: ['08:00', '10:00'] });
        const sameDay = await SmartRebooker.reschedule(
          'svc-1', BASE, { start: '13:00', end: '15:00' }, 'admin', 'admin', { overlapAdvisory: true, visitPolicy: 'single', skipVisitSeam: true },
        );
        expect(sameDay.warnings).toBeUndefined();
        expect(reads(hoursOnly.trx, 'technicians')).toBe(false);
      });

      // With the shift gate on the unit tells the office once every write is done, from the rows the move leaves
      // (visit-groups unitOfficeLines), so the member's own move states no line. Gate off: its day-off line, as before.
      test('the office\'s own move of a visit group\'s member onto a day off: no line with the shift gate on, the day-off line with it off', async () => {
        process.env.GATE_TECH_WORK_DAYS = 'true';
        try {
          const targetDow = new Date(`${TARGET}T12:00:00Z`).getUTCDay();
          const dayOff = { techShift: ['08:00', '10:00'], techWorkDays: [0, 1, 2, 3, 4, 5, 6].filter((d) => d !== targetDow) };
          const member = () => SmartRebooker.reschedule(
            'svc-1', TARGET, { start: '13:00', end: '15:00' }, 'admin', 'admin', { overlapAdvisory: true, visitPolicy: 'single', skipVisitSeam: true },
          );
          process.env.GATE_TECH_SHIFT_HOURS = 'true';
          wireRescheduleMocks(service(tech), dayOff);
          expect(await member()).toMatchObject({ success: true });
          wireRescheduleMocks(service(tech), dayOff);
          expect((await member()).warnings).toBeUndefined();
          delete process.env.GATE_TECH_SHIFT_HOURS;
          wireRescheduleMocks(service(tech), dayOff);
          expect((await member()).warnings).toEqual([expect.stringMatching(/^Tech does not work on \w+days\.$/)]);
        } finally {
          delete process.env.GATE_TECH_WORK_DAYS;
        }
      });

      test('gate off: a non-admin move outside the set hours commits as before, an hours-only move reads nothing, and neither pins more', async () => {
        const dated = wireRescheduleMocks(service(tech), { techShift: ['08:00', '10:00'] });
        expect(await SmartRebooker.reschedule(
          'svc-1', TARGET, { start: '13:00', end: '15:00' }, 'weather_rain', 'tech', {},
        )).toMatchObject({ success: true });
        expect(reads(dated.trx, 'time_entries')).toBe(false);
        expect(dated.trxScheduled.where).not.toHaveBeenCalledWith({ technician_id: 'tech-1' });
        expect(dated.trxScheduled.where).not.toHaveBeenCalledWith({ estimated_duration_minutes: 45 });

        const hoursOnly = wireRescheduleMocks(service(tech), { techShift: ['08:00', '10:00'] });
        expect(await SmartRebooker.reschedule(
          'svc-1', BASE, { start: '13:00', end: '15:00' }, 'customer_request', 'customer', {},
        )).toMatchObject({ success: true });
        expect(reads(hoursOnly.trx, 'technicians')).toBe(false);
        expect(hoursOnly.trxScheduled.where).not.toHaveBeenCalledWith({ technician_id: 'tech-1' });
        expect(hoursOnly.trxScheduled.where).not.toHaveBeenCalledWith({ estimated_duration_minutes: 45 });
      });
    });

    test('a same-date, same-tech window-only edit performs no absence read at all (byte-identical, no new query)', async () => {
      const { trx, trxScheduled } = wireRescheduleMocks(service({ technician_id: 'tech-1', scheduled_date: BASE }));

      const result = await SmartRebooker.reschedule(
        'svc-1', BASE, { start: '13:00', end: '15:00' }, 'admin', 'admin', { overlapAdvisory: true },
      );
      expect(result.success).toBe(true);
      expect(trxScheduled.update).toHaveBeenCalled();
      // Neither eligibility table was ever touched — the same-date,
      // same-tech path takes no new query.
      expect(trx.mock.calls.some(([table]) => table === 'technicians')).toBe(false);
      expect(trx.mock.calls.some(([table]) => table === 'technician_absences')).toBe(false);
    });
  });

  test('an explicit empty reviewed snapshot rejects a newly appeared conflict before guard or write', async () => {
    const { trxScheduled } = wireRescheduleMocks(service());
    const moveGuard = jest.fn();
    findConflictingVisits.mockResolvedValue([{
      id: 'svc-new', scheduled_date: TARGET, window_start: '09:30:00', window_end: '10:30:00',
      status: 'confirmed', service_type: 'Pest control',
    }]);

    await expect(SmartRebooker.reschedule(
      'svc-1', TARGET, { start: '09:00', end: '11:00' }, 'admin', 'admin',
      { overlapAdvisory: true, expectConflictSnapshot: [], moveGuard },
    )).rejects.toMatchObject({ statusCode: 409, code: 'CONFLICTS_CHANGED' });
    expect(moveGuard).not.toHaveBeenCalled();
    expect(trxScheduled.update).not.toHaveBeenCalled();
  });

  test('a reviewed conflict pins its identity and window; unchanged commits, same-count window drift rejects', async () => {
    const reviewed = {
      id: 'svc-other', scheduled_date: TARGET, window_start: '09:30:00', window_end: '10:30:00',
      status: 'confirmed', service_type: 'Pest control',
    };
    db.mockImplementation((table) => {
      if (table === 'scheduled_services') return chain({ first: jest.fn().mockResolvedValue(service()) });
      throw new Error(`Unexpected db table ${table}`);
    });
    findConflictingVisits.mockResolvedValue([reviewed]);
    const snapshot = await SmartRebooker.previewMoveConflicts(
      'svc-1', TARGET, { start: '09:00', end: '11:00' }, { overlapAdvisory: true },
    );
    expect(snapshot).toEqual([expect.objectContaining({
      target_id: 'svc-1', conflict_id: 'svc-other', conflict_start: '09:30', conflict_end: '10:30',
    })]);

    let wired = wireRescheduleMocks(service());
    findConflictingVisits.mockResolvedValue([reviewed]);
    await expect(SmartRebooker.reschedule(
      'svc-1', TARGET, { start: '09:00', end: '11:00' }, 'admin', 'admin',
      { overlapAdvisory: true, expectConflictSnapshot: snapshot },
    )).resolves.toMatchObject({ success: true });
    expect(wired.trxScheduled.update).toHaveBeenCalled();

    wired = wireRescheduleMocks(service());
    findConflictingVisits.mockResolvedValue([{ ...reviewed, window_start: '10:00:00', window_end: '11:00:00' }]);
    await expect(SmartRebooker.reschedule(
      'svc-1', TARGET, { start: '09:00', end: '11:00' }, 'admin', 'admin',
      { overlapAdvisory: true, expectConflictSnapshot: snapshot },
    )).rejects.toMatchObject({ code: 'CONFLICTS_CHANGED' });
    expect(wired.trxScheduled.update).not.toHaveBeenCalled();
  });

  test('arrival/capacity infeasibility gets a stable synthetic conflict identity', async () => {
    db.mockImplementation((table) => {
      if (table === 'scheduled_services') return chain({ first: jest.fn().mockResolvedValue(service()) });
      throw new Error(`Unexpected db table ${table}`);
    });
    findConflictingVisits.mockResolvedValue([{
      id: 'svc-1', conflict_reason: 'arrival_window', warning: 'Route cannot keep the promised arrival windows.',
      window_start: '09:00', window_end: '11:00', status: 'confirmed',
    }]);
    const snapshot = await SmartRebooker.previewMoveConflicts(
      'svc-1', TARGET, { start: '09:00', end: '11:00' },
      { overlapAdvisory: true, adminWindowRules: true },
    );
    expect(snapshot).toEqual([expect.objectContaining({
      conflict_id: 'infeasible:arrival_window', reason: 'arrival_window',
      warning: 'Route cannot keep the promised arrival windows.', status: null,
    })]);

    const { trxScheduled } = wireRescheduleMocks(service());
    findConflictingVisits.mockResolvedValue([{
      id: 'svc-1', conflict_reason: 'arrival_window', warning: 'Route cannot keep the promised arrival windows.',
      window_start: '09:00', window_end: '11:00', status: 'pending',
    }]);
    await expect(SmartRebooker.reschedule(
      'svc-1', TARGET, { start: '09:00', end: '11:00' }, 'admin', 'admin',
      { overlapAdvisory: true, adminWindowRules: true, pendingConfirmation: true, expectConflictSnapshot: snapshot },
    )).resolves.toMatchObject({ success: true });
    expect(trxScheduled.update).toHaveBeenCalledWith(expect.objectContaining({ status: 'pending' }));
  });

  test('keepStatus (office Combine): a pending row keeps pending and writes no status history; the default still lands on confirmed', async () => {
    const kept = wireRescheduleMocks(service({ status: 'pending' }));
    const keptResult = await SmartRebooker.reschedule('svc-1', TARGET, { start: '09:00', end: '11:00' }, 'admin', 'admin', { overlapAdvisory: true, keepStatus: true });
    expect(kept.trxScheduled.update).toHaveBeenCalledWith(expect.objectContaining({ status: 'pending' }));
    expect(kept.trx.mock.calls.some((c) => c[0] === 'job_status_history')).toBe(false);
    // The result names the status the move wrote (auto-dispatch reports it).
    expect(keptResult).toMatchObject({ previousStatus: 'pending', landedStatus: 'pending' });

    const flipped = wireRescheduleMocks(service({ status: 'pending' }));
    const flippedResult = await SmartRebooker.reschedule('svc-1', TARGET, { start: '09:00', end: '11:00' }, 'admin', 'admin', { overlapAdvisory: true });
    expect(flipped.trxScheduled.update).toHaveBeenCalledWith(expect.objectContaining({ status: 'confirmed' }));
    expect(flipped.trx.mock.calls.some((c) => c[0] === 'job_status_history')).toBe(true);
    expect(flippedResult).toMatchObject({ previousStatus: 'pending', landedStatus: 'confirmed' });
  });

  test('clearWindowEnd: an end of null is WRITTEN as null instead of keeping the row\'s current end (Combine compensation)', async () => {
    const kept = wireRescheduleMocks(service({ window_end: '11:30:00' }));
    await SmartRebooker.reschedule('svc-1', TARGET, { start: '13:00', end: null }, 'admin', 'admin', { overlapAdvisory: true, adminWindowRules: true });
    expect(kept.trxScheduled.update).toHaveBeenCalledWith(expect.objectContaining({ window_start: '13:00', window_end: '11:30:00' }));

    const cleared = wireRescheduleMocks(service({ window_end: '11:30:00' }));
    await SmartRebooker.reschedule('svc-1', TARGET, { start: '13:00', end: null }, 'admin', 'admin', { overlapAdvisory: true, adminWindowRules: true, clearWindowEnd: true });
    expect(cleared.trxScheduled.update).toHaveBeenCalledWith(expect.objectContaining({ window_start: '13:00', window_end: null }));
  });

  test('overlapAdvisory with a clean slot carries no warnings key', async () => {
    wireRescheduleMocks(service());

    const result = await SmartRebooker.reschedule(
      'svc-1', TARGET, { start: '09:00', end: '11:00' }, 'admin', 'admin', { overlapAdvisory: true },
    );
    expect(result.success).toBe(true);
    expect(result.warnings).toBeUndefined();
  });

  test('clean occupancy lets a techless move commit, with the shared-module call shape', async () => {
    const { trx, trxScheduled } = wireRescheduleMocks(service());

    const result = await SmartRebooker.reschedule(
      'svc-1', TARGET, { start: '09:00', end: '11:00' }, 'customer_request', 'customer_sms',
    );
    expect(result.success).toBe(true);
    expect(trxScheduled.update).toHaveBeenCalled();

    expect(findConflictingVisits).toHaveBeenCalledWith({
      db: trx,
      includeInterviews: true,
      date: TARGET,
      windowStart: '09:00',
      windowEnd: '11:00',
      excludeServiceIds: ['svc-1'],
      // Matches the tech check's status semantics: a completed morning
      // visit must never block an afternoon move.
      excludeStatuses: ['cancelled', 'skipped', 'no_show', 'rescheduled', 'completed'],
    });

    // Date-wide occupancy lock FIRST (guards the tech-blind probe), then the
    // tech-scoped slot-reserve lock with the `unassigned` key shape
    // slot-reservation.js uses — the fixed acquisition order that keeps the
    // single path, series path, and zone-null confirm deadlock-free.
    expect(slotReserveKeys(trx)).toEqual([`occupancy:${TARGET}`, `unassigned:${TARGET}`]);

    // The date lock must be HELD when the probe runs — a lock taken after
    // the check would leave the same READ COMMITTED race it exists to close.
    const dateLockOrder = trx.raw.mock.invocationCallOrder[0];
    expect(dateLockOrder).toBeLessThan(findConflictingVisits.mock.invocationCallOrder[0]);
  });

  describe('null window_end — derived occupancy span (was: gate skipped entirely)', () => {
    afterEach(() => { delete process.env.REBOOKER_NULL_END_OCCUPANCY; });

    test('a start-but-no-end move now probes its duration-derived span and 409s on a clash', async () => {
      // Neither the target window nor the row carries an end, so the old
      // guard (`updates.window_start && windowEnd`) skipped locks AND both
      // probes — the move landed on an occupied slot with NO check. The
      // gate now derives the span the row will occupy per the read
      // predicate (start + duration) and probes that.
      wireRescheduleMocks(service({ window_end: null, estimated_duration_minutes: 90 }));
      findConflictingVisits.mockResolvedValue([{ id: 'svc-other', technician_id: null }]);

      await expect(
        SmartRebooker.reschedule('svc-1', TARGET, { start: '09:00', end: null }, 'customer_request', 'customer_sms'),
      ).rejects.toMatchObject({ statusCode: 409, code: 'SLOT_TAKEN' });

      // 90-minute duration → 10:30, NOT the flat-60 10:00 — the same
      // COALESCE(NULLIF(estimated_duration_minutes,0),60) the SQL predicate
      // applies once the row is booked.
      expect(findConflictingVisits).toHaveBeenCalledWith(expect.objectContaining({
        windowStart: '09:00',
        windowEnd: '10:30',
        excludeStatuses: ['cancelled', 'skipped', 'no_show', 'rescheduled', 'completed'],
      }));
    });

    test('clean derived-span move commits, holds the locks, and persists window_end as NULL', async () => {
      const { trx, trxScheduled } = wireRescheduleMocks(service({ window_end: null, estimated_duration_minutes: null }));

      const result = await SmartRebooker.reschedule(
        'svc-1', TARGET, { start: '09:00', end: null }, 'customer_request', 'customer_sms',
      );
      expect(result.success).toBe(true);

      // Null/0 duration falls back to 60 — identical to the SQL fallback.
      expect(findConflictingVisits).toHaveBeenCalledWith(expect.objectContaining({
        windowStart: '09:00',
        windowEnd: '10:00',
      }));
      // The derived span is the GATE only — the persisted row keeps its
      // open-ended window (admin edits leave these deliberately).
      expect(trxScheduled.update).toHaveBeenCalledWith(expect.objectContaining({ window_end: null }));
      // Locks now guard this path too (they were skipped along with the
      // probe): date-occupancy first, then the tech-scoped key.
      expect(slotReserveKeys(trx)).toEqual([`occupancy:${TARGET}`, `unassigned:${TARGET}`]);
    });

    test('REBOOKER_NULL_END_OCCUPANCY=off restores the legacy skip', async () => {
      process.env.REBOOKER_NULL_END_OCCUPANCY = 'off';
      const { trx, trxScheduled } = wireRescheduleMocks(service({ window_end: null, estimated_duration_minutes: 90 }));
      findConflictingVisits.mockResolvedValue([{ id: 'svc-other', technician_id: null }]);

      // Clash present, but with the kill switch off the gate never runs —
      // exact pre-fix behavior, the one-click revoke if enforcement starts
      // rejecting moves the business wants through.
      const result = await SmartRebooker.reschedule(
        'svc-1', TARGET, { start: '09:00', end: null }, 'customer_request', 'customer_sms',
      );
      expect(result.success).toBe(true);
      expect(findConflictingVisits).not.toHaveBeenCalled();
      expect(slotReserveKeys(trx)).toEqual([]);
      expect(trxScheduled.update).toHaveBeenCalledWith(expect.objectContaining({ window_end: null }));
    });

    test('a null-end move whose derived span crosses midnight is REJECTED, not clamped', async () => {
      // deriveWindowEnd (datetime-et) is the canonical derivation and its
      // contract is inherited whole: null = validation failure, never a
      // windowless visit. A 23:59 clamp would silently leave the tail
      // unprobed, and Postgres time arithmetic would wrap the booked row's
      // effective end before its start (codex #3377 P1). Same rejection
      // admin-schedule and the IB reschedule tool raise.
      wireRescheduleMocks(service({ window_end: null, estimated_duration_minutes: 90 }));

      await expect(
        SmartRebooker.reschedule('svc-1', TARGET, { start: '23:00', end: null }, 'customer_request', 'customer_sms'),
      ).rejects.toMatchObject({ statusCode: 400, code: 'INVALID_WINDOW' });
      expect(findConflictingVisits).not.toHaveBeenCalled();
    });

    test('the derived-span CAS pins the observed duration; a stored end does not', async () => {
      // The probe span came FROM estimated_duration_minutes, and the admin
      // editor can commit a duration-only update concurrently — the
      // advisory locks cannot serialize it (that editor takes none). The
      // update must therefore CAS on the duration it probed with, so a
      // raced edit misses the write and 409s instead of leaving the tail
      // of the NEW duration unchecked (codex #3377 P1).
      const first = wireRescheduleMocks(service({ window_end: null, estimated_duration_minutes: 90 }));
      await SmartRebooker.reschedule(
        'svc-1', TARGET, { start: '09:00', end: null }, 'customer_request', 'customer_sms',
      );
      expect(first.trxScheduled.where).toHaveBeenCalledWith({ estimated_duration_minutes: 90 });

      // With a stored end the probe never reads the duration — no pin, so
      // unrelated duration edits cannot 409 a normal windowed move.
      jest.clearAllMocks();
      db.raw = rawFactory('db.raw');
      findConflictingVisits.mockReset().mockResolvedValue([]);
      const second = wireRescheduleMocks(service({ estimated_duration_minutes: 90 }));
      await SmartRebooker.reschedule(
        'svc-1', TARGET, { start: '09:00', end: '11:00' }, 'customer_request', 'customer_sms',
      );
      const pinned = second.trxScheduled.where.mock.calls
        .some((c) => c[0] && typeof c[0] === 'object' && 'estimated_duration_minutes' in c[0]);
      expect(pinned).toBe(false);
    });

    test('a windowless move (no start either) still skips the gate — inert to the predicate', async () => {
      wireRescheduleMocks(service({ window_start: null, window_end: null }));

      const result = await SmartRebooker.reschedule(
        'svc-1', TARGET, null, 'customer_request', 'customer_sms',
      );
      expect(result.success).toBe(true);
      expect(findConflictingVisits).not.toHaveBeenCalled();
    });

    test('a stored end still wins over the derivation (unchanged fast path)', async () => {
      wireRescheduleMocks(service({ estimated_duration_minutes: 90 }));

      await SmartRebooker.reschedule(
        'svc-1', TARGET, { start: '09:00', end: '11:00' }, 'customer_request', 'customer_sms',
      );
      expect(findConflictingVisits).toHaveBeenCalledWith(expect.objectContaining({
        windowEnd: '11:00',
      }));
    });
  });

  test('batch moves (rain-out) exclude every visit in the sweep, deduped', async () => {
    wireRescheduleMocks(service());

    await SmartRebooker.reschedule(
      'svc-1', TARGET, { start: '09:00', end: '11:00' }, 'weather_rain', 'tech',
      { allowLive: true, excludeServiceIds: ['svc-1', 'svc-2', 'svc-3'] },
    );

    expect(findConflictingVisits).toHaveBeenCalledWith(expect.objectContaining({
      excludeServiceIds: ['svc-1', 'svc-2', 'svc-3'],
    }));
  });

  test('tech-assigned move keeps the tech-scoped check AND runs the occupancy gate', async () => {
    const { trx, trxScheduled } = wireRescheduleMocks(service({ technician_id: 'tech-1' }));

    await SmartRebooker.reschedule(
      'svc-1', TARGET, { start: '09:00', end: '11:00' }, 'customer_request', 'admin',
    );

    // Existing tech-scoped probe still runs (its query hits the trx builder)...
    expect(trxScheduled.where).toHaveBeenCalledWith('technician_id', 'tech-1');
    // ...under date occupancy, assigned-route, and unassigned-capacity fences.
    expect(findConflictingVisits).toHaveBeenCalledTimes(1);
    expect(slotReserveKeys(trx)).toEqual([
      `occupancy:${TARGET}`, `tech-1:${TARGET}`, `unassigned:${TARGET}`,
    ]);
  });

  // Second technician (GATE_MULTI_TECH_CONFIRM, dark; owner
  // 2026-10-03 "Moves"): the mocked probe records what the move hands it —
  // occupancy.js turns the technician into the "same technician or unassigned"
  // predicate only while the gate is on (multi-tech-confirm-scope.test.js).
  test('a move that keeps its technician probes that technician (no capacityPlacement needed)', async () => {
    const { trx } = wireRescheduleMocks(service({ technician_id: 'tech-1' }));
    await SmartRebooker.reschedule(
      'svc-1', TARGET, { start: '09:00', end: '11:00' }, 'weather_rain', 'tech', { allowLive: true },
    );
    expect(findConflictingVisits).toHaveBeenCalledWith(expect.objectContaining({
      db: trx, technicianId: 'tech-1', date: TARGET,
    }));
  });

  // The scoped probe judged the pre-read technician's route; a reassignment A→B that
  // commits before the move's locks must not let the row save on B unchecked.
  describe('reassignment race: the CAS pins the technician the scoped probe judged', () => {
    const KEYS = ['GATE_MULTI_TECH_CONFIRM', 'GATE_SCHEDULING_CAPACITY'];
    const saved = {};
    beforeEach(() => { KEYS.forEach((k) => { saved[k] = process.env[k]; delete process.env[k]; }); });
    afterEach(() => { KEYS.forEach((k) => { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }); });
    const pinned = (trxScheduled) => trxScheduled.where.mock.calls.some(([arg]) => arg && typeof arg === 'object' && arg.technician_id === 'tech-1');

    test('gate + capacity on: a plain same-technician move pins technician_id; a raced reassignment misses the CAS (409, nothing logged)', async () => {
      process.env.GATE_MULTI_TECH_CONFIRM = 'true';
      process.env.GATE_SCHEDULING_CAPACITY = 'true';
      const ok = wireRescheduleMocks(service({ technician_id: 'tech-1' }));
      await SmartRebooker.reschedule('svc-1', TARGET, { start: '09:00', end: '11:00' }, 'weather_rain', 'tech', { allowLive: true });
      expect(pinned(ok.trxScheduled)).toBe(true);

      // The row was reassigned to tech-2 after the pre-read: the pinned UPDATE matches nothing.
      const raced = wireRescheduleMocks(service({ technician_id: 'tech-1' }));
      raced.trxScheduled.update.mockImplementation(() => updateResult(0));
      await expect(SmartRebooker.reschedule(
        'svc-1', TARGET, { start: '09:00', end: '11:00' }, 'weather_rain', 'tech', { allowLive: true },
      )).rejects.toMatchObject({ statusCode: 409, message: expect.stringContaining('concurrently') });
      expect(pinned(raced.trxScheduled)).toBe(true);
      expect(raced.trx.mock.calls.some((c) => c[0] === 'reschedule_log')).toBe(false);
    });

    test('gate off, techless row, or occupancyTechBlind: no extra technician predicate (byte for byte)', async () => {
      const off = wireRescheduleMocks(service({ technician_id: 'tech-1' }));
      await SmartRebooker.reschedule('svc-1', TARGET, { start: '09:00', end: '11:00' }, 'weather_rain', 'tech', { allowLive: true });
      expect(pinned(off.trxScheduled)).toBe(false);

      process.env.GATE_MULTI_TECH_CONFIRM = 'true';
      process.env.GATE_SCHEDULING_CAPACITY = 'true';
      const blind = wireRescheduleMocks(service({ technician_id: 'tech-1' }));
      await SmartRebooker.reschedule('svc-1', TARGET, { start: '09:00', end: '11:00' }, 'admin', 'admin', { occupancyTechBlind: true });
      expect(pinned(blind.trxScheduled)).toBe(false);

      const techless = wireRescheduleMocks(service({ technician_id: null }));
      await SmartRebooker.reschedule('svc-1', TARGET, { start: '09:00', end: '11:00' }, 'admin', 'admin');
      expect(techless.trxScheduled.where.mock.calls.some(([arg]) => arg && typeof arg === 'object' && 'technician_id' in arg)).toBe(false);
    });
  });

  test('a move that CHANGES the technician probes the DESTINATION technician, the one it writes', async () => {
    jest.spyOn(require('../services/scheduling/blackout-dates'), 'isBlackoutDate').mockResolvedValue(false);
    const { trxScheduled } = wireRescheduleMocks(service({ technician_id: 'tech-1' }));
    await SmartRebooker.reschedule(
      'svc-1', TARGET, { start: '09:00', end: '11:00' }, 'auto_dispatch', 'auto_dispatch', { technicianId: 'tech-2' },
    );
    expect(findConflictingVisits).toHaveBeenCalledWith(expect.objectContaining({ technicianId: 'tech-2' }));
    expect(trxScheduled.update).toHaveBeenCalledWith(expect.objectContaining({ technician_id: 'tech-2' }));
  });

  test('the commit-time closed-day check is strict for auto-dispatch only: an unreadable list blocks its move, not a customer\'s', async () => {
    const isBlackoutDate = jest.spyOn(require('../services/scheduling/blackout-dates'), 'isBlackoutDate').mockResolvedValue(false);
    wireRescheduleMocks(service());
    await SmartRebooker.reschedule('svc-1', TARGET, { start: '09:00', end: '11:00' }, 'auto_dispatch', 'auto_dispatch');
    expect(isBlackoutDate).toHaveBeenLastCalledWith(TARGET, undefined, { strict: true });
    wireRescheduleMocks(service());
    await SmartRebooker.reschedule('svc-1', TARGET, { start: '09:00', end: '11:00' }, 'customer_request', 'customer_sms');
    expect(isBlackoutDate).toHaveBeenLastCalledWith(TARGET, undefined, { strict: false });

    isBlackoutDate.mockRejectedValue(new Error('blackout list unreadable'));
    wireRescheduleMocks(service());
    await expect(SmartRebooker.reschedule('svc-1', TARGET, { start: '09:00', end: '11:00' }, 'auto_dispatch', 'auto_dispatch'))
      .rejects.toThrow('blackout list unreadable');
    isBlackoutDate.mockRestore();
  });

  test('a move that UNASSIGNS the row, or a techless row, stays tech-blind', async () => {
    wireRescheduleMocks(service({ technician_id: 'tech-1' }));
    await SmartRebooker.reschedule(
      'svc-1', TARGET, { start: '09:00', end: '11:00' }, 'admin', 'admin', { technicianId: null, overlapAdvisory: true },
    );
    expect(findConflictingVisits.mock.calls[0][0]).not.toHaveProperty('technicianId');

    findConflictingVisits.mockClear();
    wireRescheduleMocks(service({ technician_id: null }));
    await SmartRebooker.reschedule('svc-1', TARGET, { start: '09:00', end: '11:00' }, 'admin', 'admin');
    expect(findConflictingVisits.mock.calls[0][0]).not.toHaveProperty('technicianId');
  });

  test('occupancyTechBlind (grouped unit move that names a technician) keeps the probe tech-blind', async () => {
    wireRescheduleMocks(service({ technician_id: 'tech-1' }));
    await SmartRebooker.reschedule(
      'svc-1', TARGET, { start: '09:00', end: '11:00' }, 'admin', 'admin', { occupancyTechBlind: true },
    );
    expect(findConflictingVisits.mock.calls[0][0]).not.toHaveProperty('technicianId');
  });

  test('previewMoveConflicts judges the row\'s technician, or the one the move names, like the commit does', async () => {
    db.mockImplementation((table) => {
      if (table === 'scheduled_services') return chain({ first: jest.fn().mockResolvedValue(service({ technician_id: 'tech-1' })) });
      throw new Error(`Unexpected db table ${table}`);
    });
    await SmartRebooker.previewMoveConflicts('svc-1', TARGET, { start: '09:00', end: '11:00' }, { overlapAdvisory: true });
    expect(findConflictingVisits).toHaveBeenLastCalledWith(expect.objectContaining({ technicianId: 'tech-1' }));
    await SmartRebooker.previewMoveConflicts('svc-1', TARGET, { start: '09:00', end: '11:00' }, { technicianId: 'tech-2' });
    expect(findConflictingVisits).toHaveBeenLastCalledWith(expect.objectContaining({ technicianId: 'tech-2' }));
    await SmartRebooker.previewMoveConflicts('svc-1', TARGET, { start: '09:00', end: '11:00' }, { occupancyTechBlind: true });
    expect(findConflictingVisits.mock.calls.at(-1)[0]).not.toHaveProperty('technicianId');
  });

  test('different-tech concurrent writers serialize on ONE shared date key (their tech locks differ)', async () => {
    // The P1 this round closes: the occupancy check is tech-blind, but its
    // only guard was the tech-scoped lock — writers moving DIFFERENT techs
    // (or one assigned + one unassigned) onto the same date took different
    // locks, both passed the global check under READ COMMITTED, and both
    // committed overlapping rows. The date key must be identical across
    // techs so those writers actually serialize.
    const runA = wireRescheduleMocks(service({ id: 'svc-a', technician_id: 'tech-1' }));
    await SmartRebooker.reschedule(
      'svc-a', TARGET, { start: '09:00', end: '11:00' }, 'customer_request', 'admin',
    );
    const keysA = slotReserveKeys(runA.trx);

    const runB = wireRescheduleMocks(service({ id: 'svc-b', technician_id: null }));
    await SmartRebooker.reschedule(
      'svc-b', TARGET, { start: '10:00', end: '12:00' }, 'customer_request', 'customer_sms',
    );
    const keysB = slotReserveKeys(runB.trx);

    // Assigned routes also fence unassigned capacity; techless routes dedupe it.
    expect(keysA).toEqual([`occupancy:${TARGET}`, `tech-1:${TARGET}`, `unassigned:${TARGET}`]);
    expect(keysB).toEqual([`occupancy:${TARGET}`, `unassigned:${TARGET}`]);
    expect(keysA[0]).toBe(`occupancy:${TARGET}`);
    expect(keysB[0]).toBe(keysA[0]);
  });
});

// Second technician: the day-option builder (rain-out sheet, admin picker)
// judges each candidate day on the route commit will probe — the visit's own
// technician — so a day offered is a day that saves. occupancy.js narrows the
// probe only while GATE_MULTI_TECH_CONFIRM is on (hour or capacity mode).
describe('findRescheduleOptions — candidate days are probed on the visit\'s technician', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    findConflictingVisits.mockReset().mockResolvedValue([]);
    jest.spyOn(require('../services/scheduling/blackout-dates'), 'getBlackoutDates').mockResolvedValue(new Set());
  });
  afterEach(() => { jest.restoreAllMocks(); });

  test.each([['tech-1', 'tech-1'], [null, null]])('visit technician %s is passed to the probe as %s', async (techId, expected) => {
    const svc = { ...service({ technician_id: techId }), zip: '34202', city: 'Bradenton', count: '0' };
    db.raw = rawFactory('db.raw');
    // One builder serves the visit read (.first), the day-load count (.first)
    // and the nearby-services read (awaited as rows).
    db.mockImplementation(() => chain({
      first: jest.fn().mockResolvedValue(svc),
      then: (resolve, reject) => Promise.resolve([]).then(resolve, reject),
    }));
    await SmartRebooker.findRescheduleOptions('svc-1', 'weather_rain', { probeSpanMinutes: 60 });
    expect(findConflictingVisits).toHaveBeenCalled();
    for (const [call] of findConflictingVisits.mock.calls) expect(call.technicianId).toBe(expected);
  });

  // GATE_TECH_WORK_DAYS (owner 2026-10-25): the options keep the visit's own
  // technician, so a call with a reason (rain-out, customer moves) is not offered
  // a weekday that technician does not work; the admin picker (no reason) is.
  describe('work days', () => {
    afterEach(() => { delete process.env.GATE_TECH_WORK_DAYS; });
    // Works Mon-Thu: every Fri, Sat and Sun in the next 10 days must go.
    const wire = (workDays) => {
      const svc = { ...service({ technician_id: 'tech-1' }), zip: '34202', city: 'Bradenton', count: '0' };
      db.raw = rawFactory('db.raw');
      db.mockImplementation((table) => {
        if (table === 'technicians') return chain({ first: jest.fn().mockResolvedValue({ id: 'tech-1', work_days: workDays }) });
        return chain({ first: jest.fn().mockResolvedValue(svc), then: (resolve, reject) => Promise.resolve([]).then(resolve, reject) });
      });
    };
    const dow = (iso) => new Date(`${iso}T12:00:00Z`).getUTCDay();
    const probedDays = () => findConflictingVisits.mock.calls.map(([call]) => call.date);

    test('gate on, with a reason: no probe and no option on a day the kept technician does not work', async () => {
      process.env.GATE_TECH_WORK_DAYS = 'true';
      wire([1, 2, 3, 4]);
      const options = await SmartRebooker.findRescheduleOptions('svc-1', 'weather_rain', { probeSpanMinutes: 60 });
      expect(probedDays().length).toBeGreaterThan(0);
      expect(probedDays().every((d) => [1, 2, 3, 4].includes(dow(d)))).toBe(true);
      expect(options.every((o) => [1, 2, 3, 4].includes(dow(o.date)))).toBe(true);
    });

    test('gate on, no reason (the admin picker): every day is still probed', async () => {
      process.env.GATE_TECH_WORK_DAYS = 'true';
      wire([1, 2, 3, 4]);
      await SmartRebooker.findRescheduleOptions('svc-1');
      expect(probedDays()).toHaveLength(10);
    });

    test('gate off: every day is probed and no technician row is read', async () => {
      wire([1, 2, 3, 4]);
      await SmartRebooker.findRescheduleOptions('svc-1', 'weather_rain', { probeSpanMinutes: 60 });
      expect(probedDays()).toHaveLength(10);
      expect(db.mock.calls.some(([table]) => table === 'technicians')).toBe(false);
    });
  });

  // GATE_TECH_SHIFT_HOURS (D4 part 3b-2a): a non-admin commit refuses a window the kept technician's
  // shift does not hold, so a call with a reason is not offered one. This visit's option is 09:00
  // (findBestWindow), committed as a one-hour block; its stored length is `minutes`.
  describe('shift hours', () => {
    afterEach(() => { delete process.env.GATE_TECH_SHIFT_HOURS; });
    const wire = (shift, minutes = 60) => {
      const svc = { ...service({ technician_id: 'tech-1', estimated_duration_minutes: minutes }), zip: '34202', city: 'Bradenton', count: '0' };
      db.raw = rawFactory('db.raw');
      db.mockImplementation((table) => {
        if (table === 'technicians') {
          return chain({ whereNotNull: jest.fn().mockReturnThis(),
            select: jest.fn().mockResolvedValue([{ id: 'tech-1', shift_start: shift[0], shift_end: shift[1] }]) });
        }
        if (table === 'time_entries') return chain({ groupBy: jest.fn().mockReturnThis(), min: jest.fn().mockResolvedValue([]) });
        return chain({ first: jest.fn().mockResolvedValue(svc), then: (resolve, reject) => Promise.resolve([]).then(resolve, reject) });
      });
    };
    const rainOptions = () => SmartRebooker.findRescheduleOptions('svc-1', 'weather_rain', { probeSpanMinutes: 60 });

    test('gate on, with a reason: a window the kept technician\'s shift does not hold is not probed and not offered', async () => {
      process.env.GATE_TECH_SHIFT_HOURS = 'true';
      wire(['10:00', '14:00']);
      expect(await rainOptions()).toEqual([]);
      expect(findConflictingVisits).not.toHaveBeenCalled();
    });

    test('gate on, with a reason: a window inside the shift is probed and offered', async () => {
      process.env.GATE_TECH_SHIFT_HOURS = 'true';
      wire(['09:00', '10:00']);
      const options = await rainOptions();
      expect(findConflictingVisits).toHaveBeenCalledTimes(10);
      expect(options).toHaveLength(3);
      expect(options.every((o) => o.suggestedWindow.start === '09:00')).toBe(true);
    });

    test('gate on, with a reason: the block is the commit\'s, so a 90-minute visit needs 09:00 to 10:30', async () => {
      process.env.GATE_TECH_SHIFT_HOURS = 'true';
      wire(['09:00', '10:00'], 90);
      expect(await rainOptions()).toEqual([]);
      wire(['09:00', '10:30'], 90);
      expect(await rainOptions()).toHaveLength(3);
    });

    test('gate on, a sheet that commits as the office (initiatedBy admin): no shift read, and every day is probed', async () => {
      process.env.GATE_TECH_SHIFT_HOURS = 'true';
      wire(['10:00', '14:00']);
      expect(await SmartRebooker.findRescheduleOptions('svc-1', 'weather_rain', { probeSpanMinutes: 60, initiatedBy: 'admin' })).toHaveLength(3);
      expect(findConflictingVisits).toHaveBeenCalledTimes(10);
      expect(db.mock.calls.some(([table]) => table === 'technicians')).toBe(false);
    });

    test('gate on, no reason (the admin picker): no shift read, and every day is probed', async () => {
      process.env.GATE_TECH_SHIFT_HOURS = 'true';
      wire(['10:00', '14:00']);
      expect(await SmartRebooker.findRescheduleOptions('svc-1')).toHaveLength(3);
      expect(findConflictingVisits).toHaveBeenCalledTimes(10);
      expect(db.mock.calls.some(([table]) => table === 'technicians')).toBe(false);
    });

    test('gate off: no shift read, and every day is probed and offered as before', async () => {
      wire(['10:00', '14:00']);
      expect(await rainOptions()).toHaveLength(3);
      expect(findConflictingVisits).toHaveBeenCalledTimes(10);
      expect(db.mock.calls.some(([table]) => table === 'technicians')).toBe(false);
    });

    // A grouped stop commits through the unit mover, which judges every member (visit-groups unitShiftTest;
    // its own cases are in visit-groups-unit-move.test.js). The list asks that test, not the single-visit one.
    describe('a grouped stop', () => {
      const vg = require('../services/visit-groups');
      let unitShiftTest;
      afterEach(() => unitShiftTest.mockRestore());

      test('gate on, with a reason: a window the unit\'s check refuses is not probed and not offered, though the tapped visit alone fits', async () => {
        process.env.GATE_TECH_SHIFT_HOURS = 'true';
        wire(['09:00', '10:00']); // the tapped visit's own block fits this shift
        const refuses = jest.fn(() => true);
        unitShiftTest = jest.spyOn(vg, 'unitShiftTest').mockResolvedValue(refuses);
        expect(await rainOptions()).toEqual([]);
        expect(findConflictingVisits).not.toHaveBeenCalled();
        expect(unitShiftTest).toHaveBeenCalledWith(db, expect.objectContaining({ id: 'svc-1' }));
        expect(refuses.mock.calls[0]).toEqual([expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/), '09:00', '10:00']);
        // The unit's verdict stands alone: the single-visit shift read is not made.
        expect(db.mock.calls.some(([table]) => table === 'technicians')).toBe(false);
      });

      test('gate on, with a reason: a window the unit\'s check holds is offered, though the tapped visit\'s own shift read would drop it', async () => {
        process.env.GATE_TECH_SHIFT_HOURS = 'true';
        wire(['10:00', '14:00']);
        unitShiftTest = jest.spyOn(vg, 'unitShiftTest').mockResolvedValue(() => false);
        expect(await rainOptions()).toHaveLength(3);
      });

      test('the office\'s sheet and the admin picker do not ask', async () => {
        process.env.GATE_TECH_SHIFT_HOURS = 'true';
        wire(['10:00', '14:00']);
        unitShiftTest = jest.spyOn(vg, 'unitShiftTest').mockResolvedValue(() => true);
        expect(await SmartRebooker.findRescheduleOptions('svc-1', 'weather_rain', { probeSpanMinutes: 60, initiatedBy: 'admin' })).toHaveLength(3);
        expect(await SmartRebooker.findRescheduleOptions('svc-1')).toHaveLength(3);
        expect(unitShiftTest).not.toHaveBeenCalled();
      });
    });
  });
});

// ---------------------------------------------------------------------------
// Series path (rescheduleSeries) — the two P1s codex found in the SERIES leg:
//   1. a shifted sibling that would overlap an occupied window must be
//      MOVED-OR-ABORTED, never committed unassigned-but-overlapping (an
//      unassigned row still OCCUPIES its window under the tech-blind check).
//   2. the projected-date advisory locks must be acquired BEFORE the parent
//      row UPDATE, so the global order (advisory date locks -> row locks)
//      holds on the series path and can't deadlock a concurrent single move.
// Real lock helpers (acquireOccupancyLocks issues the trx.raw statements the
// assertions read); only findConflictingVisits is stubbed.
// ---------------------------------------------------------------------------
describe('rescheduleSeries — shared occupancy conflict gate + lock order', () => {
  const originalPlacementGate = process.env.GATE_CUSTOMER_RECURRING_DISPATCH;
  afterEach(() => {
    jest.restoreAllMocks();
    if (originalPlacementGate === undefined) delete process.env.GATE_CUSTOMER_RECURRING_DISPATCH;
    else process.env.GATE_CUSTOMER_RECURRING_DISPATCH = originalPlacementGate;
  });
  beforeEach(() => {
    jest.clearAllMocks();
    db.raw = rawFactory('db.raw');
    findConflictingVisits.mockReset().mockResolvedValue([]);
  });

  // Every occupancy advisory lock a transaction took, in acquisition order.
  function occupancyLockOrder(trx) {
    const out = [];
    trx.raw.mock.calls.forEach((c, i) => {
      if (Array.isArray(c[1]) && c[1][0] === 'slot-reserve' && String(c[1][1]).startsWith('occupancy:')) {
        out.push(trx.raw.mock.invocationCallOrder[i]);
      }
    });
    return out;
  }

  test('unresolvable sibling overlap ABORTS the series (SLOT_TAKEN) — never commits an unassigned-but-overlapping row', async () => {
    const anchor = {
      id: 'svc-1', customer_id: 'cust-1', technician_id: null,
      scheduled_date: BASE, window_start: '09:00:00', window_end: '11:00:00',
      status: 'confirmed',
      recurring_parent_id: null, is_recurring: true, recurring_pattern: 'weekly',
      recurring_nth: null, recurring_weekday: null, recurring_interval_days: null,
    };
    const siblings = [
      { id: 'svc-1', status: 'confirmed', scheduled_date: BASE, window_start: '09:00:00', window_end: '11:00:00', technician_id: null },
      { id: 'svc-2', status: 'confirmed', scheduled_date: dayOffset(17), window_start: '09:00:00', window_end: '11:00:00', technician_id: 'tech-9' },
    ];
    const anchorLookup = chain({ first: jest.fn().mockResolvedValue(anchor) });
    const parentLookup = chain({ first: jest.fn().mockResolvedValue(anchor) });
    const siblingsQuery = chain({ select: jest.fn().mockResolvedValue(siblings) });
    const seriesClashProbe = chain({ first: jest.fn().mockResolvedValue(undefined) });
    const anchorUpdate = chain({ update: jest.fn().mockImplementation(() => updateResult(1)) });
    const sibUpdate = chain({ update: jest.fn().mockImplementation(() => updateResult(1)) });
    const historyInsert = chain();
    const logInsert = chain();

    const scheduledQueue = [siblingsQuery, siblingsQuery, parentLookup, seriesClashProbe, anchorUpdate, sibUpdate];
    const trx = jest.fn((table) => {
    if (table === 'property_preferences') return chain({ forShare: jest.fn().mockReturnThis(), first: jest.fn().mockResolvedValue(null) });
      if (table === 'scheduled_services') return scheduledQueue.shift();
      if (table === 'job_status_history') return historyInsert;
      if (table === 'reschedule_log') return logInsert;
      if (table === 'series_moves') return chain();
      // tech-out P1: the non-anchor sibling save-time eligibility
      // re-check (rebooker.js ~2856) now also queries technicians /
      // technician_absences for a sibling whose date changes — a
      // plain active, non-absent default so this router doesn't have
      // to know about a check unrelated to what this test asserts.
      if (table === 'technicians') return chain({ forShare: jest.fn().mockReturnThis(), first: jest.fn().mockResolvedValue({ id: 'tech-9', name: 'Tech', employment_status: 'active', field_dispatchable: true }) });
      if (table === 'technician_absences') return chain({ whereNull: jest.fn().mockReturnThis(), first: jest.fn().mockResolvedValue(undefined) });
      throw new Error(`Unexpected trx table ${table}`);
    });
    trx.raw = rawFactory('trx.raw');
    trx.fn = { now: jest.fn(() => 'NOW()') };
    db.transaction = jest.fn(async (callback) => callback(trx));
    const dbQueries = [anchorLookup, parentLookup];
    db.mockImplementation((table) => {
      if (table === 'scheduled_services') return dbQueries.shift();
      if (table === 'reschedule_log') return chain({ first: jest.fn().mockResolvedValue({ count: '0' }) });
      // The series writer always looks up a prior operation_key first — none here.
      if (table === 'series_moves') return chain();
      throw new Error(`Unexpected db table ${table}`);
    });

    // Anchor window is clear; the recomputed sibling lands on an occupied one.
    findConflictingVisits
      .mockResolvedValueOnce([])                     // anchor occupancy check
      .mockResolvedValueOnce([{ id: 'other-job' }]); // sibling occupancy check

    await expect(SmartRebooker.rescheduleSeries(
      'svc-1', TARGET, { start: '09:00', end: '11:00' }, 'customer_request', 'customer_self_serve',
    )).rejects.toMatchObject({
      statusCode: 409,
      code: 'SLOT_TAKEN',
      // Customer surfaces branch on this to explain a plan-level day
      // conflict instead of looping "that time was just taken".
      subcode: 'SERIES_PROJECTION',
    });

    // The KEY invariant: the overlapping sibling is NEVER written — no
    // unassigned-but-overlapping row commits; the whole trx rolls back.
    expect(sibUpdate.update).not.toHaveBeenCalled();
    // Second technician: the techless anchor probes tech-blind, the follower
    // probes its OWN technician (the one it keeps; occupancy.js applies the
    // scope only while GATE_MULTI_TECH_CONFIRM is on).
    expect(findConflictingVisits.mock.calls[0][0]).not.toHaveProperty('technicianId');
    expect(findConflictingVisits.mock.calls[1][0]).toMatchObject({ technicianId: 'tech-9' });
  });

  test.each(['staff_deferred', 'sms_deferred', 'web_gate_off_deferred', 'staff_timed_marker', 'staff', 'customer', 'customer_closed_day', 'customer_sms', 'customer_locked', 'customer_confirmed', 'customer_rescheduled', 'customer_grouped', 'customer_reminder_race', 'customer_anchor_taken', 'customer_stale_disclosure'])('%s: quarterly move honors disclosed future-placement scope', async (actor) => {
    const existingHandoff = ['staff_deferred', 'sms_deferred', 'web_gate_off_deferred', 'staff_timed_marker'].includes(actor);
    process.env.GATE_CUSTOMER_RECURRING_DISPATCH = actor === 'web_gate_off_deferred' ? 'false' : 'true';
    jest.spyOn(require('../services/auto-dispatch/config'), 'isCustomerRecurringDispatchEnabled').mockReturnValue(actor !== 'web_gate_off_deferred');
    const anchor = {
      id: 'svc-1', customer_id: 'cust-1', technician_id: null,
      scheduled_date: BASE, window_start: '09:00:00', window_end: '11:00:00',
      status: 'confirmed',
      recurring_parent_id: null, is_recurring: true, recurring_pattern: 'quarterly',
      recurring_nth: null, recurring_weekday: null, recurring_interval_days: null,
    };
    const siblings = [
      { id: 'svc-1', status: 'confirmed', scheduled_date: BASE, window_start: '09:00:00', window_end: '11:00:00', technician_id: null },
      { id: 'svc-2', status: 'confirmed', scheduled_date: dayOffset(100), window_start: '09:00:00', window_end: '11:00:00', technician_id: 'tech-9' },
    ];
    siblings.push({ ...siblings[1], id: 'svc-3', scheduled_date: dayOffset(190) });
    siblings.push({ ...siblings[1], id: 'svc-4', scheduled_date: dayOffset(280) });
    if (existingHandoff) {
      for (const sibling of siblings.slice(1)) {
        sibling.recurring_dispatch_due_date = sibling.scheduled_date;
        if (actor !== 'staff_timed_marker') { sibling.window_start = null; sibling.window_end = null; }
      }
    }
    const preservesFuture = ['customer_locked', 'customer_confirmed', 'customer_rescheduled', 'customer_grouped', 'customer_reminder_race'].includes(actor);
    if (actor === 'customer_locked') siblings[1].auto_dispatch_locked = true;
    if (actor === 'customer_confirmed') siblings[1].customer_confirmed = true;
    if (actor === 'customer_rescheduled') siblings[1].status = 'rescheduled';
    if (actor === 'customer_grouped') {
      siblings[1].visit_id = 'future-visit';
      jest.spyOn(require('../services/visit-groups'), 'frozenVisitVerdict').mockResolvedValue({ frozen: false });
    }
    if (actor === 'customer') {
      // Every later date is blacked out; only the selected date is open.
      jest.spyOn(require('../services/scheduling/blackout-dates'), 'getBlackoutDates')
        .mockResolvedValue({ has: date => date !== TARGET });
    }
    // Owner 2026-10-24 ("FIX"): a customer web move put an untimed hand-off on
    // Christmas. The next visit's closed cadence date moves to the next open
    // day, due date included.
    let closedCadenceDate = null;
    if (actor === 'customer_closed_day') {
      closedCadenceDate = SmartRebooker.nextRecurringDate(TARGET, 'quarterly', 1, SmartRebooker.recurrenceOrdinalOptions(TARGET));
      const blackout = require('../services/scheduling/blackout-dates');
      jest.spyOn(blackout, 'getBlackoutLayers')
        .mockResolvedValue({ dates: new Set([closedCadenceDate]), weeklyDaysOff: new Set(), closedHolidays: new Set() });
      jest.spyOn(blackout, 'lockClosureState').mockResolvedValue(undefined);
      jest.spyOn(blackout, 'getBlackoutDates').mockResolvedValue(new Set());
    }
    const anchorLookup = chain({ first: jest.fn().mockResolvedValue(anchor) });
    const parentLookup = chain({ first: jest.fn().mockResolvedValue(anchor) });
    const siblingsQuery = chain({ select: jest.fn().mockResolvedValue(siblings) });
    const seriesClashProbe = chain({ first: jest.fn().mockResolvedValue(undefined) });
    if (actor === 'customer') {
      // A same-plan future-date collision must also become dispatch work.
      seriesClashProbe.first.mockImplementation(async () => {
        const dates = seriesClashProbe.whereIn.mock.calls[0][1];
        return dates.some(date => date !== TARGET) ? { id: 'existing-future-visit' } : undefined;
      });
    }
    const anchorUpdate = chain({ update: jest.fn().mockImplementation(() => updateResult(1)) });
    const sibUpdate = chain({ update: jest.fn().mockImplementation(() => updateResult(1)) });
    const historyInsert = chain();
    const logInsert = chain();

    const scheduledQueue = [siblingsQuery, siblingsQuery, parentLookup, chain(), seriesClashProbe, anchorUpdate, sibUpdate, sibUpdate, sibUpdate];
    const futureReminder = {
      scheduled_service_id: 'svc-2', customer_id: 'cust-1', appointment_time: parseETDateTime(`${dayOffset(100)}T09:00`),
      reminder_72h_sent: false, suppressed_by_sibling: false,
    };
    const trx = jest.fn((table) => {
    if (table === 'property_preferences') return chain({ forShare: jest.fn().mockReturnThis(), first: jest.fn().mockResolvedValue(null) });
      if (table === 'scheduled_services') return scheduledQueue.shift();
      if (table === 'job_status_history') return historyInsert;
      if (table === 'reschedule_log') return logInsert;
      if (table === 'series_moves') return chain();
      if (table === 'appointment_reminders') return chain({ first: jest.fn().mockResolvedValue(null), select: jest.fn(async () => actor === 'customer_reminder_race' ? [futureReminder] : []) });
      // tech-out P1: the non-anchor sibling save-time eligibility
      // re-check (rebooker.js ~2856) now also queries technicians /
      // technician_absences for a sibling whose date changes — a
      // plain active, non-absent default so this router doesn't have
      // to know about a check unrelated to what this test asserts.
      if (table === 'technicians') return chain({ forShare: jest.fn().mockReturnThis(), first: jest.fn().mockResolvedValue({ id: 'tech-9', name: 'Tech', employment_status: 'active', field_dispatchable: true }) });
      if (table === 'technician_absences') return chain({ whereNull: jest.fn().mockReturnThis(), first: jest.fn().mockResolvedValue(undefined) });
      throw new Error(`Unexpected trx table ${table}`);
    });
    trx.raw = rawFactory('trx.raw');
    if (actor === 'customer_reminder_race') {
      const raw = trx.raw.getMockImplementation();
      trx.raw.mockImplementation(async (sql, values) => {
        if (values?.[0] === 'customer-comms:cust-1') {
          // A sender already owns the comms lock. Its completion becomes
          // visible only after the rebooker waits for that lock; reading the
          // freeze before this await would incorrectly clear its window.
          await Promise.resolve();
          futureReminder.reminder_72h_sent = true;
        }
        return raw(sql, values);
      });
    }
    if (actor === 'customer_grouped') {
      const raw = trx.raw.getMockImplementation();
      trx.raw.mockImplementation((sql, values) => sql.includes('count(*)::int AS n FROM scheduled_services WHERE visit_id')
        ? { rows: [{ n: 2 }] } : raw(sql, values));
    }
    trx.transaction = jest.fn(async (callback) => callback(trx));
    trx.fn = { now: jest.fn(() => 'NOW()') };
    db.transaction = jest.fn(async (callback) => callback(trx));
    const dbQueries = [anchorLookup, parentLookup];
    db.mockImplementation((table) => {
      if (table === 'scheduled_services') return dbQueries.shift();
      if (table === 'reschedule_log') return chain({ first: jest.fn().mockResolvedValue({ count: '0' }) });
      // The series writer always looks up a prior operation_key first — none here.
      if (table === 'series_moves') return chain();
      if (table === 'appointment_reminders') return chain({ first: jest.fn().mockResolvedValue(null), select: jest.fn().mockResolvedValue([]) });
      throw new Error(`Unexpected db table ${table}`);
    });

    // Anchor window is clear; the recomputed sibling lands on an occupied one.
    findConflictingVisits
      .mockResolvedValueOnce([])                     // anchor occupancy check
      .mockResolvedValueOnce([{ id: 'other-job' }])  // second visit conflicts
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: 'another-job' }]); // fourth visit conflicts
    if (existingHandoff) {
      findConflictingVisits.mockReset().mockResolvedValue([]);
      const source = actor === 'sms_deferred' ? 'customer_sms'
        : actor === 'web_gate_off_deferred' ? 'customer_self_serve' : 'admin';
      const result = await SmartRebooker.rescheduleSeries(
        'svc-1', TARGET, { start: '09:00', end: '11:00' }, 'customer_request', source,
        { disclosedFuturePlacementDays: null },
      );
      expect(result.success).toBe(true);
      expect(sibUpdate.update).toHaveBeenCalledTimes(3);
      const staysUntimed = actor !== 'staff_timed_marker';
      for (const [update] of sibUpdate.update.mock.calls) {
        expect(update.recurring_dispatch_due_date).toBe(staysUntimed ? update.scheduled_date : null);
        if (staysUntimed) expect(update.window_start).toBeNull();
      }
      expect(result.rescheduledOccurrences.slice(1)).toHaveLength(3);
      for (const occurrence of result.rescheduledOccurrences.slice(1)) {
        expect(occurrence.awaitingPlacement).toBe(staysUntimed);
        expect(occurrence.conflicted).toBe(false);
      }
      return;
    }
    if (actor === 'customer_anchor_taken') {
      findConflictingVisits.mockReset().mockResolvedValue([{ id: 'occupied' }]);
      await expect(SmartRebooker.rescheduleSeries('svc-1', TARGET, { start: '09:00', end: '11:00' }, 'customer_request', 'customer_self_serve', { disclosedFuturePlacementDays: 3 })).rejects.toMatchObject({ code: 'SLOT_TAKEN' });
      expect(anchorUpdate.update).not.toHaveBeenCalled();
      expect(sibUpdate.update).not.toHaveBeenCalled();
      return;
    }

    if (actor === 'customer_stale_disclosure') {
      await expect(SmartRebooker.rescheduleSeries('svc-1', TARGET, { start: '09:00', end: '11:00' }, 'customer_request', 'customer_self_serve', { disclosedFuturePlacementDays: null })).rejects.toMatchObject({ code: 'SCOPE_CHANGED', statusCode: 409 });
      expect(anchorUpdate.update).not.toHaveBeenCalled();
      expect(sibUpdate.update).not.toHaveBeenCalled();
      return;
    }

    if (actor === 'customer_sms') {
      // Until SMS offers the new disclosure, accepting a reply retains its
      // existing future-conflict check instead of clearing later windows.
      await expect(SmartRebooker.rescheduleSeries('svc-1', TARGET, { start: '09:00', end: '11:00' }, 'customer_request', 'customer_sms')).rejects.toMatchObject({ code: 'SLOT_TAKEN', subcode: 'SERIES_PROJECTION' });
      expect(sibUpdate.update).not.toHaveBeenCalled();
      return;
    }

    const result = await SmartRebooker.rescheduleSeries(
      'svc-1', TARGET, { start: '09:00', end: '11:00' }, 'customer_request',
      actor === 'staff' ? 'admin' : 'customer_self_serve',
      actor === 'staff' ? { overlapAdvisory: true } : { disclosedFuturePlacementDays: 3 },
    );
    expect(result.success).toBe(true);
    if (actor === 'staff') {
      expect(result.warnings).toEqual([expect.stringMatching(/Overlaps another appointment/), expect.stringMatching(/Overlaps another appointment/)]);
    } else {
      expect(findConflictingVisits).toHaveBeenCalledTimes(1);
      expect(sibUpdate.update).toHaveBeenCalledWith(expect.objectContaining({
        window_start: null, window_end: null, time_window: null, window_display: null,
        recurring_dispatch_due_date: expect.any(String),
      }), expect.any(Array));
      expect(sibUpdate.update).toHaveBeenCalledTimes(preservesFuture ? 2 : 3);
      for (const [update] of sibUpdate.update.mock.calls) expect(update.recurring_dispatch_due_date).toBe(update.scheduled_date);
      if (preservesFuture) expect(result.preservedOccurrences).toEqual([{ id: 'svc-2', date: dayOffset(100) }]);
      if (actor === 'customer_closed_day') {
        const nextOpen = etDateString(addETDays(parseETDateTime(`${closedCadenceDate}T12:00`), 1));
        expect(sibUpdate.update.mock.calls[0][0]).toMatchObject({ scheduled_date: nextOpen, recurring_dispatch_due_date: nextOpen });
        // Re-read under the closure fence inside the move's transaction.
        expect(require('../services/scheduling/blackout-dates').lockClosureState).toHaveBeenCalledWith(trx);
      }
      expect(result.rescheduledOccurrences[1]).toMatchObject({ awaitingPlacement: true, conflicted: false });
      expect(anchorUpdate.update).toHaveBeenCalledWith(expect.objectContaining({ window_start: '09:00', window_end: '11:00' }), expect.any(Array));
    }
    // The overlapping sibling COMMITS (owner ruling — staff saves never
    // block on conflicts); the operator gets the warning instead.
    expect(sibUpdate.update).toHaveBeenCalled();
  });

  test('sibling clash BEYOND the horizon with a seeded placeholder commits at cadence WINDOWLESS — flagged, tech kept, no abort', async () => {
    // 90-day custom cadence: the first shifted occurrence lands ~90 days
    // out, past SERIES_SIBLING_CLASH_HORIZON_DAYS (60). An occupancy hit
    // there is placeholder-land (the seeder itself commits overlapping
    // placeholder rows months out), so the sweep must COMMIT the cadence
    // date and flag the occurrence for admin review — the pre-fix hard
    // abort made every offered slot 409 for two-plan customers.
    const anchor = {
      id: 'svc-1', customer_id: 'cust-1', technician_id: null,
      scheduled_date: BASE, window_start: '09:00:00', window_end: '11:00:00',
      status: 'confirmed',
      recurring_parent_id: null, is_recurring: true, recurring_pattern: 'custom',
      recurring_nth: null, recurring_weekday: null, recurring_interval_days: 90,
    };
    const siblings = [
      { id: 'svc-1', status: 'confirmed', scheduled_date: BASE, window_start: '09:00:00', window_end: '11:00:00', technician_id: null },
      { id: 'svc-2', status: 'confirmed', scheduled_date: dayOffset(100), window_start: '12:00:00', window_end: '13:00:00', technician_id: 'tech-9' },
    ];
    const anchorLookup = chain({ first: jest.fn().mockResolvedValue(anchor) });
    const parentLookup = chain({ first: jest.fn().mockResolvedValue(anchor) });
    const siblingsQuery = chain({ select: jest.fn().mockResolvedValue(siblings) });
    const seriesClashProbe = chain({ first: jest.fn().mockResolvedValue(undefined) });
    const anchorUpdate = chain({ update: jest.fn().mockImplementation(() => updateResult(1)) });
    const sibUpdate = chain({ update: jest.fn().mockImplementation(() => updateResult(1)) });
    const historyInsert = chain();
    const logInsert = chain();

    // Reminder pre-closure for the windowless occurrence: armed-row read,
    // then the marker update (both on appointment_reminders).
    const reminderRead = chain({ first: jest.fn().mockResolvedValue({ id: 'ar-2', customer_id: 'cust-1', appointment_time: new Date('2026-12-01T13:00:00Z') }) });
    const reminderUpdate = chain({ update: jest.fn().mockImplementation(() => updateResult(1)) });
    const reminderQueue = [reminderRead, reminderUpdate];
    const scheduledQueue = [siblingsQuery, siblingsQuery, parentLookup, seriesClashProbe, anchorUpdate, sibUpdate];
    const trx = jest.fn((table) => {
    if (table === 'property_preferences') return chain({ forShare: jest.fn().mockReturnThis(), first: jest.fn().mockResolvedValue(null) });
      if (table === 'scheduled_services') return scheduledQueue.shift();
      if (table === 'job_status_history') return historyInsert;
      if (table === 'reschedule_log') return logInsert;
      if (table === 'series_moves') return chain();
      if (table === 'appointment_reminders') return reminderQueue.shift();
      // tech-out P1: the non-anchor sibling save-time eligibility
      // re-check (rebooker.js ~2856) now also queries technicians /
      // technician_absences for a sibling whose date changes — a
      // plain active, non-absent default so this router doesn't have
      // to know about a check unrelated to what this test asserts.
      if (table === 'technicians') return chain({ forShare: jest.fn().mockReturnThis(), first: jest.fn().mockResolvedValue({ id: 'tech-9', name: 'Tech', employment_status: 'active', field_dispatchable: true }) });
      if (table === 'technician_absences') return chain({ whereNull: jest.fn().mockReturnThis(), first: jest.fn().mockResolvedValue(undefined) });
      throw new Error(`Unexpected trx table ${table}`);
    });
    trx.raw = rawFactory('trx.raw');
    trx.fn = { now: jest.fn(() => 'NOW()') };
    db.transaction = jest.fn(async (callback) => callback(trx));
    const dbQueries = [anchorLookup, parentLookup];
    db.mockImplementation((table) => {
      if (table === 'scheduled_services') return dbQueries.shift();
      if (table === 'reschedule_log') return chain({ first: jest.fn().mockResolvedValue({ count: '0' }) });
      // The series writer always looks up a prior operation_key first — none here.
      if (table === 'series_moves') return chain();
      throw new Error(`Unexpected db table ${table}`);
    });

    // Anchor clear; the ~90-days-out sibling projection lands on an
    // occupied placeholder window.
    findConflictingVisits
      .mockResolvedValueOnce([])                     // anchor occupancy check
      .mockResolvedValueOnce([{
        id: 'other-plan-placeholder', is_recurring: true, recurring_parent_id: 'plan-2',
        status: 'pending', customer_confirmed: false, reservation_expires_at: null,
      }]); // far sibling: a seeded placeholder

    const result = await SmartRebooker.rescheduleSeries(
      'svc-1', TARGET, { start: '09:00', end: '11:00' }, 'customer_request', 'customer_self_serve',
    );

    expect(result.success).toBe(true);
    // The far occurrence COMMITTED (no all-or-none abort)…
    expect(sibUpdate.update).toHaveBeenCalled();
    // …kept its tech (unassignment is not a resolution)…
    expect(sibUpdate.update.mock.calls[0][0]).not.toHaveProperty('technician_id');
    // …and is flagged so route callers park the admin-review notification.
    const occurrences = result.rescheduledOccurrences;
    // …and WITHOUT a window: a windowless row carries no occupancy, so the
    // placeholder and this occurrence never both occupy the window, AND it
    // stamps recurring_dispatch_due_date so auto-dispatch places it instead of
    // leaving a stranded windowless row with no due date.
    expect(sibUpdate.update.mock.calls[0][0]).toMatchObject({
      window_start: null,
      window_end: null,
      time_window: null,
      window_display: null,
      route_order: null,
      recurring_dispatch_due_date: sibUpdate.update.mock.calls[0][0].scheduled_date,
    });
    expect(sibUpdate.update.mock.calls[0][0].recurring_dispatch_due_date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(occurrences).toHaveLength(2);
    expect(occurrences[0].conflicted).toBe(false); // anchor
    expect(occurrences[1].conflicted).toBe(true);  // far sibling
    expect(occurrences[1].windowStart).toBeNull();
    expect(occurrences[1].windowEnd).toBeNull();
    // Its reminder row was pre-closed IN the trx (durable windows_preclosed
    // marker + both windows closed) — no 08:00 placeholder text can fire.
    expect(reminderUpdate.update).toHaveBeenCalledWith(expect.objectContaining({
      windows_preclosed: true, suppressed_by_sibling: true, reminder_72h_sent: true, reminder_24h_sent: true,
    }));
  });

  test('sibling clash BEYOND the horizon with a REAL booking (not a seeded placeholder) still aborts', async () => {
    // Same ~90-day projection, but the occupant is a confirmed one-off
    // booking — placeholder-land leniency must not commit a double-booking
    // on top of a real appointment (pre-push audit P1).
    const anchor = {
      id: 'svc-1', customer_id: 'cust-1', technician_id: null,
      scheduled_date: BASE, window_start: '09:00:00', window_end: '11:00:00',
      status: 'confirmed',
      recurring_parent_id: null, is_recurring: true, recurring_pattern: 'custom',
      recurring_nth: null, recurring_weekday: null, recurring_interval_days: 90,
    };
    const siblings = [
      { id: 'svc-1', status: 'confirmed', scheduled_date: BASE, window_start: '09:00:00', window_end: '11:00:00', technician_id: null },
      { id: 'svc-2', status: 'confirmed', scheduled_date: dayOffset(100), window_start: '12:00:00', window_end: '13:00:00', technician_id: 'tech-9' },
    ];
    const anchorLookup = chain({ first: jest.fn().mockResolvedValue(anchor) });
    const parentLookup = chain({ first: jest.fn().mockResolvedValue(anchor) });
    const siblingsQuery = chain({ select: jest.fn().mockResolvedValue(siblings) });
    const seriesClashProbe = chain({ first: jest.fn().mockResolvedValue(undefined) });
    const anchorUpdate = chain({ update: jest.fn().mockImplementation(() => updateResult(1)) });
    const sibUpdate = chain({ update: jest.fn().mockImplementation(() => updateResult(1)) });
    const historyInsert = chain();
    const logInsert = chain();

    const scheduledQueue = [siblingsQuery, siblingsQuery, parentLookup, seriesClashProbe, anchorUpdate, sibUpdate];
    const trx = jest.fn((table) => {
    if (table === 'property_preferences') return chain({ forShare: jest.fn().mockReturnThis(), first: jest.fn().mockResolvedValue(null) });
      if (table === 'scheduled_services') return scheduledQueue.shift();
      if (table === 'job_status_history') return historyInsert;
      if (table === 'reschedule_log') return logInsert;
      if (table === 'series_moves') return chain();
      // tech-out P1: the non-anchor sibling save-time eligibility
      // re-check (rebooker.js ~2856) now also queries technicians /
      // technician_absences for a sibling whose date changes — a
      // plain active, non-absent default so this router doesn't have
      // to know about a check unrelated to what this test asserts.
      if (table === 'technicians') return chain({ forShare: jest.fn().mockReturnThis(), first: jest.fn().mockResolvedValue({ id: 'tech-9', name: 'Tech', employment_status: 'active', field_dispatchable: true }) });
      if (table === 'technician_absences') return chain({ whereNull: jest.fn().mockReturnThis(), first: jest.fn().mockResolvedValue(undefined) });
      throw new Error(`Unexpected trx table ${table}`);
    });
    trx.raw = rawFactory('trx.raw');
    trx.fn = { now: jest.fn(() => 'NOW()') };
    db.transaction = jest.fn(async (callback) => callback(trx));
    const dbQueries = [anchorLookup, parentLookup];
    db.mockImplementation((table) => {
      if (table === 'scheduled_services') return dbQueries.shift();
      if (table === 'reschedule_log') return chain({ first: jest.fn().mockResolvedValue({ count: '0' }) });
      // The series writer always looks up a prior operation_key first — none here.
      if (table === 'series_moves') return chain();
      throw new Error(`Unexpected db table ${table}`);
    });

    // Anchor clear; the ~90-days-out sibling projection lands on an
    // occupied placeholder window.
    findConflictingVisits
      .mockResolvedValueOnce([])                     // anchor occupancy check
      .mockResolvedValueOnce([{
        id: 'real-one-off', is_recurring: false, recurring_parent_id: null,
        status: 'confirmed', customer_confirmed: true, reservation_expires_at: null,
      }]); // far sibling: a genuine booking

    await expect(SmartRebooker.rescheduleSeries(
      'svc-1', TARGET, { start: '09:00', end: '11:00' }, 'customer_request', 'customer_self_serve',
    )).rejects.toMatchObject({ statusCode: 409, code: 'SLOT_TAKEN', subcode: 'SERIES_PROJECTION' });
    // Nothing overlapping commits — the whole trx rolls back.
    expect(sibUpdate.update).not.toHaveBeenCalled();
  });

  test('month-based series takes the date advisory locks BEFORE the parent row UPDATE', async () => {
    const anchor = {
      id: 'svc-1', customer_id: 'cust-1', technician_id: null,
      scheduled_date: BASE, window_start: '09:00:00', window_end: '11:00:00',
      status: 'confirmed',
      recurring_parent_id: null, is_recurring: true, recurring_pattern: 'quarterly',
      recurring_nth: null, recurring_weekday: null, recurring_interval_days: null,
    };
    const siblings = [
      { id: 'svc-1', status: 'confirmed', scheduled_date: BASE, window_start: '09:00:00', window_end: '11:00:00', technician_id: null },
    ];
    const anchorLookup = chain({ first: jest.fn().mockResolvedValue(anchor) });
    const parentLookup = chain({ first: jest.fn().mockResolvedValue(anchor) });
    const siblingsQuery = chain({ select: jest.fn().mockResolvedValue(siblings) });
    const parentUpdate = chain({ update: jest.fn().mockImplementation(() => updateResult(1)) });
    const seriesClashProbe = chain({ first: jest.fn().mockResolvedValue(undefined) });
    const anchorUpdate = chain({ update: jest.fn().mockImplementation(() => updateResult(1)) });
    const logInsert = chain();

    // The parent recurrence write follows every guarded destination check.
    const scheduledQueue = [siblingsQuery, siblingsQuery, parentLookup, seriesClashProbe, parentUpdate, anchorUpdate];
    const trx = jest.fn((table) => {
    if (table === 'property_preferences') return chain({ forShare: jest.fn().mockReturnThis(), first: jest.fn().mockResolvedValue(null) });
      if (table === 'scheduled_services') return scheduledQueue.shift();
      if (table === 'job_status_history') return chain();
      if (table === 'reschedule_log') return logInsert;
      if (table === 'series_moves') return chain();
      throw new Error(`Unexpected trx table ${table}`);
    });
    trx.raw = rawFactory('trx.raw');
    trx.fn = { now: jest.fn(() => 'NOW()') };
    db.transaction = jest.fn(async (callback) => callback(trx));
    const dbQueries = [anchorLookup, parentLookup];
    db.mockImplementation((table) => {
      if (table === 'scheduled_services') return dbQueries.shift();
      if (table === 'reschedule_log') return chain({ first: jest.fn().mockResolvedValue({ count: '0' }) });
      // The series writer always looks up a prior operation_key first — none here.
      if (table === 'series_moves') return chain();
      throw new Error(`Unexpected db table ${table}`);
    });

    const result = await SmartRebooker.rescheduleSeries(
      'svc-1', TARGET, { start: '09:00', end: '11:00' }, 'admin', 'admin',
    );
    expect(result.success).toBe(true);

    // The parent recurrence-anchor UPDATE ran…
    expect(parentUpdate.update).toHaveBeenCalled();
    // …and the date advisory lock was HELD first (rung 1 before the first row
    // lock) — the inversion that would deadlock a concurrent single move.
    const lockOrders = occupancyLockOrder(trx);
    expect(lockOrders.length).toBeGreaterThan(0);
    expect(lockOrders[0]).toBeLessThan(parentUpdate.update.mock.invocationCallOrder[0]);
  });
});

describe('seriesOccurrenceWindow — REBOOKER_NULL_END_OCCUPANCY=off outranks the validator derivation', () => {
  const { seriesOccurrenceWindow } = require('../services/rebooker');
  // End-less sibling: the rollback toggle says "keep the legacy null end".
  const sib = { window_start: '09:00:00', window_end: null, estimated_duration_minutes: 60 };

  afterEach(() => { delete process.env.REBOOKER_NULL_END_OCCUPANCY; });

  test('switch OFF + start-only admin move: the derived end is TEMPORARY — the persisted end stays null', () => {
    process.env.REBOOKER_NULL_END_OCCUPANCY = 'off';
    const out = seriesOccurrenceWindow({ start: '10:00' }, sib, { adminWindowRules: true });
    expect(out).toEqual({ start: '10:00', end: null });
  });

  test('switch OFF still VALIDATES against the temporary end — a pre-08:00 start is fine (no floor), a late derived end is refused', () => {
    process.env.REBOOKER_NULL_END_OCCUPANCY = 'off';
    expect(seriesOccurrenceWindow({ start: '07:00' }, sib, { adminWindowRules: true }))
      .toEqual({ start: '07:00', end: null });
    // …but a derived end past the day end is refused (120-min sibling).
    expect(() => seriesOccurrenceWindow({ start: '19:00' }, { ...sib, estimated_duration_minutes: 120 }, { adminWindowRules: true }))
      .toThrow(/end by 20:00/);
  });

  test('switch ON (default): the derived end is persisted', () => {
    const out = seriesOccurrenceWindow({ start: '10:00' }, sib, { adminWindowRules: true });
    expect(out).toEqual({ start: '10:00', end: '11:00' });
  });

  test('switch OFF with a sibling that HAS an end keeps (and normalizes) that end', () => {
    process.env.REBOOKER_NULL_END_OCCUPANCY = 'off';
    const out = seriesOccurrenceWindow({ start: '10:00' }, { ...sib, window_end: '11:00:00' }, { adminWindowRules: true });
    expect(out).toEqual({ start: '10:00', end: '11:00' });
  });
});

describe('reschedule — visit membership fence (codex #3609 r13 P2)', () => {
  test('an ungrouped pre-read pins visit_id IS NULL in the CAS; an explicit single-row member move does not', async () => {
    let { trxScheduled } = wireRescheduleMocks(service());
    await SmartRebooker.reschedule('svc-1', TARGET, { start: '09:00', end: '11:00' }, 'customer_request', 'admin');
    expect(trxScheduled.where).toHaveBeenCalledWith({ visit_id: null });
    ({ trxScheduled } = wireRescheduleMocks(service()));
    await SmartRebooker.reschedule('svc-1', TARGET, { start: '09:00', end: '11:00' }, 'customer_request', 'admin', { visitPolicy: 'single' });
    expect(trxScheduled.where).not.toHaveBeenCalledWith({ visit_id: null });
    // a caller that fences membership itself keeps its own contract
    ({ trxScheduled } = wireRescheduleMocks(service()));
    await SmartRebooker.reschedule('svc-1', TARGET, { start: '09:00', end: '11:00' }, 'customer_request', 'admin', { expect: { visit_id: 'v1' } });
    expect(trxScheduled.where).not.toHaveBeenCalledWith({ visit_id: null });
  });

  test('a CAS miss that finds the row grouped surfaces VISIT_MEMBERSHIP_CHANGED; a plain miss keeps the generic 409', async () => {
    let { trxScheduled } = wireRescheduleMocks(service());
    trxScheduled.update.mockImplementation(() => updateResult(0));
    trxScheduled.first.mockImplementation(async () => (trxScheduled.update.mock.calls.length ? { visit_id: 'v9' } : undefined));
    await expect(SmartRebooker.rescheduleOnce('svc-1', TARGET, { start: '09:00', end: '11:00' }, 'customer_request', 'admin'))
      .rejects.toMatchObject({ statusCode: 409, code: 'VISIT_MEMBERSHIP_CHANGED' });
    ({ trxScheduled } = wireRescheduleMocks(service()));
    trxScheduled.update.mockImplementation(() => updateResult(0));
    trxScheduled.first.mockImplementation(async () => (trxScheduled.update.mock.calls.length ? { visit_id: null } : undefined));
    const err = await SmartRebooker.rescheduleOnce('svc-1', TARGET, { start: '09:00', end: '11:00' }, 'customer_request', 'admin').catch((e) => e);
    expect(err).toMatchObject({ statusCode: 409 });
    expect(err.code).toBeUndefined();
  });

  test('a one-member visit the mover declined re-takes the stop lock in the move trx; a sibling that joined meanwhile ⇒ VISIT_MEMBERSHIP_CHANGED (r14 P2)', async () => {
    const vg = require('../services/visit-groups');
    const lockSpy = jest.spyOn(vg, 'lockStopForRow').mockResolvedValue('p1:2026-09-01');
    const membersSpy = jest.spyOn(vg, 'openMembers');
    const unitSpy = jest.spyOn(vg, 'moveVisitAsUnit').mockResolvedValue(null);
    let frozenReason = null;
    const frozenSpy = jest.spyOn(vg, 'frozenVisitVerdict').mockImplementation(async () => ({
      frozen: !!frozenReason, reason: frozenReason,
    }));
    const wire = (visitStatus, others, reason = visitStatus === 'closing' ? 'visit_not_open' : null) => {
      frozenReason = reason;
      const { trx, trxScheduled } = wireRescheduleMocks(service({ visit_id: 'v1' }));
      const inner = trx.getMockImplementation();
      trx.mockImplementation((table) => (table === 'service_visits' ? chain({ first: jest.fn().mockResolvedValue({ status: visitStatus }) }) : inner(table)));
      membersSpy.mockResolvedValue(others);
      return { trx, trxScheduled };
    };
    try {
      // the visit gained a sibling ⇒ re-enter, and the row is NOT moved alone
      let { trx, trxScheduled } = wire('open', [{ id: 'svc-1' }, { id: 'svc-2' }]);
      await expect(SmartRebooker.rescheduleOnce('svc-1', TARGET, { start: '09:00', end: '11:00' }, 'rain', 'admin'))
        .rejects.toMatchObject({ statusCode: 409, code: 'VISIT_MEMBERSHIP_CHANGED' });
      expect(lockSpy).toHaveBeenCalledWith(trx, 'svc-1');
      expect(membersSpy).toHaveBeenCalledWith(trx, 'v1');
      expect(trxScheduled.update).not.toHaveBeenCalled();
      // still alone ⇒ the single-row move commits under the stop lock
      ({ trxScheduled } = wire('open', [{ id: 'svc-1' }]));
      await expect(SmartRebooker.rescheduleOnce('svc-1', TARGET, { start: '09:00', end: '11:00' }, 'rain', 'admin')).resolves.toMatchObject({ success: true });
      expect(trxScheduled.update).toHaveBeenCalled();
      // a visit that entered FINALIZATION after the plan is REFUSED (local
      // codex gate P0): the detach seam ignores non-open visits, so moving
      // the member would strand the parent and its issued artifacts.
      ({ trxScheduled } = wire('closing', [{ id: 'svc-1' }, { id: 'svc-2' }]));
      await expect(SmartRebooker.rescheduleOnce('svc-1', TARGET, { start: '09:00', end: '11:00' }, 'rain', 'admin')).rejects.toMatchObject({ code: 'VISIT_FROZEN_MOVE_UNSUPPORTED' });
      expect(trxScheduled.update).not.toHaveBeenCalled();
      // Status remains open, but an issued visit artifact makes the full
      // frozen verdict refuse the former solo fallback too.
      ({ trxScheduled } = wire('open', [{ id: 'svc-1' }], 'link_issued'));
      await expect(SmartRebooker.rescheduleOnce('svc-1', TARGET, { start: '09:00', end: '11:00' }, 'rain', 'admin'))
        .rejects.toMatchObject({ code: 'VISIT_FROZEN_MOVE_UNSUPPORTED', reason: 'link_issued' });
      expect(trxScheduled.update).not.toHaveBeenCalled();
      // the stop moved under us ⇒ same re-entry remedy
      ({ trxScheduled } = wire('open', [{ id: 'svc-1' }]));
      lockSpy.mockRejectedValueOnce(Object.assign(new Error('moved'), { code: 'VISIT_STOP_MOVED' }));
      await expect(SmartRebooker.rescheduleOnce('svc-1', TARGET, { start: '09:00', end: '11:00' }, 'rain', 'admin')).rejects.toMatchObject({ code: 'VISIT_MEMBERSHIP_CHANGED' });
      expect(trxScheduled.update).not.toHaveBeenCalled();
      // an explicit single-row member move (the unit mover's own calls) never re-checks
      ({ trxScheduled } = wire('open', [{ id: 'svc-1' }, { id: 'svc-2' }]));
      lockSpy.mockClear();
      await expect(SmartRebooker.rescheduleOnce('svc-1', TARGET, { start: '09:00', end: '11:00' }, 'rain', 'admin', { visitPolicy: 'single' })).resolves.toMatchObject({ success: true });
      expect(lockSpy).not.toHaveBeenCalled();
      expect(unitSpy).toHaveBeenCalledTimes(5);
    } finally {
      lockSpy.mockRestore(); membersSpy.mockRestore(); unitSpy.mockRestore(); frozenSpy.mockRestore();
    }
  });

  test('reschedule() re-enters ONCE on VISIT_MEMBERSHIP_CHANGED so the fresh read routes through the unit mover', async () => {
    const once = jest.spyOn(SmartRebooker, 'rescheduleOnce')
      .mockRejectedValueOnce(Object.assign(new Error('grouped'), { statusCode: 409, code: 'VISIT_MEMBERSHIP_CHANGED' }))
      .mockResolvedValueOnce({ success: true, visitMove: { visitId: 'v9' } });
    try {
      const out = await SmartRebooker.reschedule('svc-1', TARGET, null, 'rain', 'admin', { allowLive: false });
      expect(out).toEqual({ success: true, visitMove: { visitId: 'v9' } });
      expect(once).toHaveBeenCalledTimes(2);
      expect(once.mock.calls[1][5]).toMatchObject({ allowLive: false, _membershipRetried: true });
      // a second membership change is NOT retried again (no unbounded loop)
      once.mockRejectedValueOnce(Object.assign(new Error('grouped'), { code: 'VISIT_MEMBERSHIP_CHANGED' }))
        .mockRejectedValueOnce(Object.assign(new Error('grouped again'), { code: 'VISIT_MEMBERSHIP_CHANGED' }));
      await expect(SmartRebooker.reschedule('svc-1', TARGET, null, 'rain', 'admin')).rejects.toThrow('grouped again');
      expect(once).toHaveBeenCalledTimes(4);
    } finally {
      once.mockRestore();
    }
  });
});

describe('staff arrival-window save opt-in', () => {
  const savedGate = process.env.GATE_ADMIN_ARRIVAL_WINDOWS;
  beforeEach(() => {
    jest.clearAllMocks();
    db.raw = rawFactory('db.raw');
    findConflictingVisits.mockResolvedValue([]);
    process.env.GATE_ADMIN_ARRIVAL_WINDOWS = 'true';
  });
  afterAll(() => {
    if (savedGate === undefined) delete process.env.GATE_ADMIN_ARRIVAL_WINDOWS;
    else process.env.GATE_ADMIN_ARRIVAL_WINDOWS = savedGate;
  });

  test('a feasible staff move saves with the effective tech/window and no nominal-overlap warning', async () => {
    const { trx, trxScheduled } = wireRescheduleMocks(service({ technician_id: 'tech-1' }));
    // An old raw block query would find an overlap. The shared arrival probe
    // has verified that actual arrival and full work still fit the route.
    trxScheduled.first.mockResolvedValue({ id: 'nominal-overlap' });
    const result = await SmartRebooker.reschedule('svc-1', TARGET, { start: '09:00', end: '11:00' },
      'admin', 'admin', { overlapAdvisory: true, adminWindowRules: true });
    expect(result.success).toBe(true);
    expect(preloadServiceLocations).toHaveBeenCalledWith(db, ['svc-1'], { cacheOnly: undefined });
    expect(preloadServiceLocations.mock.invocationCallOrder[0])
      .toBeLessThan(db.transaction.mock.invocationCallOrder[0]);
    expect(result.warnings).toBeUndefined();
    expect(findConflictingVisits).toHaveBeenCalledWith(expect.objectContaining({
      db: trx, date: TARGET, windowStart: '09:00', windowEnd: '11:00',
      arrivalWindow: expect.objectContaining({ serviceId: 'svc-1', technicianId: 'tech-1',
        changes: expect.objectContaining({ window_start: '09:00', window_end: '11:00' }) }),
    }));
    expect(trxScheduled.update).toHaveBeenCalled();
  });

  test('an impossible arrival stays advisory and returns the route-specific warning', async () => {
    const { trxScheduled } = wireRescheduleMocks(service({ technician_id: 'tech-1' }));
    const warning = 'The route cannot keep every promised arrival window.';
    findConflictingVisits.mockResolvedValue([{ id: 'svc-1', conflict_reason: 'arrival_window', warning }]);
    const result = await SmartRebooker.reschedule('svc-1', TARGET, { start: '09:00', end: '11:00' },
      'admin', 'admin', { overlapAdvisory: true, adminWindowRules: true });
    expect(result).toMatchObject({ success: true, warnings: [warning] });
    expect(trxScheduled.update).toHaveBeenCalled();
  });

  test('customer reschedules retain the existing blocking occupancy contract with the flag on', async () => {
    wireRescheduleMocks(service());
    findConflictingVisits.mockResolvedValue([{ id: 'occupied' }]);
    await expect(SmartRebooker.reschedule('svc-1', TARGET, { start: '09:00', end: '11:00' },
      'customer_request', 'customer_sms')).rejects.toMatchObject({ code: 'SLOT_TAKEN' });
    expect(findConflictingVisits.mock.calls[0][0]).not.toHaveProperty('arrivalWindow');
  });
});

describe('reschedule — shared arrival window co-visit premise hydration', () => {
  const savedSharedGate = process.env.GATE_SHARED_ARRIVAL_WINDOWS;
  const sharedWindows = require('../services/scheduling/shared-arrival-windows');

  beforeEach(() => {
    jest.clearAllMocks();
    db.raw = rawFactory('db.raw');
    process.env.GATE_SHARED_ARRIVAL_WINDOWS = 'true';
  });

  afterEach(() => {
    jest.restoreAllMocks();
    if (savedSharedGate === undefined) delete process.env.GATE_SHARED_ARRIVAL_WINDOWS;
    else process.env.GATE_SHARED_ARRIVAL_WINDOWS = savedSharedGate;
  });

  test('hydrates customer premise onto an unstamped co-visit candidate even when service coords exist', async () => {
    const svc = service({
      id: 'svc-a2',
      customer_id: 'cust-a',
      technician_id: 'tech-1',
      visit_id: null,
      lat: 27.4989,
      lng: -82.5748,
      service_address_line1: null,
      estimated_duration_minutes: 25,
      window_start: '13:00:00',
      window_end: '14:00:00',
    });
    const { trxScheduled } = wireRescheduleMocks(svc);
    findConflictingVisits.mockResolvedValue([
      { id: 'svc-a1', technician_id: 'tech-1', customer_id: 'cust-a', visit_id: null },
      { id: 'svc-b1', technician_id: 'tech-1', customer_id: 'cust-a', visit_id: null },
    ]);
    const loadSpy = jest.spyOn(sharedWindows, 'loadServiceCoordsForSharedCheck').mockResolvedValue({
      lat: 27.4989,
      lng: -82.5748,
      service_address_line1: null,
      service_address_line2: null,
      service_address_city: null,
      service_address_zip: null,
      customer_address_line1: '100 Sample Way',
      customer_address_line2: null,
      customer_city: 'Bradenton',
      customer_state: 'FL',
      customer_zip: '34205',
    });
    const verifySpy = jest.spyOn(sharedWindows, 'verifyTechDaySharedHours').mockResolvedValue({
      fits: true,
      order: ['svc-a1', 'svc-a2', 'svc-b1'],
      sharedHours: [15],
    });

    const result = await SmartRebooker.reschedule(
      'svc-a2',
      TARGET,
      { start: '15:00', end: '16:00' },
      'auto_dispatch',
      'admin',
      { allowSharedArrivalWindow: true },
    );
    expect(result.success).toBe(true);
    expect(loadSpy).toHaveBeenCalledWith(expect.anything(), 'svc-a2');
    expect(verifySpy).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        candidateId: 'svc-a2',
        candidateStop: expect.objectContaining({
          id: 'svc-a2',
          customer_id: 'cust-a',
          visit_id: null,
          service_address_line1: null,
          customer_address_line1: '100 Sample Way',
          customer_zip: '34205',
        }),
      }),
    );
    expect(trxScheduled.update).toHaveBeenCalled();
  });

  test('still throws 409 SLOT_TAKEN when verifyTechDaySharedHours rejects a 3rd stop', async () => {
    const svc = service({
      id: 'svc-a2',
      customer_id: 'cust-a',
      technician_id: 'tech-1',
      visit_id: null,
      lat: 27.4989,
      lng: -82.5748,
      service_address_line1: '999 Other Rd',
      estimated_duration_minutes: 25,
      window_start: '13:00:00',
      window_end: '14:00:00',
    });
    wireRescheduleMocks(svc);
    findConflictingVisits.mockResolvedValue([
      { id: 'svc-a1', technician_id: 'tech-1', customer_id: 'cust-a', visit_id: null },
      { id: 'svc-b1', technician_id: 'tech-1', customer_id: 'cust-a', visit_id: null },
    ]);
    jest.spyOn(sharedWindows, 'loadServiceCoordsForSharedCheck').mockResolvedValue({
      lat: 27.4989,
      lng: -82.5748,
      service_address_line1: '999 Other Rd',
      service_address_line2: null,
      service_address_city: 'Bradenton',
      service_address_zip: '34205',
      customer_address_line1: '100 Sample Way',
      customer_address_line2: null,
      customer_city: 'Bradenton',
      customer_state: 'FL',
      customer_zip: '34205',
    });
    jest.spyOn(sharedWindows, 'verifyTechDaySharedHours').mockResolvedValue({
      fits: false,
      reason: 'shared_hour_cap_exceeded',
    });

    await expect(SmartRebooker.reschedule(
      'svc-a2',
      TARGET,
      { start: '15:00', end: '16:00' },
      'auto_dispatch',
      'admin',
      { allowSharedArrivalWindow: true },
    )).rejects.toMatchObject({ statusCode: 409, code: 'SLOT_TAKEN' });
  });

  test('a night writer may share another customer\'s hour only when the day\'s drive is verified (owner 2026-12-31)', async () => {
    jest.spyOn(require('../services/scheduling/blackout-dates'), 'isBlackoutDate').mockResolvedValue(false);
    const wire = () => wireRescheduleMocks(service({
      id: 'svc-a2', customer_id: 'cust-a', technician_id: 'tech-1', visit_id: null, lat: 27.4989, lng: -82.5748, estimated_duration_minutes: 25, window_start: '13:00:00', window_end: '14:00:00',
    }));
    wire();
    findConflictingVisits.mockResolvedValue([{ id: 'svc-b1', technician_id: 'tech-1', customer_id: 'cust-b', visit_id: null }]);
    const verifySpy = jest.spyOn(sharedWindows, 'verifyTechDaySharedHours').mockResolvedValue({ fits: false, reason: 'shared_pair_too_far' });
    const reschedule = () => SmartRebooker.reschedule('svc-a2', TARGET, { start: '15:00', end: '16:00' }, 'auto_dispatch', 'auto_dispatch');
    await expect(reschedule()).rejects.toMatchObject({ statusCode: 409, code: 'SLOT_TAKEN' });
    verifySpy.mockResolvedValue({ fits: true, order: ['svc-a2', 'svc-b1'], sharedHours: [15] });
    wire();
    await expect(reschedule()).resolves.toMatchObject({ success: true });
    expect(verifySpy).toHaveBeenCalledTimes(2);
  });

  test('standalone reschedule without caller-owned options.trx NEVER defers whole-day shared check even when deferSharedArrivalCheckToCaller is true', async () => {
    jest.spyOn(require('../services/scheduling/blackout-dates'), 'isBlackoutDate').mockResolvedValue(false);
    const svc = service({
      id: 'svc-a2',
      customer_id: 'cust-a',
      technician_id: 'tech-1',
      visit_id: null,
      lat: 27.4989,
      lng: -82.5748,
      service_address_line1: '999 Other Rd',
      customer_address_line1: '999 Other Rd',
      estimated_duration_minutes: 25,
      window_start: '13:00:00',
      window_end: '14:00:00',
    });
    wireRescheduleMocks(svc);
    findConflictingVisits.mockResolvedValue([
      { id: 'svc-b1', technician_id: 'tech-1', customer_id: 'cust-a', visit_id: null },
    ]);
    const verifySpy = jest.spyOn(sharedWindows, 'verifyTechDaySharedHours').mockResolvedValue({
      fits: false,
      reason: 'shared_pair_too_far',
    });

    await expect(SmartRebooker.reschedule(
      'svc-a2',
      TARGET,
      { start: '15:00', end: '16:00' },
      'auto_dispatch',
      'auto_dispatch',
      { deferSharedArrivalCheckToCaller: true },
    )).rejects.toMatchObject({ statusCode: 409, code: 'SLOT_TAKEN' });
    expect(verifySpy).toHaveBeenCalledTimes(1);
  });
});
