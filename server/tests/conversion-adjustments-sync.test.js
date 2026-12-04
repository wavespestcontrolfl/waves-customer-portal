process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
jest.setTimeout(30000);

jest.mock('../services/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

const mockGetCustomer = jest.fn();
jest.mock('../services/ads/google-ads', () => ({
  getCustomer: (...args) => mockGetCustomer(...args),
}));

let mockCurrentRole = 'admin';
jest.mock('../middleware/admin-auth', () => {
  const actual = jest.requireActual('../middleware/admin-auth');
  return {
    ...actual,
    adminAuthenticate: (req, _res, next) => {
      req.technician = { id: 'staff-1', role: mockCurrentRole };
      req.technicianId = 'staff-1';
      req.techRole = mockCurrentRole;
      return next();
    },
  };
});

// Configurable in-memory Knex mock supporting where / whereIn / select / orderBy / limit / update
const dbState = {
  uploads: [],
  invoices: [],
  payments: [],
  leads: [],
  updates: [],
  queries: [],
};

function matchesCondition(row, field, op, val) {
  const actual = row[field];
  if (op === '=') return actual === val;
  if (op === '>=') return new Date(actual).getTime() >= new Date(val).getTime();
  if (op === '<') {
    if (field === 'event_timestamp') return new Date(actual).getTime() < new Date(val).getTime();
    return String(actual) < String(val);
  }
  return false;
}

function createClauseList() {
  const andClauses = [];
  const orClauses = [];
  const sub = {
    where(arg1, arg2, arg3) {
      if (typeof arg1 === 'function') {
        const nested = createClauseList();
        arg1(nested);
        andClauses.push((r) => nested.eval(r));
      } else if (arg3 !== undefined) {
        andClauses.push((r) => matchesCondition(r, arg1, arg2, arg3));
      } else {
        andClauses.push((r) => matchesCondition(r, arg1, '=', arg2));
      }
      return sub;
    },
    orWhere(arg1, arg2, arg3) {
      if (typeof arg1 === 'function') {
        const nested = createClauseList();
        arg1(nested);
        orClauses.push((r) => nested.eval(r));
      } else if (arg3 !== undefined) {
        orClauses.push((r) => matchesCondition(r, arg1, arg2, arg3));
      } else {
        orClauses.push((r) => matchesCondition(r, arg1, '=', arg2));
      }
      return sub;
    },
    whereIn(field, vals) {
      const set = new Set(vals.map(String));
      andClauses.push((r) => r[field] != null && set.has(String(r[field])));
      return sub;
    },
    orWhereIn(field, vals) {
      const set = new Set(vals.map(String));
      orClauses.push((r) => r[field] != null && set.has(String(r[field])));
      return sub;
    },
    eval(row) {
      const hasAnd = andClauses.length > 0;
      const hasOr = orClauses.length > 0;
      if (hasAnd && hasOr) return andClauses.every((fn) => fn(row)) || orClauses.some((fn) => fn(row));
      if (hasAnd) return andClauses.every((fn) => fn(row));
      if (hasOr) return orClauses.some((fn) => fn(row));
      return true;
    },
  };
  return sub;
}

function createQueryBuilder(table) {
  const filters = [];
  const fnFilters = [];
  let inFilter = null;
  let limitVal = null;
  const orderSpecs = [];

  const applyFilters = (rows) => {
    let out = rows.filter((r) => {
      for (const f of filters) {
        if (!matchesCondition(r, f.field, f.op, f.val)) return false;
      }
      for (const fn of fnFilters) {
        if (!fn(r)) return false;
      }
      if (inFilter) {
        const set = new Set(inFilter.vals.map(String));
        if (!set.has(String(r[inFilter.field]))) return false;
      }
      return true;
    });
    if (orderSpecs.length) {
      out = [...out].sort((a, b) => {
        for (const { col, dir } of orderSpecs) {
          let diff = 0;
          if (col === 'event_timestamp') {
            diff = new Date(a[col]).getTime() - new Date(b[col]).getTime();
          } else {
            diff = String(a[col] || '').localeCompare(String(b[col] || ''));
          }
          if (diff !== 0) return dir === 'desc' ? -diff : diff;
        }
        return 0;
      });
    }
    if (limitVal != null) out = out.slice(0, limitVal);
    return out;
  };

  const builder = {
    where(arg1, arg2, arg3) {
      if (typeof arg1 === 'function') {
        const sub = createClauseList();
        arg1(sub);
        fnFilters.push((r) => sub.eval(r));
      } else if (arg1 && typeof arg1 === 'object') {
        for (const [k, v] of Object.entries(arg1)) filters.push({ field: k, op: '=', val: v });
      } else if (arg3 !== undefined) {
        filters.push({ field: arg1, op: arg2, val: arg3 });
      } else {
        filters.push({ field: arg1, op: '=', val: arg2 });
      }
      return builder;
    },
    whereIn(field, vals) {
      inFilter = { field, vals };
      return builder;
    },
    select() { return builder; },
    orderBy(col, dir = 'asc') { orderSpecs.push({ col, dir }); return builder; },
    limit(n) { limitVal = n; return builder; },
    first() {
      const rows = applyFilters(dbState[table === 'google_ads_conversion_uploads' ? 'uploads' : table] || []);
      return Promise.resolve(rows[0] || null);
    },
    update(patch) {
      const targetKey = table === 'google_ads_conversion_uploads' ? 'uploads' : table;
      const matched = applyFilters(dbState[targetKey] || []);
      for (const row of matched) {
        Object.assign(row, patch);
      }
      dbState.updates.push({ table, filters: [...filters], patch, matchedCount: matched.length });
      return Promise.resolve(matched.length);
    },
    then(resolve, reject) {
      const key = table === 'google_ads_conversion_uploads' ? 'uploads' : table;
      dbState.queries.push({ table, filters: [...filters], fnFilterCount: fnFilters.length, inFilter, limitVal });
      const rows = applyFilters(dbState[key] || []);
      return Promise.resolve(rows).then(resolve, reject);
    },
  };
  return builder;
}

const mockDb = jest.fn((table) => createQueryBuilder(table));
mockDb.fn = { now: jest.fn(() => 'NOW()') };
mockDb.raw = jest.fn();

jest.mock('../models/db', () => mockDb);

const express = require('express');
const adsRouter = require('../routes/admin-ads');
const syncService = require('../services/ads/conversion-adjustments-sync');

const ORIG_ENV = { ...process.env };
const NOW = new Date('2026-11-29T11:00:00Z');

function setConfiguredEnv() {
  process.env.GOOGLE_ADS_DEVELOPER_TOKEN = 'dev-tok';
  process.env.GOOGLE_ADS_CLIENT_ID = 'client-id';
  process.env.GOOGLE_ADS_CLIENT_SECRET = 'client-secret';
  process.env.GOOGLE_ADS_REFRESH_TOKEN = 'refresh-tok';
  process.env.GOOGLE_ADS_CUSTOMER_ID = '555-666-7777';
  process.env.GOOGLE_ADS_DATA_MANAGER_CUSTOMER_ID = '555-666-7777';
  process.env.GOOGLE_ADS_DM_COMPLETED_JOB_CONVERSION_ACTION_ID = '111222333';
  process.env.GOOGLE_ADS_DM_QUALIFIED_LEAD_CONVERSION_ACTION_ID = '444555666';
}

function clearAdsEnv() {
  delete process.env.GOOGLE_ADS_DEVELOPER_TOKEN;
  delete process.env.GOOGLE_ADS_CLIENT_ID;
  delete process.env.GOOGLE_ADS_CLIENT_SECRET;
  delete process.env.GOOGLE_ADS_REFRESH_TOKEN;
  delete process.env.GOOGLE_ADS_CUSTOMER_ID;
  delete process.env.GOOGLE_ADS_DATA_MANAGER_CUSTOMER_ID;
  delete process.env.GOOGLE_ADS_DM_COMPLETED_JOB_CONVERSION_ACTION_ID;
  delete process.env.GOOGLE_ADS_DATA_MANAGER_COMPLETED_JOB_CONVERSION_ACTION_ID;
  delete process.env.GOOGLE_ADS_DM_QUALIFIED_LEAD_CONVERSION_ACTION_ID;
  delete process.env.GOOGLE_ADS_DATA_MANAGER_QUALIFIED_LEAD_CONVERSION_ACTION_ID;
  delete process.env.GOOGLE_ADS_CONVERSION_ACTION_ID;
  delete process.env.GATE_GOOGLE_ADS_CONVERSION_ADJUSTMENTS;
}

let server;
let baseUrl;
beforeAll((done) => {
  const app = express();
  app.use(express.json());
  app.use('/api/admin/ads', adsRouter);
  server = app.listen(0, () => {
    baseUrl = `http://127.0.0.1:${server.address().port}`;
    done();
  });
});

afterAll((done) => {
  process.env = ORIG_ENV;
  server.close(done);
});

async function call(method, path, body) {
  const res = await fetch(`${baseUrl}/api/admin/ads${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

beforeEach(() => {
  jest.clearAllMocks();
  process.env = { ...ORIG_ENV };
  clearAdsEnv();
  setConfiguredEnv();
  mockCurrentRole = 'admin';
  dbState.uploads = [];
  dbState.invoices = [];
  dbState.payments = [];
  dbState.leads = [];
  dbState.updates = [];
  dbState.queries = [];
});

describe('conversion-adjustments-sync candidate detection', () => {
  test('detects RETRACTION for voided, refunded, cancelled, archived, missing, and zero-value invoices', async () => {
    dbState.uploads = [
      {
        id: 'u-void',
        conversion_type: 'completed_job_revenue',
        transaction_id: 'waves_completed_job:sr-void',
        event_timestamp: '2026-11-20T12:00:00Z',
        conversion_value: '250.00',
        currency: 'USD',
        invoice_id: 'inv-void',
        status: 'sent',
        payload_summary: {},
        updated_at: '2026-11-20T12:00:00Z',
      },
      {
        id: 'u-refund',
        conversion_type: 'completed_job_revenue',
        transaction_id: 'waves_completed_job:sr-refund',
        event_timestamp: '2026-11-21T12:00:00Z',
        conversion_value: '300.00',
        currency: 'USD',
        invoice_id: 'inv-refund',
        status: 'sent',
        payload_summary: {},
        updated_at: '2026-11-21T12:00:00Z',
      },
      {
        id: 'u-cancelled',
        conversion_type: 'completed_job_revenue',
        transaction_id: 'waves_completed_job:sr-cancel',
        event_timestamp: '2026-11-22T12:00:00Z',
        conversion_value: '175.00',
        currency: 'USD',
        invoice_id: 'inv-cancel',
        status: 'sent',
        payload_summary: {},
        updated_at: '2026-11-22T12:00:00Z',
      },
      {
        id: 'u-archived',
        conversion_type: 'completed_job_revenue',
        transaction_id: 'waves_completed_job:sr-arch',
        event_timestamp: '2026-11-22T12:00:00Z',
        conversion_value: '150.00',
        currency: 'USD',
        invoice_id: 'inv-arch',
        status: 'sent',
        payload_summary: {},
        updated_at: '2026-11-22T12:00:00Z',
      },
      {
        id: 'u-missing',
        conversion_type: 'completed_job_revenue',
        transaction_id: 'waves_completed_job:sr-missing',
        event_timestamp: '2026-11-23T12:00:00Z',
        conversion_value: '125.00',
        currency: 'USD',
        invoice_id: 'inv-missing',
        status: 'sent',
        payload_summary: {},
        updated_at: '2026-11-23T12:00:00Z',
      },
      {
        id: 'u-payment-refund',
        conversion_type: 'completed_job_revenue',
        transaction_id: 'waves_completed_job:sr-payref',
        event_timestamp: '2026-11-24T12:00:00Z',
        conversion_value: '220.00',
        currency: 'USD',
        invoice_id: 'inv-payref',
        status: 'sent',
        payload_summary: {},
        updated_at: '2026-11-24T12:00:00Z',
      },
    ];

    dbState.invoices = [
      { id: 'inv-void', status: 'void', total: '250.00', archived_at: null, updated_at: '2026-11-25T10:00:00Z' },
      { id: 'inv-refund', status: 'refunded', total: '300.00', archived_at: null, updated_at: '2026-11-25T11:00:00Z' },
      { id: 'inv-cancel', status: 'cancelled', total: '175.00', archived_at: null, updated_at: '2026-11-25T12:00:00Z' },
      { id: 'inv-arch', status: 'paid', total: '150.00', archived_at: '2026-11-25T13:00:00Z', updated_at: '2026-11-25T13:00:00Z' },
      {
        id: 'inv-payref',
        status: 'paid',
        total: '220.00',
        archived_at: null,
        stripe_payment_intent_id: 'pi_refunded_1',
        updated_at: '2026-11-25T14:00:00Z',
      },
    ];

    dbState.payments = [
      {
        id: 'pay-1',
        status: 'refunded',
        refund_status: 'full',
        refund_amount: '220.00',
        stripe_payment_intent_id: 'pi_refunded_1',
        refunded_at: '2026-11-26T09:00:00Z',
        updated_at: '2026-11-26T09:00:00Z',
      },
    ];

    const candidates = await syncService.findConversionAdjustmentCandidates({ now: NOW, knex: mockDb });
    expect(candidates).toHaveLength(6);
    for (const c of candidates) {
      expect(c.adjustmentType).toBe('RETRACTION');
      expect(c.adjustedValue).toBeNull();
      expect(c.conversionActionId).toBe('111222333');
    }
    expect(candidates.find((c) => c.orderId === 'waves_completed_job:sr-payref')).toMatchObject({
      reason: 'payment_refunded',
      adjustmentDateTime: '2026-11-26T09:00:00.000Z',
    });
    expect(candidates.find((c) => c.orderId === 'waves_completed_job:sr-missing')).toMatchObject({
      reason: 'invoice_missing',
      adjustmentDateTime: '2026-11-23T12:00:00.000Z',
    });
  });

  test('detects RETRACTION for disqualified and junk NON_ENGAGED_LEAD_STATUSES leads (excluding handled online bookings)', async () => {
    dbState.uploads = [
      {
        id: 'u-disq',
        conversion_type: 'qualified_lead',
        transaction_id: 'waves_qualified_lead:l-1',
        event_timestamp: '2026-11-20T12:00:00Z',
        conversion_value: null,
        currency: 'USD',
        lead_id: 'l-1',
        status: 'sent',
        payload_summary: {},
        updated_at: '2026-11-20T12:00:00Z',
      },
      {
        id: 'u-spam',
        conversion_type: 'qualified_lead',
        transaction_id: 'waves_qualified_lead:l-2',
        event_timestamp: '2026-11-20T12:00:00Z',
        conversion_value: null,
        currency: 'USD',
        lead_id: 'l-2',
        status: 'sent',
        payload_summary: {},
        updated_at: '2026-11-20T12:00:00Z',
      },
      {
        id: 'u-cancel',
        conversion_type: 'qualified_lead',
        transaction_id: 'waves_qualified_lead:l-3',
        event_timestamp: '2026-11-20T12:00:00Z',
        conversion_value: null,
        currency: 'USD',
        lead_id: 'l-3',
        status: 'sent',
        payload_summary: {},
        updated_at: '2026-11-20T12:00:00Z',
      },
      {
        id: 'u-won',
        conversion_type: 'qualified_lead',
        transaction_id: 'waves_qualified_lead:l-4',
        event_timestamp: '2026-11-20T12:00:00Z',
        conversion_value: null,
        currency: 'USD',
        lead_id: 'l-4',
        status: 'sent',
        payload_summary: {},
        updated_at: '2026-11-20T12:00:00Z',
      },
      {
        id: 'u-handled',
        conversion_type: 'qualified_lead',
        transaction_id: 'waves_qualified_lead:l-5',
        event_timestamp: '2026-11-20T12:00:00Z',
        conversion_value: null,
        currency: 'USD',
        lead_id: 'l-5',
        status: 'sent',
        payload_summary: {},
        updated_at: '2026-11-20T12:00:00Z',
      },
    ];

    dbState.leads = [
      { id: 'l-1', status: 'disqualified', deleted_at: null, updated_at: '2026-11-24T10:00:00Z' },
      { id: 'l-2', status: 'spam', deleted_at: null, updated_at: '2026-11-24T11:00:00Z' },
      { id: 'l-3', status: 'cancelled', deleted_at: null, updated_at: '2026-11-24T12:00:00Z' },
      { id: 'l-4', status: 'won', deleted_at: null, updated_at: '2026-11-24T13:00:00Z' },
      { id: 'l-5', status: 'handled', deleted_at: null, updated_at: '2026-11-24T14:00:00Z' },
    ];

    const candidates = await syncService.findConversionAdjustmentCandidates({ now: NOW, knex: mockDb });
    expect(candidates).toHaveLength(3);
    expect(candidates.map((c) => c.leadId).sort()).toEqual(['l-1', 'l-2', 'l-3']);
    for (const c of candidates) {
      expect(c.adjustmentType).toBe('RETRACTION');
      expect(c.conversionActionId).toBe('444555666');
    }
  });

  test('triggers RESTATEMENT when net invoice delta >= $0.50 and skips when < $0.50', async () => {
    dbState.uploads = [
      {
        id: 'u-upgrade',
        conversion_type: 'completed_job_revenue',
        transaction_id: 'waves_completed_job:sr-up',
        event_timestamp: '2026-11-20T12:00:00Z',
        conversion_value: '200.00',
        currency: 'USD',
        invoice_id: 'inv-up',
        status: 'sent',
        payload_summary: {},
        updated_at: '2026-11-20T12:00:00Z',
      },
      {
        id: 'u-partial',
        conversion_type: 'completed_job_revenue',
        transaction_id: 'waves_completed_job:sr-part',
        event_timestamp: '2026-11-20T12:00:00Z',
        conversion_value: '200.00',
        currency: 'USD',
        invoice_id: 'inv-part',
        status: 'sent',
        payload_summary: {},
        updated_at: '2026-11-20T12:00:00Z',
      },
      {
        id: 'u-tiny',
        conversion_type: 'completed_job_revenue',
        transaction_id: 'waves_completed_job:sr-tiny',
        event_timestamp: '2026-11-20T12:00:00Z',
        conversion_value: '200.00',
        currency: 'USD',
        invoice_id: 'inv-tiny',
        status: 'sent',
        payload_summary: {},
        updated_at: '2026-11-20T12:00:00Z',
      },
    ];

    dbState.invoices = [
      { id: 'inv-up', status: 'paid', total: '200.50', archived_at: null, updated_at: '2026-11-26T10:00:00Z' },
      {
        id: 'inv-part',
        status: 'paid',
        total: '200.00',
        archived_at: null,
        stripe_payment_intent_id: 'pi_part_1',
        updated_at: '2026-11-26T11:00:00Z',
      },
      { id: 'inv-tiny', status: 'paid', total: '200.49', archived_at: null, updated_at: '2026-11-26T12:00:00Z' },
    ];

    dbState.payments = [
      {
        id: 'pay-part',
        status: 'paid',
        refund_status: 'partial',
        refund_amount: '40.00',
        stripe_payment_intent_id: 'pi_part_1',
        refunded_at: '2026-11-27T08:00:00Z',
        updated_at: '2026-11-27T08:00:00Z',
      },
    ];

    const candidates = await syncService.findConversionAdjustmentCandidates({ now: NOW, knex: mockDb });
    expect(candidates).toHaveLength(2);
    expect(candidates.find((c) => c.orderId === 'waves_completed_job:sr-up')).toMatchObject({
      adjustmentType: 'RESTATEMENT',
      adjustedValue: 200.5,
      previousValue: 200,
    });
    expect(candidates.find((c) => c.orderId === 'waves_completed_job:sr-part')).toMatchObject({
      adjustmentType: 'RESTATEMENT',
      adjustedValue: 160,
      previousValue: 200,
      adjustmentDateTime: '2026-11-27T08:00:00.000Z',
    });
  });

  test('enforces 55-day cutoff and status="sent" filter', async () => {
    // 55 days before 2026-11-29T11:00:00Z = 2026-10-05T11:00:00Z
    dbState.uploads = [
      {
        id: 'u-too-old',
        conversion_type: 'completed_job_revenue',
        transaction_id: 'waves_completed_job:sr-old',
        event_timestamp: '2026-10-05T10:59:59Z',
        conversion_value: '200.00',
        invoice_id: 'inv-old',
        status: 'sent',
        payload_summary: {},
        updated_at: '2026-10-05T10:59:59Z',
      },
      {
        id: 'u-in-window',
        conversion_type: 'completed_job_revenue',
        transaction_id: 'waves_completed_job:sr-in',
        event_timestamp: '2026-10-05T11:00:00Z',
        conversion_value: '200.00',
        invoice_id: 'inv-in',
        status: 'sent',
        payload_summary: {},
        updated_at: '2026-10-05T11:00:00Z',
      },
      {
        id: 'u-pending',
        conversion_type: 'completed_job_revenue',
        transaction_id: 'waves_completed_job:sr-pend',
        event_timestamp: '2026-11-20T12:00:00Z',
        conversion_value: '200.00',
        invoice_id: 'inv-pend',
        status: 'pending',
        payload_summary: {},
        updated_at: '2026-11-20T12:00:00Z',
      },
    ];
    dbState.invoices = [
      { id: 'inv-old', status: 'void', total: '200.00', updated_at: '2026-11-25T10:00:00Z' },
      { id: 'inv-in', status: 'void', total: '200.00', updated_at: '2026-11-25T10:00:00Z' },
      { id: 'inv-pend', status: 'void', total: '200.00', updated_at: '2026-11-25T10:00:00Z' },
    ];

    const candidates = await syncService.findConversionAdjustmentCandidates({ now: NOW, knex: mockDb });
    expect(candidates).toHaveLength(1);
    expect(candidates[0].orderId).toBe('waves_completed_job:sr-in');
  });

  test('is idempotent via payload_summary.lastAdjustment and supports subsequent restatement or retraction', async () => {
    dbState.uploads = [
      {
        id: 'u-already-retracted',
        conversion_type: 'completed_job_revenue',
        transaction_id: 'waves_completed_job:sr-ret',
        event_timestamp: '2026-11-20T12:00:00Z',
        conversion_value: '200.00',
        invoice_id: 'inv-ret',
        status: 'sent',
        payload_summary: {
          lastAdjustment: { adjustmentType: 'RETRACTION', status: 'sent', sentAt: '2026-11-25T00:00:00Z' },
        },
        updated_at: '2026-11-25T00:00:00Z',
      },
      {
        id: 'u-same-restated',
        conversion_type: 'completed_job_revenue',
        transaction_id: 'waves_completed_job:sr-same',
        event_timestamp: '2026-11-20T12:00:00Z',
        conversion_value: '200.00',
        invoice_id: 'inv-same',
        status: 'sent',
        payload_summary: {
          lastAdjustment: { adjustmentType: 'RESTATEMENT', adjustedValue: 500, status: 'sent', sentAt: '2026-11-25T00:00:00Z' },
        },
        updated_at: '2026-11-25T00:00:00Z',
      },
      {
        id: 'u-second-upgrade',
        conversion_type: 'completed_job_revenue',
        transaction_id: 'waves_completed_job:sr-2nd',
        event_timestamp: '2026-11-20T12:00:00Z',
        conversion_value: '200.00',
        invoice_id: 'inv-2nd',
        status: 'sent',
        payload_summary: {
          lastAdjustment: { adjustmentType: 'RESTATEMENT', adjustedValue: 500, status: 'sent', sentAt: '2026-11-25T00:00:00Z' },
        },
        updated_at: '2026-11-25T00:00:00Z',
      },
      {
        id: 'u-restated-then-void',
        conversion_type: 'completed_job_revenue',
        transaction_id: 'waves_completed_job:sr-rv',
        event_timestamp: '2026-11-20T12:00:00Z',
        conversion_value: '200.00',
        invoice_id: 'inv-rv',
        status: 'sent',
        payload_summary: {
          lastAdjustment: { adjustmentType: 'RESTATEMENT', adjustedValue: 500, status: 'sent', sentAt: '2026-11-25T00:00:00Z' },
        },
        updated_at: '2026-11-25T00:00:00Z',
      },
    ];

    dbState.invoices = [
      { id: 'inv-ret', status: 'void', total: '200.00', updated_at: '2026-11-26T00:00:00Z' },
      { id: 'inv-same', status: 'paid', total: '500.25', updated_at: '2026-11-26T00:00:00Z' },
      // Even though total reverted to original 200, baseline is lastAdjustment.adjustedValue (500) -> triggers 2nd restatement!
      { id: 'inv-2nd', status: 'paid', total: '200.00', updated_at: '2026-11-26T00:00:00Z' },
      { id: 'inv-rv', status: 'void', total: '500.00', updated_at: '2026-11-26T00:00:00Z' },
    ];

    const candidates = await syncService.findConversionAdjustmentCandidates({ now: NOW, knex: mockDb });
    expect(candidates).toHaveLength(2);
    expect(candidates.find((c) => c.orderId === 'waves_completed_job:sr-2nd')).toMatchObject({
      adjustmentType: 'RESTATEMENT',
      adjustedValue: 200,
      previousValue: 500,
    });
    expect(candidates.find((c) => c.orderId === 'waves_completed_job:sr-rv')).toMatchObject({
      adjustmentType: 'RETRACTION',
    });
  });
});

describe('conversion-adjustments-sync execution, partialFailureError safety, and gate behavior', () => {
  test('gate-off dry-run makes 0 Google Ads calls and leaves payload_summary untouched', async () => {
    dbState.uploads = [
      {
        id: 'u-1',
        conversion_type: 'completed_job_revenue',
        transaction_id: 'waves_completed_job:sr-1',
        event_timestamp: '2026-11-20T12:00:00Z',
        conversion_value: '200.00',
        invoice_id: 'inv-1',
        status: 'sent',
        payload_summary: { existingKey: true },
        updated_at: '2026-11-20T12:00:00Z',
      },
    ];
    dbState.invoices = [
      { id: 'inv-1', status: 'void', total: '200.00', updated_at: '2026-11-25T10:00:00Z' },
    ];

    // Even with dryRun: false passed, gate-off fails closed!
    const res = await syncService.runDailyConversionAdjustmentsSync({ dryRun: false, now: NOW, knex: mockDb });

    expect(res.gateLive).toBe(false);
    expect(res.dryRun).toBe(true);
    expect(res.uploaded).toBe(false);
    expect(res.stampedCount).toBe(0);
    expect(res.counts.retractions).toBe(1);
    expect(mockGetCustomer).not.toHaveBeenCalled();
    expect(dbState.updates).toHaveLength(0);
    expect(dbState.uploads[0].payload_summary).toEqual({ existingKey: true });
  });

  test('does NOT stamp lastAdjustment when partialFailureError lacks per-index failures', async () => {
    process.env.GATE_GOOGLE_ADS_CONVERSION_ADJUSTMENTS = 'true';
    dbState.uploads = [
      {
        id: 'u-1',
        conversion_type: 'completed_job_revenue',
        transaction_id: 'waves_completed_job:sr-1',
        event_timestamp: '2026-11-20T12:00:00Z',
        conversion_value: '200.00',
        invoice_id: 'inv-1',
        status: 'sent',
        payload_summary: { existingKey: true },
        updated_at: '2026-11-20T12:00:00Z',
      },
      {
        id: 'u-2',
        conversion_type: 'completed_job_revenue',
        transaction_id: 'waves_completed_job:sr-2',
        event_timestamp: '2026-11-21T12:00:00Z',
        conversion_value: '300.00',
        invoice_id: 'inv-2',
        status: 'sent',
        payload_summary: { existingKey: true },
        updated_at: '2026-11-21T12:00:00Z',
      },
    ];
    dbState.invoices = [
      { id: 'inv-1', status: 'void', total: '200.00', updated_at: '2026-11-25T10:00:00Z' },
      { id: 'inv-2', status: 'paid', total: '750.00', updated_at: '2026-11-25T11:00:00Z' },
    ];

    const uploadMock = jest.fn().mockResolvedValue({
      results: [{ order_id: 'waves_completed_job:sr-1' }, { adjustment_type: 'UNSPECIFIED' }],
      partial_failure_error: { code: 3, message: 'Partial failure without location details' },
    });
    mockGetCustomer.mockReturnValue({
      conversionAdjustmentUploads: { uploadConversionAdjustments: uploadMock },
    });

    const res = await syncService.runDailyConversionAdjustmentsSync({ dryRun: false, now: NOW, knex: mockDb });

    expect(uploadMock).toHaveBeenCalledTimes(1);
    expect(res.uploaded).toBe(true);
    expect(res.stampedCount).toBe(0);
    expect(dbState.updates).toHaveLength(0);
    expect(dbState.uploads[0].payload_summary.lastAdjustment).toBeUndefined();
    expect(dbState.uploads[1].payload_summary.lastAdjustment).toBeUndefined();
  });

  test('stamps only confirmed non-failed row when partialFailureError provides per-index error', async () => {
    process.env.GATE_GOOGLE_ADS_CONVERSION_ADJUSTMENTS = 'true';
    dbState.uploads = [
      {
        id: 'u-1',
        conversion_type: 'completed_job_revenue',
        transaction_id: 'waves_completed_job:sr-1',
        event_timestamp: '2026-11-21T12:00:00Z',
        conversion_value: '200.00',
        invoice_id: 'inv-1',
        status: 'sent',
        payload_summary: { keepMe: 1 },
        updated_at: '2026-11-21T12:00:00Z',
      },
      {
        id: 'u-2',
        conversion_type: 'completed_job_revenue',
        transaction_id: 'waves_completed_job:sr-2',
        event_timestamp: '2026-11-20T12:00:00Z',
        conversion_value: '300.00',
        invoice_id: 'inv-2',
        status: 'sent',
        payload_summary: { keepMe: 2 },
        updated_at: '2026-11-20T12:00:00Z',
      },
    ];
    dbState.invoices = [
      { id: 'inv-1', status: 'void', total: '200.00', updated_at: '2026-11-25T10:00:00Z' },
      { id: 'inv-2', status: 'paid', total: '750.00', updated_at: '2026-11-25T11:00:00Z' },
    ];

    const uploadMock = jest.fn().mockResolvedValue({
      results: [{ order_id: 'waves_completed_job:sr-1' }, { adjustment_type: 'UNSPECIFIED' }],
      partial_failure_error: {
        code: 3,
        message: 'One row failed',
        details: [{
          errors: [{ location: { field_path_elements: [{ field_name: 'conversion_adjustments', index: 1 }] } }],
        }],
      },
    });
    mockGetCustomer.mockReturnValue({
      conversionAdjustmentUploads: { uploadConversionAdjustments: uploadMock },
    });

    const res = await syncService.runDailyConversionAdjustmentsSync({ dryRun: false, now: NOW, knex: mockDb });

    expect(res.stampedCount).toBe(1);
    expect(dbState.uploads[0].status).toBe('sent');
    expect(JSON.parse(dbState.uploads[0].payload_summary)).toMatchObject({
      keepMe: 1,
      lastAdjustment: {
        adjustmentType: 'RETRACTION',
        status: 'sent',
        sentAt: NOW.toISOString(),
      },
    });
    expect(dbState.uploads[1].payload_summary).toEqual({ keepMe: 2 });
  });

  test('full success stamps lastAdjustment on all rows without modifying status="sent"', async () => {
    process.env.GATE_GOOGLE_ADS_CONVERSION_ADJUSTMENTS = 'true';
    dbState.uploads = [
      {
        id: 'u-1',
        conversion_type: 'completed_job_revenue',
        transaction_id: 'waves_completed_job:sr-1',
        event_timestamp: '2026-11-22T12:00:00Z',
        conversion_value: '200.00',
        invoice_id: 'inv-1',
        status: 'sent',
        payload_summary: { eventName: 'Waves - Completed Job Revenue' },
        updated_at: '2026-11-22T12:00:00Z',
      },
      {
        id: 'u-2',
        conversion_type: 'qualified_lead',
        transaction_id: 'waves_qualified_lead:l-2',
        event_timestamp: '2026-11-21T12:00:00Z',
        conversion_value: null,
        lead_id: 'l-2',
        status: 'sent',
        payload_summary: { eventName: 'Waves - Qualified Lead' },
        updated_at: '2026-11-21T12:00:00Z',
      },
    ];
    dbState.invoices = [
      { id: 'inv-1', status: 'paid', total: '840.00', updated_at: '2026-11-26T15:00:00Z' },
    ];
    dbState.leads = [
      { id: 'l-2', status: 'disqualified', deleted_at: null, updated_at: '2026-11-26T16:00:00Z' },
    ];

    const uploadMock = jest.fn().mockResolvedValue({
      results: [
        { order_id: 'waves_completed_job:sr-1', adjustment_type: 'RESTATEMENT' },
        { order_id: 'waves_qualified_lead:l-2', adjustment_type: 'RETRACTION' },
      ],
      partial_failure_error: null,
    });
    mockGetCustomer.mockReturnValue({
      conversionAdjustmentUploads: { uploadConversionAdjustments: uploadMock },
    });

    const res = await syncService.runDailyConversionAdjustmentsSync({ dryRun: false, now: NOW, knex: mockDb });

    expect(res.uploaded).toBe(true);
    expect(res.appliedCount).toBe(2);
    expect(res.failedCount).toBe(0);
    expect(res.stampedCount).toBe(2);

    expect(dbState.uploads[0].status).toBe('sent');
    expect(dbState.uploads[1].status).toBe('sent');
    expect(dbState.updates[0].patch.status).toBeUndefined();
    expect(JSON.parse(dbState.uploads[0].payload_summary)).toEqual({
      eventName: 'Waves - Completed Job Revenue',
      lastAdjustment: {
        adjustmentType: 'RESTATEMENT',
        adjustedValue: 840,
        adjustmentDateTime: '2026-11-26T15:00:00.000Z',
        status: 'sent',
        sentAt: NOW.toISOString(),
      },
    });
    expect(JSON.parse(dbState.uploads[1].payload_summary)).toEqual({
      eventName: 'Waves - Qualified Lead',
      lastAdjustment: {
        adjustmentType: 'RETRACTION',
        adjustmentDateTime: '2026-11-26T16:00:00.000Z',
        status: 'sent',
        sentAt: NOW.toISOString(),
      },
    });
  });
});

describe('admin-ads conversion-adjustments HTTP routes', () => {
  test('GET /preview returns read-only counts and candidates without calling Google Ads API', async () => {
    dbState.uploads = [
      {
        id: 'u-1',
        conversion_type: 'completed_job_revenue',
        transaction_id: 'waves_completed_job:sr-1',
        event_timestamp: new Date(Date.now() - 5 * 86400000).toISOString(),
        conversion_value: '200.00',
        invoice_id: 'inv-1',
        status: 'sent',
        payload_summary: {},
        updated_at: new Date().toISOString(),
      },
    ];
    dbState.invoices = [
      { id: 'inv-1', status: 'void', total: '200.00', updated_at: new Date().toISOString() },
    ];

    const res = await call('GET', '/conversion-adjustments/preview');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      gateLive: false,
      configured: true,
      counts: {
        total: 1,
        retractions: 1,
        restatements: 0,
        completedJobRevenue: 1,
        qualifiedLead: 0,
      },
    });
    expect(res.body.candidates).toHaveLength(1);
    expect(res.body.candidates[0].payloadSummary).toBeUndefined();
    expect(mockGetCustomer).not.toHaveBeenCalled();
  });

  test('POST /run defaults dryRun=!isLive(), fails closed when gate is off, and runs live when gate is on', async () => {
    dbState.uploads = [
      {
        id: 'u-1',
        conversion_type: 'completed_job_revenue',
        transaction_id: 'waves_completed_job:sr-1',
        event_timestamp: new Date(Date.now() - 5 * 86400000).toISOString(),
        conversion_value: '200.00',
        invoice_id: 'inv-1',
        status: 'sent',
        payload_summary: {},
        updated_at: new Date().toISOString(),
      },
    ];
    dbState.invoices = [
      { id: 'inv-1', status: 'paid', total: '600.00', updated_at: new Date().toISOString() },
    ];

    // Gate OFF even with dryRun=false -> fails closed
    const offRes = await call('POST', '/conversion-adjustments/run', { dryRun: false });
    expect(offRes.status).toBe(200);
    expect(offRes.body.dryRun).toBe(true);
    expect(offRes.body.uploaded).toBe(false);
    expect(mockGetCustomer).not.toHaveBeenCalled();
    expect(dbState.updates).toHaveLength(0);

    // Gate ON with omitted dryRun -> defaults to false (live) and uploads
    process.env.GATE_GOOGLE_ADS_CONVERSION_ADJUSTMENTS = 'true';
    const uploadMock = jest.fn().mockResolvedValue({
      results: [{ order_id: 'waves_completed_job:sr-1', adjustment_type: 'RESTATEMENT' }],
      partial_failure_error: null,
    });
    mockGetCustomer.mockReturnValue({
      conversionAdjustmentUploads: { uploadConversionAdjustments: uploadMock },
    });

    const liveRes = await call('POST', '/conversion-adjustments/run', {});
    expect(liveRes.status).toBe(200);
    expect(liveRes.body.dryRun).toBe(false);
    expect(liveRes.body.uploaded).toBe(true);
    expect(liveRes.body.stampedCount).toBe(1);
    expect(uploadMock).toHaveBeenCalledTimes(1);
  });

  test('technician role is rejected with 403 on preview and run', async () => {
    mockCurrentRole = 'technician';
    expect((await call('GET', '/conversion-adjustments/preview')).status).toBe(403);
    expect((await call('POST', '/conversion-adjustments/run', {})).status).toBe(403);
  });

  test('excludes refunded_surcharge_cents when computing base partial refund net value', async () => {
    const now = new Date('2026-11-29T10:00:00Z');
    dbState.uploads = [
      {
        id: 'u-sur-1',
        conversion_type: 'completed_job_revenue',
        transaction_id: 'waves_completed_job:sr-sur',
        event_timestamp: new Date(now.getTime() - 3 * 86400000).toISOString(),
        conversion_value: '200.00',
        invoice_id: 'inv-sur',
        status: 'sent',
        payload_summary: {},
        updated_at: now.toISOString(),
      },
    ];
    dbState.invoices = [
      {
        id: 'inv-sur',
        status: 'paid',
        total: '200.00',
        stripe_charge_id: 'ch_sur_1',
        updated_at: now.toISOString(),
      },
    ];
    dbState.payments = [
      {
        id: 'pay-sur-1',
        status: 'partially_refunded',
        refund_status: 'partial',
        refund_amount: '53.50',
        refunded_surcharge_cents: 350,
        stripe_charge_id: 'ch_sur_1',
        refunded_at: now.toISOString(),
      },
    ];

    const candidates = await syncService.findConversionAdjustmentCandidates({ now });
    expect(candidates).toHaveLength(1);
    expect(candidates[0].adjustmentType).toBe('RESTATEMENT');
    // Base refund = 53.50 - 3.50 = 50.00 -> net revenue = 200.00 - 50.00 = 150.00
    expect(candidates[0].adjustedValue).toBe(150);
  });

  test('paginates across >500 sent uploads so unchanged rows never starve older adjustments', async () => {
    const now = new Date('2026-11-29T10:00:00Z');
    const uploads = [];
    const invoices = [];

    for (let i = 0; i < 550; i += 1) {
      const invId = `inv-ok-${i}`;
      uploads.push({
        id: `u-ok-${String(i).padStart(4, '0')}`,
        conversion_type: 'completed_job_revenue',
        transaction_id: `waves_completed_job:sr-ok-${i}`,
        event_timestamp: new Date(now.getTime() - (i + 1) * 60000).toISOString(),
        conversion_value: '200.00',
        invoice_id: invId,
        status: 'sent',
        payload_summary: {},
        updated_at: now.toISOString(),
      });
      invoices.push({
        id: invId,
        status: 'paid',
        total: '200.00',
        updated_at: now.toISOString(),
      });
    }

    // Older row (#551 in newest-first order) inside the 55-day window is voided
    uploads.push({
      id: 'u-old-void',
      conversion_type: 'completed_job_revenue',
      transaction_id: 'waves_completed_job:sr-old-void',
      event_timestamp: new Date(now.getTime() - 10 * 86400000).toISOString(),
      conversion_value: '250.00',
      invoice_id: 'inv-old-void',
      status: 'sent',
      payload_summary: {},
      updated_at: now.toISOString(),
    });
    invoices.push({
      id: 'inv-old-void',
      status: 'void',
      total: '250.00',
      updated_at: now.toISOString(),
    });

    dbState.uploads = uploads;
    dbState.invoices = invoices;

    const candidates = await syncService.findConversionAdjustmentCandidates({ now, limit: 500 });
    expect(candidates).toHaveLength(1);
    expect(candidates[0]).toMatchObject({
      uploadId: 'u-old-void',
      adjustmentType: 'RETRACTION',
      reason: 'invoice_void',
    });
  });

  test('skips RESTATEMENT when invoice.total delta is solely card surcharge pass-through', async () => {
    const now = new Date('2026-12-03T11:00:00Z');
    dbState.uploads = [
      {
        id: 'u-sur-only',
        conversion_type: 'completed_job_revenue',
        transaction_id: 'waves_completed_job:sr-sur-only',
        event_timestamp: '2026-11-23T00:00:00Z',
        conversion_value: '231.00',
        invoice_id: 'inv-sur-only',
        status: 'sent',
        payload_summary: {},
        sent_at: '2026-11-25T11:40:00Z',
        updated_at: '2026-11-25T11:40:00Z',
      },
      {
        id: 'u-sur-plus-addon',
        conversion_type: 'completed_job_revenue',
        transaction_id: 'waves_completed_job:sr-sur-addon',
        event_timestamp: '2026-11-23T00:00:00Z',
        conversion_value: '231.00',
        invoice_id: 'inv-sur-addon',
        status: 'sent',
        payload_summary: {},
        sent_at: '2026-11-25T11:40:00Z',
        updated_at: '2026-11-25T11:40:00Z',
      },
      {
        id: 'u-sur-void',
        conversion_type: 'completed_job_revenue',
        transaction_id: 'waves_completed_job:sr-sur-void',
        event_timestamp: '2026-11-23T00:00:00Z',
        conversion_value: '231.00',
        invoice_id: 'inv-sur-void',
        status: 'sent',
        payload_summary: {},
        sent_at: '2026-11-25T11:40:00Z',
        updated_at: '2026-11-25T11:40:00Z',
      },
    ];
    dbState.invoices = [
      {
        id: 'inv-sur-only',
        status: 'paid',
        total: '237.69',
        stripe_payment_intent_id: 'pi_sur_only',
        updated_at: '2026-12-02T15:00:00Z',
      },
      {
        id: 'inv-sur-addon',
        status: 'paid',
        total: '287.69',
        stripe_payment_intent_id: 'pi_sur_addon',
        updated_at: '2026-12-02T15:00:00Z',
      },
      {
        id: 'inv-sur-void',
        status: 'void',
        total: '237.69',
        stripe_payment_intent_id: 'pi_sur_void',
        updated_at: '2026-12-02T15:00:00Z',
      },
    ];
    dbState.payments = [
      { id: 'p-1', status: 'paid', surcharge_amount_cents: 669, stripe_payment_intent_id: 'pi_sur_only' },
      { id: 'p-2', status: 'paid', surcharge_amount_cents: 669, stripe_payment_intent_id: 'pi_sur_addon' },
      { id: 'p-3', status: 'paid', surcharge_amount_cents: 669, stripe_payment_intent_id: 'pi_sur_void' },
    ];

    const candidates = await syncService.findConversionAdjustmentCandidates({ now });
    expect(candidates).toHaveLength(2);
    expect(candidates.find((c) => c.uploadId === 'u-sur-only')).toBeUndefined();
    expect(candidates.find((c) => c.uploadId === 'u-sur-plus-addon')).toMatchObject({
      adjustmentType: 'RESTATEMENT',
      adjustedValue: 287.69,
    });
    expect(candidates.find((c) => c.uploadId === 'u-sur-void')).toMatchObject({
      adjustmentType: 'RETRACTION',
      reason: 'invoice_void',
    });
  });

  test('skips RESTATEMENT for recurring_year1_acv uploads while still allowing RETRACTION', async () => {
    const now = new Date('2026-12-03T11:00:00Z');
    dbState.uploads = [
      {
        id: 'u-acv-paid',
        conversion_type: 'completed_job_revenue',
        transaction_id: 'waves_completed_job:sr-acv-paid',
        event_timestamp: '2026-11-28T00:00:00Z',
        conversion_value: '596.00',
        invoice_id: 'inv-acv-paid',
        status: 'sent',
        payload_summary: { valueSource: 'recurring_year1_acv' },
        sent_at: '2026-11-29T11:40:00Z',
        updated_at: '2026-11-29T11:40:00Z',
      },
      {
        id: 'u-acv-void',
        conversion_type: 'completed_job_revenue',
        transaction_id: 'waves_completed_job:sr-acv-void',
        event_timestamp: '2026-11-28T00:00:00Z',
        conversion_value: '596.00',
        invoice_id: 'inv-acv-void',
        status: 'sent',
        payload_summary: { valueSource: 'recurring_year1_acv' },
        sent_at: '2026-11-29T11:40:00Z',
        updated_at: '2026-11-29T11:40:00Z',
      },
    ];
    dbState.invoices = [
      { id: 'inv-acv-paid', status: 'paid', total: '149.00', updated_at: '2026-12-01T12:00:00Z' },
      { id: 'inv-acv-void', status: 'void', total: '149.00', updated_at: '2026-12-01T12:00:00Z' },
    ];

    const candidates = await syncService.findConversionAdjustmentCandidates({ now });
    expect(candidates).toHaveLength(1);
    expect(candidates[0]).toMatchObject({
      uploadId: 'u-acv-void',
      adjustmentType: 'RETRACTION',
      reason: 'invoice_void',
    });
  });

  test('stamps terminal CONVERSION_NOT_FOUND after 24h settle window (even when all fail) and skips future scans', async () => {
    process.env.GATE_GOOGLE_ADS_CONVERSION_ADJUSTMENTS = 'true';
    const now = new Date('2026-12-03T11:20:00Z');
    dbState.uploads = [
      {
        id: 'u-old-cnf',
        conversion_type: 'completed_job_revenue',
        transaction_id: 'waves_completed_job:sr-old-cnf',
        event_timestamp: '2026-11-20T00:00:00Z',
        conversion_value: '200.00',
        invoice_id: 'inv-old-cnf',
        status: 'sent',
        payload_summary: { keep: 'old' },
        sent_at: '2026-12-01T11:40:00Z',
        updated_at: '2026-12-01T11:40:00Z',
      },
      {
        id: 'u-fresh-cnf',
        conversion_type: 'completed_job_revenue',
        transaction_id: 'waves_completed_job:sr-fresh-cnf',
        event_timestamp: '2026-12-02T20:00:00Z',
        conversion_value: '200.00',
        invoice_id: 'inv-fresh-cnf',
        status: 'sent',
        payload_summary: { keep: 'fresh' },
        sent_at: '2026-12-03T06:40:00Z',
        updated_at: '2026-12-03T06:40:00Z',
      },
    ];
    dbState.invoices = [
      { id: 'inv-old-cnf', status: 'void', total: '200.00', updated_at: '2026-12-02T15:00:00Z' },
      { id: 'inv-fresh-cnf', status: 'void', total: '200.00', updated_at: '2026-12-03T08:00:00Z' },
    ];

    // All rows failed -> uploaded=false; index 0 is numeric enum 5, index 1 is string CONVERSION_NOT_FOUND
    const uploadMock = jest.fn().mockResolvedValue({
      results: [{ adjustment_type: 'UNSPECIFIED' }, { adjustment_type: 'UNSPECIFIED' }],
      partial_failure_error: {
        code: 3,
        message: 'Conversion not found',
        details: [{
          errors: [
            {
              error_code: { conversion_adjustment_upload_error: 5 },
              location: { field_path_elements: [{ field_name: 'conversion_adjustments', index: 0 }] },
            },
            {
              error_code: { conversion_adjustment_upload_error: 'CONVERSION_NOT_FOUND' },
              location: { field_path_elements: [{ field_name: 'conversion_adjustments', index: 1 }] },
            },
          ],
        }],
      },
    });
    mockGetCustomer.mockReturnValue({
      conversionAdjustmentUploads: { uploadConversionAdjustments: uploadMock },
    });

    const res = await syncService.runDailyConversionAdjustmentsSync({ dryRun: false, now, knex: mockDb });
    expect(res.uploaded).toBe(false);
    expect(res.stampedCount).toBe(0);
    expect(res.terminalStampedCount).toBe(1);

    // Older (>= 24h) upload was stamped terminal; fresh (< 24h) upload stays retryable
    const oldRow = dbState.uploads.find((u) => u.id === 'u-old-cnf');
    const freshRow = dbState.uploads.find((u) => u.id === 'u-fresh-cnf');
    expect(oldRow.status).toBe('sent');
    expect(JSON.parse(oldRow.payload_summary)).toMatchObject({
      keep: 'old',
      lastAdjustment: {
        adjustmentType: 'RETRACTION',
        status: 'conversion_not_found',
        errorCode: 'CONVERSION_NOT_FOUND',
        recordedAt: now.toISOString(),
      },
    });
    expect(freshRow.payload_summary).toEqual({ keep: 'fresh' });

    // Next scan skips u-old-cnf permanently and only returns u-fresh-cnf
    const nextCandidates = await syncService.findConversionAdjustmentCandidates({ now, knex: mockDb });
    expect(nextCandidates.map((c) => c.uploadId)).toEqual(['u-fresh-cnf']);
  });

  test('stamps terminal already_retracted and expired outcomes and skips them on future scans', async () => {
    process.env.GATE_GOOGLE_ADS_CONVERSION_ADJUSTMENTS = 'true';
    const now = new Date('2026-12-03T11:20:00Z');
    dbState.uploads = [
      {
        id: 'u-already-ret',
        conversion_type: 'completed_job_revenue',
        transaction_id: 'waves_completed_job:sr-already-ret',
        event_timestamp: '2026-12-02T01:00:00Z',
        conversion_value: '200.00',
        invoice_id: 'inv-already-ret',
        status: 'sent',
        payload_summary: {},
        sent_at: '2026-12-03T06:40:00Z',
        updated_at: '2026-12-03T06:40:00Z',
      },
      {
        id: 'u-expired',
        conversion_type: 'completed_job_revenue',
        transaction_id: 'waves_completed_job:sr-expired',
        event_timestamp: '2026-12-02T00:00:00Z',
        conversion_value: '200.00',
        invoice_id: 'inv-expired',
        status: 'sent',
        payload_summary: {},
        sent_at: '2026-12-03T06:40:00Z',
        updated_at: '2026-12-03T06:40:00Z',
      },
    ];
    dbState.invoices = [
      { id: 'inv-already-ret', status: 'void', total: '200.00', updated_at: '2026-12-03T08:00:00Z' },
      { id: 'inv-expired', status: 'paid', total: '350.00', updated_at: '2026-12-03T08:00:00Z' },
    ];

    const uploadMock = jest.fn().mockResolvedValue({
      results: [{ adjustment_type: 'UNSPECIFIED' }, { adjustment_type: 'UNSPECIFIED' }],
      partial_failure_error: {
        code: 3,
        message: 'Terminal errors',
        details: [{
          errors: [
            {
              error_code: { conversion_adjustment_upload_error: 4 },
              location: { field_path_elements: [{ field_name: 'conversion_adjustments', index: 0 }] },
            },
            {
              error_code: { conversion_adjustment_upload_error: 6 },
              location: { field_path_elements: [{ field_name: 'conversion_adjustments', index: 1 }] },
            },
          ],
        }],
      },
    });
    mockGetCustomer.mockReturnValue({
      conversionAdjustmentUploads: { uploadConversionAdjustments: uploadMock },
    });

    const res = await syncService.runDailyConversionAdjustmentsSync({ dryRun: false, now, knex: mockDb });
    expect(res.terminalStampedCount).toBe(2);
    expect(JSON.parse(dbState.uploads[0].payload_summary).lastAdjustment).toMatchObject({
      status: 'already_retracted',
      errorCode: 'CONVERSION_ALREADY_RETRACTED',
    });
    expect(JSON.parse(dbState.uploads[1].payload_summary).lastAdjustment).toMatchObject({
      status: 'expired',
      errorCode: 'CONVERSION_EXPIRED',
    });

    const nextCandidates = await syncService.findConversionAdjustmentCandidates({ now, knex: mockDb });
    expect(nextCandidates).toHaveLength(0);
  });
});
