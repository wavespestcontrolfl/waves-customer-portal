/**
 * Technician-role scoping on admin schedule + customers routes (07-18 admin
 * audit, finding #1). Both routers sit behind requireTechOrAdmin, but a
 * technician token previously had ORGANIZATION-WIDE reach: the schedule
 * board endpoints filtered only by date (returning every customer's contact
 * info and billing context), the per-visit money endpoints (prepaid stamp/
 * clear, invoice mint) had no ownership check, and the customer routes
 * exposed payment methods, SMS threads, credits, and CRM writes to any
 * staff token. Pins the new contract:
 *
 *  - Board list queries (day/week/month/list) add technician_id = self for
 *    technician tokens and stay unscoped for admins (scopeToAssignedTech).
 *  - Per-visit endpoints 404 (not 403 — existence must not leak) when a
 *    technician touches a visit assigned to someone else, before any
 *    side effect runs.
 *  - Customer endpoints with no tech surface (comms/timeline/credits/
 *    pipeline view/stage) are requireAdmin.
 *  - Tech-surface customer endpoints (360 detail, cards) 404 for customers
 *    with no visit assigned to the requesting tech.
 *  - The list/search endpoint strips financial/CRM fields from rows for
 *    technician tokens (techSafeListRow).
 *
 * The real requireAdmin/requireTechOrAdmin middlewares run; only
 * adminAuthenticate is stubbed to inject a controllable role. db is mocked
 * at the ownership-lookup level — denial paths must return before any other
 * query runs, so nothing else needs to exist.
 */

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
jest.setTimeout(30000);

let mockCurrentRole = 'technician';

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
const mockSyncPrimaryAddress = jest.fn(async () => {});
jest.mock('../services/customer-properties', () => ({
  syncPrimaryAddress: (...args) => mockSyncPrimaryAddress(...args),
}));
const mockAddressFanout = jest.fn(async () => {});
jest.mock('../services/customer-address-fanout', () => ({
  propagateCustomerAddressChange: (...args) => mockAddressFanout(...args),
}));
const mockEnsureCustomerGeocoded = jest.fn(async () => null);
const mockRegeocodeCustomerAddressGuarded = jest.fn(async () => null);
jest.mock('../services/geocoder', () => ({
  ensureCustomerGeocoded: (...args) => mockEnsureCustomerGeocoded(...args),
  regeocodeCustomerAddressGuarded: (...args) => mockRegeocodeCustomerAddressGuarded(...args),
}));
jest.mock('../services/audit-log', () => ({ recordAuditEvent: jest.fn(async () => {}) }));
jest.mock('../middleware/admin-auth', () => {
  const actual = jest.requireActual('../middleware/admin-auth');
  return {
    ...actual,
    adminAuthenticate: (req, _res, next) => {
      req.technician = { id: 'tech-1', role: mockCurrentRole };
      req.technicianId = 'tech-1';
      req.techRole = mockCurrentRole;
      return next();
    },
  };
});

// Where-aware fake for the lookups the guards perform against
// scheduled_services: object wheres, 3-arg comparisons (scheduled_date
// cutoffs), and whereNotIn (terminal-status exclusion). Any write reaching
// the fake is a test failure (denials must be side-effect free), recorded
// in state.writes.
jest.mock('../models/db', () => {
  const state = { scheduledServices: [], customers: [], writes: [] };
  const normCol = (c) => String(c).replace(/^scheduled_services\./, '');
  const cmp = (a, op, v) => {
    if (op === '>') return a > v;
    if (op === '>=') return a >= v;
    if (op === '<') return a < v;
    if (op === '<=') return a <= v;
    return a === v;
  };
  const dbFn = (table) => {
    const builder = {
      _where: {},
      _cmp: [],
      _notIn: [],
      where(w, op, val) {
        if (w && typeof w === 'object') Object.assign(builder._where, w);
        else if (val !== undefined) builder._cmp.push([w, op, val]);
        else builder._where[w] = op;
        return builder;
      },
      andWhere(...args) { return builder.where(...args); },
      whereNot(col, val) { builder._notIn.push([col, [val]]); return builder; },
      whereNotIn(col, vals) { builder._notIn.push([col, vals]); return builder; },
      whereIn() { return builder; },
      modify(cb) { cb(builder); return builder; },
      leftJoin() { return builder; },
      forUpdate() { return builder; },
      orderBy() { return builder; },
      select() { return builder; },
      whereNull(col) { builder._cmp.push([col, 'null', null]); return builder; },
      async first() {
        const rows = table === 'scheduled_services' ? state.scheduledServices
          : table === 'customers' ? state.customers : [];
        const found = rows.find((r) =>
          Object.entries(builder._where).every(([k, v]) => r[normCol(k)] === v)
          && builder._cmp.every(([c, op, v]) => (op === 'null' ? r[normCol(c)] == null : cmp(r[normCol(c)], op, v)))
          && builder._notIn.every(([c, vals]) => !vals.includes(r[normCol(c)])));
        return found ? { ...found } : undefined;
      },
      async update(u) { state.writes.push({ table, op: 'update', u }); return 0; },
      async insert(r) { state.writes.push({ table, op: 'insert', r }); return [1]; },
      async del() { state.writes.push({ table, op: 'del' }); return 0; },
    };
    return builder;
  };
  dbFn.fn = { now: () => new Date() };
  dbFn.raw = (sql) => sql;
  dbFn.transaction = async (cb) => {
    const trx = (table) => dbFn(table);
    trx.raw = async () => ({});
    return cb(trx);
  };
  dbFn.__state = state;
  return dbFn;
});

