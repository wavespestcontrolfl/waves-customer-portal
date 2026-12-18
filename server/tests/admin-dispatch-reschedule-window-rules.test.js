/**
 * Dispatch reschedule — shared admin window rules at the route entry.
 *
 * POST /:serviceId/reschedule persisted any HH:MM-HH:MM the Day grid sent
 * (06:30 drops, pre-8am starts). The route now runs the window through
 * scheduling/window-rules.js BEFORE the rebooker and answers 422
 * INVALID_APPOINTMENT_WINDOW; the rebooker is never reached.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
jest.setTimeout(30000);

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../middleware/admin-auth', () => {
  const actual = jest.requireActual('../middleware/admin-auth');
  return {
    ...actual,
    adminAuthenticate: (req, _res, next) => {
      req.technician = { id: 'staff-1', role: 'admin' };
      req.technicianId = 'staff-1';
      req.techRole = 'admin';
      return next();
    },
  };
});
// The visit row the route resolves windows against (scheduled_services
// .first()); null = not found.
let mockVisitRow = null;
// Open members of the anchor's visit (visit-groups.openMembers → scheduled_services.select()); [] = none scripted.
let mockOpenMembers = [];
jest.mock('../models/db', () => {
  const chain = () => {
    const c = {};
    for (const m of ['where', 'whereIn', 'whereNull', 'whereNotNull', 'whereNotIn', 'leftJoin', 'join', 'orderBy', 'limit', 'update', 'insert']) c[m] = () => c;
    c.select = async () => mockOpenMembers;
    c.first = async () => mockVisitRow;
    c.then = (resolve) => Promise.resolve([]).then(resolve);
    return c;
  };
  const proxy = () => chain();
  proxy.transaction = async (cb) => cb(proxy);
  proxy.raw = () => ({});
  proxy.fn = { now: () => new Date() };
  proxy.schema = { hasTable: async () => true, hasColumn: async () => true };
  return proxy;
});
jest.mock('../services/rebooker', () => ({
  reschedule: jest.fn().mockResolvedValue({ success: true }),
  rescheduleSeries: jest.fn().mockResolvedValue({ success: true, rescheduledOccurrences: [] }),
  applyLiveMovePostCommitEffects: jest.fn(),
  collectiveMoveGateOn: () => process.env.GATE_ADMIN_COLLECTIVE_MOVE === 'true',
  previewSeriesMove: jest.fn().mockResolvedValue({ collective: true, movableCount: 4, occurrenceIds: ['o1', 'o2', 'o3', 'o4'], skippedCount: 0, exceptionCount: 0, conflictCount: 0 }),
}));
jest.mock('../routes/admin-schedule', () => ({
  sendRescheduleNoticeForVisit: jest.fn(async () => ({ sent: true, error: null })),
}));
jest.mock('../services/appointment-reminders', () => ({
  handleReschedule: jest.fn().mockResolvedValue({}),
}));

const express = require('express');
const SmartRebooker = require('../services/rebooker');
const router = require('../routes/admin-dispatch');
const { etDateString, addETDays } = require('../utils/datetime-et');

let server;
let baseUrl;
beforeAll((done) => {
  const app = express();
  app.use(express.json());
  app.use('/api/admin/dispatch', router);
  app.use((err, _req, res, _next) => res.status(err.statusCode || 500).json({ error: err.message }));
  server = app.listen(0, () => {
    baseUrl = `http://127.0.0.1:${server.address().port}`;
    done();
  });
});
afterAll((done) => { server.close(done); });

async function reschedule(body) {
  const res = await fetch(`${baseUrl}/api/admin/dispatch/00000000-0000-4000-8000-000000000001/reschedule`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ notifyCustomer: false, ...body }),
  });
  return { status: res.status, body: await res.json() };
}

const TARGET = etDateString(addETDays(new Date(), 7));

beforeEach(() => { jest.clearAllMocks(); mockVisitRow = null; mockOpenMembers = []; delete process.env.GATE_ADMIN_COLLECTIVE_MOVE; });

describe('collective disclosure contract (GATE_ADMIN_COLLECTIVE_MOVE)', () => {
  const recurringRow = () => ({ is_recurring: true, scheduled_date: etDateString(addETDays(new Date(), 2)), window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 60 });

  test('gate on: a this_only date move of a recurring visit without seriesAck is refused with the preview — nothing moves', async () => {
    process.env.GATE_ADMIN_COLLECTIVE_MOVE = 'true';
    mockVisitRow = recurringRow();
    const { status, body } = await reschedule({ newDate: TARGET, newWindow: { start: '09:00', end: '10:00' }, scope: 'this_only' });
    expect(status).toBe(409);
    expect(body.code).toBe('COLLECTIVE_MOVE_ACK_REQUIRED');
    expect(body.preview).toMatchObject({ movableCount: 4 });
    expect(body.error).toMatch(/3 later visit/);
    expect(SmartRebooker.reschedule).not.toHaveBeenCalled();
  });

  test('gate on: the same move WITH seriesAck reaches the rebooker (the choke point widens it server-side)', async () => {
    process.env.GATE_ADMIN_COLLECTIVE_MOVE = 'true';
    mockVisitRow = recurringRow();
    const { status } = await reschedule({ newDate: TARGET, newWindow: { start: '09:00', end: '10:00' }, scope: 'this_only', seriesAck: true, seriesAckIds: ['o4', 'o3', 'o2', 'o1'] });
    expect(status).toBe(200);
    expect(SmartRebooker.reschedule).toHaveBeenCalledTimes(1);
    expect(SmartRebooker.reschedule.mock.calls[0][5]).toMatchObject({ expectOccurrenceIds: ['o1', 'o2', 'o3', 'o4'], expectScope: 'series' });
  });

  test('gate on: an ack whose occurrence set no longer matches the plan (a cancel + an auto-extend since the preview — same count, different visits) is refused with the REFRESHED preview — nothing moves', async () => {
    process.env.GATE_ADMIN_COLLECTIVE_MOVE = 'true';
    mockVisitRow = recurringRow();
    const { status, body } = await reschedule({ newDate: TARGET, newWindow: { start: '09:00', end: '10:00' }, scope: 'this_only', seriesAck: true, seriesAckIds: ['o1', 'o2', 'o3', 'o9'] });
    expect(status).toBe(409);
    expect(body.code).toBe('COLLECTIVE_MOVE_ACK_REQUIRED');
    expect(body.error).toMatch(/changed since the preview/);
    expect(body.preview).toMatchObject({ movableCount: 4 });
    expect(SmartRebooker.reschedule).not.toHaveBeenCalled();
  });

  test('gate on: a GROUPED recurring anchor moves as one visit (seriesPolicy single) — never widened, no series ack owed (local audit r26)', async () => {
    process.env.GATE_ADMIN_COLLECTIVE_MOVE = 'true';
    mockVisitRow = { ...recurringRow(), visit_id: '11111111-1111-4111-8111-111111111111' };
    mockOpenMembers = [{ id: 'a', status: 'confirmed' }, { id: 'b', status: 'pending' }];
    const { status } = await reschedule({ newDate: TARGET, newWindow: { start: '09:00', end: '10:00' }, scope: 'this_only' });
    expect(status).toBe(200);
    expect(SmartRebooker.previewSeriesMove).not.toHaveBeenCalled();
    expect(SmartRebooker.reschedule).toHaveBeenCalledTimes(1);
    expect(SmartRebooker.reschedule.mock.calls[0][5]).toMatchObject({ seriesPolicy: 'single' });
    expect(SmartRebooker.reschedule.mock.calls[0][5]).not.toHaveProperty('expectOccurrenceIds');
    // the observed membership rides in the rebooker CAS (codex r24 P1): an anchor detached since misses instead of moving alone un-acked
    expect(SmartRebooker.reschedule.mock.calls[0][5].expect).toMatchObject({ visit_id: '11111111-1111-4111-8111-111111111111' });
    // an UNGROUPED recurring anchor keeps the disclosure contract (no seriesPolicy override)
    jest.clearAllMocks();
    mockVisitRow = { ...recurringRow(), visit_id: null };
    expect((await reschedule({ newDate: TARGET, newWindow: { start: '09:00', end: '10:00' }, scope: 'this_only' })).body.code).toBe('COLLECTIVE_MOVE_ACK_REQUIRED');
    // a visit_id with ONE live member is not grouped (the unit mover's own rule, local audit r30): the ack is still owed
    jest.clearAllMocks();
    mockVisitRow = { ...recurringRow(), visit_id: '11111111-1111-4111-8111-111111111111' };
    mockOpenMembers = [{ id: 'a', status: 'confirmed' }];
    expect((await reschedule({ newDate: TARGET, newWindow: { start: '09:00', end: '10:00' }, scope: 'this_only' })).body.code).toBe('COLLECTIVE_MOVE_ACK_REQUIRED');
    expect(SmartRebooker.reschedule).not.toHaveBeenCalled();
  });

  // Size rule (owner 2026-10-31, lawn_rounds_9 only): the rebooker's preview says `oneOff` for a short move
  // inside the round, so no acknowledgement is owed and the move reaches the rebooker as the single move it is.
  test('gate on: a lawn rounds one-off owes no series ack and reaches the rebooker with no occurrence set', async () => {
    process.env.GATE_ADMIN_COLLECTIVE_MOVE = 'true';
    mockVisitRow = recurringRow();
    SmartRebooker.previewSeriesMove.mockResolvedValueOnce({ collective: false, oneOff: true, movableCount: 0, conflictCount: 0 });
    const { status } = await reschedule({ newDate: TARGET, newWindow: { start: '09:00', end: '10:00' }, scope: 'this_only' });
    expect(status).toBe(200);
    expect(SmartRebooker.reschedule).toHaveBeenCalledTimes(1);
    expect(SmartRebooker.reschedule.mock.calls[0][5]).not.toHaveProperty('expectOccurrenceIds');
    // ... and the rebooker is asked to confirm that scope on the row it moves (SCOPE_CHANGED if the plan changed since).
    expect(SmartRebooker.reschedule.mock.calls[0][5]).toMatchObject({ expectScope: 'single' });
  });

  test('GET series-move-preview: `enabled` is false for a one-off and follows the gate otherwise', async () => {
    process.env.GATE_ADMIN_COLLECTIVE_MOVE = 'true';
    const get = async () => (await fetch(`${baseUrl}/api/admin/dispatch/00000000-0000-4000-8000-000000000001/series-move-preview?newDate=${TARGET}`)).json();
    SmartRebooker.previewSeriesMove.mockResolvedValueOnce({ collective: false, oneOff: true, movableCount: 0 });
    expect(await get()).toMatchObject({ collective: false, enabled: false });
    expect(await get()).toMatchObject({ collective: true, enabled: true, movableCount: 4 });
    delete process.env.GATE_ADMIN_COLLECTIVE_MOVE;
    expect(await get()).toMatchObject({ enabled: false });
  });

  test('the single customer notice for a grouped unit move quotes the STOP\'s landed start (visitMove.visitStart), not the tapped member\'s (codex #3609 r25 P1)', async () => {
    const { sendRescheduleNoticeForVisit } = require('../routes/admin-schedule');
    mockVisitRow = { ...recurringRow(), is_recurring: false, visit_id: '11111111-1111-4111-8111-111111111111' };
    SmartRebooker.reschedule.mockResolvedValueOnce({ success: true, visitMove: { visitId: 'v1', moved: ['a', 'b'], failed: [], unchanged: [], visitStart: '10:00' } });
    const { status } = await reschedule({ newDate: TARGET, newWindow: { start: '11:00', end: '12:00' }, scope: 'this_only', notifyCustomer: true });
    expect(status).toBe(200);
    // ...and recorded as STOP-WIDE copy, so the no-show detector treats it as
    // superseding every member's own promise rather than only the tapped
    // service's (codex P1, PR #4403 round 26).
    expect(sendRescheduleNoticeForVisit).toHaveBeenCalledWith(expect.any(String), TARGET, '10:00',
      expect.objectContaining({ stopWideFor: expect.any(String) }));
    // ungrouped: the requested start
    jest.clearAllMocks();
    mockVisitRow = { ...recurringRow(), is_recurring: false, visit_id: null };
    await reschedule({ newDate: TARGET, newWindow: { start: '11:00', end: '12:00' }, scope: 'this_only', notifyCustomer: true });
    expect(sendRescheduleNoticeForVisit).toHaveBeenCalledWith(expect.any(String), TARGET, '11:00',
      expect.objectContaining({ stopWideFor: null }));
  });

  test('a grouped move that only PARTLY succeeded texts nobody and returns a hard needsAttention (owner ruling 2026-08-30)', async () => {
    const { sendRescheduleNoticeForVisit } = require('../routes/admin-schedule');
    const AppointmentReminders = require('../services/appointment-reminders');
    mockVisitRow = { ...recurringRow(), is_recurring: false, visit_id: '11111111-1111-4111-8111-111111111111' };
    SmartRebooker.reschedule.mockResolvedValueOnce({ success: true, visitMove: { visitId: 'v1', moved: ['a'], failed: [{ id: 'b', reason: 'slot taken', code: 'SLOT_TAKEN' }], unchanged: [], visitStart: '11:00' }, warnings: ['1 grouped service(s) did not move'] });
    const { status, body } = await reschedule({ newDate: TARGET, newWindow: { start: '11:00', end: '12:00' }, scope: 'this_only', notifyCustomer: true });
    expect(status).toBe(200);
    expect(sendRescheduleNoticeForVisit).not.toHaveBeenCalled();
    expect(body.notificationSent).toBe(false);
    expect(body.needsAttention).toMatchObject({ code: 'VISIT_MOVE_INCOMPLETE', memberIds: ['b'] });
    expect(body.needsAttention.message).toMatch(/Only part of this stop finished moving/);
    // the reminder sync ran as a NON-notifying move (coverDueWindows false — the sweep owns the corrected text once the stop is whole)
    const syncCall = AppointmentReminders.handleReschedule.mock.calls[0];
    expect(syncCall && syncCall[2]).toMatchObject({ sendNotification: false, coverDueWindows: false });
  });

  test('gate on: a one-time visit needs no ack; gate off: a recurring visit needs none either', async () => {
    process.env.GATE_ADMIN_COLLECTIVE_MOVE = 'true';
    mockVisitRow = { ...recurringRow(), is_recurring: false };
    expect((await reschedule({ newDate: TARGET, newWindow: { start: '09:00', end: '10:00' } })).status).toBe(200);
    delete process.env.GATE_ADMIN_COLLECTIVE_MOVE;
    mockVisitRow = recurringRow();
    expect((await reschedule({ newDate: TARGET, newWindow: { start: '09:00', end: '10:00' } })).status).toBe(200);
    expect(SmartRebooker.reschedule).toHaveBeenCalledTimes(2);
  });
});

test('a 06:30 drop is refused with 422 INVALID_APPOINTMENT_WINDOW before the rebooker runs', async () => {
  const { status, body } = await reschedule({ newDate: TARGET, newWindow: '06:30-07:30' });
  expect(status).toBe(422);
  expect(body.code).toBe('INVALID_APPOINTMENT_WINDOW');
  expect(body.error).toMatch(/on the hour/);
  expect(SmartRebooker.reschedule).not.toHaveBeenCalled();
});

test('a pre-8am on-the-hour window reaches the rebooker (no day-start floor); a series-scope half-hour window is refused', async () => {
  let r = await reschedule({ newDate: TARGET, newWindow: { start: '07:00', end: '08:00' } });
  expect(r.status).toBe(200);
  expect(SmartRebooker.reschedule).toHaveBeenCalledTimes(1);
  r = await reschedule({ newDate: TARGET, newWindow: '09:30-10:30', scope: 'series' });
  expect(r.status).toBe(422);
  expect(SmartRebooker.rescheduleSeries).not.toHaveBeenCalled();
});

test('an on-the-hour window opts into the same staff arrival check for a one-off move', async () => {
  const { status } = await reschedule({ newDate: TARGET, newWindow: '09:00-10:00' });
  expect(status).toBe(200);
  expect(SmartRebooker.reschedule).toHaveBeenCalledTimes(1);
  expect(SmartRebooker.reschedule.mock.calls[0][5]).toMatchObject({ overlapAdvisory: true, adminWindowRules: true });
});

// Save road buy: an admin's move hands the rebooker its staff user as the
// road-time spender (single and series); the rebooker buys before its transaction.
test('an admin move carries the staff spender to the rebooker, single and series', async () => {
  await reschedule({ newDate: TARGET, newWindow: '09:00-10:00' });
  expect(SmartRebooker.reschedule.mock.calls[0][5]).toMatchObject({ roadSpender: 'staff-1' });
  await reschedule({ newDate: TARGET, newWindow: '09:00-10:00', scope: 'series' });
  expect(SmartRebooker.rescheduleSeries.mock.calls[0][5]).toMatchObject({ roadSpender: 'staff-1' });
});

test('a SUPPLIED but malformed window (truncated range / end-only object / {}) is 422, never a silent date-only move', async () => {
  for (const bad of ['09:00-', '9am-10am', { end: '10:00' }, {}]) {
    const { status, body } = await reschedule({ newDate: TARGET, newWindow: bad });
    expect(status).toBe(422);
    expect(body.code).toBe('INVALID_APPOINTMENT_WINDOW');
  }
  expect(SmartRebooker.reschedule).not.toHaveBeenCalled();
});

test('an absent / null / empty window is a date-only move and reaches the rebooker', async () => {
  for (const none of [undefined, null, '']) {
    const { status } = await reschedule({ newDate: TARGET, newWindow: none });
    expect(status).toBe(200);
  }
  expect(SmartRebooker.reschedule).toHaveBeenCalledTimes(3);
});

test('expectVisit (Edit appointment, "move all of them together") pins the stop the operator was shown; a malformed one is 400 before the rebooker', async () => {
  const shown = { id: 'visit-1', memberIds: ['00000000-0000-4000-8000-000000000001', 'sibling-1'], liveCount: 2 };
  const { status } = await reschedule({ newDate: TARGET, newWindow: '09:00-10:00', expectVisit: shown });
  expect(status).toBe(200);
  const options = SmartRebooker.reschedule.mock.calls[0][5];
  expect(options.expect).toMatchObject({ visit_id: 'visit-1' });
  expect(options.expectGroupedVisit).toBe(true);
  expect(options.expectVisitMembership).toEqual(shown);
  for (const bad of ['visit-1', { id: 'visit-1' }, { id: 'visit-1', memberIds: [] }, { id: '', memberIds: ['a'] }, { id: 'visit-1', memberIds: ['a'], liveCount: 'two' }]) {
    const refused = await reschedule({ newDate: TARGET, newWindow: '09:00-10:00', expectVisit: bad });
    expect(refused.status).toBe(400);
  }
  expect(SmartRebooker.reschedule).toHaveBeenCalledTimes(1);
  // No expectVisit: no membership pin (every other caller is unchanged).
  await reschedule({ newDate: TARGET, newWindow: '09:00-10:00' });
  expect(SmartRebooker.reschedule.mock.calls[1][5].expectVisitMembership).toBeUndefined();
  expect(SmartRebooker.reschedule.mock.calls[1][5].expectGroupedVisit).toBeUndefined();
});

test('an expectVisit request that finds the stop already at the target texts nobody; other callers are unchanged', async () => {
  const { sendRescheduleNoticeForVisit } = require('../routes/admin-schedule');
  const AppointmentReminders = require('../services/appointment-reminders');
  const shown = { id: 'visit-1', memberIds: ['00000000-0000-4000-8000-000000000001', 'sibling-1'], liveCount: 2 };
  const noop = { success: true, visitMove: { visitId: 'visit-1', moved: [], failed: [], alreadyAtTarget: true, unchanged: shown.memberIds } };
  SmartRebooker.reschedule.mockResolvedValue(noop);
  const repeated = await reschedule({ newDate: TARGET, newWindow: '09:00-10:00', notifyCustomer: true, expectVisit: shown });
  expect(repeated.status).toBe(200);
  expect(repeated.body).toMatchObject({ notificationSent: false, notificationSkipped: 'already_at_target' });
  expect(sendRescheduleNoticeForVisit).not.toHaveBeenCalled();
  // The reminder sync is told no notice follows.
  const syncOptions = AppointmentReminders.handleReschedule.mock.calls.map((c) => c[2] || {});
  expect(syncOptions.every((o) => o.coverDueWindows !== true)).toBe(true);
  // A first move through the same request shape still texts.
  SmartRebooker.reschedule.mockResolvedValue({ success: true, visitMove: { visitId: 'visit-1', moved: shown.memberIds, failed: [], visitStart: '09:00' } });
  const first = await reschedule({ newDate: TARGET, newWindow: '09:00-10:00', notifyCustomer: true, expectVisit: shown });
  expect(first.body.notificationSent).toBe(true);
  expect(sendRescheduleNoticeForVisit).toHaveBeenCalledTimes(1);
  // No expectVisit (the board, Quick Move): a no-op keeps its existing behavior.
  SmartRebooker.reschedule.mockResolvedValue(noop);
  await reschedule({ newDate: TARGET, newWindow: '09:00-10:00', notifyCustomer: true });
  expect(sendRescheduleNoticeForVisit).toHaveBeenCalledTimes(2);
  SmartRebooker.reschedule.mockResolvedValue({ success: true });
});

test('keepSlot (a technician-only change on a shared stop): the stored window is not re-validated, every service keeps its status, and the silent reminder sync still runs', async () => {
  const { planVisitMoveForStaff, runPlannedVisitMove } = require('../routes/admin-dispatch');
  const AppointmentReminders = require('../services/appointment-reminders');
  // An existing off-hour stop: a date-only move through the route refuses it...
  mockVisitRow = { id: 'svc-1', scheduled_date: TARGET, window_start: '06:30:00', window_end: '07:30:00', estimated_duration_minutes: 60, visit_id: 'visit-1', is_recurring: false, active: true };
  expect((await reschedule({ newDate: TARGET })).status).toBe(422);
  // ...but the reassignment keeps the slot as it is.
  const actor = { techRole: 'admin', technicianId: 'staff-1' };
  const planned = await planVisitMoveForStaff({ serviceId: 'svc-1', newDate: TARGET, notifyCustomer: false, body: { technicianId: 'tech-2' }, actor, sourceSurface: 'edit_modal', keepSlot: true });
  expect(planned.plan).toMatchObject({ effectiveWindow: null });
  expect(planned.plan.rescheduleOptions).toMatchObject({ adminWindowRules: false, keepStatus: true, allowLive: false, technicianId: 'tech-2', sourceSurface: 'edit_modal' });
  SmartRebooker.reschedule.mockResolvedValue({ success: true, visitMove: { visitId: 'visit-1', moved: ['svc-1', 'svc-2'], failed: [] } });
  AppointmentReminders.handleReschedule.mockClear();
  const out = await runPlannedVisitMove({ plan: planned.plan, serviceId: 'svc-1', newDate: TARGET, notifyCustomer: false, actor });
  expect(out.status).toBe(200);
  // The sync releases the unit mover's reminder hold and, with no text
  // going out, keeps a pending creation confirmation pending.
  expect(AppointmentReminders.handleReschedule).toHaveBeenCalledTimes(1);
  expect(AppointmentReminders.handleReschedule.mock.calls[0][2]).toMatchObject({ sendNotification: false, keepPendingConfirmation: true, coverDueWindows: false });
  expect(AppointmentReminders.handleReschedule.mock.calls[0][2].preserveMoveHold).toBeUndefined();
  // The ordinary route move does not carry keepStatus.
  await reschedule({ newDate: TARGET, newWindow: '09:00-10:00' });
  expect(SmartRebooker.reschedule.mock.calls.at(-1)[5].keepStatus).toBeUndefined();
  SmartRebooker.reschedule.mockResolvedValue({ success: true });
});

describe('window resolved against the CURRENT visit row', () => {
  test("{ start } on a 2-hour visit derives and validates the REAL end: 19:00 → 19:00-21:00 is refused (never 19:00-11:00)", async () => {
    mockVisitRow = { window_start: '09:00:00', window_end: '11:00:00', estimated_duration_minutes: null };
    const { status, body } = await reschedule({ newDate: TARGET, newWindow: { start: '19:00' } });
    expect(status).toBe(422);
    expect(body.error).toMatch(/end by 20:00/);
    expect(SmartRebooker.reschedule).not.toHaveBeenCalled();
  });

  test('{ start } submits the derived end explicitly to the rebooker', async () => {
    mockVisitRow = { window_start: '09:00:00', window_end: '11:00:00', estimated_duration_minutes: null };
    const { status } = await reschedule({ newDate: TARGET, newWindow: { start: '10:00' } });
    expect(status).toBe(200);
    expect(SmartRebooker.reschedule).toHaveBeenCalledWith(
      expect.any(String), TARGET, { start: '10:00', end: '12:00' }, 'admin', 'admin', expect.any(Object),
    );
  });

  test('{ start } falls back to estimated_duration_minutes; with no derivable duration an explicit end is required (422)', async () => {
    mockVisitRow = { window_start: '09:00:00', window_end: null, estimated_duration_minutes: 90 };
    let r = await reschedule({ newDate: TARGET, newWindow: { start: '10:00' } });
    expect(r.status).toBe(200);
    expect(SmartRebooker.reschedule.mock.calls[0][2]).toEqual({ start: '10:00', end: '11:30' });
    mockVisitRow = { window_start: null, window_end: null, estimated_duration_minutes: null };
    r = await reschedule({ newDate: TARGET, newWindow: { start: '10:00' } });
    expect(r.status).toBe(422);
    expect(r.body.error).toMatch(/explicit end/);
  });

  test('date-only move: a 07:00 stored window rides along (no day-start floor); a windowless row still moves', async () => {
    mockVisitRow = { window_start: '07:00:00', window_end: '08:00:00' };
    let r = await reschedule({ newDate: TARGET });
    expect(r.status).toBe(200);
    r = await reschedule({ newDate: TARGET, scope: 'series' });
    expect(r.status).toBe(200);
    expect(SmartRebooker.reschedule).toHaveBeenCalledTimes(1);
    expect(SmartRebooker.rescheduleSeries).toHaveBeenCalledTimes(1);
    mockVisitRow = { window_start: null, window_end: null };
    r = await reschedule({ newDate: TARGET });
    expect(r.status).toBe(200);
    expect(SmartRebooker.reschedule).toHaveBeenCalledTimes(2);
  });
});

test('date-only move of a 19:00 end-less 120-min row is refused (19:00-21:00), a 60-min one reaches the rebooker', async () => {
  mockVisitRow = { window_start: '19:00:00', window_end: null, estimated_duration_minutes: 120 };
  let r = await reschedule({ newDate: TARGET });
  expect(r.status).toBe(422);
  expect(r.body.error).toMatch(/end by 20:00/);
  mockVisitRow = { window_start: '19:00:00', window_end: null, estimated_duration_minutes: 60 };
  r = await reschedule({ newDate: TARGET });
  expect(r.status).toBe(200);
  expect(SmartRebooker.reschedule).toHaveBeenCalledTimes(1);
});

test('series scope hands the RAW window to the rebooker with adminWindowRules so each occurrence derives + validates its own window', async () => {
  mockVisitRow = { window_start: '09:00:00', window_end: '11:00:00', estimated_duration_minutes: null };
  const { status } = await reschedule({ newDate: TARGET, newWindow: { start: '10:00' }, scope: 'series' });
  expect(status).toBe(200);
  expect(SmartRebooker.rescheduleSeries).toHaveBeenCalledWith(
    expect.any(String), TARGET, { start: '10:00' }, 'admin', 'admin', {
      allowLive: true,
      actorId: 'staff-1',
      adminWindowRules: true,
      // The route owns one route-quality Set across the rebooker and the
      // series effects (codex #4295 r2 P2).
      qualityDates: expect.any(Set),
      sourceSurface: 'dispatch_board',
      // The office's "customer asked for this time" box (day-only promise): off when the request sends none.
      customerAskedTime: false,
      notifyRequested: false,
      // Staff surface — occupancy clashes commit with a warning (owner
      // ruling 2026-08-25, rebooker.overlapAdvisory).
      overlapAdvisory: true,
      // Save road buy: the admin's staff id; the rebooker buys road times with it.
      roadSpender: 'staff-1',
      // The anchor state this route's window resolution read, pinned through
      // the series writer's existing expectAnchor fence.
      expectAnchor: { window_start: '09:00:00', window_end: '11:00:00', estimated_duration_minutes: null },
    },
  );
});

test('an explicit newWindow: null on a WINDOWLESS row is a 200 date-only move (the Day grid bulk move shape)', async () => {
  mockVisitRow = { window_start: null, window_end: null, estimated_duration_minutes: null };
  const { status } = await reschedule({ newDate: TARGET, newWindow: null });
  expect(status).toBe(200);
  expect(SmartRebooker.reschedule).toHaveBeenCalledWith(expect.any(String), TARGET, null, 'admin', 'admin', expect.any(Object));
});

describe('the resolved window is fenced by the rebooker CAS (options.expect)', () => {
  // resolveRescheduleWindow reads and validates the row OUTSIDE the rebooker's
  // transaction, and the rebooker's own CAS pins status + tracker state (plus
  // its own null-end duration) — not the fields this resolution derived from.
  // The route now feeds those fields into the rebooker's existing
  // options.expect predicate, so a concurrent resize/window edit makes the
  // UPDATE miss and surfaces the existing changed-concurrently 409.
  const ROW = {
    scheduled_date: '2026-08-01', window_start: '19:00:00', window_end: null,
    estimated_duration_minutes: 60,
  };

  // Stand-in for the rebooker's CAS: the UPDATE matches only if every
  // options.expect field still equals the row at commit time.
  function casRebooker(rowAtCommit) {
    return jest.fn(async (_id, _date, _win, _reason, _by, options = {}) => {
      const pin = options.expect || {};
      const matched = Object.entries(pin).every(([col, val]) => (rowAtCommit[col] ?? null) === val);
      if (!matched) {
        throw Object.assign(new Error('Cannot reschedule — job transitioned to a non-reschedulable state concurrently'), { statusCode: 409 });
      }
      return { success: true };
    });
  }

  test('a start-only move pins the date, window and the duration its end was derived from', async () => {
    mockVisitRow = { ...ROW };
    const { status } = await reschedule({ newDate: TARGET, newWindow: { start: '09:00' } });
    expect(status).toBe(200);
    expect(SmartRebooker.reschedule.mock.calls[0][5]).toMatchObject({
      expect: {
        scheduled_date: '2026-08-01', window_start: '19:00:00', window_end: null,
        estimated_duration_minutes: 60,
      },
    });
  });

  test('a DATE-ONLY move pins the stored window it validated', async () => {
    mockVisitRow = { ...ROW, window_start: '09:00:00', window_end: '10:00:00' };
    const { status } = await reschedule({ newDate: TARGET, newWindow: null });
    expect(status).toBe(200);
    expect(SmartRebooker.reschedule.mock.calls[0][5]).toMatchObject({
      expect: {
        scheduled_date: '2026-08-01', window_start: '09:00:00', window_end: '10:00:00',
        estimated_duration_minutes: 60,
      },
    });
  });

  test('a concurrent DURATION change between the resolve and the CAS is a 409 — nothing moved', async () => {
    mockVisitRow = { ...ROW };
    // The row was resized to 120 minutes after this route read it: the 09:00
    // end it derived (10:00) is stale.
    SmartRebooker.reschedule.mockImplementation(casRebooker({ ...ROW, estimated_duration_minutes: 120 }));
    const { status, body } = await reschedule({ newDate: TARGET, newWindow: { start: '09:00' } });
    expect(status).toBe(409);
    expect(body.error).toMatch(/concurrently/);
  });

  test('a concurrent WINDOW edit between the resolve and the CAS is a 409 too', async () => {
    mockVisitRow = { ...ROW, window_start: '09:00:00', window_end: '10:00:00' };
    SmartRebooker.reschedule.mockImplementation(casRebooker({ ...ROW, window_start: '07:00:00', window_end: '08:00:00' }));
    const { status } = await reschedule({ newDate: TARGET, newWindow: null });
    expect(status).toBe(409);
  });

  test('an UNCHANGED row moves normally through the same predicate', async () => {
    mockVisitRow = { ...ROW };
    SmartRebooker.reschedule.mockImplementation(casRebooker({ ...ROW }));
    const { status } = await reschedule({ newDate: TARGET, newWindow: { start: '09:00' } });
    expect(status).toBe(200);
  });

  test('a FULL explicit window derives nothing stored but still pins the OBSERVED anchor', async () => {
    mockVisitRow = { ...ROW };
    const { status } = await reschedule({ newDate: TARGET, newWindow: '09:00-10:00' });
    expect(status).toBe(200);
    // It derived nothing stored, but the move still pins the anchor it
    // OBSERVED (ensureObservedAnchor): the series path needs the observed
    // date to tell a round trip from a stale retry (codex #3562 r18 P2).
    expect(SmartRebooker.reschedule.mock.calls[0][5].expect).toMatchObject({ scheduled_date: '2026-08-01', window_start: '19:00:00' });
  });
});
