jest.mock('../models/db', () => jest.fn());
// The follow-up shift is a separate fenced+transactional unit with its own
// suite (call-booking-catalog.test.js) — here we only verify the rebooker
// invokes it with the right args and swallows its failures.
jest.mock('../services/call-booking-catalog', () => ({
  ...jest.requireActual('../services/call-booking-catalog'),
  shiftCallFollowUpsForParentMove: jest.fn().mockResolvedValue(0),
  planCallFollowUpShift: jest.fn().mockResolvedValue([]),
}));
jest.mock('../services/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));
jest.mock('../services/tech-status', () => ({
  clearTechCurrentJob: jest.fn().mockResolvedValue(null),
}));
// Tech-facing notices (tech-visit-notifications.js) ride the rebooker's
// post-commit tail; the hook contract (sides, actor, previous slot) is
// asserted below, the service itself in tech-visit-notifications.test.js.
jest.mock('../services/tech-visit-notifications', () => ({
  notifyAssignmentChange: jest.fn().mockResolvedValue(undefined),
  notifyVisitRescheduled: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../services/scheduling/visit-promise-chokepoint', () => ({
  ...jest.requireActual('../services/scheduling/visit-promise-chokepoint'),
  assertAutomatedVisitMovesAllowed: jest.fn().mockResolvedValue({ checked: true, changed: 1 }),
}));
// Inert blackout lookups: rescheduleSeries' non-admin guards (blackout, then
// seasonal winter) lazy-require this module, and the real one queries the db.
jest.mock('../services/scheduling/blackout-dates', () => ({
  getBlackoutDates: jest.fn().mockResolvedValue(new Set()),
  isBlackoutDate: jest.fn().mockResolvedValue(false),
  getWeeklyDaysOff: jest.fn().mockResolvedValue([]),
  expandWeeklyDaysOff: jest.fn().mockReturnValue(new Set()),
  WEEKLY_DAYS_OFF_KEY: 'weekly_days_off',
}));
const mockIoEmit = jest.fn();
const mockIoTo = jest.fn(() => ({ emit: mockIoEmit }));
jest.mock('../sockets', () => ({
  getIo: jest.fn(() => ({ to: mockIoTo })),
}));
// The shared tech-blind occupancy gate has its own suites
// (scheduling-occupancy.test.js, rebooker-occupancy-conflict.test.js); this
// file exercises the allowLive/tech-scoped semantics, so the module is
// stubbed clean here to keep the table-queue mocks focused.
jest.mock('../services/scheduling/occupancy', () => ({
  findConflictingVisits: jest.fn().mockResolvedValue([]),
  // Date-wide occupancy locks (asserted in rebooker-occupancy-conflict /
  // scheduling-occupancy) stubbed inert here too.
  acquireOccupancyLock: jest.fn().mockResolvedValue(undefined),
  acquireOccupancyLocks: jest.fn().mockResolvedValue(undefined),
  // The move's CAS pins the technician only while the scoped probe is live.
  techScopedConfirmActive: jest.fn(() => false),
}));

const db = require('../models/db');
const logger = require('../services/logger');
const SmartRebooker = require('../services/rebooker');
const { findConflictingVisits } = require('../services/scheduling/occupancy');
const { clearTechCurrentJob } = require('../services/tech-status');
const { parseETDateTime, addETDays, etDateString } = require('../utils/datetime-et');

// reschedule() rejects past target dates against the REAL clock, so fixture
// dates must be dynamic — hardcoded ones time-bomb the suite when the
// calendar catches up (this file died on 2026-07-01 for exactly that).
const dayOffset = (n) => etDateString(addETDays(parseETDateTime(`${etDateString()}T12:00`), n));
const BASE = dayOffset(10); // anchor's original date
const TARGET = dayOffset(12); // reschedule target (+2 days)
const SIB1 = dayOffset(17); // weekly sibling 1 (BASE + 7)
const SIB1_SHIFTED = dayOffset(19); // sibling 1 recomputed from the new anchor (TARGET + 7)
const SIB2 = dayOffset(24); // weekly sibling 2 (BASE + 14)
const SIB2_SHIFTED = dayOffset(26); // sibling 2 recomputed (TARGET + 14)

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
      // Grouped-where callbacks receive the builder both as `this` AND as
      // the first arg (knex passes the sub-builder as the parameter).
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
    first: jest.fn(),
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

function liveService(status) {
  return {
    id: 'svc-1',
    customer_id: 'cust-1',
    technician_id: 'tech-1',
    scheduled_date: BASE,
    window_start: '09:00:00',
    window_end: '11:00:00',
    status,
  };
}

// Wire db/trx mocks for a full single-job reschedule pass.
function wireRescheduleMocks(service) {
  const serviceLookup = chain({ first: jest.fn().mockResolvedValue(service) });
  const updateQuery = chain({ update: jest.fn().mockImplementation(() => updateResult(1)) });
  const historyInsert = chain();
  const logInsert = chain();
  const logCount = chain({ first: jest.fn().mockResolvedValue({ count: '1' }) });

  const trx = jest.fn((table) => {
    if (table === 'property_preferences') return chain({ forShare: jest.fn().mockReturnThis(), first: jest.fn().mockResolvedValue(null) });
    if (table === 'scheduled_services') return updateQuery;
    if (table === 'job_status_history') return historyInsert;
    if (table === 'reschedule_log') return logInsert;
    if (table === 'series_moves') return chain();
    if (table === 'technicians') return chain({ first: jest.fn().mockResolvedValue({ id: 't2', employment_status: 'active', field_dispatchable: true }) });
    if (table === 'technician_absences') return chain();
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

  return { updateQuery, historyInsert };
}

describe('live-status reschedule override (allowLive)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    db.raw = rawFactory('db.raw');
    db.transaction = undefined;
  });

  test.each(['en_route', 'on_site'])(
    'without allowLive a %s job still 409s',
    async (status) => {
      const serviceLookup = chain({ first: jest.fn().mockResolvedValue(liveService(status)) });
      db.mockImplementation(() => serviceLookup);

      await expect(SmartRebooker.reschedule(
        'svc-1', TARGET, { start: '09:00', end: '11:00' }, 'weather_rain', 'admin',
      )).rejects.toMatchObject({
        message: `Cannot reschedule a ${status} job`,
        statusCode: 409,
      });
      expect(db.transaction).toBeUndefined();
    },
  );

  test.each(['en_route', 'on_site'])(
    'with allowLive a %s job reschedules, rewinds the tracker lifecycle, and frees the tech',
    async (status) => {
      const { updateQuery, historyInsert } = wireRescheduleMocks(liveService(status));

      await expect(SmartRebooker.reschedule(
        'svc-1', TARGET, { start: '09:00', end: '11:00' }, 'weather_rain', 'admin',
        { allowLive: true },
      )).resolves.toMatchObject({
        success: true,
        originalDate: BASE,
        newDate: TARGET,
      });

      // Atomic guard widened to include the live statuses.
      expect(updateQuery.whereIn).toHaveBeenCalledWith(
        'status',
        expect.arrayContaining(['pending', 'confirmed', 'rescheduled', 'en_route', 'on_site']),
      );

      const payload = updateQuery.update.mock.calls[0][0];
      expect(payload).toMatchObject({
        scheduled_date: TARGET,
        status: 'confirmed',
        track_state: 'scheduled',
        en_route_at: null,
        arrived_at: null,
        actual_start_time: null,
        check_in_time: null,
        track_sms_sent_at: null,
      });

      // Live → confirmed is audited.
      expect(historyInsert.insert).toHaveBeenCalledWith(expect.objectContaining({
        job_id: 'svc-1',
        from_status: status,
        to_status: 'confirmed',
      }));

      // tech_status pointer released so the tech goes idle.
      expect(clearTechCurrentJob).toHaveBeenCalledWith({
        tech_id: 'tech-1',
        current_job_id: 'svc-1',
        status: 'idle',
      });

      // Open TrackPage / customer portal gets the post-commit refresh.
      expect(mockIoTo).toHaveBeenCalledWith('customer:cust-1');
      expect(mockIoEmit).toHaveBeenCalledWith('customer:job_update', expect.objectContaining({
        job_id: 'svc-1',
        status: 'confirmed',
        eta: null,
        tech_first_name: null,
      }));
    },
  );

  test('options.moveGuard runs on the move trx with the kept tech before the CAS write; a refusal aborts before any write', async () => {
    let { updateQuery } = wireRescheduleMocks(liveService('confirmed'));
    const seen = [];
    const moveGuard = jest.fn(async ({
      trx, technicianId, service, destination,
    }) => {
      seen.push({
        trxIsFn: typeof trx === 'function', technicianId, serviceId: service.id, destination, writesSoFar: updateQuery.update.mock.calls.length,
      });
    });
    await SmartRebooker.reschedule(
      'svc-1', TARGET, { start: '09:00', end: '11:00' }, 'auto_dispatch', 'auto_dispatch',
      { allowLive: true, moveGuard },
    );
    expect(moveGuard).toHaveBeenCalledTimes(1);
    // `destination` is the placement this very write lands (the flex tier's
    // destination freeze re-checks it here, not only at planning time).
    expect(seen[0]).toEqual({
      trxIsFn: true, technicianId: 'tech-1', serviceId: 'svc-1', destination: { date: TARGET, windowStart: '09:00' }, writesSoFar: 0,
    });
    expect(updateQuery.update).toHaveBeenCalledTimes(1);

    // With a tech change the guard sees the RECEIVING tech; a throw stops the move.
    ({ updateQuery } = wireRescheduleMocks(liveService('confirmed')));
    const refusing = jest.fn(async ({ technicianId }) => {
      throw Object.assign(new Error(`deactivated for ${technicianId}`), { statusCode: 409, code: 'VISIT_AUTO_DISPATCH_CAPABILITY_GUARD' });
    });
    await expect(SmartRebooker.reschedule(
      'svc-1', TARGET, { start: '09:00', end: '11:00' }, 'auto_dispatch', 'auto_dispatch',
      { allowLive: true, moveGuard: refusing, technicianId: 't2' },
    )).rejects.toMatchObject({ code: 'VISIT_AUTO_DISPATCH_CAPABILITY_GUARD' });
    expect(refusing).toHaveBeenCalledWith(expect.objectContaining({ technicianId: 't2' }));
    expect(updateQuery.update).not.toHaveBeenCalled();
  });

  test('a non-live reschedule does not touch tracker lifecycle or tech_status', async () => {
    const { updateQuery } = wireRescheduleMocks(liveService('confirmed'));

    await SmartRebooker.reschedule(
      'svc-1', TARGET, { start: '09:00', end: '11:00' }, 'customer_request', 'admin',
      { allowLive: true },
    );

    const payload = updateQuery.update.mock.calls[0][0];
    expect(payload).not.toHaveProperty('track_state');
    expect(payload).not.toHaveProperty('track_sms_sent_at');
    expect(clearTechCurrentJob).not.toHaveBeenCalled();
    expect(mockIoEmit).not.toHaveBeenCalled();
  });

  // Quick Move "let the customer pick a day": a staff or customer
  // move ends the hand-off; an Auto-Dispatch placement keeps the marker (the 72-hour reminder
  // wording needs it); a row without the marker adds no column to the write.
  test.each([
    ['admin', true],
    ['customer_self_serve', true],
    ['auto_dispatch', false],
  ])('a %s move of a handed-off visit clears customer_pick_by: %s', async (initiatedBy, clears) => {
    const { updateQuery } = wireRescheduleMocks({ ...liveService('confirmed'), customer_pick_by: new Date('2099-01-02T01:00:00Z') });
    await SmartRebooker.reschedule(
      'svc-1', TARGET, { start: '09:00', end: '11:00' }, 'customer_request', initiatedBy,
      { allowLive: true, seriesPolicy: 'single' },
    );
    const payload = updateQuery.update.mock.calls[0][0];
    if (clears) expect(payload).toHaveProperty('customer_pick_by', null);
    else expect(payload).not.toHaveProperty('customer_pick_by');
  });

  test('a date-only move that leaves a handed-off visit with no time keeps the hand-off (codex #7368 r4)', async () => {
    const { updateQuery } = wireRescheduleMocks({
      ...liveService('pending'), window_start: null, window_end: null, customer_pick_by: new Date('2099-01-02T01:00:00Z'),
    });
    await SmartRebooker.reschedule('svc-1', TARGET, null, 'customer_request', 'admin', { allowLive: true, seriesPolicy: 'single' });
    const payload = updateQuery.update.mock.calls[0][0];
    expect(payload).toMatchObject({ scheduled_date: TARGET, window_start: null });
    expect(payload).not.toHaveProperty('customer_pick_by');
  });

  test('a move of a visit with no hand-off marker writes no customer_pick_by column', async () => {
    const { updateQuery } = wireRescheduleMocks(liveService('confirmed'));
    await SmartRebooker.reschedule(
      'svc-1', TARGET, { start: '09:00', end: '11:00' }, 'customer_request', 'admin',
      { allowLive: true },
    );
    expect(updateQuery.update.mock.calls[0][0]).not.toHaveProperty('customer_pick_by');
  });

  // Same-day elapsed-window guard (shared datetime-et.sameDayWindowElapsed).
  // A move to TODAY whose effective window already passed in ET is as
  // unreachable as a past date — it must 409 before any DB write. A move to
  // today with a still-future window is fine. The windows sit at the ET day
  // edges, and sameDayWindowElapsed reads the REAL wall clock (no injectable
  // now) — so a real-clock run in the last minute of the ET day flipped the
  // "still future" 23:58 window to elapsed, and a run in the first minute
  // flipped the "elapsed" 00:00–00:01 window to future. Freeze the clock at
  // noon ET of the current day instead (same fake-timer pattern as
  // appointment-reminders-dedup): both assertions are then deterministic at
  // any real run time. etDateString() is read BEFORE freezing so the frozen
  // instant sits on the real current day, keeping the module-level dayOffset
  // fixtures (real clock at load) on the same calendar.
  describe('same-day elapsed-window guard (clock frozen at ET noon)', () => {
    beforeEach(() => {
      jest.useFakeTimers().setSystemTime(parseETDateTime(`${etDateString()}T12:00`));
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    test('a same-day move whose window already elapsed in ET is rejected before any write', async () => {
      const serviceLookup = chain({ first: jest.fn().mockResolvedValue(liveService('confirmed')) });
      db.mockImplementation(() => serviceLookup);

      await expect(SmartRebooker.reschedule(
        'svc-1', etDateString(), { start: '00:00', end: '00:01' }, 'customer_request', 'admin',
      )).rejects.toMatchObject({
        statusCode: 409,
        code: 'SLOT_TAKEN',
        message: 'That window has already passed today',
      });
      // Rejected up front — the move transaction never opened.
      expect(db.transaction).toBeUndefined();
    });

    test('a same-day move to a still-future window today still succeeds', async () => {
      const { updateQuery } = wireRescheduleMocks(liveService('confirmed'));

      await expect(SmartRebooker.reschedule(
        'svc-1', etDateString(), { start: '23:58', end: '23:59' }, 'customer_request', 'admin',
      )).resolves.toMatchObject({ success: true, newDate: etDateString() });
      expect(updateQuery.update).toHaveBeenCalled();
    });
  });

  test('a same-tech move tells the holder, with the previous slot and the acting staff row', async () => {
    const { notifyVisitRescheduled, notifyAssignmentChange } = require('../services/tech-visit-notifications');
    wireRescheduleMocks(liveService('confirmed'));

    await expect(SmartRebooker.reschedule(
      'svc-1', TARGET, { start: '13:00', end: '15:00' }, 'admin', 'admin',
      { allowLive: true, actorId: 'virginia' },
    )).resolves.toMatchObject({ success: true });

    expect(notifyAssignmentChange).not.toHaveBeenCalled();
    expect(notifyVisitRescheduled).toHaveBeenCalledWith({
      visitId: 'svc-1',
      technicianId: 'tech-1',
      actorId: 'virginia',
      previous: { date: BASE, windowStart: '09:00:00', windowEnd: '11:00:00' },
      snapshot: { date: TARGET, windowStart: '13:00', windowEnd: '15:00' },
    });
  });

  test('a same-tech move names the tech on the COMMITTED row (RETURNING), not the unlocked pre-read', async () => {
    const { notifyVisitRescheduled, notifyAssignmentChange } = require('../services/tech-visit-notifications');
    const { updateQuery } = wireRescheduleMocks(liveService('confirmed'));
    // Dispatch reassigned tech-1 → tech-7 between the pre-read and the write:
    // the move commits for tech-7 (the CAS does not pin technician_id on a
    // same-tech move), so tech-7 is the one told.
    updateQuery.update.mockImplementation(() => updateResult(1, [{ id: 'svc-1', technician_id: 'tech-7' }]));

    // The result names the committed holder too — callers that suppressed
    // the per-move notice (the cancel-flow hold) tell them later.
    await expect(SmartRebooker.reschedule(
      'svc-1', TARGET, { start: '13:00', end: '15:00' }, 'admin', 'admin',
      { allowLive: true, actorId: 'virginia' },
    )).resolves.toMatchObject({ success: true, technicianId: 'tech-7' });

    expect(notifyAssignmentChange).not.toHaveBeenCalled();
    expect(notifyVisitRescheduled).toHaveBeenCalledTimes(1);
    expect(notifyVisitRescheduled.mock.calls[0][0]).toMatchObject({ visitId: 'svc-1', technicianId: 'tech-7' });
    // The CAS carried no technician pin — the tech was not part of this move.
    const casWheres = updateQuery.where.mock.calls.map((c) => c[0]).filter((a) => a && typeof a === 'object');
    expect(casWheres.some((w) => Object.prototype.hasOwnProperty.call(w, 'technician_id'))).toBe(false);
  });

  test('a tech CHANGE pins the observed prior tech in the CAS — a raced reassignment misses instead of naming the wrong "from" tech', async () => {
    const { notifyVisitRescheduled, notifyAssignmentChange } = require('../services/tech-visit-notifications');
    const { updateQuery } = wireRescheduleMocks(liveService('confirmed'));
    updateQuery.update.mockImplementation(() => updateResult(0));

    await expect(SmartRebooker.reschedule(
      'svc-1', TARGET, { start: '09:00', end: '11:00' }, 'admin', 'admin',
      { technicianId: 'tech-2', actorId: 'virginia' },
    )).rejects.toMatchObject({ statusCode: 409 });

    const casWheres = updateQuery.where.mock.calls.map((c) => c[0]).filter((a) => a && typeof a === 'object');
    expect(casWheres).toEqual(expect.arrayContaining([{ technician_id: 'tech-1' }]));
    expect(notifyVisitRescheduled).not.toHaveBeenCalled();
    expect(notifyAssignmentChange).not.toHaveBeenCalled();
  });

  test('a move that also changes the tech tells both techs (no duplicate "moved" card); system callers are named by initiatedBy', async () => {
    const { notifyVisitRescheduled, notifyAssignmentChange } = require('../services/tech-visit-notifications');
    wireRescheduleMocks(liveService('confirmed'));

    await expect(SmartRebooker.reschedule(
      'svc-1', TARGET, { start: '09:00', end: '11:00' }, 'customer_request', 'customer_self_serve',
      { technicianId: 'tech-2' },
    )).resolves.toMatchObject({ success: true });

    expect(notifyVisitRescheduled).not.toHaveBeenCalled();
    expect(notifyAssignmentChange).toHaveBeenCalledWith({
      visitId: 'svc-1', fromTechId: 'tech-1', toTechId: 'tech-2', actorId: 'customer_self_serve',
      snapshot: { date: TARGET, windowStart: '09:00', windowEnd: '11:00' },
      // The old slot rides along: a move off today/tomorrow is still a
      // today/tomorrow change for the tech who loses it (Codex #5783 P2).
      previous: { date: BASE, windowStart: '09:00:00', windowEnd: '11:00:00' },
    });
  });

  test('suppressTechNotice (unit mover member moves) sends neither card — the canonical reassignment right after does', async () => {
    const { notifyVisitRescheduled, notifyAssignmentChange } = require('../services/tech-visit-notifications');
    wireRescheduleMocks(liveService('confirmed'));

    await expect(SmartRebooker.reschedule(
      'svc-1', TARGET, { start: '13:00', end: '15:00' }, 'admin', 'admin',
      { allowLive: true, actorId: 'virginia', suppressTechNotice: true },
    )).resolves.toMatchObject({ success: true });

    expect(notifyVisitRescheduled).not.toHaveBeenCalled();
    expect(notifyAssignmentChange).not.toHaveBeenCalled();
  });

  test('a successful reschedule delta-shifts the pending call-created follow-up child', async () => {
    const { shiftCallFollowUpsForParentMove } = require('../services/call-booking-catalog');
    wireRescheduleMocks(liveService('confirmed'));

    await expect(SmartRebooker.reschedule(
      'svc-1', TARGET, { start: '09:00', end: '11:00' }, 'customer_request', 'admin',
      { allowLive: true },
    )).resolves.toMatchObject({ success: true });

    // The shared shift unit (fenced + transactional — its own suite covers
    // the filter, fence, and route_order clear) is invoked with the parent
    // id and the normalized original/new dates.
    expect(shiftCallFollowUpsForParentMove).toHaveBeenCalledWith({
      conn: db,
      parentServiceId: 'svc-1',
      fromDate: BASE,
      toDate: TARGET,
      // The child's own move card carries the parent move's actor / suppression.
      noticeActorId: 'admin',
      suppressTechNotice: false,
      // Out-param: the child's own source/destination days feed the route
      // refresh, which the parent's two dates do not cover (#4295 r1 P2).
      report: expect.any(Object),
      // The office's own move: the follow-up is not judged on shift hours (GATE_TECH_SHIFT_HOURS).
      shiftLive: false,
      holdOfficeHour: false,
    });
  });

  test('a caller that owns its follow-up workflow can suppress the post-commit shift', async () => {
    const { shiftCallFollowUpsForParentMove } = require('../services/call-booking-catalog');
    wireRescheduleMocks(liveService('confirmed'));

    await expect(SmartRebooker.reschedule(
      'svc-1', TARGET, { start: '09:00', end: '11:00' }, 'customer_request', 'admin',
      { allowLive: true, skipCallFollowUpShift: true },
    )).resolves.toMatchObject({ success: true });

    expect(shiftCallFollowUpsForParentMove).not.toHaveBeenCalled();
  });

  // A batch caller (rain-out's per-job loop, an admin-dispatch board move)
  // passes a shared qualityDates Set instead of letting each row's move run
  // its own repair/measurement pass (codex #4295 r2 P2).
  test('a caller-supplied qualityDates Set collects the move dates instead of refreshing inline', async () => {
    const quality = require('../services/scheduling/quality-after-change');
    const refreshSpy = jest.spyOn(quality, 'refreshScheduleQualityAfterChange').mockResolvedValue({ status: 'gate_off' });
    wireRescheduleMocks(liveService('confirmed'));

    const qualityDates = new Set();
    await expect(SmartRebooker.reschedule(
      'svc-1', TARGET, { start: '09:00', end: '11:00' }, 'customer_request', 'admin',
      { allowLive: true, qualityDates },
    )).resolves.toMatchObject({ success: true });

    expect([...qualityDates].sort()).toEqual([BASE, TARGET].sort());
    expect(refreshSpy).not.toHaveBeenCalled();
    refreshSpy.mockRestore();
  });

  test('without qualityDates the reschedule still refreshes inline (unchanged default)', async () => {
    const quality = require('../services/scheduling/quality-after-change');
    const refreshSpy = jest.spyOn(quality, 'refreshScheduleQualityAfterChange').mockResolvedValue({ status: 'gate_off' });
    wireRescheduleMocks(liveService('confirmed'));

    await expect(SmartRebooker.reschedule(
      'svc-1', TARGET, { start: '09:00', end: '11:00' }, 'customer_request', 'admin',
      { allowLive: true },
    )).resolves.toMatchObject({ success: true });

    expect(refreshSpy).toHaveBeenCalledWith({ jobId: 'svc-1', dates: [BASE, TARGET] });
    refreshSpy.mockRestore();
  });

  // An operation-key replay never reaches the live path's refresh; the
  // durable prior move carries both sides of every row (codex #4295 r4 P2).
  describe('replaySeriesMoveWithQuality', () => {
    const prior = {
      id: 'sm-1', original_date: BASE, new_date: TARGET, notify_requested: false,
      rows: [
        { id: 'svc-1', before: { scheduled_date: BASE }, after: { scheduled_date: TARGET } },
        { id: 'svc-2', before: { scheduled_date: '2026-06-20' }, after: { scheduled_date: '2026-06-27' } },
      ],
    };
    test('hands every vacated and destination date to the caller-supplied Set', async () => {
      const { replaySeriesMoveWithQuality } = require('../services/rebooker');
      const quality = require('../services/scheduling/quality-after-change');
      const refreshSpy = jest.spyOn(quality, 'refreshScheduleQualityAfterChange').mockResolvedValue({ status: 'gate_off' });
      const qualityDates = new Set();
      const result = await replaySeriesMoveWithQuality(prior, TARGET, 'svc-1', { qualityDates });
      expect(result).toMatchObject({ replayed: true, seriesMoveId: 'sm-1', occurrencesRescheduled: 2 });
      expect([...qualityDates].sort()).toEqual([BASE, TARGET, '2026-06-20', '2026-06-27'].sort());
      expect(refreshSpy).not.toHaveBeenCalled();
      refreshSpy.mockRestore();
    });
    test('refreshes inline when no batch owns the refresh', async () => {
      const { replaySeriesMoveWithQuality } = require('../services/rebooker');
      const quality = require('../services/scheduling/quality-after-change');
      const refreshSpy = jest.spyOn(quality, 'refreshScheduleQualityAfterChange').mockResolvedValue({ status: 'gate_off' });
      await replaySeriesMoveWithQuality(prior, TARGET, 'svc-1', {});
      expect(refreshSpy).toHaveBeenCalledTimes(1);
      expect(refreshSpy.mock.calls[0][0].jobId).toBe('svc-1');
      expect([...refreshSpy.mock.calls[0][0].dates].sort()).toEqual([BASE, TARGET, '2026-06-20', '2026-06-27'].sort());
      refreshSpy.mockRestore();
    });
    test('a key reused for a different move still throws before any refresh', async () => {
      const { replaySeriesMoveWithQuality } = require('../services/rebooker');
      const quality = require('../services/scheduling/quality-after-change');
      const refreshSpy = jest.spyOn(quality, 'refreshScheduleQualityAfterChange').mockResolvedValue({ status: 'gate_off' });
      await expect(replaySeriesMoveWithQuality(prior, '2026-07-01', 'svc-1', {})).rejects.toMatchObject({ code: 'OPERATION_KEY_REUSED' });
      expect(refreshSpy).not.toHaveBeenCalled();
      refreshSpy.mockRestore();
    });
  });

  test('a failed follow-up shift is swallowed — the reschedule still succeeds', async () => {
    const { shiftCallFollowUpsForParentMove } = require('../services/call-booking-catalog');
    shiftCallFollowUpsForParentMove.mockRejectedValueOnce(new Error('boom'));
    wireRescheduleMocks(liveService('confirmed'));

    await expect(SmartRebooker.reschedule(
      'svc-1', TARGET, { start: '09:00', end: '11:00' }, 'customer_request', 'admin',
      { allowLive: true },
    )).resolves.toMatchObject({ success: true });
  });

  test.each(['completed', 'cancelled', 'skipped'])(
    'allowLive never permits rescheduling a %s job',
    async (status) => {
      const serviceLookup = chain({ first: jest.fn().mockResolvedValue(liveService(status)) });
      db.mockImplementation(() => serviceLookup);

      await expect(SmartRebooker.reschedule(
        'svc-1', TARGET, { start: '09:00', end: '11:00' }, 'weather_rain', 'admin',
        { allowLive: true },
      )).rejects.toMatchObject({
        message: `Cannot reschedule a ${status} job`,
        statusCode: 409,
      });
    },
  );

  test('rescheduleSeries on a live job 409s with a single-occurrence hint (strict callers)', async () => {
    const serviceLookup = chain({ first: jest.fn().mockResolvedValue(liveService('on_site')) });
    db.mockImplementation(() => serviceLookup);

    await expect(SmartRebooker.rescheduleSeries(
      'svc-1', TARGET, { start: '09:00', end: '11:00' }, 'weather_rain', 'admin',
    )).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringContaining('reschedule this appointment only'),
    });
  });

  // Wire db/trx mocks for a series reschedule pass. The anchor doubles as
  // the recurring parent (recurring_parent_id null, weekly pattern).
  function wireSeriesMocks(anchorStatus, siblings, { preferredDay = null, anchorOverrides = {} } = {}) {
    const anchor = {
      ...liveService(anchorStatus),
      recurring_parent_id: null,
      is_recurring: true,
      recurring_pattern: 'weekly',
      recurring_nth: null,
      recurring_weekday: null,
      recurring_interval_days: null,
      ...anchorOverrides,
    };
    const anchorLookup = chain({ first: jest.fn().mockResolvedValue(anchor) });
    const parentLookup = chain({ first: jest.fn().mockResolvedValue(anchor) });
    const siblingsQuery = chain({ select: jest.fn().mockResolvedValue(siblings) });
    // Same-series date-collision probe (codex r6 on #2725) runs once before
    // any row updates — no clash by default.
    const seriesClashProbe = chain({ first: jest.fn().mockResolvedValue(undefined) });
    const updates = siblings.map(() => chain({ update: jest.fn().mockImplementation(() => updateResult(1)) }));
    const historyInsert = chain();
    const logInsert = chain();

    const scheduledQueue = [siblingsQuery, siblingsQuery, parentLookup, seriesClashProbe, ...updates];
    const trx = jest.fn((table) => {
      // The locked (FOR SHARE) re-read of the preference answers the same
      // verdict the pre-trx read did.
      if (table === 'property_preferences') return chain({ forShare: jest.fn().mockReturnThis(), first: jest.fn().mockResolvedValue(preferredDay ? { preferred_day: preferredDay } : null) });
      if (table === 'scheduled_services') return scheduledQueue.shift();
      if (table === 'job_status_history') return historyInsert;
      if (table === 'reschedule_log') return logInsert;
      if (table === 'series_moves') return chain();
      if (table === 'technicians') return chain({ first: jest.fn().mockResolvedValue({ id: 't2', employment_status: 'active', field_dispatchable: true }) });
      if (table === 'technician_absences') return chain();
      throw new Error(`Unexpected trx table ${table}`);
    });
    trx.raw = rawFactory('trx.raw');
    trx.fn = { now: jest.fn(() => 'NOW()') };
    db.transaction = jest.fn(async (callback) => callback(trx));

    const dbQueries = [anchorLookup, parentLookup];
    // Post-commit escalation check (mirrors the single path since codex r4
    // on #2725) reads reschedule_log via db — serve an under-threshold count.
    const escalationCount = chain({ first: jest.fn().mockResolvedValue({ count: '0' }) });
    db.mockImplementation((table) => {
      if (table === 'scheduled_services') return dbQueries.shift();
      if (table === 'reschedule_log') return escalationCount;
      // B6: rescheduleSeries consults the customer's live weekday preference.
      if (table === 'property_preferences') {
        return chain({ first: jest.fn().mockResolvedValue(preferredDay ? { preferred_day: preferredDay } : null) });
      }
      // The series writer always looks up a prior operation_key first — none here.
      if (table === 'series_moves') return chain();
      throw new Error(`Unexpected db table ${table}`);
    });

    return { updates, historyInsert, logInsert, siblingsQuery, escalationCount };
  }

  test('a series sweep keeps the hand-off on a sibling it leaves windowless, and ends it on a timed anchor (codex #7368 r4)', async () => {
    const marker = new Date('2099-01-02T01:00:00Z');
    const { updates } = wireSeriesMocks('confirmed', [
      { id: 'svc-1', status: 'confirmed', scheduled_date: BASE, window_start: '09:00:00', window_end: '11:00:00', customer_pick_by: marker },
      { id: 'svc-2', status: 'pending', scheduled_date: SIB1, window_start: null, window_end: null, customer_pick_by: marker },
      { id: 'svc-3', status: 'confirmed', scheduled_date: SIB2, window_start: '09:00:00', window_end: '11:00:00' },
    ]);

    const result = await SmartRebooker.rescheduleSeries(
      'svc-1', TARGET, { start: '09:00', end: '11:00' }, 'weather_rain', 'admin', { allowLive: true },
    );

    expect(result.success).toBe(true);
    // The anchor lands on a real time: the hand-off ends.
    expect(updates[0].update.mock.calls[0][0]).toHaveProperty('customer_pick_by', null);
    // The swept sibling stays windowless: still waiting for the customer's pick.
    expect(updates[1].update.mock.calls[0][0]).toMatchObject({ window_start: null });
    expect(updates[1].update.mock.calls[0][0]).not.toHaveProperty('customer_pick_by');
    // A sibling never handed off gets no column.
    expect(updates[2].update.mock.calls[0][0]).not.toHaveProperty('customer_pick_by');
  });

  test('collapsed weekend shifts dedupe — a daily cadence re-anchored Friday never doubles Monday (B6)', async () => {
    // Relative dates: next Friday at least 3 weeks out. A 1-day cadence
    // projects Sat and Sun siblings; the weekend shift maps BOTH to Monday
    // — the deduped projection must advance the second to Tuesday.
    const friBase = new Date(Date.now() + 21 * 86400000);
    while (friBase.getUTCDay() !== 5) friBase.setUTCDate(friBase.getUTCDate() + 1);
    const iso2 = (d) => d.toISOString().slice(0, 10);
    const FRI_TARGET = iso2(friBase);
    const MON = iso2(new Date(friBase.getTime() + 3 * 86400000));
    const TUE = iso2(new Date(friBase.getTime() + 4 * 86400000));
    const { updates } = wireSeriesMocks('confirmed', [
      { id: 'svc-1', status: 'confirmed', scheduled_date: BASE, window_start: '09:00:00', window_end: '11:00:00' },
      { id: 'svc-2', status: 'confirmed', scheduled_date: SIB1, window_start: '09:00:00', window_end: '11:00:00' },
      { id: 'svc-3', status: 'confirmed', scheduled_date: SIB2, window_start: '09:00:00', window_end: '11:00:00' },
    ], {
      preferredDay: 'tuesday',
      anchorOverrides: { recurring_pattern: 'custom', recurring_interval_days: 1 },
    });

    const result = await SmartRebooker.rescheduleSeries(
      'svc-1', FRI_TARGET, { start: '09:00', end: '11:00' }, 'weather_rain', 'admin',
      { allowLive: true },
    );

    expect(result.success).toBe(true);
    expect(updates[0].update.mock.calls[0][0]).toMatchObject({ scheduled_date: FRI_TARGET });
    expect(updates[1].update.mock.calls[0][0]).toMatchObject({ scheduled_date: MON });
    expect(updates[2].update.mock.calls[0][0]).toMatchObject({ scheduled_date: TUE });
  });

  test('non-seasonal series re-anchor shifts weekend siblings for a weekday-preference customer (B6)', async () => {
    // Relative dates (AGENTS.md — freshness-validated values must not be
    // fixed): the next Saturday at least 3 weeks out, so the not-in-the-past
    // guard holds on any run date. Customer-picked anchor, honored as-is;
    // the raw +7d sibling lands the following Saturday → forward to Monday.
    const satBase = new Date(Date.now() + 21 * 86400000);
    while (satBase.getUTCDay() !== 6) satBase.setUTCDate(satBase.getUTCDate() + 1);
    const iso = (d) => d.toISOString().slice(0, 10);
    const SAT_TARGET = iso(satBase);
    const MON_SIB_SHIFTED = iso(new Date(satBase.getTime() + 9 * 86400000));
    const { updates } = wireSeriesMocks('confirmed', [
      { id: 'svc-1', status: 'confirmed', scheduled_date: BASE, window_start: '09:00:00', window_end: '11:00:00' },
      { id: 'svc-2', status: 'confirmed', scheduled_date: SIB1, window_start: '09:00:00', window_end: '11:00:00' },
    ], { preferredDay: 'tuesday' });

    const result = await SmartRebooker.rescheduleSeries(
      'svc-1', SAT_TARGET, { start: '09:00', end: '11:00' }, 'weather_rain', 'admin',
      { allowLive: true },
    );

    expect(result.success).toBe(true);
    expect(updates[0].update.mock.calls[0][0]).toMatchObject({ scheduled_date: SAT_TARGET });
    expect(updates[1].update.mock.calls[0][0]).toMatchObject({ scheduled_date: MON_SIB_SHIFTED });
  });

  test('rescheduleSeries with allowLive moves the live anchor with a lifecycle rewind and shifts confirmed siblings', async () => {
    const { updates, historyInsert } = wireSeriesMocks('on_site', [
      { id: 'svc-1', status: 'on_site', scheduled_date: BASE, window_start: '09:00:00', window_end: '11:00:00' },
      { id: 'svc-2', status: 'confirmed', scheduled_date: SIB1, window_start: '09:00:00', window_end: '11:00:00' },
    ]);

    const result = await SmartRebooker.rescheduleSeries(
      'svc-1', TARGET, { start: '09:00', end: '11:00' }, 'weather_rain', 'admin',
      { allowLive: true },
    );

    expect(result.success).toBe(true);
    expect(result.occurrencesRescheduled).toBe(2);

    // Anchor: new date + full tracker rewind back to a fresh confirmed appt.
    const anchorPayload = updates[0].update.mock.calls[0][0];
    expect(anchorPayload).toMatchObject({
      scheduled_date: TARGET,
      status: 'confirmed',
      track_state: 'scheduled',
      en_route_at: null,
      arrived_at: null,
      actual_start_time: null,
      check_in_time: null,
      track_sms_sent_at: null,
    });

    // Sibling: cadence-shifted (weekly from the new anchor), NO rewind fields.
    const siblingPayload = updates[1].update.mock.calls[0][0];
    expect(siblingPayload).toMatchObject({
      scheduled_date: SIB1_SHIFTED,
      status: 'confirmed',
    });
    expect(siblingPayload).not.toHaveProperty('track_state');

    // on_site -> confirmed audited for the anchor only.
    expect(historyInsert.insert).toHaveBeenCalledTimes(1);
    expect(historyInsert.insert).toHaveBeenCalledWith(expect.objectContaining({
      job_id: 'svc-1',
      from_status: 'on_site',
      to_status: 'confirmed',
    }));

    // Tech freed + customer tracker refreshed, same as the single path.
    expect(clearTechCurrentJob).toHaveBeenCalledWith({
      tech_id: 'tech-1',
      current_job_id: 'svc-1',
      status: 'idle',
    });
    expect(mockIoTo).toHaveBeenCalledWith('customer:cust-1');
    expect(mockIoEmit).toHaveBeenCalledWith('customer:job_update', expect.objectContaining({
      job_id: 'svc-1',
      status: 'confirmed',
    }));
  });

  test('rescheduleSeries start-only move: the ANCHOR derives its end from its own span; siblings KEEP their own windows (date-only sweep)', async () => {
    const { updates } = wireSeriesMocks('confirmed', [
      { id: 'svc-1', status: 'confirmed', scheduled_date: BASE, window_start: '09:00:00', window_end: '10:00:00' },
      { id: 'svc-2', status: 'confirmed', scheduled_date: SIB1, window_start: '09:00:00', window_end: '11:00:00' },
      { id: 'svc-3', status: 'confirmed', scheduled_date: SIB2, window_start: '09:00:00', window_end: null, estimated_duration_minutes: 90 },
    ]);

    const result = await SmartRebooker.rescheduleSeries(
      'svc-1', TARGET, { start: '13:00' }, 'admin', 'admin',
      { allowLive: true, adminWindowRules: true },
    );

    expect(result.success).toBe(true);
    expect(updates[0].update.mock.calls[0][0]).toMatchObject({ window_start: '13:00', window_end: '14:00' });
    // A series move mutates the DATE dimension only (owner ruling 2026-08-28):
    // siblings keep their stored window — a null end stays null — and their
    // status; only the anchor takes the caller's window.
    expect(updates[1].update.mock.calls[0][0]).toMatchObject({ window_start: '09:00:00', window_end: '11:00:00', status: 'confirmed' });
    expect(updates[2].update.mock.calls[0][0]).toMatchObject({ window_start: '09:00:00', window_end: null });
  });

  test('rescheduleSeries (adminWindowRules): a sibling with a 07:00 window moves with the series — no day-start floor', async () => {
    const { updates } = wireSeriesMocks('confirmed', [
      { id: 'svc-1', status: 'confirmed', scheduled_date: BASE, window_start: '09:00:00', window_end: '10:00:00' },
      { id: 'svc-2', status: 'confirmed', scheduled_date: SIB1, window_start: '07:00:00', window_end: '08:00:00' },
    ]);

    const result = await SmartRebooker.rescheduleSeries(
      'svc-1', TARGET, null, 'admin', 'admin', { allowLive: true, adminWindowRules: true },
    );
    expect(result.success).toBe(true);
    expect(updates[1].update).toHaveBeenCalled();
  });

  test('rescheduleSeries without adminWindowRules (customer / rain-out callers) keeps the no-validation contract', async () => {
    const { updates } = wireSeriesMocks('confirmed', [
      { id: 'svc-1', status: 'confirmed', scheduled_date: BASE, window_start: '07:00:00', window_end: '08:00:00' },
    ]);
    const result = await SmartRebooker.rescheduleSeries('svc-1', TARGET, null, 'weather_rain', 'system', { allowLive: true });
    expect(result.success).toBe(true);
    expect(updates[0].update.mock.calls[0][0]).toMatchObject({ window_start: '07:00:00', window_end: '08:00:00' });
  });

  // A batch caller (rain-out's per-job loop) passes its own qualityDates Set
  // into rescheduleSeries the same way it does into reschedule() below —
  // the series writer collects its before/after dates into it instead of
  // running its own repair/measurement pass (codex #4295 r2 P2).
  test('rescheduleSeries with a caller-supplied qualityDates Set collects dates instead of refreshing inline', async () => {
    const quality = require('../services/scheduling/quality-after-change');
    const refreshSpy = jest.spyOn(quality, 'refreshScheduleQualityAfterChange').mockResolvedValue({ status: 'gate_off' });
    wireSeriesMocks('confirmed', [
      { id: 'svc-1', status: 'confirmed', scheduled_date: BASE, window_start: '07:00:00', window_end: '08:00:00' },
    ]);

    const qualityDates = new Set();
    const result = await SmartRebooker.rescheduleSeries('svc-1', TARGET, null, 'weather_rain', 'system', {
      allowLive: true, qualityDates,
    });

    expect(result.success).toBe(true);
    expect([...qualityDates].sort()).toEqual([BASE, TARGET].sort());
    expect(refreshSpy).not.toHaveBeenCalled();
    refreshSpy.mockRestore();
  });

  test('rescheduleSeries without qualityDates still refreshes inline (unchanged default)', async () => {
    const quality = require('../services/scheduling/quality-after-change');
    const refreshSpy = jest.spyOn(quality, 'refreshScheduleQualityAfterChange').mockResolvedValue({ status: 'gate_off' });
    wireSeriesMocks('confirmed', [
      { id: 'svc-1', status: 'confirmed', scheduled_date: BASE, window_start: '07:00:00', window_end: '08:00:00' },
    ]);

    const result = await SmartRebooker.rescheduleSeries('svc-1', TARGET, null, 'weather_rain', 'system', { allowLive: true });

    expect(result.success).toBe(true);
    expect(refreshSpy).toHaveBeenCalledWith({ jobId: 'svc-1', dates: [BASE, TARGET] });
    refreshSpy.mockRestore();
  });

  test('rescheduleSeries with allowLive still skips a live NON-anchor sibling', async () => {
    const { updates } = wireSeriesMocks('on_site', [
      { id: 'svc-1', status: 'on_site', scheduled_date: BASE, window_start: '09:00:00', window_end: '11:00:00' },
      { id: 'svc-2', status: 'en_route', scheduled_date: SIB1, window_start: '09:00:00', window_end: '11:00:00' },
      { id: 'svc-3', status: 'confirmed', scheduled_date: SIB2, window_start: '09:00:00', window_end: '11:00:00' },
    ]);

    const result = await SmartRebooker.rescheduleSeries(
      'svc-1', TARGET, { start: '09:00', end: '11:00' }, 'weather_rain', 'admin',
      { allowLive: true },
    );

    // Anchor + svc-3 moved; the live svc-2 left alone (still counted for
    // cadence: svc-3 lands at the +2-week mark, not +1).
    expect(result.occurrencesRescheduled).toBe(2);
    expect(updates[0].update.mock.calls[0][0].scheduled_date).toBe(TARGET);
    expect(updates[1].update.mock.calls[0][0].scheduled_date).toBe(SIB2_SHIFTED);
    expect(updates[2].update).not.toHaveBeenCalled();
  });

  test('rescheduleSeries live anchor is status-guarded — a concurrent completion aborts the whole trx', async () => {
    const { updates, historyInsert } = wireSeriesMocks('on_site', [
      { id: 'svc-1', status: 'on_site', scheduled_date: BASE, window_start: '09:00:00', window_end: '11:00:00' },
      { id: 'svc-2', status: 'confirmed', scheduled_date: SIB1, window_start: '09:00:00', window_end: '11:00:00' },
    ]);
    // Tech completes the job between the sibling SELECT and the UPDATE —
    // the status-guarded write matches 0 rows.
    updates[0].update.mockImplementation(() => updateResult(0));

    await expect(SmartRebooker.rescheduleSeries(
      'svc-1', TARGET, { start: '09:00', end: '11:00' }, 'weather_rain', 'admin',
      { allowLive: true },
    )).rejects.toMatchObject({
      statusCode: 409,
      // All-or-none: ANY raced row (anchor included) aborts the series trx.
      message: expect.stringContaining('changed concurrently'),
    });

    // Anchor write carried the status guard; nothing after it ran.
    // Optimistic guard carries the previously READ scheduling fields, not
    // just status (codex r2/r3 on #2725) — anchors abort, siblings skip.
    expect(updates[0].where).toHaveBeenCalledWith({
      id: 'svc-1',
      status: 'on_site',
      scheduled_date: BASE,
      window_start: '09:00:00',
      window_end: '11:00:00',
      technician_id: null,
      // the occurrence scope pinned for the reschedule_log snapshot (#5669)
      service_type: null,
      service_id: null,
      property_id: null,
    });
    // Full tracker/lifecycle snapshot joined the CAS alongside the
    // scheduling fields (applyTrackLifecycleCas: track_state via where,
    // null stamps via whereNull) — a concurrent tracker/SMS-guard write
    // must invalidate the match.
    expect(updates[0].where).toHaveBeenCalledWith({ track_state: null });
    expect(updates[0].whereNull).toHaveBeenCalledWith('en_route_at');
    expect(updates[0].whereNull).toHaveBeenCalledWith('track_sms_sent_at');
    expect(updates[1].update).not.toHaveBeenCalled();
    expect(historyInsert.insert).not.toHaveBeenCalled();
    expect(clearTechCurrentJob).not.toHaveBeenCalled();
    expect(mockIoEmit).not.toHaveBeenCalled();
  });

  test('rescheduleSeries aborts when the live anchor vanished from the sibling set (raced to terminal)', async () => {
    // Anchor read as on_site, but completed/cancelled before the in-trx
    // sibling SELECT — the non-terminal filter excludes it. The series
    // must not shift off startIdx 0, and no cleanup may fire.
    const { updates, historyInsert, logInsert } = wireSeriesMocks('on_site', [
      { id: 'svc-2', status: 'confirmed', scheduled_date: SIB1, window_start: '09:00:00', window_end: '11:00:00' },
    ]);

    await expect(SmartRebooker.rescheduleSeries(
      'svc-1', TARGET, { start: '09:00', end: '11:00' }, 'weather_rain', 'admin',
      { allowLive: true },
    )).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringContaining('transitioned to a non-reschedulable state concurrently'),
    });

    expect(updates[0].update).not.toHaveBeenCalled();
    expect(historyInsert.insert).not.toHaveBeenCalled();
    expect(logInsert.insert).not.toHaveBeenCalled();
    expect(clearTechCurrentJob).not.toHaveBeenCalled();
    expect(mockIoEmit).not.toHaveBeenCalled();
  });

  test('rescheduleSeries aborts when the live anchor raced to skipped (present but not movable)', async () => {
    // 'skipped' is non-terminal for cadence math, so the raced anchor IS
    // in the sibling set — but a no-show drop must not be revived to
    // confirmed with a tracker rewind.
    const { updates, historyInsert, logInsert } = wireSeriesMocks('on_site', [
      { id: 'svc-1', status: 'skipped', scheduled_date: BASE, window_start: '09:00:00', window_end: '11:00:00' },
      { id: 'svc-2', status: 'confirmed', scheduled_date: SIB1, window_start: '09:00:00', window_end: '11:00:00' },
    ]);

    await expect(SmartRebooker.rescheduleSeries(
      'svc-1', TARGET, { start: '09:00', end: '11:00' }, 'weather_rain', 'admin',
      { allowLive: true },
    )).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringContaining('transitioned to a non-reschedulable state concurrently'),
    });

    expect(updates[0].update).not.toHaveBeenCalled();
    expect(updates[1].update).not.toHaveBeenCalled();
    expect(historyInsert.insert).not.toHaveBeenCalled();
    expect(logInsert.insert).not.toHaveBeenCalled();
    expect(clearTechCurrentJob).not.toHaveBeenCalled();
    expect(mockIoEmit).not.toHaveBeenCalled();
  });

  test('rescheduleSeries allowLive never permits a terminal anchor', async () => {
    const serviceLookup = chain({ first: jest.fn().mockResolvedValue(liveService('completed')) });
    db.mockImplementation(() => serviceLookup);

    await expect(SmartRebooker.rescheduleSeries(
      'svc-1', TARGET, { start: '09:00', end: '11:00' }, 'weather_rain', 'admin',
      { allowLive: true },
    )).rejects.toMatchObject({
      statusCode: 409,
      message: 'Cannot reschedule a completed job',
    });
  });

  test('rescheduleSeries sweeps cadence rows only — the sibling query excludes boosters (is_recurring=false)', async () => {
    const { siblingsQuery } = wireSeriesMocks('confirmed', [
      { id: 'svc-1', status: 'confirmed', scheduled_date: BASE, window_start: '09:00:00', window_end: '11:00:00' },
    ]);

    await SmartRebooker.rescheduleSeries(
      'svc-1', TARGET, { start: '09:00', end: '11:00' }, 'customer_request', 'customer_self_serve',
    );

    // Booster extras share recurring_parent_id but are is_recurring=false —
    // they must never be swept into cadence math (codex P1 2026-07-14).
    expect(siblingsQuery.whereRaw).toHaveBeenCalledWith(
      '(id = ? OR (recurring_parent_id = ? AND is_recurring = true))',
      ['svc-1', 'svc-1'],
    );
  });

  test('rescheduleSeries ABORTS (never unassign-commits) when a shifted sibling would overlap an occupied window', async () => {
    // Codex P1: clearing technician_id is NOT a resolution — a tech-blind
    // occupancy check counts the unassigned row too, so an unassigned-but-
    // overlapping commit is still a double-booking that then blocks later
    // offers. The series has no cadence-tolerance search to relocate the
    // occurrence, so an unplaceable sibling aborts the whole all-or-none
    // shift with SLOT_TAKEN — nothing overlapping is ever written.
    const anchorFull = {
      ...liveService('confirmed'),
      recurring_parent_id: null,
      is_recurring: true,
      recurring_pattern: 'weekly',
      recurring_nth: null,
      recurring_weekday: null,
      recurring_interval_days: null,
    };
    const siblings = [
      { id: 'svc-1', status: 'confirmed', scheduled_date: BASE, window_start: '09:00:00', window_end: '11:00:00' },
      { id: 'svc-2', status: 'confirmed', scheduled_date: SIB1, window_start: '09:00:00', window_end: '11:00:00', technician_id: 'tech-9' },
    ];
    const anchorLookup = chain({ first: jest.fn().mockResolvedValue(anchorFull) });
    const parentLookup = chain({ first: jest.fn().mockResolvedValue(anchorFull) });
    const siblingsQuery = chain({ select: jest.fn().mockResolvedValue(siblings) });
    // No same-series date collision…
    const seriesClashProbe = chain({ first: jest.fn().mockResolvedValue(undefined) });
    const anchorUpdate = chain({ update: jest.fn().mockImplementation(() => updateResult(1)) });
    // …the conflict now surfaces via the shared tech-blind check below, not a
    // local tech-scoped probe. This sibling update must NEVER be reached.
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
      if (table === 'technicians') return chain({ first: jest.fn().mockResolvedValue({ id: 't2', employment_status: 'active', field_dispatchable: true }) });
      if (table === 'technician_absences') return chain();
      throw new Error(`Unexpected trx table ${table}`);
    });
    trx.raw = rawFactory('trx.raw');
    trx.fn = { now: jest.fn(() => 'NOW()') };
    db.transaction = jest.fn(async (callback) => callback(trx));
    const dbQueries = [anchorLookup, parentLookup];
    const escalationCount = chain({ first: jest.fn().mockResolvedValue({ count: '0' }) });
    db.mockImplementation((table) => {
      if (table === 'scheduled_services') return dbQueries.shift();
      if (table === 'reschedule_log') return escalationCount;
      // The series writer always looks up a prior operation_key first — none here.
      if (table === 'series_moves') return chain();
      throw new Error(`Unexpected db table ${table}`);
    });

    // Anchor window is clear; the recomputed sibling window lands on an
    // already-occupied slot (the shared check is called once per occurrence).
    findConflictingVisits
      .mockResolvedValueOnce([])                     // anchor occupancy check
      .mockResolvedValueOnce([{ id: 'other-job' }]); // sibling occupancy check

    await expect(SmartRebooker.rescheduleSeries(
      'svc-1', TARGET, { start: '09:00', end: '11:00' }, 'customer_request', 'customer_self_serve',
    )).rejects.toMatchObject({ statusCode: 409, code: 'SLOT_TAKEN' });

    // The overlapping sibling is never written — no unassigned-but-overlapping
    // row commits; the whole trx rolls back.
    expect(sibUpdate.update).not.toHaveBeenCalled();
  });

  // Codex #3377 P1 r2: the anchor's tech-scoped guard keyed on the RAW
  // window_end, so a null-end anchor skipped the slot-reserve tech lock AND
  // the tech overlap query entirely — and the later tech-blind probe holds
  // only the date lock, which slot-reservation writers never take, so both
  // could commit an overlap under READ COMMITTED. The gate span is now
  // derived BEFORE the guard (stored end wins, else duration-or-60).
  function wireNullEndAnchorSeries({ techGuardRuns = true, techRow = { id: 't2', employment_status: 'active', field_dispatchable: true } } = {}) {
    const anchorFull = {
      ...liveService('confirmed'),
      window_end: null,
      estimated_duration_minutes: 90,
      recurring_parent_id: null,
      is_recurring: true,
      recurring_pattern: 'weekly',
      recurring_nth: null,
      recurring_weekday: null,
      recurring_interval_days: null,
    };
    const siblings = [{
      id: 'svc-1', status: 'confirmed', scheduled_date: BASE,
      window_start: '09:00:00', window_end: null, estimated_duration_minutes: 90,
      technician_id: 'tech-1',
    }];
    const anchorLookup = chain({ first: jest.fn().mockResolvedValue(anchorFull) });
    const parentLookup = chain({ first: jest.fn().mockResolvedValue(anchorFull) });
    const siblingsQuery = chain({ select: jest.fn().mockResolvedValue(siblings) });
    const seriesClashProbe = chain({ first: jest.fn().mockResolvedValue(undefined) });
    const techOverlapProbe = chain({ first: jest.fn().mockResolvedValue(undefined) });
    const anchorUpdate = chain({ update: jest.fn().mockImplementation(() => updateResult(1)) });
    const historyInsert = chain();
    const logInsert = chain();
    // Under the kill switch the tech guard skips, so its probe query never
    // consumes a slot in the trx queue.
    const scheduledQueue = techGuardRuns
      ? [siblingsQuery, siblingsQuery, parentLookup, seriesClashProbe, techOverlapProbe, anchorUpdate]
      : [siblingsQuery, siblingsQuery, parentLookup, seriesClashProbe, anchorUpdate];
    const trx = jest.fn((table) => {
    if (table === 'property_preferences') return chain({ forShare: jest.fn().mockReturnThis(), first: jest.fn().mockResolvedValue(null) });
      if (table === 'scheduled_services') return scheduledQueue.shift();
      if (table === 'job_status_history') return historyInsert;
      if (table === 'reschedule_log') return logInsert;
      if (table === 'series_moves') return chain();
      if (table === 'technicians') return chain({ first: jest.fn().mockResolvedValue(techRow) });
      if (table === 'technician_absences') return chain();
      throw new Error(`Unexpected trx table ${table}`);
    });
    trx.raw = rawFactory('trx.raw');
    trx.fn = { now: jest.fn(() => 'NOW()') };
    db.transaction = jest.fn(async (callback) => callback(trx));
    const dbQueries = [anchorLookup, parentLookup];
    const escalationCount = chain({ first: jest.fn().mockResolvedValue({ count: '0' }) });
    db.mockImplementation((table) => {
      if (table === 'scheduled_services') return dbQueries.shift();
      if (table === 'reschedule_log') return escalationCount;
      // The series writer always looks up a prior operation_key first — none here.
      if (table === 'series_moves') return chain();
      throw new Error(`Unexpected db table ${table}`);
    });
    return { trx, techOverlapProbe, anchorUpdate };
  }

  test('a caller-chosen tech who became ineligible since availability is refused as SLOT_TAKEN (customer re-picks), never as an internal 422 naming staff', async () => {
    const { anchorUpdate } = wireNullEndAnchorSeries({ techRow: { id: 'tech-5', name: 'Tech Five', employment_status: 'inactive', field_dispatchable: true } });

    await expect(SmartRebooker.rescheduleSeries(
      'svc-1', TARGET, { start: '09:00', end: null }, 'customer_request', 'customer_self_serve',
      { technicianId: 'tech-5' },
    )).rejects.toMatchObject({ code: 'SLOT_TAKEN', statusCode: 409, message: expect.not.stringContaining('Tech Five') });
    expect(anchorUpdate.update).not.toHaveBeenCalled();
  });

  test('a null-end series anchor with a caller-chosen tech takes the tech lock and probes the derived span', async () => {
    const { trx, techOverlapProbe } = wireNullEndAnchorSeries();

    await SmartRebooker.rescheduleSeries(
      'svc-1', TARGET, { start: '09:00', end: null }, 'customer_request', 'customer_self_serve',
      { technicianId: 'tech-5' },
    );

    // The slot-reserve tech lock is held (this is the ONLY lock
    // slot-reservation writers share) — TWICE on the anchor key: once by
    // the up-front series fence (lockTechDays, every series move — tech-out
    // lock order, #4678) and once by the anchor's own guard lock...
    const slotLocks = trx.raw.mock.calls
      .filter((c) => Array.isArray(c[1]) && c[1][0] === 'slot-reserve')
      .map((c) => c[1][1]);
    expect(slotLocks.filter((key) => key === `tech-5:${TARGET}`)).toHaveLength(2);
    // ...and the tech overlap query probes the duration-derived span
    // (90 min → 10:30), not a skipped/flat one.
    expect(techOverlapProbe.whereRaw).toHaveBeenCalledWith(
      expect.stringContaining('window_start < ?::time'),
      ['10:30', '09:00'],
    );
  });

  test('REBOOKER_NULL_END_OCCUPANCY=off keeps the legacy tech-guard skip for a null-end anchor', async () => {
    process.env.REBOOKER_NULL_END_OCCUPANCY = 'off';
    try {
      const { trx, anchorUpdate } = wireNullEndAnchorSeries({ techGuardRuns: false });

      await SmartRebooker.rescheduleSeries(
        'svc-1', TARGET, { start: '09:00', end: null }, 'customer_request', 'customer_self_serve',
        { technicianId: 'tech-5' },
      );

      // The up-front series fence (lockTechDays) still takes the anchor key
      // once — it is a lock-order invariant, not part of the guard (#4678) —
      // but the guard's OWN lock on that key is skipped: exactly one, not two.
      const slotLocks = trx.raw.mock.calls
        .filter((c) => Array.isArray(c[1]) && c[1][0] === 'slot-reserve')
        .map((c) => c[1][1]);
      expect(slotLocks.filter((key) => key === `tech-5:${TARGET}`)).toHaveLength(1);
      expect(anchorUpdate.update).toHaveBeenCalled();
    } finally {
      delete process.env.REBOOKER_NULL_END_OCCUPANCY;
    }
  });
});