const express = require('express');
const db = require('../models/db');
const { etDateString, addETDays } = require('../utils/datetime-et');
const scheduleRouter = require('../routes/admin-schedule');
const customersRouter = require('../routes/admin-customers');
const { technicianServicesCustomer } = require('../services/technician-visit-scope');

const { scopeToAssignedTech, technicianOwnsScheduledService } = scheduleRouter._test;
const {
  techSafeListRow, techSafeListFilters, techSafeSort,
  techSafe360Payload,
  TECH_LIST_STRIPPED_FIELDS, TECH_360_STRIPPED_KEYS, TECH_360_STRIPPED_CUSTOMER_FIELDS,
  TECH_360_STRIPPED_PREFERENCE_FIELDS,
} = customersRouter._private;

const daysFromNow = (n) => etDateString(addETDays(new Date(), n));

let server;
let baseUrl;
beforeAll((done) => {
  const app = express();
  app.use(express.json());
  app.use('/api/admin/schedule', scheduleRouter);
  app.use('/api/admin/customers', customersRouter);
  app.use((err, _req, res, _next) => res.status(err.status || 500).json({ error: err.message }));
  server = app.listen(0, () => {
    baseUrl = `http://127.0.0.1:${server.address().port}`;
    done();
  });
});
afterAll((done) => { server.close(done); });

async function call(method, path, body) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = null;
  try { json = await res.json(); } catch { /* no body */ }
  return { status: res.status, body: json || {} };
}

beforeEach(() => {
  mockCurrentRole = 'technician';
  db.__state.scheduledServices = [
    { id: 'svc-own', technician_id: 'tech-1', customer_id: 'cust-own', status: 'pending', scheduled_date: daysFromNow(3) },
    { id: 'svc-other', technician_id: 'tech-2', customer_id: 'cust-other', status: 'pending', scheduled_date: daysFromNow(3) },
    // Assignment-currency fixtures:
    { id: 'svc-recent', technician_id: 'tech-1', customer_id: 'cust-recent', status: 'completed', scheduled_date: daysFromNow(-2) },
    { id: 'svc-stale', technician_id: 'tech-1', customer_id: 'cust-stale', status: 'completed', scheduled_date: daysFromNow(-45) },
    { id: 'svc-stale-pending', technician_id: 'tech-1', customer_id: 'cust-stale-pending', status: 'pending', scheduled_date: daysFromNow(-45) },
    { id: 'svc-dead', technician_id: 'tech-1', customer_id: 'cust-dead', status: 'cancelled', scheduled_date: daysFromNow(3) },
  ];
  db.__state.customers = [];
  db.__state.writes = [];
});

