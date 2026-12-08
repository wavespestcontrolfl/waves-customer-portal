/**
 * updateVisitDetails (routes/admin-schedule.js) — the Schedule-screen visit
 * edit without an HTTP request, for the Intelligence Bar's
 * reprice_future_visits tool (owner ruling 2026-10-07). It must run the SAME
 * handler as PUT /:id/update-details: these cases pin that the router-level
 * catalog prime runs, the handler's refusal comes back with its own status
 * and body, the handler reads the visit id from params, and an error it hands
 * to next() rejects. Harness from schedule-create-booking-adapter.test.js.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
jest.setTimeout(30000);

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../models/db', () => jest.fn());
jest.mock('../sockets', () => ({
  getIo: jest.fn(() => ({ to: jest.fn(() => ({ emit: jest.fn() })) })),
}));

const db = require('../models/db');
const { updateVisitDetails } = require('../routes/admin-schedule');

function chain(row, seen) {
  const builder = {};
  const self = () => builder;
  for (const m of ['whereIn', 'whereNotIn', 'whereNull', 'whereNotNull', 'whereRaw', 'orderBy', 'limit', 'select', 'forUpdate', 'forShare', 'leftJoin', 'join', 'andWhere', 'orWhere', 'modify', 'clone']) {
    builder[m] = jest.fn(self);
  }
  builder.where = jest.fn((arg) => { if (arg && typeof arg === 'object') seen.push(arg); return builder; });
  builder.first = jest.fn().mockResolvedValue(row);
  builder.columnInfo = jest.fn().mockResolvedValue({});
  builder.then = (resolve, reject) => Promise.resolve(row === undefined ? [] : [row]).then(resolve, reject);
  return builder;
}

let seen;
beforeEach(() => {
  jest.clearAllMocks();
  seen = [];
  db.raw = jest.fn((sql, bindings) => ({ sql, bindings }));
  db.fn = { now: jest.fn(() => 'now()') };
  db.mockImplementation(() => chain(undefined, seen));
});

const actor = { technicianId: 'staff-1' };

describe('updateVisitDetails runs the PUT /:id/update-details handler', () => {
  // First: the catalog prime is TTL-cached, so only the first call reads it.
  test('runs the router-level percent-discount catalog prime before the handler', async () => {
    await updateVisitDetails({ id: 'visit-1', body: { estimatedPrice: -1 }, actor });
    expect(db.raw).toHaveBeenCalledWith('select service_key, engine_keys from services where engine_keys is not null');
  });

  test("a refusal comes back with the handler's status and body", async () => {
    const result = await updateVisitDetails({ id: 'visit-1', body: { estimatedPrice: -1 }, actor });
    expect(result.status).toBe(422);
    expect(result.json).toEqual({ error: expect.any(String), code: 'NEGATIVE_PRICE' });
  });

  test('the handler reads the visit from the id it is given', async () => {
    const result = await updateVisitDetails({ id: 'visit-404', body: { scheduledDate: '2099-07-01' }, actor });
    expect(result).toEqual({ status: 404, json: { error: 'Service not found' } });
    expect(seen).toContainEqual({ id: 'visit-404' });
  });

  test('an error the handler passes to next() rejects', async () => {
    db.mockImplementation(() => { throw new Error('db down'); });
    await expect(updateVisitDetails({ id: 'visit-1', body: { estimatedPrice: 49 }, actor })).rejects.toThrow('db down');
  });
});

describe('approvedVisitVersion binds the handler row-version CAS', () => {
  test('a save whose plan has no version to compare refuses 409 instead of writing unchecked', async () => {
    const err = await updateVisitDetails({ id: 'visit-1', body: { estimatedPrice: 49 }, actor, approvedVisitVersion: '1:(0,1)' })
      .then(() => null, (e) => e);
    expect(err).toMatchObject({ statusCode: 409, code: 'VISIT_CHANGED_RETRY', reason: 'ROW_VERSION_DRIFT' });
  });

  test('the HTTP route never sets it: the same body without it does not take that refusal', async () => {
    const outcome = await updateVisitDetails({ id: 'visit-1', body: { estimatedPrice: 49 }, actor })
      .then((r) => r, (e) => e);
    expect(outcome?.reason).not.toBe('ROW_VERSION_DRIFT');
  });
});

describe('assertApprovedRepriceState: the related state rechecked inside the save', () => {
  const { assertApprovedRepriceState } = require('../routes/admin-schedule');
  const Renewals = require('../services/annual-prepay-renewals');
  const approved = { addonCount: 0, billingLane: 'per_visit', refreshablePrepayTerm: false };
  function fakeTrx({ addons = 0, customer = { id: 'cust-1', billing_mode: 'per_visit' }, term = null, staged = [], attempts = [], snapshotAttempts = [], records = [] } = {}) {
    jest.spyOn(Renewals, 'refreshableTermsForCustomer').mockResolvedValue(term ? [term] : []);
    return (table) => {
      let useSnapshots = false;
      const q = {
        where() { return q; },
        whereIn() { return q; },
        whereNotNull() { useSnapshots = true; return q; },
      };
      if (table === 'scheduled_services') q.first = async () => ({ customer_id: 'cust-1' });
      if (table === 'customers') q.first = async () => customer;
      if (table === 'scheduled_service_addons') q.count = async () => [{ count: String(addons) }];
      if (table === 'staged_service_completions') q.select = async () => staged;
      if (table === 'service_completion_attempts') q.select = async () => (useSnapshots ? snapshotAttempts : attempts);
      if (table === 'service_records') q.select = async () => records;
      return q;
    };
  }
  afterEach(() => jest.restoreAllMocks());

  test('the approved state passes', async () => {
    await expect(assertApprovedRepriceState(fakeTrx(), 'visit-1', approved)).resolves.toBeUndefined();
  });

  test.each([
    ['an add-on line was added', { addons: 1 }],
    ['the customer moved to monthly membership', { customer: { id: 'cust-1', billing_mode: 'monthly_membership', monthly_rate: '89.00' } }],
    ['a term the save would refresh appeared (active, prepay invoice voided)', { term: { id: 'term-1', status: 'active', prepay_invoice_id: 'inv-void' } }],
    ['a staged completion is pending or committing', { staged: [{ scheduled_service_id: 'visit-1' }] }],
    ['a completion attempt is active', { attempts: [{ service_id: 'visit-1' }] }],
    ['a failed completion attempt persisted a snapshot', { snapshotAttempts: [{ service_id: 'visit-1' }] }],
    ['a service record already exists for the visit', { records: [{ scheduled_service_id: 'visit-1' }] }],
  ])('%s: refuses 409 before any write', async (_label, state) => {
    await expect(assertApprovedRepriceState(fakeTrx(state), 'visit-1', approved))
      .rejects.toMatchObject({ statusCode: 409, code: 'VISIT_CHANGED_RETRY', reason: 'REPRICE_APPROVAL_DRIFT' });
  });

  test('lockStopIfPriceOrReprice acquires the stop lock for price edits or IB reprices, skips lockStopForRow for address-only bookings, and maps VISIT_STOP_MOVED', async () => {
    const { lockStopIfPriceOrReprice } = require('../routes/admin-schedule');
    const VisitGroups = require('../services/visit-groups');
    const spy = jest.spyOn(VisitGroups, 'lockStopForRow').mockResolvedValue('stop-key');
    const makeTrx = (peekRow, lockedRow = peekRow) => {
      let sawForUpdate = false;
      return () => {
        const q = {
          where: () => q,
          forUpdate: () => { sawForUpdate = true; return q; },
          first: async () => (sawForUpdate ? lockedRow : peekRow),
        };
        return q;
      };
    };
    const linkedTrx = makeTrx({ customer_id: 'cust-1', property_id: null, scheduled_date: '2099-01-15' });

    await lockStopIfPriceOrReprice(linkedTrx, 'visit-1', { preReadVisitId: 'v-1', priceEditPosted: true });
    await lockStopIfPriceOrReprice(linkedTrx, 'visit-1', { reassignSeenVisitId: 'v-1', priceEditPosted: true });
    await lockStopIfPriceOrReprice(linkedTrx, 'visit-1', { priceEditPosted: false, approvedRepriceState: null });
    expect(spy).not.toHaveBeenCalled();

    await lockStopIfPriceOrReprice(linkedTrx, 'visit-1', { priceEditPosted: true });
    await lockStopIfPriceOrReprice(linkedTrx, 'visit-1', { approvedRepriceState: approved });
    await lockStopIfPriceOrReprice(linkedTrx, 'visit-1', { createInvoicePosted: true });
    expect(spy).toHaveBeenCalledTimes(3);
    expect(spy).toHaveBeenCalledWith(linkedTrx, 'visit-1');

    // Address-only booking (no customer_id and no property_id) must not crash stopBaseKey inside lockStopForRow
    const addressOnlyTrx = makeTrx({ customer_id: null, property_id: null, scheduled_date: '2099-01-15' });
    await expect(lockStopIfPriceOrReprice(addressOnlyTrx, 'visit-1', { priceEditPosted: true })).resolves.toBeUndefined();
    expect(spy).toHaveBeenCalledTimes(3);

    // If an address-only booking gains a customer/property before FOR UPDATE, fail closed with VISIT_CHANGED_RETRY
    const racedTrx = makeTrx(
      { customer_id: null, property_id: null, scheduled_date: '2099-01-15' },
      { customer_id: 'cust-1', property_id: null, scheduled_date: '2099-01-15' },
    );
    await expect(lockStopIfPriceOrReprice(racedTrx, 'visit-1', { priceEditPosted: true }))
      .rejects.toMatchObject({ statusCode: 409, code: 'VISIT_CHANGED_RETRY' });

    spy.mockRejectedValueOnce(Object.assign(new Error('moved'), { code: 'VISIT_STOP_MOVED' }));
    await expect(lockStopIfPriceOrReprice(linkedTrx, 'visit-1', { approvedRepriceState: approved }))
      .rejects.toMatchObject({ statusCode: 409, code: 'VISIT_CHANGED_RETRY' });
  });
});