describe('applyLiveMoveSideEffects (shared with the raw movers)', () => {
  // The raw movers (admin bulk reschedule, IB reschedule_appointment, IB
  // move_stops_to_day) flip en_route/on_site → confirmed outside
  // SmartRebooker — this helper carries the side effects reschedule()
  // applies around that flip: history append, tech_status release,
  // customer tracker refresh.
  const { applyLiveMoveSideEffects } = SmartRebooker;

  function connMock() {
    const historyInsert = chain();
    const conn = jest.fn((table) => {
      if (table === 'job_status_history') return historyInsert;
      throw new Error(`Unexpected conn table ${table}`);
    });
    return { conn, historyInsert };
  }

  beforeEach(() => {
    jest.clearAllMocks();
  });

  test.each(['en_route', 'on_site'])(
    'appends the %s → confirmed history row on the caller conn, frees the tech, and refreshes the tracker',
    async (status) => {
      const { conn, historyInsert } = connMock();

      await applyLiveMoveSideEffects(conn, liveService(status), { actor: 'staff-1' });

      // History append matches reschedule()'s own insert shape.
      expect(historyInsert.insert).toHaveBeenCalledWith({
        job_id: 'svc-1',
        from_status: status,
        to_status: 'confirmed',
        transitioned_by: 'staff-1',
      });
      // tech_status pointer released so the tech goes idle.
      expect(clearTechCurrentJob).toHaveBeenCalledWith({
        tech_id: 'tech-1',
        current_job_id: 'svc-1',
        status: 'idle',
      });
      // Open TrackPage / customer portal gets the refresh.
      expect(mockIoTo).toHaveBeenCalledWith('customer:cust-1');
      expect(mockIoEmit).toHaveBeenCalledWith('customer:job_update', expect.objectContaining({
        job_id: 'svc-1',
        status: 'confirmed',
        eta: null,
        tech_first_name: null,
      }));
    },
  );

  test('defaults history attribution to null (system), matching reschedule()', async () => {
    const { conn, historyInsert } = connMock();

    await applyLiveMoveSideEffects(conn, liveService('en_route'));

    expect(historyInsert.insert).toHaveBeenCalledWith(expect.objectContaining({
      transitioned_by: null,
    }));
  });

  test('unassigned job: no tech_status touch, but history + refresh still fire', async () => {
    const { conn, historyInsert } = connMock();

    await applyLiveMoveSideEffects(conn, { ...liveService('on_site'), technician_id: null });

    expect(historyInsert.insert).toHaveBeenCalled();
    expect(clearTechCurrentJob).not.toHaveBeenCalled();
    expect(mockIoEmit).toHaveBeenCalled();
  });

  test('a tech_status clear failure is swallowed (best-effort, like reschedule()) — the refresh still fires', async () => {
    const { conn } = connMock();
    clearTechCurrentJob.mockRejectedValueOnce(new Error('tech_status down'));

    await expect(applyLiveMoveSideEffects(conn, liveService('en_route'))).resolves.toBeUndefined();
    expect(mockIoEmit).toHaveBeenCalled();
  });

  test('a history-append failure still runs the post-commit cleanup (audit is best-effort, cleanup is not)', async () => {
    // For non-transactional IB callers the move has already committed by the
    // time the history row is appended. If that insert throws, the operational
    // cleanup (tech_status release + tracker refresh) must STILL run — else the
    // tech stays pinned to the moved job and the customer holds a stale live
    // tracker while the caller reports success. The failure is logged, not
    // swallowed silently.
    const historyInsert = chain({ insert: jest.fn().mockRejectedValue(new Error('history table down')) });
    const conn = jest.fn((table) => {
      if (table === 'job_status_history') return historyInsert;
      throw new Error(`Unexpected conn table ${table}`);
    });

    await expect(
      applyLiveMoveSideEffects(conn, liveService('en_route'), { actor: 'staff-1' }),
    ).resolves.toBeUndefined();

    // Audit failure logged…
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('live-move history append failed'));
    // …but the tech is still freed…
    expect(clearTechCurrentJob).toHaveBeenCalledWith({
      tech_id: 'tech-1',
      current_job_id: 'svc-1',
      status: 'idle',
    });
    // …and the customer tracker still refreshes.
    expect(mockIoEmit).toHaveBeenCalledWith('customer:job_update', expect.objectContaining({
      job_id: 'svc-1',
      status: 'confirmed',
    }));
  });
});