describe('schedule per-visit ownership (technician role)', () => {
  const denials = [
    ['POST', '/api/admin/schedule/svc-other/invoice', {}],
    ['PUT', '/api/admin/schedule/svc-other/status', { status: 'completed' }],
    ['GET', '/api/admin/schedule/svc-other/wdo-brief', undefined],
    ['GET', '/api/admin/schedule/svc-other/estimate-source', undefined],
    ['GET', '/api/admin/schedule/eta/svc-other', undefined],
    ['POST', '/api/admin/schedule/generate-report', { scheduledServiceId: 'svc-other' }],
    ['GET', '/api/admin/schedule/vehicle-location?serviceId=svc-other', undefined],
  ];

  test.each(denials)('%s %s on another tech\'s visit → 404 and no writes', async (method, path, body) => {
    const { status, body: res } = await call(method, path, body);
    expect(status).toBe(404);
    expect(res.error).toMatch(/not found/i);
    expect(db.__state.writes).toHaveLength(0);
  });

  test('a nonexistent visit id also 404s on invoice mint (no existence oracle)', async () => {
    const { status } = await call('POST', '/api/admin/schedule/svc-nope/invoice', {});
    expect(status).toBe(404);
    expect(db.__state.writes).toHaveLength(0);
  });

  test('update-details is admin-only — its inputs can propagate to recurring siblings', async () => {
    const { status, body } = await call('PUT', '/api/admin/schedule/svc-own/update-details', { notes: 'x' });
    expect(status).toBe(403);
    expect(body.error).toMatch(/admin access required/i);
    expect(db.__state.writes).toHaveLength(0);
  });

  test.each([
    ['POST', '/api/admin/schedule/svc-other/prepaid', { amount: 50, method: 'cash' }],
    ['DELETE', '/api/admin/schedule/svc-other/prepaid', undefined],
    ['POST', '/api/admin/schedule/svc-own/prepaid', { amount: 50, method: 'cash' }],
    ['DELETE', '/api/admin/schedule/svc-own/prepaid', undefined],
    ['POST', '/api/admin/schedule/svc-other/regenerate-brief', {}],
    ['POST', '/api/admin/schedule/svc-own/regenerate-brief', {}],
    ['POST', '/api/admin/schedule/optimize', {}],
    ['POST', '/api/admin/schedule/optimize-route', {}],
    ['GET', '/api/admin/schedule/recurring-alerts', undefined],
    ['POST', '/api/admin/schedule/recurring-alerts/alert-1/action', { action: 'renew' }],
    ['GET', '/api/admin/schedule/zone-density', undefined],
    ['GET', '/api/admin/schedule/recommend-slots?date=2026-12-01', undefined],
  ])('%s %s is admin-only (dispatch/office function)', async (method, path, body) => {
    const { status, body: res } = await call(method, path, body);
    expect(status).toBe(403);
    expect(res.error).toMatch(/admin access required/i);
    expect(db.__state.writes).toHaveLength(0);
  });

  test('next-visit is scoped to the tech\'s own assignments — another tech\'s customer yields null, not their visit', async () => {
    const { status, body } = await call('GET', '/api/admin/schedule/next-visit?customerId=cust-other');
    expect(status).toBe(200);
    expect(body.nextVisit).toBeNull();
  });

  test('vehicle-location by techId is restricted to the tech\'s own id', async () => {
    const { status, body } = await call('GET', '/api/admin/schedule/vehicle-location?techId=tech-2');
    expect(status).toBe(403);
    expect(body.error).toMatch(/own vehicle location/i);
  });

  test('prepayment recording and clearing are admin-only even on the tech\'s OWN visit', async () => {
    const stamp = await call('POST', '/api/admin/schedule/svc-own/prepaid', {
      amount: 50, method: 'cash',
    });
    expect(stamp.status).toBe(403);
    expect(stamp.body.error).toMatch(/admin access required/i);

    const clear = await call('DELETE', '/api/admin/schedule/svc-own/prepaid', undefined);
    expect(clear.status).toBe(403);
    expect(clear.body.error).toMatch(/admin access required/i);

    expect(db.__state.writes).toHaveLength(0);
  });
});

describe('technicianOwnsScheduledService', () => {
  const reqFor = (role, techId = 'tech-1') => ({ techRole: role, technicianId: techId });

  test('admin bypasses the lookup entirely', async () => {
    await expect(technicianOwnsScheduledService(reqFor('admin'), 'svc-other')).resolves.toBe(true);
  });

  test('technician owns their live assigned visit (read and mutation)', async () => {
    await expect(technicianOwnsScheduledService(reqFor('technician'), 'svc-own')).resolves.toBe(true);
    await expect(technicianOwnsScheduledService(reqFor('technician'), 'svc-own', { forMutation: true })).resolves.toBe(true);
  });

  test('technician does not own another tech\'s visit or a missing one', async () => {
    await expect(technicianOwnsScheduledService(reqFor('technician'), 'svc-other')).resolves.toBe(false);
    await expect(technicianOwnsScheduledService(reqFor('technician'), 'svc-nope')).resolves.toBe(false);
  });

  test('a recently completed own visit reads but does not authorize mutation', async () => {
    await expect(technicianOwnsScheduledService(reqFor('technician'), 'svc-recent')).resolves.toBe(true);
    await expect(technicianOwnsScheduledService(reqFor('technician'), 'svc-recent', { forMutation: true })).resolves.toBe(false);
  });

  test('stale or dead own visits authorize nothing', async () => {
    await expect(technicianOwnsScheduledService(reqFor('technician'), 'svc-stale')).resolves.toBe(false);
    await expect(technicianOwnsScheduledService(reqFor('technician'), 'svc-stale-pending')).resolves.toBe(false);
    await expect(technicianOwnsScheduledService(reqFor('technician'), 'svc-dead')).resolves.toBe(false);
  });
});

describe('scopeToAssignedTech', () => {
  const fakeQuery = () => {
    const calls = [];
    return {
      calls,
      where(...args) { calls.push(['where', ...args]); return this; },
      whereNotIn(...args) { calls.push(['whereNotIn', ...args]); return this; },
    };
  };

  test('technician requests get the FULL current-assignment predicate, not just technician_id', () => {
    const q = fakeQuery();
    scopeToAssignedTech({ techRole: 'technician', technicianId: 'tech-1' }, q);
    expect(q.calls).toContainEqual(['where', 'scheduled_services.technician_id', 'tech-1']);
    // Dead statuses excluded — ?status=all on /list must not re-open them.
    expect(q.calls.some(([op, col]) => op === 'whereNotIn' && col === 'scheduled_services.status')).toBe(true);
    // Date window — ?from=<years ago> must not re-open the archive.
    expect(q.calls.some(([op, col, cmp]) => op === 'where' && col === 'scheduled_services.scheduled_date' && cmp === '>=')).toBe(true);
  });

  test('admin requests stay unscoped', () => {
    const q = fakeQuery();
    scopeToAssignedTech({ techRole: 'admin', technicianId: 'admin-1' }, q);
    expect(q.calls).toHaveLength(0);
  });
});

