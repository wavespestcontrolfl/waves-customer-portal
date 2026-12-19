'use strict';

jest.mock('../utils/last-line-service', () => ({
  loadBatchLastServices: jest.fn(),
}));
jest.mock('../services/autopay-eligibility', () => ({
  loadBatchStripePaymentMethods: jest.fn(),
  customerOnAutopayFromMethods: jest.fn(),
}));

const { effectivePoolConcurrency } = require('../utils/bounded-pool');
const { loadBatchLastServices } = require('../utils/last-line-service');
const autopayEligibility = require('../services/autopay-eligibility');
const {
  loadBatchPropertyPrefs,
  loadBatchStatusLogs,
  loadBatchDispatchInvoices,
  loadBatchDispatchProjects,
  makeMemoizedProfileResolver,
  resolveDispatchAutopay,
  loadDispatchDayBatches,
} = require('../services/scheduling/dispatch-day-batches');

describe('dispatch-day-batches', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    loadBatchLastServices.mockResolvedValue({ resolve: jest.fn(async () => ({ lastService: null, lastLineService: null })) });
    autopayEligibility.loadBatchStripePaymentMethods.mockResolvedValue(new Map());
    autopayEligibility.customerOnAutopayFromMethods.mockReturnValue(false);
  });

  test('effectivePoolConcurrency returns 1 for Knex transactions and mocked db proxies, cap for pooled db', () => {
    expect(effectivePoolConcurrency({ isTransaction: true }, 4)).toBe(1);
    expect(effectivePoolConcurrency({ connection: { isTransaction: true } }, 4)).toBe(1);
    expect(effectivePoolConcurrency({ client: { transacting: true } }, 4)).toBe(1);
    expect(effectivePoolConcurrency({}, 4)).toBe(4);
  });

  test('loadDispatchDayBatches skips all DB queries when orderedServices is empty', async () => {
    const db = jest.fn();
    const res = await loadDispatchDayBatches(db, []);
    expect(db).not.toHaveBeenCalled();
    expect(loadBatchLastServices).not.toHaveBeenCalled();
    expect(autopayEligibility.loadBatchStripePaymentMethods).not.toHaveBeenCalled();
    expect(res.prefsByCustomer.size).toBe(0);
    expect(res.statusLogsByJob.size).toBe(0);
    expect(res.checkoutInvoicesByService.size).toBe(0);
    expect(res.projectsByService.size).toBe(0);
  });

  test('loadBatchStatusLogs strips job_id and groups by String(job_id) in order', async () => {
    const db = jest.fn(() => ({
      whereIn: () => ({
        orderBy: () => ({
          orderBy: () => ({
            select: () => Promise.resolve([
              { job_id: 10, status: 'en_route', at: '2026-12-19T08:00:00Z', notes: null },
              { job_id: 10, status: 'on_site', at: '2026-12-19T08:15:00Z', notes: 'gate open' },
            ]),
          }),
        }),
      }),
    }));
    const map = await loadBatchStatusLogs(db, [10]);
    expect(map.get('10')).toEqual([
      { status: 'en_route', at: '2026-12-19T08:00:00Z', notes: null },
      { status: 'on_site', at: '2026-12-19T08:15:00Z', notes: 'gate open' },
    ]);
  });

  test('loadBatchDispatchInvoices and loadBatchDispatchProjects keep first ordered row and strip scheduled_service_id', async () => {
    const invDb = jest.fn(() => ({
      whereIn: () => ({
        whereNot: () => ({
          orderBy: () => ({
            orderBy: () => ({
              select: () => Promise.resolve([
                { scheduled_service_id: 's1', id: 'inv-new', status: 'sent', total: 140, token: 't2' },
                { scheduled_service_id: 's1', id: 'inv-old', status: 'sent', total: 100, token: 't1' },
              ]),
            }),
          }),
        }),
      }),
    }));
    const invMap = await loadBatchDispatchInvoices(invDb, ['s1']);
    expect(invMap.get('s1')).toEqual({ id: 'inv-new', status: 'sent', total: 140, token: 't2' });

    const projDb = jest.fn(() => ({
      whereIn: () => ({
        orderByRaw: () => ({
          orderBy: () => ({
            orderBy: () => ({
              select: () => Promise.resolve([
                { scheduled_service_id: 's1', id: 'p-draft', status: 'draft', project_type: 'rodent', title: 'Draft', report_token: null, service_record_id: null, portal_visible: false },
                { scheduled_service_id: 's1', id: 'p-closed', status: 'closed', project_type: 'rodent', title: 'Closed', report_token: 'tok', service_record_id: null, portal_visible: true },
              ]),
            }),
          }),
        }),
      }),
    }));
    const projMap = await loadBatchDispatchProjects(projDb, ['s1']);
    expect(projMap.get('s1')).toMatchObject({ id: 'p-draft', status: 'draft' });
    expect(projMap.get('s1')).not.toHaveProperty('scheduled_service_id');
  });

  test('makeMemoizedProfileResolver deduplicates identical catalog stops, never caches failures, and skips unidentifiable stops', async () => {
    let failOnce = true;
    const resolve = jest.fn(async (s) => {
      if (s.service_key_snapshot === 'flaky' && failOnce) {
        failOnce = false;
        throw new Error('transient');
      }
      return { serviceKey: s.service_key_snapshot || s.id };
    });
    const cached = makeMemoizedProfileResolver(resolve);
    const same = { id: '1', service_id: 'cat1', service_key_snapshot: 'pest', service_type: 'Pest', is_recurring: true, recurring_pattern: 'quarterly' };
    const [r1, r2] = await Promise.all([cached(same), cached({ ...same, id: '2' })]);
    expect(r1).toEqual({ profile: { serviceKey: 'pest' }, failed: false });
    expect(r2).toEqual(r1);
    expect(resolve).toHaveBeenCalledTimes(1);

    await cached({ id: 'u1', service_type: 'Ad Hoc' });
    await cached({ id: 'u2', service_type: 'Ad Hoc' });
    expect(resolve).toHaveBeenCalledTimes(3);

    expect(await cached({ id: 'f1', service_key_snapshot: 'flaky' })).toEqual({ profile: null, failed: true });
    expect(await cached({ id: 'f2', service_key_snapshot: 'flaky' })).toEqual({ profile: { serviceKey: 'flaky' }, failed: false });
  });

  test('loadDispatchDayBatches isolates fail-soft invoice/paymentMethods/projects rejections without unhandledRejection', async () => {
    const unhandled = [];
    const onUnhandled = (e) => unhandled.push(e);
    process.on('unhandledRejection', onUnhandled);
    try {
      autopayEligibility.loadBatchStripePaymentMethods.mockRejectedValue(new Error('pm down'));
      const db = jest.fn((table) => {
        if (table === 'property_preferences') return { whereIn: () => Promise.resolve([{ customer_id: 'c1', garage_code: '1234' }]) };
        if (table === 'job_status_history') {
          return { whereIn: () => ({ orderBy: () => ({ orderBy: () => ({ select: () => Promise.resolve([]) }) }) }) };
        }
        return {
          whereIn: () => ({
            whereNot: () => ({ orderBy: () => ({ orderBy: () => ({ select: () => Promise.reject(new Error(`${table} fail`)) }) }) }),
            orderByRaw: () => ({ orderBy: () => ({ orderBy: () => ({ select: () => Promise.reject(new Error(`${table} fail`)) }) }) }),
          }),
        };
      });
      const res = await loadDispatchDayBatches(db, [{ id: 's1', customer_id: 'c1', service_type: 'Pest' }]);
      expect(res.prefsByCustomer.get('c1')).toMatchObject({ garage_code: '1234' });
      expect(res.checkoutInvoicesByService.size).toBe(0);
      expect(res.projectsByService.size).toBe(0);
      expect(resolveDispatchAutopay({ customer_id: 'c1' }, res.paymentMethodsResult)).toBe(false);
      await new Promise((r) => setImmediate(r));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  test('loadBatchPropertyPrefs keys by String(customer_id)', async () => {
    const db = jest.fn(() => ({ whereIn: () => Promise.resolve([{ customer_id: 77, garage_code: '9999' }]) }));
    const map = await loadBatchPropertyPrefs(db, [77]);
    expect(map.get('77')).toEqual({ customer_id: 77, garage_code: '9999' });
  });
});