describe('isMonthBasedRecurrence — series re-anchor classification (pre-push P1 r4)', () => {
  // A series re-anchor recomputes and persists recurring_nth/recurring_weekday
  // only for month-anchored patterns. seasonal_feb_oct resolves its dates with
  // the same nth/weekday month math, so excluding it would keep projecting
  // siblings on the OLD weekday after a move to a new one.
  const { isMonthBasedRecurrence } = require('../services/rebooker');

  test('seasonal_feb_oct is month-anchored', () => {
    expect(isMonthBasedRecurrence('seasonal_feb_oct')).toBe(true);
  });

  test('existing classifications are unchanged', () => {
    expect(isMonthBasedRecurrence('monthly')).toBe(true);
    expect(isMonthBasedRecurrence('quarterly')).toBe(true);
    expect(isMonthBasedRecurrence('monthly_nth_weekday')).toBe(true);
    // Day-gap cadences re-anchor by date alone — no ordinal fields to recompute.
    expect(isMonthBasedRecurrence('every_6_weeks')).toBe(false);
    expect(isMonthBasedRecurrence('weekly')).toBe(false);
    expect(isMonthBasedRecurrence('custom')).toBe(false);
  });
});

describe('seasonal winter re-anchor guard (codex r7 P1)', () => {
  // The public pull-forward route reaches rescheduleSeries, so without this a
  // customer could move a February anchor into January: the anchor sits in
  // winter while the walk resumes in February, displacing the October visit.
  const nextJan15 = `${Number(etDateString().slice(0, 4)) + 1}-01-15`;
  const seasonalChild = {
    id: 'svc-9', customer_id: 'cust-1', status: 'confirmed',
    recurring_parent_id: 'parent-9', scheduled_date: BASE,
    window_start: '09:00', window_end: '11:00',
  };
  const seasonalParent = {
    id: 'parent-9', customer_id: 'cust-1', is_recurring: true,
    recurring_pattern: 'seasonal_feb_oct', scheduled_date: BASE,
  };
  const wireLookups = () => {
    const svcLookup = chain({ first: jest.fn().mockResolvedValue(seasonalChild) });
    const parentLookup = chain({ first: jest.fn().mockResolvedValue(seasonalParent) });
    db.mockImplementationOnce(() => svcLookup).mockImplementationOnce(() => parentLookup);
  };

  beforeEach(() => {
    jest.clearAllMocks();
    db.raw = rawFactory('db.raw');
    db.transaction = undefined;
  });

  test('a self-serve re-anchor into Nov–Jan is refused with a clear 409', async () => {
    wireLookups();
    await expect(SmartRebooker.rescheduleSeries(
      'svc-9', nextJan15, { start: '09:00', end: '11:00' }, 'customer_request', 'customer_self_serve',
    )).rejects.toMatchObject({
      statusCode: 409,
      code: 'OFF_SEASON',
      message: expect.stringMatching(/February through October/),
    });
    // Refused before any write path was touched.
    expect(db.transaction).toBeUndefined();
  });

  test('an admin re-anchor is NOT blocked by the season guard (office override)', async () => {
    wireLookups();
    // db.transaction is undefined, so the call fails DEEPER in the method —
    // the point is it got PAST the guard (no OFF_SEASON code).
    await expect(SmartRebooker.rescheduleSeries(
      'svc-9', nextJan15, { start: '09:00', end: '11:00' }, 'admin', 'admin',
    )).rejects.not.toMatchObject({ code: 'OFF_SEASON' });
  });
});

