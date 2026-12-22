/**
 * Admin schedule writers honor the occupancy contract
 * (services/scheduling/occupancy.js ORDERING CONTRACT):
 *
 *   - PUT /:id/update-details date/window move takes the rung-1 date lock
 *     as the trx's first lock and runs the tech-blind global probe on the
 *     LOCKED row.
 *   - POST / (admin create) takes rung 1 before the comms lock and probes
 *     before the parent insert.
 *   - A recurring POST locks the parent AND every generated child/booster
 *     date (sorted, first statements of the trx) and probes each timed
 *     generated row before inserting it.
 *   - PUT /:id/update-details recurrence paths (cadence rewrite moves,
 *     make-recurring spawn, visit-count top-up) lock the parent's date AND
 *     every destination date up front (sorted) and probe each timed row
 *     before its write.
 *   - Terminal rows (record corrections) are not occupancy and skip the probe.
 *   - The moving row excludes itself; cancelled + completed don't occupy.
 *
 * A probe HIT is ADVISORY (owner ruling 2026-08-25 — conflicts must not
 * block an admin save): the save COMMITS and the response carries a
 * `warnings` entry naming the clashing date. Locks + probes still run —
 * only the abort is gone; the customer self-booking / rebooker / public
 * reschedule writers keep their hard blocks.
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
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/dispatch-assignment', () => ({
  ...jest.requireActual('../services/dispatch-assignment'),
  assignDispatchJob: jest.fn(),
  emitDispatchJobUpdate: jest.fn(),
}));
jest.mock('../services/scheduling/occupancy', () => {
  const actual = jest.requireActual('../services/scheduling/occupancy');
  const mocked = {
    ...actual,
    acquireOccupancyLock: jest.fn().mockResolvedValue(undefined),
    findConflictingVisits: jest.fn().mockResolvedValue([]),
  };
  // Mirrors the real helper's dedup + ascending order, routed through the
  // mocked single-date lock so callOrder sees every date.
  mocked.acquireOccupancyLocks = jest.fn(async (trx, dates) => {
    const sorted = [...new Set((dates || []).filter(Boolean).map((d) => String(d).split('T')[0]))].sort();
    for (const d of sorted) await mocked.acquireOccupancyLock(trx, d);
  });
  return mocked;
});
jest.mock('../utils/customer-comms-lock', () => ({
  lockCustomerComms: jest.fn().mockResolvedValue(undefined),
  // The bare-connection plan sync re-enters under this wrapper (rung 6).
  withCustomerCommsLock: jest.fn(async (db, customerId, fn) => db.transaction(async (trx) => fn(trx))),
}));
jest.mock('../sockets', () => ({
  getIo: jest.fn(() => ({ to: jest.fn(() => ({ emit: jest.fn() })) })),
}));

const db = require('../models/db');
// The call-created follow-up shift (post-save, shared helper) probes ITS
// children's destination occupancy through the same boundary this suite
// spies on; it is not the parent gate under test here — mocked out, as the
// rebooker harnesses do.
jest.mock('../services/call-booking-catalog', () => ({
  ...jest.requireActual('../services/call-booking-catalog'),
  shiftCallFollowUpsForParentMove: jest.fn().mockResolvedValue(0),
}));
const { acquireOccupancyLock, acquireOccupancyLocks, findConflictingVisits } = require('../services/scheduling/occupancy');
const { lockCustomerComms } = require('../utils/customer-comms-lock');
const express = require('express');
const adminScheduleRouter = require('../routes/admin-schedule');

const SVC = {
  id: 'svc-1',
  customer_id: 'cust-1',
  scheduled_date: '2099-07-01',
  day: '2099-07-01', // to_char projection used by the shared tech-day fence
  window_start: '09:00:00',
  window_end: '10:00:00',
  status: 'confirmed',
  technician_id: null,
  service_type: 'General Pest Control',
  estimated_duration_minutes: 60,
};

// Permissive knex-ish chain: every query resolves to the given row/rows so
// the route can run up to the occupancy probe without a scripted queue.
function chain(row) {
  const builder = {};
  const self = () => builder;
  for (const m of ['where', 'whereIn', 'whereNotIn', 'whereNull', 'whereNotNull', 'whereRaw', 'orWhereRaw', 'orderBy', 'orderByRaw', 'limit', 'select', 'forUpdate', 'returning', 'leftJoin', 'join', 'groupBy', 'distinct', 'andWhere', 'orWhere', 'modify', 'clone']) {
    builder[m] = jest.fn(self);
  }
  builder.first = jest.fn().mockResolvedValue(row);
  builder.pluck = jest.fn().mockResolvedValue([]);
  builder.count = jest.fn().mockResolvedValue([{ count: '0' }]);
  builder.update = jest.fn().mockResolvedValue(1);
  builder.insert = jest.fn(() => ({ returning: jest.fn().mockResolvedValue([{ ...SVC, id: 'new-1' }]), onConflict: jest.fn(() => ({ ignore: jest.fn().mockResolvedValue([]) })) }));
  builder.del = jest.fn().mockResolvedValue(0);
  builder.delete = jest.fn().mockResolvedValue(0);
  // The create parent now runs the booking stamping contract, which
  // refuses a column map without source_action (attribution must land
  // somewhere) — model the real table's provenance column.
  builder.columnInfo = jest.fn().mockResolvedValue({ source_action: {} });
  builder.then = (resolve, reject) => Promise.resolve(row === undefined ? [] : [row]).then(resolve, reject);
  return builder;
}

let server;
let baseUrl;
beforeAll((done) => {
  const app = express();
  app.use(express.json());
  app.use('/api/admin/schedule', adminScheduleRouter);
  app.use((err, _req, res, _next) => res.status(err.statusCode || 500).json({ error: err.message, code: err.code }));
  server = app.listen(0, () => {
    baseUrl = `http://127.0.0.1:${server.address().port}`;
    done();
  });
});
afterAll((done) => { server.close(done); });

const callOrder = [];
let trx;
beforeEach(() => {
  jest.clearAllMocks();
  callOrder.length = 0;
  findConflictingVisits.mockResolvedValue([]);
  acquireOccupancyLock.mockImplementation(async (_t, date) => { callOrder.push(`occupancy:${date}`); });
  lockCustomerComms.mockImplementation(async () => { callOrder.push('comms'); });
  db.raw = jest.fn((sql, bindings) => ({ sql, bindings }));
  db.fn = { now: jest.fn(() => 'now()') };
  db.mockImplementation((table) => chain(table === 'scheduled_services' ? { ...SVC } : (table === 'customers' ? { id: 'cust-1', first_name: 'Test', last_name: 'Customer', phone: null, email: null } : undefined)));
  trx = jest.fn((table) => chain(table === 'scheduled_services' ? { ...SVC } : (table === 'customers' ? { id: 'cust-1' } : undefined)));
  trx.raw = jest.fn(async (sql, bindings) => {
    callOrder.push(bindings?.[0] === 'slot-reserve' ? `techday:${bindings[1]}` : `raw:${String(sql).slice(0, 40)}`);
    return { sql, bindings, rows: [] };
  });
  trx.fn = { now: jest.fn(() => 'now()') };
  trx.transaction = jest.fn(async (cb) => cb(trx));
  trx.commit = jest.fn();
  trx.rollback = jest.fn();
  db.transaction = jest.fn(async (cb) => cb(trx));
});

async function put(id, body) {
  const res = await fetch(`${baseUrl}/api/admin/schedule/${id}/update-details`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

async function post(body) {
  const res = await fetch(`${baseUrl}/api/admin/schedule`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

describe('PUT /:id/update-details — date/window move', () => {
  test('takes the rung-1 date lock on the TARGET date first, probes globally, and on a hit does NOT refuse the save', async () => {
    findConflictingVisits.mockResolvedValueOnce([{ id: 'svc-other', window_start: '10:00:00', window_end: '11:00:00' }]);

    const { status } = await put('svc-1', { scheduledDate: '2099-07-03', windowStart: '10:00' });

    // The overlap no longer refuses the save. (A full date move can't reach
    // 200 under this file's permissive mocks — the tech-day fence
    // revalidation trips first — so "not 409" is the strongest status
    // assertion here; the committed-with-warning shape is asserted on the
    // window-only move below.)
    expect(status).not.toBe(409);
    // Rung 1 keyed off the requested date, BEFORE the comms lock (rung 6).
    expect(acquireOccupancyLock).toHaveBeenCalledWith(trx, '2099-07-03');
    expect(callOrder.indexOf('occupancy:2099-07-03')).toBeLessThan(callOrder.indexOf('comms'));
    // Probe ran on the same trx, for the moved date/window, excluding the
    // moving row, with the rebooker's status exclusions.
    expect(findConflictingVisits).toHaveBeenCalledWith(expect.objectContaining({
      db: trx,
      date: '2099-07-03',
      windowStart: '10:00',
      windowEnd: '11:00',
      excludeServiceIds: ['svc-1'],
      excludeStatuses: ['cancelled', 'completed', 'skipped', 'no_show', 'rescheduled'],
    }));
  });

  test('a window-only move onto an occupied slot COMMITS and returns a warning naming the date', async () => {
    findConflictingVisits.mockResolvedValueOnce([{ id: 'svc-other' }]);

    const { status, body } = await put('svc-1', { windowStart: '13:00' });

    expect(status).toBe(200);
    expect(body.warnings).toEqual([expect.stringContaining('Jul 1, 2099')]);
  });

  test('a clean window-only move carries no warnings key', async () => {
    const { status, body } = await put('svc-1', { windowStart: '13:00' });
    expect(status).toBe(200);
    expect(body.warnings).toBeUndefined();
  });

  test('window-only edit keys rung 1 off the row\'s own date, derives the end from the duration, and persists that end', async () => {
    const updateCalls = [];
    trx.mockImplementation((table) => {
      const c = chain(table === 'scheduled_services' ? { ...SVC } : undefined);
      if (table === 'scheduled_services') c.update = jest.fn(async (data) => { updateCalls.push(data); return 1; });
      return c;
    });

    await put('svc-1', { windowStart: '13:00' });

    expect(acquireOccupancyLock).toHaveBeenCalledWith(trx, '2099-07-01');
    expect(findConflictingVisits).toHaveBeenCalledWith(expect.objectContaining({
      date: '2099-07-01',
      windowStart: '13:00',
      windowEnd: '14:00',
      excludeServiceIds: ['svc-1'],
    }));
    // The probed block is what gets stored — never 13:00 with the stale 10:00 end.
    const rowUpdate = updateCalls.find((d) => d && d.window_start === '13:00');
    expect(rowUpdate).toBeTruthy();
    expect(rowUpdate.window_end).toBe('14:00');
  });

  test('an end at/before the start never persists — the shared window validator refuses it (422) before the transaction', async () => {
    const updateCalls = [];
    trx.mockImplementation((table) => {
      const c = chain(table === 'scheduled_services' ? { ...SVC } : undefined);
      if (table === 'scheduled_services') c.update = jest.fn(async (data) => { updateCalls.push(data); return 1; });
      return c;
    });

    // An end-only edit is validated against the STORED start
    // (scheduling/window-rules.js, fail closed): 08:00 on a 09:00 start is
    // refused outright rather than silently healed, so nothing is probed
    // and nothing lands.
    const { status, body } = await put('svc-1', { windowEnd: '08:00' });

    expect(status).toBe(422);
    expect(body.code).toBe('INVALID_APPOINTMENT_WINDOW');
    expect(findConflictingVisits).not.toHaveBeenCalled();
    expect(updateCalls.find((d) => d && d.window_end !== undefined)).toBeUndefined();
  });

  test('a duration-only edit on an end-less row widens occupancy — locks and probes', async () => {
    trx.mockImplementation((table) => chain(table === 'scheduled_services' ? { ...SVC, window_end: null } : undefined));

    await put('svc-1', { estimatedDuration: 120 });

    expect(acquireOccupancyLock).toHaveBeenCalledWith(trx, '2099-07-01');
    expect(findConflictingVisits).toHaveBeenCalledWith(expect.objectContaining({
      date: '2099-07-01',
      windowStart: '09:00',
      windowEnd: '11:00',
      excludeServiceIds: ['svc-1'],
    }));
  });

  test('no conflict → the move is not refused by the gate', async () => {
    const { status } = await put('svc-1', { scheduledDate: '2099-07-03', windowStart: '10:00' });
    expect(status).not.toBe(409);
    expect(findConflictingVisits).toHaveBeenCalledTimes(1);
  });

  test('a terminal row (record correction) never probes occupancy', async () => {
    trx.mockImplementation((table) => chain(table === 'scheduled_services' ? { ...SVC, status: 'completed' } : undefined));

    const { status } = await put('svc-1', { scheduledDate: '2099-07-03', windowStart: '10:00' });

    expect(status).not.toBe(409);
    expect(findConflictingVisits).not.toHaveBeenCalled();
  });

  test('echoed-but-unchanged date/window/duration (mobile modal re-save) does NOT probe', async () => {
    findConflictingVisits.mockResolvedValue([{ id: 'svc-other' }]);

    const { status } = await put('svc-1', {
      notes: 'updated notes', scheduledDate: '2099-07-01', windowStart: '09:00', windowEnd: '10:00', estimatedDuration: 60,
    });

    expect(status).not.toBe(409);
    expect(findConflictingVisits).not.toHaveBeenCalled();
  });

  test('an edit that touches neither date nor window takes no date lock', async () => {
    await put('svc-1', { notes: 'gate code 1234' });
    expect(acquireOccupancyLock).not.toHaveBeenCalled();
    expect(findConflictingVisits).not.toHaveBeenCalled();
  });
});

describe('PUT /:id/update-details — arrival warnings for partial route edits', () => {
  const savedGate = process.env.GATE_ADMIN_ARRIVAL_WINDOWS;
  afterEach(() => {
    if (savedGate === undefined) delete process.env.GATE_ADMIN_ARRIVAL_WINDOWS;
    else process.env.GATE_ADMIN_ARRIVAL_WINDOWS = savedGate;
  });

  test.each([
    { technicianId: '00000000-0000-4000-8000-000000000002' },
    { routeOrder: 2 },
  ])('a route-only edit %j commits with the route warning under the date lock', async (change) => {
    process.env.GATE_ADMIN_ARRIVAL_WINDOWS = 'true';
    const row = { ...SVC };
    // Save-time eligibility (tech-out P1) now reads the technicians table
    // directly from the route, ahead of the (mocked-out) assignDispatchJob
    // in this suite — an active, field-dispatchable row for whichever tech
    // is posted, same as every other table this permissive chain answers.
    trx.mockImplementation((table) => {
      if (table === 'technicians') {
        return chain({ id: '00000000-0000-4000-8000-000000000002', name: 'Route Tech', employment_status: 'active', field_dispatchable: true, active: true });
      }
      return chain(table === 'scheduled_services' ? { ...row } : undefined);
    });
    require('../services/dispatch-assignment').assignDispatchJob.mockImplementation(async ({ technicianId }) => {
      row.technician_id = technicianId;
      return { changed: true };
    });
    const warning = 'The route cannot keep every promised arrival window.';
    findConflictingVisits.mockResolvedValue([{ id: SVC.id, warning }]);

    const { status, body } = await put(SVC.id, change);

    expect(status).toBe(200);
    expect(body.warnings).toEqual([warning]);
    expect(acquireOccupancyLock).toHaveBeenCalledWith(trx, SVC.scheduled_date);
    expect(callOrder.indexOf(`occupancy:${SVC.scheduled_date}`)).toBeLessThan(callOrder.indexOf('comms'));
    expect(findConflictingVisits).toHaveBeenCalledWith(expect.objectContaining({
      db: trx, date: SVC.scheduled_date, windowStart: '09:00', windowEnd: '10:00',
      arrivalWindow: expect.objectContaining({ serviceId: SVC.id }),
    }));
    if (change.technicianId) expect(row.technician_id).toBe(change.technicianId);
  });

  test.each([{ windowStart: '13:00' }, { estimatedDuration: 90 }, { routeOrder: 2 }])(
    'same-day edit %j fences route reordering before the probe', async (change) => {
      process.env.GATE_ADMIN_ARRIVAL_WINDOWS = 'true';
      findConflictingVisits.mockImplementation(async () => { callOrder.push('probe'); return []; });
      const { status } = await put(SVC.id, change);
      expect(status).toBe(200);
      const fence = callOrder.indexOf(`techday:unassigned:${SVC.scheduled_date}`);
      expect(fence).toBeGreaterThan(callOrder.indexOf(`occupancy:${SVC.scheduled_date}`));
      expect(fence).toBeLessThan(callOrder.indexOf('comms'));
      expect(fence).toBeLessThan(callOrder.indexOf('probe'));
    },
  );

  test('a concurrent technician change refuses to simulate under a stale route lock', async () => {
    process.env.GATE_ADMIN_ARRIVAL_WINDOWS = 'true';
    trx.mockImplementation((table) => {
      const c = chain(table === 'scheduled_services' ? { ...SVC } : undefined);
      if (table === 'scheduled_services') c.first.mockImplementation(async () => ({
        ...SVC, technician_id: c.forUpdate.mock.calls.length ? 'changed-tech' : null,
      }));
      return c;
    });
    const { status, body } = await put(SVC.id, { windowStart: '13:00' });
    expect(status).toBe(409);
    expect(body.code).toBe('VISIT_CHANGED_RETRY');
    expect(findConflictingVisits).not.toHaveBeenCalled();
  });

  // Save road buy (owner 2026-10-29): Edit's save buys the placement's Google
  // road times BEFORE its transaction (requireAdmin: the staff user pays). The
  // helper is spied; the purchase is proven in
  // save-road-buy.test.js.
  test('an edit that moves the hour buys road times first, as the staff user, before the transaction', async () => {
    process.env.GATE_ADMIN_ARRIVAL_WINDOWS = 'true';
    const roadBuy = require('../services/scheduling/save-road-buy');
    const buySpy = jest.spyOn(roadBuy, 'buyRoadsForVisitSave').mockResolvedValue({ lookups: 0 });
    try {
      const { status } = await put(SVC.id, { windowStart: '13:00' });
      expect(status).toBe(200);
      expect(buySpy).toHaveBeenCalledTimes(1);
      expect(buySpy.mock.calls[0][0]).toMatchObject({
        spender: 'staff-1', serviceId: SVC.id, changes: expect.objectContaining({ window_start: '13:00' }),
      });
      expect(buySpy.mock.invocationCallOrder[0]).toBeLessThan(db.transaction.mock.invocationCallOrder[0]);
      buySpy.mockClear();
      await put(SVC.id, { notes: 'gate code 1234' });
      expect(buySpy).not.toHaveBeenCalled();
    } finally { buySpy.mockRestore(); }
  });

  // Codex #7043 r1: a reassignment is applied after the purchase (assignScheduleJobs),
  // so the purchase must carry the requested technician, not the stored one.
  test('an edit that moves the hour AND reassigns buys road times for the requested technician', async () => {
    process.env.GATE_ADMIN_ARRIVAL_WINDOWS = 'true';
    const roadBuy = require('../services/scheduling/save-road-buy');
    const buySpy = jest.spyOn(roadBuy, 'buyRoadsForVisitSave').mockResolvedValue({ lookups: 0 });
    try {
      await put(SVC.id, { windowStart: '13:00', technicianId: 'tech-new' });
      expect(buySpy).toHaveBeenCalledTimes(1);
      expect(buySpy.mock.calls[0][0].changes).toMatchObject({ window_start: '13:00', technician_id: 'tech-new' });
    } finally { buySpy.mockRestore(); }
  });

  test('the kill switch keeps route-only edits on the legacy path', async () => {
    process.env.GATE_ADMIN_ARRIVAL_WINDOWS = 'false';
    const { status, body } = await put(SVC.id, { routeOrder: 2 });
    expect(status).toBe(200);
    expect(body.warnings).toBeUndefined();
    expect(acquireOccupancyLock).not.toHaveBeenCalled();
    expect(findConflictingVisits).not.toHaveBeenCalled();
  });
});

describe('POST / — admin create', () => {
  const createBody = {
    customerId: 'cust-1',
    scheduledDate: '2099-07-03',
    windowStart: '10:00',
    serviceType: 'General Pest Control',
    sendConfirmationSms: false,
  };

  // Phone-agent double-booking guard preflight (findExistingCallBookings,
  // routes/admin-schedule.js) reads scheduled_services through `db`, same as
  // this describe's other preflight reads — the outer beforeEach's default
  // scheduled_services row (a full SVC fixture) would otherwise look like a
  // phone-agent-booked match on every create here and 409 this whole
  // describe. Shadow it back to "no match" by default; the guard's own
  // tests below override db.mockImplementation per case.
  beforeEach(() => {
    db.mockImplementation((table) => chain(table === 'customers'
      ? { id: 'cust-1', first_name: 'Test', last_name: 'Customer', phone: null, email: null }
      : undefined));
  });

  const CUSTOMER_ROW = { id: 'cust-1', first_name: 'Test', last_name: 'Customer', phone: null, email: null };

  describe('phone-agent double-booking guard', () => {
    const logger = require('../services/logger');
    // The guard reads call-booked visits through this alias.
    const GUARD_TABLE = 'scheduled_services as ss';
    const callBookedVisit = {
      id: 'call-visit-1', status: 'confirmed', service_type: 'General Pest Control',
      scheduled_date_label: '2099-07-03', window_start_label: '09:00',
    };

    test('a live phone-agent-booked visit refuses the create with the conflict payload', async () => {
      db.mockImplementation((table) => chain(
        table === 'customers' ? CUSTOMER_ROW : (table === GUARD_TABLE ? callBookedVisit : undefined),
      ));

      const result = await post(createBody);

      expect(result.status).toBe(409);
      expect(result.body).toMatchObject({
        code: 'duplicate_call_booking',
        existingVisits: [{
          id: 'call-visit-1', serviceType: 'General Pest Control',
          scheduledDate: '2099-07-03', windowStart: '09:00', status: 'confirmed',
        }],
      });
      expect(db.transaction).not.toHaveBeenCalled();
    });

    test('allowCallBookingDuplicate for the reviewed visits proceeds and logs the override', async () => {
      db.mockImplementation((table) => chain(
        table === 'customers' ? CUSTOMER_ROW : (table === GUARD_TABLE ? callBookedVisit : undefined),
      ));

      const result = await post({ ...createBody, allowCallBookingDuplicate: true, callBookingReviewedIds: ['call-visit-1'] });

      expect(result.status).toBe(201);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('allowCallBookingDuplicate override'));
    });

    test('the override covers only the visits it reviewed: a phone booking that arrived after the box was shown is a new conflict (codex #5183 r2 P2)', async () => {
      db.mockImplementation((table) => chain(
        table === 'customers' ? CUSTOMER_ROW : (table === GUARD_TABLE ? callBookedVisit : undefined),
      ));

      const stale = await post({ ...createBody, allowCallBookingDuplicate: true, callBookingReviewedIds: ['some-older-visit'] });
      const bare = await post({ ...createBody, allowCallBookingDuplicate: true });

      for (const r of [stale, bare]) {
        expect(r.status).toBe(409);
        expect(r.body).toMatchObject({ code: 'duplicate_call_booking', existingVisits: [{ id: 'call-visit-1' }] });
      }
    });

    test('no matching phone-agent visit proceeds without a conflict', async () => {
      const result = await post(createBody);
      expect(result.status).toBe(201);
    });

    test('a guard query error fails open and still books', async () => {
      db.mockImplementation((table) => {
        if (table === 'customers') return chain(CUSTOMER_ROW);
        if (table === GUARD_TABLE) {
          const c = chain(undefined);
          // A real thenable's `.then` must invoke the passed reject callback
          // itself — returning a rejected promise from `.then()` is not the
          // same thing and leaves `await`ers hanging forever.
          c.then = (resolve, reject) => reject(new Error('guard query failed'));
          return c;
        }
        return chain(undefined);
      });

      const result = await post(createBody);

      expect(result.status).toBe(201);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('call-booking duplicate guard failed'));
    });
    // Runs the guard's grouped predicates on the mock so the service-line
    // and property clauses it builds can be asserted.
    const recordGuardQuery = (seen, extra = {}) => (table) => {
      if (extra[table]) return chain(extra[table]);
      const c = chain(table === 'customers' ? CUSTOMER_ROW : undefined);
      if (table === GUARD_TABLE) {
        const run = (...args) => { if (typeof args[0] === 'function') args[0](c); else seen.where.push(args); return c; };
        c.where = jest.fn(run);
        c.orWhereExists = jest.fn(() => c);
        c.orWhereNotNull = jest.fn(() => c);
        c.orWhereNull = jest.fn(() => c);
        c.orWhereRaw = jest.fn((sql, bindings) => { seen.orWhereRaw.push([String(sql), bindings[0]]); return c; });
      }
      return c;
    };

    test('every requested service line is matched — by catalog id first, by name where a side has no id, the add-ons too (codex #5183 r1 + r2 P1)', async () => {
      const seen = { where: [], orWhereRaw: [] };
      db.mockImplementation(recordGuardQuery(seen));

      await post({
        ...createBody, serviceType: 'General Pest Control', serviceId: 'svc-gpc',
        serviceAddons: [{ name: '  Mosquito Control ', serviceId: 'svc-mosq' }, { serviceName: 'Lawn Care' }],
      });

      expect(seen.orWhereRaw).toEqual(expect.arrayContaining([
        ['ss.service_id::text = ANY(?)', ['svc-gpc', 'svc-mosq']],
        ['ss.service_id IS NULL AND LOWER(TRIM(ss.service_type)) = ANY(?)', ['general pest control', 'mosquito control', 'lawn care']],
        ['LOWER(TRIM(ss.service_type)) = ANY(?)', ['lawn care']],
      ]));
    });

    test('a booking from a linked estimate is scoped to the estimate\'s property (codex #5183 r2 P2)', async () => {
      const seen = { where: [], orWhereRaw: [] };
      db.mockImplementation(recordGuardQuery(seen, { estimates: { id: 'est-1', property_id: 'prop-9', customer_id: 'cust-1' } }));

      await post({ ...createBody, sourceEstimateId: 'est-1' });

      expect(seen.where).toEqual(expect.arrayContaining([['ss.property_id', 'prop-9']]));
    });

    test('the locked re-check covers every date a series books — each generated occurrence and booster, not just the anchor (codex #5183 r3 P1)', async () => {
      const lockedDays = [];
      trx.mockImplementation((table) => {
        const c = chain(table === 'customers' ? { id: 'cust-1' } : (table === 'scheduled_services' ? { ...SVC } : undefined));
        if (table === GUARD_TABLE) {
          c.whereRaw = jest.fn((sql, bindings) => { if (String(sql).includes('unnest')) lockedDays.push(...bindings[0]); return c; });
        }
        return c;
      });

      await post({
        ...createBody, isRecurring: true, recurringPattern: 'monthly', recurringCount: 3, boosterMonths: [11],
        estimatedPrice: 89, createInvoice: true,
      });

      // Anchor, two generated monthly occurrences (moved onto working days)
      // and the November booster: every date the series will insert.
      expect(lockedDays[0]).toBe('2099-07-03');
      expect(lockedDays.map((d) => d.slice(0, 7))).toEqual(['2099-07', '2099-08', '2099-09', '2099-11']);
    });

    test('the promised follow-up visit a call booked (a phone_call child) is a candidate too (codex #5183 r3 P1)', async () => {
      const seen = { where: [], orWhereRaw: [] };
      const orWhere = [];
      db.mockImplementation((table) => {
        const c = recordGuardQuery(seen)(table);
        if (table === GUARD_TABLE) c.orWhere = jest.fn((...args) => { orWhere.push(args); return c; });
        return c;
      });

      await post(createBody);

      expect(orWhere).toEqual(expect.arrayContaining([['ss.booking_source', 'phone_call']]));
    });

    test('a visit that matched only through an add-on reports that add-on as the matched line (codex #5183 r3 P2)', async () => {
      db.mockImplementation((table) => {
        if (table === 'customers') return chain(CUSTOMER_ROW);
        if (table === GUARD_TABLE) return chain({ ...callBookedVisit, service_type: 'General Pest Control', service_id: 'svc-gpc' });
        if (table === 'scheduled_service_addons') return chain({ scheduled_service_id: 'call-visit-1', service_id: 'svc-mosq', service_name: 'Mosquito Control' });
        return chain(undefined);
      });

      const result = await post({ ...createBody, serviceType: 'Mosquito Control', serviceId: 'svc-mosq' });

      expect(result.status).toBe(409);
      expect(result.body.existingVisits[0]).toMatchObject({ serviceType: 'General Pest Control', matchedService: 'Mosquito Control' });
    });

    test('a phone-agent booking committed after the preflight is caught by the locked re-check inside the booking transaction (codex #5183 r1 P1)', async () => {
      const insertSpy = jest.fn();
      trx.mockImplementation((table) => {
        const c = chain(table === GUARD_TABLE ? callBookedVisit : (table === 'customers' ? { id: 'cust-1' } : (table === 'scheduled_services' ? { ...SVC } : undefined)));
        if (table === 'scheduled_services') c.insert = insertSpy;
        return c;
      });

      const result = await post(createBody);

      expect(result.status).toBe(409);
      expect(result.body).toMatchObject({ code: 'duplicate_call_booking', existingVisits: [{ id: 'call-visit-1' }] });
      expect(insertSpy).not.toHaveBeenCalled();
      // Checked under the customer lock, after it is taken.
      expect(callOrder).toContain('comms');
    });

    test('the locked re-check does not fail open: an error there aborts the create', async () => {
      const insertSpy = jest.fn();
      trx.mockImplementation((table) => {
        if (table === GUARD_TABLE) {
          const c = chain(undefined);
          c.then = (resolve, reject) => reject(new Error('locked guard query failed'));
          return c;
        }
        const c = chain(table === 'customers' ? { id: 'cust-1' } : (table === 'scheduled_services' ? { ...SVC } : undefined));
        if (table === 'scheduled_services') c.insert = insertSpy;
        return c;
      });

      const result = await post(createBody);

      expect(result.status).toBeGreaterThanOrEqual(500);
      expect(insertSpy).not.toHaveBeenCalled();
    });
  });

  test('takes rung 1 before the comms lock and BOOKS with a warning when the parent window is occupied', async () => {
    findConflictingVisits.mockResolvedValueOnce([{ id: 'svc-other' }]);

    const { status, body } = await post(createBody);

    expect(status).toBe(201);
    expect(body.warnings).toEqual([expect.stringContaining('Jul 3, 2099')]);
    expect(acquireOccupancyLock).toHaveBeenCalledWith(trx, '2099-07-03');
    expect(callOrder.indexOf('occupancy:2099-07-03')).toBeLessThan(callOrder.indexOf('comms'));
    expect(findConflictingVisits).toHaveBeenCalledWith(expect.objectContaining({
      db: trx,
      date: '2099-07-03',
      windowStart: '10:00',
      windowEnd: '11:00',
      excludeStatuses: ['cancelled', 'completed', 'skipped', 'no_show', 'rescheduled'],
    }));
  });

  const recurringBody = {
    ...createBody,
    isRecurring: true,
    recurringPattern: 'monthly',
    recurringCount: 3,
    boosterMonths: [11],
    // Priced AND invoice-stamped on purpose: these tests are about occupancy
    // locking, and a recurring plan that would complete without ever minting
    // an invoice is refused by recurringWithoutBillableAmount before any
    // locking happens. CreateAppointmentModal always sends createInvoice on a
    // real booking, so this mirrors production rather than relaxing the gate.
    estimatedPrice: 89,
    createInvoice: true,
  };
  // monthly from Fri 07-03 ×3 anchors on the ordinal weekday → children on
  // the first Fridays 08-07, 09-04; November booster → 11-03.
  const generatedDates = ['2099-08-07', '2099-09-04', '2099-11-03'];

  describe('intentional separate recurring program', () => {
    const seeder = require('../services/recurring-appointment-seeder');
    const { gates } = require('../config/feature-gates');
    const originalGate = gates.separateRecurringProgram;
    const existing = [{ id: 'series-1', service_type: 'General Pest Control', scheduled_date: '2099-07-03' }];
    const override = { reason: 'Additional exterior service area', existingSeriesIds: ['series-1'] };
    beforeEach(() => {
      gates.separateRecurringProgram = true;
      jest.spyOn(seeder, 'findActiveRecurringSeries').mockResolvedValue(existing);
      jest.spyOn(seeder, 'checkActiveSeriesLocked').mockResolvedValue({ matches: existing, guardError: null });
    });
    afterEach(() => { gates.separateRecurringProgram = originalGate; jest.restoreAllMocks(); });

    test('gate off refuses before reading customer data', async () => {
      gates.separateRecurringProgram = false;
      expect((await post({ ...recurringBody, duplicateSeriesOverride: override })).status).toBe(409);
      expect(db).not.toHaveBeenCalled();
    });
    test('requires a reason and reviewed series IDs', async () => {
      for (const invalid of [{ ...override, reason: ' ' }, { ...override, existingSeriesIds: [] }, null]) {
        expect((await post({ ...recurringBody, duplicateSeriesOverride: invalid })).status).toBe(400);
      }
      expect(db).not.toHaveBeenCalled();
    });
    test('a stale reviewed set stops before pricing or the write transaction', async () => {
      const result = await post({ ...recurringBody, duplicateSeriesOverride: { ...override, existingSeriesIds: ['stale-series'] } });
      expect(result.status).toBe(409);
      expect(result.body).toMatchObject({ code: 'duplicate_recurring_series', canCreateSeparateProgram: true });
      expect(db.transaction).not.toHaveBeenCalled();
    });
    test.each([false, true])('a concurrent new program is refused under the lock (legacy bypass supplied: %s)', async (legacyBypass) => {
      seeder.checkActiveSeriesLocked.mockResolvedValue({ matches: [...existing, { ...existing[0], id: 'series-2' }], guardError: null });
      const result = await post({ ...recurringBody, allowDuplicateSeries: legacyBypass, duplicateSeriesOverride: override });
      expect(result.status).toBe(409);
      expect(result.body.existingSeries.map((series) => series.id)).toEqual(['series-1', 'series-2']);
      expect(seeder.checkActiveSeriesLocked).toHaveBeenCalledWith(trx, expect.objectContaining({ customerId: 'cust-1' }));
    });
    test('guard failure refuses the override instead of creating without verification', async () => {
      seeder.checkActiveSeriesLocked.mockResolvedValue({ matches: [], guardError: new Error('guard unavailable') });
      const result = await post({ ...recurringBody, duplicateSeriesOverride: override });
      expect(result.status).toBe(500);
      expect(result.body.error).toBe('guard unavailable');
    });
    test('an unchanged reviewed set records the admin and reason with the new parent', async () => {
      const auditInsert = jest.fn().mockResolvedValue([]);
      const originalTrx = trx.getMockImplementation();
      trx.mockImplementation((table) => table === 'activity_log' ? { insert: auditInsert } : originalTrx(table));
      await post({ ...recurringBody, duplicateSeriesOverride: override });
      expect(auditInsert).toHaveBeenCalledWith(expect.objectContaining({
        admin_user_id: 'staff-1', customer_id: 'cust-1', action: 'separate_recurring_program_created',
        description: expect.stringContaining(override.reason),
      }));
    });
  });

  test('recurring create locks the parent + every generated date, sorted, before any insert', async () => {
    const inserts = [];
    trx.mockImplementation((table) => {
      const c = chain(table === 'scheduled_services' ? { ...SVC } : (table === 'customers' ? { id: 'cust-1' } : undefined));
      if (table === 'scheduled_services') {
        c.insert = jest.fn((data) => {
          inserts.push(data);
          callOrder.push(`insert:${data.scheduled_date}`);
          return { returning: jest.fn().mockResolvedValue([{ ...SVC, ...data, id: `new-${inserts.length}` }]) };
        });
      }
      return c;
    });

    const { status } = await post(recurringBody);

    expect(status).not.toBe(409);
    expect(acquireOccupancyLocks).toHaveBeenCalledTimes(1);
    expect(acquireOccupancyLocks).toHaveBeenCalledWith(trx, ['2099-07-03', ...generatedDates]);
    const lockSeq = callOrder.filter((c) => c.startsWith('occupancy:'));
    expect(lockSeq).toEqual(['occupancy:2099-07-03', 'occupancy:2099-08-07', 'occupancy:2099-09-04', 'occupancy:2099-11-03']);
    // All locks precede the comms lock and the first insert.
    const lastLock = callOrder.lastIndexOf('occupancy:2099-11-03');
    expect(lastLock).toBeLessThan(callOrder.indexOf('comms'));
    expect(lastLock).toBeLessThan(callOrder.findIndex((c) => c.startsWith('insert:')));
    // Every generated timed row was probed on its own date.
    for (const d of ['2099-07-03', ...generatedDates]) {
      expect(findConflictingVisits).toHaveBeenCalledWith(expect.objectContaining({
        db: trx, date: d, windowStart: '10:00', windowEnd: '11:00', excludeStatuses: ['cancelled', 'completed', 'skipped', 'no_show', 'rescheduled'],
      }));
    }
    expect(inserts.map((d) => d.scheduled_date)).toEqual(['2099-07-03', ...generatedDates]);
  });

  test('a conflicting generated child date BOOKS the full series and warns naming the date', async () => {
    const inserts = [];
    trx.mockImplementation((table) => {
      const c = chain(table === 'scheduled_services' ? { ...SVC } : (table === 'customers' ? { id: 'cust-1' } : undefined));
      if (table === 'scheduled_services') {
        c.insert = jest.fn((data) => {
          inserts.push(data);
          return { returning: jest.fn().mockResolvedValue([{ ...SVC, ...data, id: `new-${inserts.length}` }]) };
        });
      }
      return c;
    });
    findConflictingVisits.mockImplementation(async ({ date }) => (date === '2099-09-04' ? [{ id: 'svc-other' }] : []));

    const { status, body } = await post(recurringBody);

    expect(status).toBe(201);
    expect(body.warnings).toEqual([expect.stringContaining('Sep 4, 2099')]);
    // Nothing rolled back: the clashing child landed with the rest.
    expect(inserts.map((d) => d.scheduled_date)).toEqual(['2099-07-03', ...generatedDates]);
  });

});

describe('PUT /:id/update-details — recurrence paths lock + probe every destination date', () => {
  // Wed 2099-07-01 monthly (ordinal weekday) → first Wednesdays 08-05, 09-02.
  const spawnDates = ['2099-08-05', '2099-09-02'];

  test('a recurrence-only save that spawns children locks the parent + every child date, sorted, before any insert', async () => {
    const inserts = [];
    trx.mockImplementation((table) => {
      // A normal recurring customer: real tier + monthly rate, so dues cover
      // the series. Without those, recurringWithoutBillableAmount refuses the
      // spawn before any locking — these tests are about lock ordering.
      const c = chain(table === 'scheduled_services'
        ? { ...SVC, is_recurring: false }
        : (table === 'customers' ? { id: 'cust-1', waveguard_tier: 'Bronze', monthly_rate: 46.33 } : undefined));
      if (table === 'scheduled_services') {
        c.insert = jest.fn((data) => {
          inserts.push(data);
          callOrder.push(`insert:${data.scheduled_date}`);
          return { returning: jest.fn().mockResolvedValue([{ ...SVC, ...data, id: `new-${inserts.length}` }]) };
        });
      }
      return c;
    });

    // No date/window fields at all — the old gate took zero date locks here.
    const { status } = await put('svc-1', { isRecurring: true, recurringPattern: 'monthly', recurringCount: 3 });

    expect(status).toBe(200);
    expect(acquireOccupancyLocks).toHaveBeenCalledTimes(1);
    expect(acquireOccupancyLocks).toHaveBeenCalledWith(trx, ['2099-07-01', ...spawnDates]);
    const lockSeq = callOrder.filter((c) => c.startsWith('occupancy:'));
    expect(lockSeq).toEqual(['occupancy:2099-07-01', 'occupancy:2099-08-05', 'occupancy:2099-09-02']);
    const lastLock = callOrder.lastIndexOf('occupancy:2099-09-02');
    expect(lastLock).toBeLessThan(callOrder.indexOf('comms'));
    expect(lastLock).toBeLessThan(callOrder.findIndex((c) => c.startsWith('insert:')));
    // Each generated timed child probed on its own date, excluding the parent.
    for (const d of spawnDates) {
      expect(findConflictingVisits).toHaveBeenCalledWith(expect.objectContaining({
        db: trx, date: d, windowStart: '09:00', windowEnd: '10:00', excludeServiceIds: ['svc-1'], excludeStatuses: ['cancelled', 'completed', 'skipped', 'no_show', 'rescheduled'],
      }));
    }
    expect(inserts.map((d) => d.scheduled_date)).toEqual(spawnDates);
  });

  // Stateful series mock shared by the cadence-change tests: the parent
  // update lands (so the in-trx re-read sees the new cadence),
  // children/boosters resolve by their where shape.
  function setupCadenceSeriesMocks() {
    const parentRow = { ...SVC, is_recurring: true, recurring_pattern: 'monthly', recurring_parent_id: null };
    const childRow = {
      ...SVC, id: 'child-1', scheduled_date: '2099-08-05', status: 'pending', is_recurring: true, recurring_parent_id: 'svc-1',
    };
    const childWrites = [];
    const seriesChain = (table) => {
      if (table !== 'scheduled_services') return chain(table === 'customers' ? { id: 'cust-1' } : undefined);
      const c = chain({ ...parentRow });
      c.first = jest.fn(async () => ({ ...parentRow }));
      c.then = (resolve, reject) => {
        const wheres = c.where.mock.calls.map((args) => args[0]);
        const wantsChildren = wheres.some((w) => w && typeof w === 'object' && w.recurring_parent_id === 'svc-1' && w.is_recurring === true);
        const wantsBoosters = wheres.some((w) => w && typeof w === 'object' && w.recurring_parent_id === 'svc-1' && w.is_recurring === false);
        const rows = wantsChildren ? [{ ...childRow }] : (wantsBoosters ? [] : [{ ...parentRow }]);
        return Promise.resolve(rows).then(resolve, reject);
      };
      c.update = jest.fn(async (data) => {
        const wheres = c.where.mock.calls.map((args) => args[0]);
        if (wheres.some((w) => w && typeof w === 'object' && w.id === 'child-1')) childWrites.push(data);
        else if (wheres.some((w) => w && typeof w === 'object' && w.id === 'svc-1')) Object.assign(parentRow, data);
        return 1;
      });
      return c;
    };
    db.mockImplementation(seriesChain);
    trx.mockImplementation(seriesChain);
    // monthly → every 14 days from 07-01: the child is re-dated to 07-15.
    findConflictingVisits.mockImplementation(async ({ date }) => (date === '2099-07-15' ? [{ id: 'svc-other' }] : []));
    return { childWrites };
  }

  const cadenceChangeBody = {
    isRecurring: true, spawnRecurringChildren: false, recurringPattern: 'custom', recurringIntervalDays: 14,
  };

  test('a cadence change that moves a child onto an occupied date SAVES the move and warns naming the date', async () => {
    const { childWrites } = setupCadenceSeriesMocks();

    const { status, body } = await put('svc-1', cadenceChangeBody);

    expect(status).toBe(200);
    expect(body.warnings).toEqual([expect.stringContaining('Jul 15, 2099')]);
    // The destination date was in the up-front lock set, with the parent's own date.
    expect(acquireOccupancyLocks).toHaveBeenCalledTimes(1);
    expect(acquireOccupancyLocks.mock.calls[0][1]).toEqual(expect.arrayContaining(['2099-07-01', '2099-07-15']));
    expect(callOrder.indexOf('occupancy:2099-07-01')).toBeLessThan(callOrder.indexOf('comms'));
    // Probed on the child's own block, ignoring the parent and the row being moved.
    expect(findConflictingVisits).toHaveBeenCalledWith(expect.objectContaining({
      db: trx, date: '2099-07-15', windowStart: '09:00', windowEnd: '10:00',
      excludeServiceIds: expect.arrayContaining(['svc-1', 'child-1']),
      excludeStatuses: ['cancelled', 'completed', 'skipped', 'no_show', 'rescheduled'],
    }));
    // The move itself committed despite the clash.
    expect(childWrites.map((d) => d.scheduled_date)).toEqual(['2099-07-15']);
  });

});

describe('PUT /:id/update-details — presence is not change (legacy off-hour rows stay editable)', () => {
  // Both schedule editors echo the current date/window/duration on every
  // save, so a notes / price / service / technician edit arrives carrying the
  // row's own slot. Validating on PRESENCE made every legacy off-hour visit
  // (a 07:00 row booked before the on-the-hour/>=08:00 rules) uneditable —
  // a notes-only save 422'd. The window rules run only when the EFFECTIVE
  // slot actually differs from the stored one.
  const LEGACY = {
    ...SVC, scheduled_date: '2099-07-01', window_start: '07:00:00', window_end: '08:00:00',
  };
  beforeEach(() => {
    db.mockImplementation((table) => chain(table === 'scheduled_services' ? { ...LEGACY } : (table === 'customers' ? { id: 'cust-1', first_name: 'Test', last_name: 'Customer', phone: null, email: null } : undefined)));
    trx.mockImplementation((table) => chain(table === 'scheduled_services' ? { ...LEGACY } : (table === 'customers' ? { id: 'cust-1' } : undefined)));
  });

  test('notes-only save that ECHOES the stored date/window on a legacy 07:00 row is accepted', async () => {
    const { status, body } = await put('svc-1', {
      notes: 'gate code updated',
      scheduledDate: '2099-07-01', windowStart: '07:00', windowEnd: '08:00', estimatedDuration: 60,
    });
    expect(status).toBe(200);
    expect(body.error).toBeUndefined();
  });

  test('a real WINDOW edit to an even EARLIER hour (06:00) is accepted and persisted — there is no day-start floor', async () => {
    const updateCalls = [];
    trx.mockImplementation((table) => {
      const c = chain(table === 'scheduled_services' ? { ...LEGACY } : undefined);
      if (table === 'scheduled_services') c.update = jest.fn(async (data) => { updateCalls.push(data); return 1; });
      return c;
    });
    const { status } = await put('svc-1', { scheduledDate: '2099-07-01', windowStart: '06:00', windowEnd: '07:00' });
    expect(status).toBe(200);
    expect(updateCalls.find((d) => d && d.window_start === '06:00' && d.window_end === '07:00')).toBeTruthy();
  });

  test('a real WINDOW edit on the legacy row is validated (an end past the day end is refused)', async () => {
    const { status, body } = await put('svc-1', {
      scheduledDate: '2099-07-01', windowStart: '19:00', windowEnd: '21:00',
    });
    expect(status).toBe(422);
    expect(body.error).toMatch(/end by 20:00/);
  });

  test('a real DURATION edit on the legacy row is validated too (only the day END bounds it)', async () => {
    const { status, body } = await put('svc-1', {
      scheduledDate: '2099-07-01', windowStart: '19:00', estimatedDuration: 120,
    });
    expect(status).toBe(422);
    expect(body.error).toMatch(/end by 20:00/);
  });

  test('moving the legacy row to a LEGAL window is accepted and persisted', async () => {
    const updateCalls = [];
    trx.mockImplementation((table) => {
      const c = chain(table === 'scheduled_services' ? { ...LEGACY } : undefined);
      if (table === 'scheduled_services') c.update = jest.fn(async (data) => { updateCalls.push(data); return 1; });
      return c;
    });
    const { status } = await put('svc-1', { scheduledDate: '2099-07-01', windowStart: '10:00', windowEnd: '11:00' });
    expect(status).toBe(200);
    expect(updateCalls.find((d) => d && d.window_start === '10:00' && d.window_end === '11:00')).toBeTruthy();
  });
});