describe('customer routes: requireAdmin on non-tech surfaces', () => {
  const adminOnly = [
    ['GET', '/api/admin/customers/pipeline/view'],
    ['GET', '/api/admin/customers/cust-own/comms'],
    ['GET', '/api/admin/customers/cust-own/timeline'],
    ['GET', '/api/admin/customers/cust-own/credits'],
    ['GET', '/api/admin/customers/cust-own/schedule-estimates'],
    ['GET', '/api/admin/customers/cust-own/properties'],
    ['PUT', '/api/admin/customers/cust-own/stage'],
  ];

  test.each(adminOnly)('%s %s → 403 for a technician token', async (method, path) => {
    const { status, body } = await call(method, path, method === 'GET' ? undefined : {});
    expect(status).toBe(403);
    expect(body.error).toMatch(/admin access required/i);
    expect(db.__state.writes).toHaveLength(0);
  });
});

describe('customer routes: assigned-customer proxy (technician role)', () => {
  test('360 detail 404s for a customer with no visit assigned to this tech; cards 403s when card-on-file gate is off', async () => {
    const detail = await call('GET', '/api/admin/customers/cust-other');
    expect(detail.status).toBe(404);
    expect(detail.body.error).toMatch(/customer not found/i);

    const cards = await call('GET', '/api/admin/customers/cust-other/cards');
    expect(cards.status).toBe(403);
    expect(cards.body.error).toMatch(/admin access required/i);
  });

  test('technicianServicesCustomer: admin unscoped, tech scoped to assigned customers', async () => {
    await expect(technicianServicesCustomer({ techRole: 'admin' }, 'cust-other')).resolves.toBe(true);
    await expect(technicianServicesCustomer({ techRole: 'technician', technicianId: 'tech-1' }, 'cust-own')).resolves.toBe(true);
    await expect(technicianServicesCustomer({ techRole: 'technician', technicianId: 'tech-1' }, 'cust-other')).resolves.toBe(false);
  });

  test('estimates-summary returns only customer basics to techs — no estimate history/stats/SMS preview or lead attribution', async () => {
    db.__state.customers = [{
      id: 'cust-own', first_name: 'Pat', last_name: 'Lee', phone: '941',
      lead_source: 'ads', lead_source_detail: 'ppc', deleted_at: null,
    }];
    const { status, body } = await call('GET', '/api/admin/customers/cust-own/estimates-summary');
    expect(status).toBe(200);
    expect(body.customer).toEqual(expect.objectContaining({ id: 'cust-own', first_name: 'Pat' }));
    expect(body.customer).not.toHaveProperty('lead_source');
    expect(body.customer).not.toHaveProperty('lead_source_detail');
    expect(body.estimates).toEqual([]);
    expect(body.stats).toBeNull();
    expect(body.lastContact).toBeNull();
  });

  test('latest-scheduled-service prefill is the tech\'s OWN visit, not another tech\'s follow-up', async () => {
    db.__state.scheduledServices = [
      // Office already booked a follow-up with ANOTHER tech — listed first
      // so an unscoped query would surface it.
      { id: 'svc-follow-up', technician_id: 'tech-2', customer_id: 'cust-own', status: 'pending', scheduled_date: daysFromNow(10) },
      { id: 'svc-own', technician_id: 'tech-1', customer_id: 'cust-own', status: 'pending', scheduled_date: daysFromNow(3) },
    ];
    const { status, body } = await call('GET', '/api/admin/customers/cust-own/latest-scheduled-service');
    expect(status).toBe(200);
    expect(body.service.id).toBe('svc-own');
  });

  test('only CURRENT assignments authorize: recent completion yes, stale or cancelled no', async () => {
    const tech = { techRole: 'technician', technicianId: 'tech-1' };
    // Completed 2 days ago — inside the post-visit paperwork window.
    await expect(technicianServicesCustomer(tech, 'cust-recent')).resolves.toBe(true);
    // Completed 45 days ago — a dead assignment grants nothing.
    await expect(technicianServicesCustomer(tech, 'cust-stale')).resolves.toBe(false);
    // A never-actioned pending row from 45 days ago is equally dead.
    await expect(technicianServicesCustomer(tech, 'cust-stale-pending')).resolves.toBe(false);
    // Cancelled visit — never authorizes, even with a future date.
    await expect(technicianServicesCustomer(tech, 'cust-dead')).resolves.toBe(false);
  });
});