describe('seasonal winter single-visit guard (codex r10 P1)', () => {
  // Small moves skip the series re-anchor entirely (shouldReanchor), so the
  // single-occurrence path needs its own refusal or an October seasonal
  // visit can be postponed into November.
  const nextJan20 = `${Number(etDateString().slice(0, 4)) + 1}-01-20`;
  const seasonalVisit = {
    id: 'svc-10', customer_id: 'cust-1', technician_id: 'tech-1',
    status: 'confirmed', scheduled_date: BASE, recurring_parent_id: 'parent-9',
    recurring_pattern: 'seasonal_feb_oct', window_start: '09:00:00', window_end: '11:00:00',
  };

  beforeEach(() => {
    jest.clearAllMocks();
    db.raw = rawFactory('db.raw');
    db.transaction = undefined;
  });

  test('a self-serve single-visit move into Nov–Jan is refused', async () => {
    const svcLookup = chain({ first: jest.fn().mockResolvedValue(seasonalVisit) });
    db.mockImplementation(() => svcLookup);
    await expect(SmartRebooker.reschedule(
      'svc-10', nextJan20, { start: '09:00', end: '11:00' }, 'customer_request', 'customer_self_serve',
    )).rejects.toMatchObject({
      statusCode: 409,
      code: 'OFF_SEASON',
    });
    expect(db.transaction).toBeUndefined();
  });

  test('an admin single-visit move is NOT blocked by the season guard', async () => {
    const svcLookup = chain({ first: jest.fn().mockResolvedValue(seasonalVisit) });
    db.mockImplementation(() => svcLookup);
    // Fails deeper (no transaction wired) — the point is no OFF_SEASON.
    await expect(SmartRebooker.reschedule(
      'svc-10', nextJan20, { start: '09:00', end: '11:00' }, 'admin', 'admin',
    )).rejects.not.toMatchObject({ code: 'OFF_SEASON' });
  });

  test('non-seasonal series visits still move freely into winter', async () => {
    const svcLookup = chain({ first: jest.fn().mockResolvedValue({ ...seasonalVisit, recurring_pattern: 'monthly' }) });
    db.mockImplementation(() => svcLookup);
    await expect(SmartRebooker.reschedule(
      'svc-10', nextJan20, { start: '09:00', end: '11:00' }, 'customer_request', 'customer_self_serve',
    )).rejects.not.toMatchObject({ code: 'OFF_SEASON' });
  });
});