describe('customer profile address writes (admin role)', () => {
  const customer = (overrides = {}) => ({
    id: 'cust-address', account_id: 'acct-address', deleted_at: null,
    first_name: 'Test', last_name: 'Customer', active: true,
    address_line1: '10 Main St', address_line2: 'Unit 4',
    city: 'Sarasota', state: 'FL', zip: '34236',
    latitude: 27.1, longitude: -82.4,
    waveguard_tier: null, monthly_rate: 0, billing_mode: null,
    ...overrides,
  });

  beforeEach(() => {
    jest.clearAllMocks();
    mockCurrentRole = 'admin';
  });

  test('an explicit unit clear reaches the primary mirror and uses guarded re-geocoding', async () => {
    db.__state.customers = [customer()];

    const { status } = await call('PUT', '/api/admin/customers/cust-address', { addressLine2: '' });

    expect(status).toBe(200);
    expect(mockSyncPrimaryAddress).toHaveBeenCalledWith(
      expect.objectContaining({ address_line1: '10 Main St', address_line2: null }),
      expect.anything(),
      { explicitLine2: true },
    );
    expect(db.__state.writes).toContainEqual(expect.objectContaining({
      table: 'customers', u: { latitude: null, longitude: null },
    }));
    expect(mockRegeocodeCustomerAddressGuarded).toHaveBeenCalledWith('cust-address');
  });

  test('a street move explicitly clears a stale property unit and uses guarded re-geocoding', async () => {
    db.__state.customers = [customer({ address_line2: null })];

    const { status } = await call('PUT', '/api/admin/customers/cust-address', { addressLine1: '20 Oak Street' });

    expect(status).toBe(200);
    expect(mockSyncPrimaryAddress).toHaveBeenCalledWith(
      expect.objectContaining({ address_line1: '20 Oak St', address_line2: null }),
      expect.anything(),
      { explicitLine2: true },
    );
    expect(db.__state.writes).toContainEqual(expect.objectContaining({
      table: 'customers', u: { latitude: null, longitude: null },
    }));
    expect(mockRegeocodeCustomerAddressGuarded).toHaveBeenCalledWith('cust-address');
    expect(mockEnsureCustomerGeocoded).not.toHaveBeenCalled();
  });

  test('a save that resends the same address keeps the map pin and still repairs the mirror', async () => {
    db.__state.customers = [customer({ address_line1: '10 Main Street' })];

    const { status } = await call('PUT', '/api/admin/customers/cust-address', {
      profileLabel: 'Home', addressLine1: '10 Main Street', addressLine2: 'Unit 4', city: 'Sarasota', state: 'FL', zip: '34236',
    });

    expect(status).toBe(200);
    expect(mockSyncPrimaryAddress).toHaveBeenCalled();
    expect(db.__state.writes).not.toContainEqual(expect.objectContaining({
      table: 'customers', u: { latitude: null, longitude: null },
    }));
  });

  test('a locality-only edit keeps unspecified line 2 semantics while re-geocoding', async () => {
    db.__state.customers = [customer()];

    const { status } = await call('PUT', '/api/admin/customers/cust-address', { city: 'Venice' });

    expect(status).toBe(200);
    expect(mockSyncPrimaryAddress).toHaveBeenCalledWith(
      expect.objectContaining({ city: 'Venice' }),
      expect.anything(),
      { explicitLine2: false },
    );
    expect(mockRegeocodeCustomerAddressGuarded).toHaveBeenCalledWith('cust-address');
  });
});

describe('techSafe360Payload: Away Watch', () => {
  test('a technician never gets the member\'s away window or the Away Watch flag; other preferences stay', () => {
    const out = techSafe360Payload({
      customer: { id: 'c1' },
      awayWatchEnabled: true,
      preferences: { gate_code: '1234', away_watch_from: '2027-05-01', away_watch_until: '2027-10-15', awayWatchFrom: '2027-05-01', awayWatchUntil: '2027-10-15' },
    });
    expect(out).not.toHaveProperty('awayWatchEnabled');
    expect(out.preferences).toEqual({ gate_code: '1234' });
  });
});

describe('techSafe360Payload: access codes', () => {
  const prefs = {
    property_gate_code: '0000', neighborhood_gate_code: '1111', garage_code: '2222', lockbox_code: '3333',
    side_gate_access: 'Latch on left', parking_notes: 'Park on street', access_notes: 'Ring bell',
    away_mode_until: '2026-12-31', blackout_start: '2026-12-01', blackout_end: '2026-12-15',
    pet_details: 'Small dog', special_instructions: 'Call first',
  };

  test('a technician gets no gate, garage or lockbox codes, access notes, special_instructions, or absence/blackout dates; other preferences stay', () => {
    const out = techSafe360Payload({ customer: { id: 'c1' }, preferences: { ...prefs } });
    for (const field of TECH_360_STRIPPED_PREFERENCE_FIELDS) expect(out.preferences).not.toHaveProperty(field);
    expect(out.preferences).toEqual({ pet_details: 'Small dog' });
  });

  test('the strip covers every access and absence field the schema stores', () => {
    expect([...TECH_360_STRIPPED_PREFERENCE_FIELDS].sort()).toEqual([
      'access_notes', 'away_mode_until', 'blackout_end', 'blackout_start',
      'garage_code', 'lockbox_code', 'neighborhood_gate_code',
      'parking_notes', 'property_gate_code', 'side_gate_access',
      'special_instructions',
    ]);
  });

  test('techSafe360Payload filters foreign technician visits, strips internal_notes, and redacts access codes in notes', () => {
    const out = techSafe360Payload({
      customer: { id: 'c1' },
      services: [
        { id: 'sr-1', technician_notes: 'Gate code 4499 on left keypad', notes: 'Lockbox code 8877 behind planter' },
      ],
      scheduled: [
        { id: 'v-own', technician_id: 'tech-1', notes: 'Public note; garage code 2233', internal_notes: 'Office secret' },
        { id: 'v-other', technician_id: 'tech-2', notes: 'Other tech stop' },
      ],
      upcomingScheduled: [
        { id: 'u-own', technician_id: 'tech-1', notes: 'Entry pin 5566', internal_notes: 'Office secret 2' },
        { id: 'u-other', technician_id: 'tech-2' },
      ],
    }, { technicianId: 'tech-1' });
    expect(out.services[0].technician_notes).not.toContain('4499');
    expect(out.services[0].notes).not.toContain('8877');
    expect(out.scheduled.map((v) => v.id)).toEqual(['v-own']);
    expect(out.scheduled[0]).not.toHaveProperty('internal_notes');
    expect(out.scheduled[0].notes).not.toContain('2233');
    expect(out.upcomingScheduled.map((v) => v.id)).toEqual(['u-own']);
    expect(out.upcomingScheduled[0]).not.toHaveProperty('internal_notes');
    expect(out.upcomingScheduled[0].notes).not.toContain('5566');
  });

  test('stripping does not change the caller\'s preferences object', () => {
    const input = { customer: { id: 'c1' }, preferences: { ...prefs } };
    techSafe360Payload(input);
    expect(input.preferences.property_gate_code).toBe('0000');
  });
});