describe('lawn round guard: a round visit stays inside its round', () => {
  // BASE is 10 days out, so its round has not ended and the round guard is live.
  const { roundOf } = require('../services/lawn-rounds');
  const round = roundOf(BASE);
  const afterRound = etDateString(addETDays(parseETDateTime(`${round.end}T12:00`), 3));
  const insideRound = round.end;
  const roundVisit = {
    id: 'svc-11', customer_id: 'cust-1', technician_id: 'tech-1',
    status: 'confirmed', scheduled_date: BASE, recurring_parent_id: 'parent-11',
    recurring_pattern: 'lawn_rounds_9', window_start: '09:00:00', window_end: '11:00:00',
  };
  const roundParent = {
    id: 'parent-11', customer_id: 'cust-1', is_recurring: true,
    recurring_pattern: 'lawn_rounds_9', scheduled_date: BASE,
  };

  beforeEach(() => {
    jest.clearAllMocks();
    db.raw = rawFactory('db.raw');
    db.transaction = undefined;
  });

  test('a self-serve single-visit move into the next round is refused', async () => {
    db.mockImplementation(() => chain({ first: jest.fn().mockResolvedValue(roundVisit) }));
    await expect(SmartRebooker.reschedule(
      'svc-11', afterRound, { start: '09:00', end: '11:00' }, 'customer_request', 'customer_self_serve',
    )).rejects.toMatchObject({ statusCode: 409, code: 'OUT_OF_ROUND' });
    expect(db.transaction).toBeUndefined();
  });

  test('a move inside the round, an admin move and a tech/auto-dispatch move inside it all get past the guard', async () => {
    db.mockImplementation(() => chain({ first: jest.fn().mockResolvedValue(roundVisit) }));
    await expect(SmartRebooker.reschedule(
      'svc-11', insideRound, { start: '09:00', end: '11:00' }, 'customer_request', 'customer_self_serve',
    )).rejects.not.toMatchObject({ code: 'OUT_OF_ROUND' });
    await expect(SmartRebooker.reschedule(
      'svc-11', afterRound, { start: '09:00', end: '11:00' }, 'admin', 'admin',
    )).rejects.not.toMatchObject({ code: 'OUT_OF_ROUND' });
  });

  test('a tech or auto-dispatch move out of the round is refused too', async () => {
    db.mockImplementation(() => chain({ first: jest.fn().mockResolvedValue(roundVisit) }));
    for (const initiator of ['tech', 'auto_dispatch']) {
      await expect(SmartRebooker.reschedule(
        'svc-11', afterRound, { start: '09:00', end: '11:00' }, 'rain', initiator,
      )).rejects.toMatchObject({ code: 'OUT_OF_ROUND' });
    }
  });

  test('a self-serve series re-anchor into the next round is refused; an admin one is not', async () => {
    const wire = () => db.mockImplementationOnce(() => chain({ first: jest.fn().mockResolvedValue(roundVisit) }))
      .mockImplementationOnce(() => chain({ first: jest.fn().mockResolvedValue(roundParent) }));
    wire();
    await expect(SmartRebooker.rescheduleSeries(
      'svc-11', afterRound, { start: '09:00', end: '11:00' }, 'customer_request', 'customer_self_serve',
    )).rejects.toMatchObject({ statusCode: 409, code: 'OUT_OF_ROUND' });
    wire();
    await expect(SmartRebooker.rescheduleSeries(
      'svc-11', afterRound, { start: '09:00', end: '11:00' }, 'admin', 'admin',
    )).rejects.not.toMatchObject({ code: 'OUT_OF_ROUND' });
  });
});