describe('techSafe360Payload', () => {
  test('strips billing/comms/CRM keys and customer financial fields, keeps service context', () => {
    const payload = {
      customer: {
        id: 'c1', firstName: 'Pat', phone: '941', tier: 'gold',
        monthlyRate: 89, annualValue: 1068, lifetimeRevenue: 5000, payerId: 'payer-1',
        billingMode: 'invoice', billingLane: 'per_visit', pipelineStage: 'active_customer', churnReasonCode: 'price', leadScore: 90,
        crmNotes: 'internal', referralCode: 'WAVES-XYZ1',
        address: { line1: '1 Main' }, property: { type: 'residential' },
      },
      accountProperties: [{ id: 'p1', monthlyRate: 89, pipelineStage: 'won', address: { line1: '1 Main' } }],
      interactions: [{ id: 1 }], smsLog: [{ id: 1 }], payments: [{ id: 1 }],
      invoices: [{ id: 1 }], cards: [{ id: 1 }], paymentMethodConsents: [{ id: 1 }],
      contracts: [{ id: 1 }], annualPrepayTerms: [{ id: 1 }], prepaidPlans: [{ id: 1 }],
      notificationPrefs: {}, referralInfo: {}, customerDiscounts: [{ id: 1 }],
      healthScore: 88, tags: ['vip'],
      preferences: { gate_code: '1234' },
      services: [{
        id: 's1', scheduled_service_id: 'v1', service_type: 'Lawn care', service_date: '2026-09-01',
        technician_name: 'Tech One', notes: 'Watch the gate', products_used: 'Product A',
        revenue: 125, material_cost: 18, labor_cost: 35, drive_cost: 7,
        total_job_cost: 60, gross_profit: 65, gross_margin_pct: 52,
        revenue_per_man_hour: 150, cost_per_1000sf: 2.5, revenue_per_1000sf: 5,
        report_view_token: 'report-bearer-token', report_pdf_url: '/reports/private.pdf',
        structured_notes: {
          projectCompletion: true,
          projectType: 'termite',
          portalAttached: true,
          projectReport: { token: 'project-bearer-token', url: '/report/project/project-bearer-token' },
          waveguardManagerApproval: {
            advisory: true, recordedByRole: 'technician', recordedAt: '2026-09-01T12:00:00Z',
            blocks: [{ code: 'repeat_product', message: 'Review rotation', productName: 'Product A', internal: 'office' }],
          },
          inventoryDeductions: [{
            productId: 'p1', productName: 'Product A', status: 'deducted', deductedAmount: 2,
            inventoryUnit: 'oz', costUsed: 11.25, cost_used: 11.25,
          }],
          invoiceAlreadySent: true,
        },
        service_data: { invoiceId: 'invoice-1' },
        resolved_completion_snapshot: { private: true },
      }],
      scheduled: [{
        id: 'v1', customer_id: 'c1', technician_id: 'tech-1', scheduled_date: '2026-09-01',
        window_start: '09:00:00', window_end: '11:00:00', service_type: 'Lawn care',
        status: 'completed', notes: 'Gate is on the left', is_recurring: true,
        estimated_price: 125, primary_line_price: 100, prepaid_amount: 50,
        prepaid_method: 'card', payer_id: 'payer-1', discount_dollars: 10,
        source_estimate_id: 'estimate-1', prep_token: 'prep-bearer-token',
        prep_expires_at: '2026-10-01T00:00:00Z', job_card: { paragraph: 'opaque' },
      }],
      upcomingScheduled: [{
        id: 'v2', customer_id: 'c1', technician_id: 'tech-1', scheduled_date: '2026-10-01',
        window_start: '10:00:00', service_type: 'Pest control', status: 'confirmed',
        technician_name: 'Tech One', prep_token: 'future-prep-bearer-token', estimated_price: 89,
      }],
      photos: [{ id: 'ph1' }], complianceRecords: [], nutrientLedger: { rows: [] },
      estimates: [{ id: 'e1' }],
    };
    const safe = techSafe360Payload(payload);
    for (const key of TECH_360_STRIPPED_KEYS) expect(safe).not.toHaveProperty(key);
    for (const field of TECH_360_STRIPPED_CUSTOMER_FIELDS) expect(safe.customer).not.toHaveProperty(field);
    expect(safe.customer).toEqual(expect.objectContaining({ id: 'c1', tier: 'gold' }));
    // Sibling-property addresses never ride a per-customer authorization,
    // and estimate rows (public bearer tokens) are office-only.
    expect(safe).not.toHaveProperty('accountProperties');
    expect(safe).not.toHaveProperty('estimates');
    // Field-relevant context survives.
    expect(safe.preferences).toEqual({ gate_code: '1234' });
    expect(safe.services[0]).toEqual(expect.objectContaining({
      id: 's1', scheduled_service_id: 'v1', service_type: 'Lawn care',
      technician_name: 'Tech One', notes: 'Watch the gate', products_used: 'Product A',
    }));
    expect(safe.services[0]).not.toHaveProperty('report_view_token');
    expect(safe.services[0]).not.toHaveProperty('report_pdf_url');
    for (const field of [
      'revenue', 'material_cost', 'labor_cost', 'drive_cost', 'total_job_cost',
      'gross_profit', 'gross_margin_pct', 'revenue_per_man_hour',
      'cost_per_1000sf', 'revenue_per_1000sf',
    ]) expect(safe.services[0]).not.toHaveProperty(field);
    expect(safe.services[0]).not.toHaveProperty('service_data');
    expect(safe.services[0]).not.toHaveProperty('resolved_completion_snapshot');
    expect(safe.services[0].structured_notes).toEqual({
      projectCompletion: true,
      projectType: 'termite',
      portalAttached: true,
      waveguardManagerApproval: {
        advisory: true,
        recordedByRole: 'technician',
        recordedAt: '2026-09-01T12:00:00Z',
        blocks: [{ code: 'repeat_product', message: 'Review rotation', productName: 'Product A' }],
      },
      inventoryDeductions: [{
        productId: 'p1', productName: 'Product A', status: 'deducted',
        deductedAmount: 2, inventoryUnit: 'oz',
      }],
    });
    expect(safe.services[0].structured_notes).not.toHaveProperty('projectReport');
    expect(safe.services[0].structured_notes.inventoryDeductions[0]).not.toHaveProperty('costUsed');
    expect(safe.services[0].structured_notes.inventoryDeductions[0]).not.toHaveProperty('cost_used');
    expect(safe.scheduled[0]).toEqual(expect.objectContaining({
      id: 'v1', technician_id: 'tech-1', scheduled_date: '2026-09-01',
      window_start: '09:00:00', service_type: 'Lawn care', status: 'completed',
      notes: 'Gate is on the left', is_recurring: true,
    }));
    expect(safe.upcomingScheduled[0]).toEqual(expect.objectContaining({
      id: 'v2', scheduled_date: '2026-10-01', service_type: 'Pest control',
      status: 'confirmed', technician_name: 'Tech One',
    }));
    for (const row of [...safe.scheduled, ...safe.upcomingScheduled]) {
      for (const field of [
        'prep_token', 'prep_expires_at', 'estimated_price', 'primary_line_price',
        'prepaid_amount', 'prepaid_method', 'payer_id', 'discount_dollars',
        'source_estimate_id', 'job_card',
      ]) expect(row).not.toHaveProperty(field);
    }
    expect(safe.photos).toHaveLength(1);
    // Original payload untouched (admin path reuses it).
    expect(payload.cards).toHaveLength(1);
    expect(payload.customer.monthlyRate).toBe(89);
    expect(payload.services[0].report_view_token).toBe('report-bearer-token');
    expect(payload.services[0].structured_notes.projectReport.token).toBe('project-bearer-token');
    expect(payload.scheduled[0].prep_token).toBe('prep-bearer-token');
  });

  test('nested projections are mutation-isolated from the admin payload', () => {
    const payload = {
      customer: { id: 'c1' },
      services: [{
        id: 's1', notes: 'Original note',
        structured_notes: {
          waveguardManagerApproval: { blocks: [{ code: 'watch', message: 'Original warning' }] },
          inventoryDeductions: [{ productId: 'p1', deductedAmount: 1 }],
        },
      }],
      scheduled: [{ id: 'v1', notes: 'Original appointment note' }],
      upcomingScheduled: [{ id: 'v2', notes: 'Original upcoming note' }],
    };

    const safe = techSafe360Payload(payload);
    safe.services[0].notes = 'Changed';
    safe.services[0].structured_notes.waveguardManagerApproval.blocks[0].message = 'Changed';
    safe.services[0].structured_notes.inventoryDeductions[0].deductedAmount = 99;
    safe.scheduled[0].notes = 'Changed';
    safe.upcomingScheduled[0].notes = 'Changed';

    expect(payload.services[0].notes).toBe('Original note');
    expect(payload.services[0].structured_notes.waveguardManagerApproval.blocks[0].message).toBe('Original warning');
    expect(payload.services[0].structured_notes.inventoryDeductions[0].deductedAmount).toBe(1);
    expect(payload.scheduled[0].notes).toBe('Original appointment note');
    expect(payload.upcomingScheduled[0].notes).toBe('Original upcoming note');
  });
});

describe('invoice mint in-lock ownership recheck', () => {
  const { mintScheduledServiceInvoiceWithDeposit } = scheduleRouter._test;

  test('an assertEligibleInTrx failure aborts inside the lock — no invoice, no retry masking', async () => {
    const denied = Object.assign(new Error('Scheduled service not found'), { status: 404 });
    await expect(mintScheduledServiceInvoiceWithDeposit({
      // source_estimate_id set: without the fast rethrow, the deposit
      // retry ladder would swallow the auth failure into two extra
      // attempts before surfacing it.
      svc: { id: 'svc-own', source_estimate_id: 'est-1' },
      buildCreateParams: () => ({}),
      assertEligibleInTrx: async () => { throw denied; },
    })).rejects.toMatchObject({ status: 404 });
    expect(db.__state.writes).toHaveLength(0);
  });
});

describe('tech directory filter/sort sanitization', () => {
  test('techSafeListFilters drops CRM/financial filters — membership under ?hasBalance=true IS the stripped field', () => {
    const sanitized = techSafeListFilters({
      search: 'lee', searchHomes: true, searchContacts: true, stage: 'won', tier: 'gold', tag: 'vip', source: 'ads',
      area: 'sarasota', city: 'Venice', cards: 'true', hasBalance: 'true', lastVisited: '30',
    });
    expect(sanitized).toEqual({ search: 'lee', tier: 'gold', area: 'sarasota', city: 'Venice', lastVisited: '30' });
    expect(sanitized).not.toHaveProperty('searchContacts');
    expect(sanitized).not.toHaveProperty('searchHomes');
  });

  test('techSafeSort clamps sorts over stripped fields to name', () => {
    expect(techSafeSort('revenue')).toBe('name');
    expect(techSafeSort('lead_score')).toBe('name');
    expect(techSafeSort('last_contact')).toBe('name');
    expect(techSafeSort('rate')).toBe('name'); // monthlyRate is stripped — its sort goes too
    expect(techSafeSort('name')).toBe('name');
  });
});

describe('techSafeListRow', () => {
  test('strips financial/CRM fields and keeps identity/service context', () => {
    const mapped = {
      id: 'c1', firstName: 'Pat', lastName: 'Lee', email: 'p@x.com', phone: '941',
      address: '1 Main St', tier: 'gold', monthlyRate: 89, propertyType: 'residential',
      lifetimeRevenue: 1234, balanceOwed: 50, cardsOnFile: 2, healthScore: 88,
      pipelineStage: 'active_customer', churnReasonCode: 'price', leadScore: 90, leadSource: 'ads',
      leadSourceDetail: 'ppc', landingPageUrl: 'https://x', lastContactDate: 'd',
      lastContactType: 'sms', nextFollowUp: 'd', lastRating: 9, tags: ['vip'],
      secondaryPhone: '+19415550199', secondaryContactName: 'Linda',
      matchedContact: { kind: 'secondary', label: 'Secondary phone', phone: '+19415550199' },
    };
    const safe = techSafeListRow(mapped);
    for (const field of TECH_LIST_STRIPPED_FIELDS) {
      expect(safe).not.toHaveProperty(field);
    }
    expect(safe).toEqual(expect.objectContaining({
      id: 'c1', firstName: 'Pat', lastName: 'Lee', phone: '941',
      address: '1 Main St', tier: 'gold',
    }));
    expect(safe).not.toHaveProperty('monthlyRate');
  });
});
