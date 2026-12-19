'use strict';

const { runBoundedPool } = require('../utils/bounded-pool');

describe('runBoundedPool', () => {
  test('caps peak concurrency, preserves result order, and runs tasks concurrently', async () => {
    let active = 0;
    let peak = 0;
    const delays = [40, 10, 35, 5, 25, 15, 20, 10];
    const results = await runBoundedPool(3, delays.map((ms, idx) => async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, ms));
      active -= 1;
      return `task-${idx}`;
    }));

    expect(peak).toBe(3);
    expect(results).toEqual(delays.map((_, idx) => `task-${idx}`));
  });

  test('stops pulling queued tasks on rejection without unhandled rejections', async () => {
    const started = [];
    await expect(runBoundedPool(2, [
      async () => { started.push(0); throw new Error('boom-0'); },
      async () => { started.push(1); await new Promise((r) => setTimeout(r, 20)); return 'ok'; },
      async () => { started.push(2); return 'never'; },
      async () => { started.push(3); return 'never'; },
    ])).rejects.toThrow('boom-0');

    expect(started).toEqual([0, 1]);
  });

  test('handles empty input and normalizes invalid concurrency bounds', async () => {
    expect(await runBoundedPool(4, [])).toEqual([]);
    expect(await runBoundedPool(0, [async () => 42])).toEqual([42]);
  });
});

describe('computeDashboardAlertsUncached bounded concurrency & deterministic order', () => {
  test('preserves exact alert order when later generators resolve faster than earlier ones', async () => {
    let active = 0;
    let peak = 0;
    const delayResult = (ms, value) => new Promise((resolve) => {
      active += 1;
      peak = Math.max(peak, active);
      setTimeout(() => {
        active -= 1;
        resolve(value);
      }, ms);
    });

    await jest.isolateModulesAsync(async () => {
      jest.doMock('../services/logger', () => ({ error: jest.fn(), warn: jest.fn(), info: jest.fn() }));
      jest.doMock('../services/mrr-breakdown', () => ({
        ...jest.requireActual('../services/mrr-breakdown'),
        listAtRiskMrrAccounts: jest.fn(() => delayResult(5, [{ id: 'c1', firstName: 'A', lastName: 'B', monthlyRate: 120, causes: ['overdue'] }])),
      }));
      jest.doMock('../services/closeout-alerts', () => ({
        ...jest.requireActual('../services/closeout-alerts'),
        loadCloseoutStatuses: jest.fn(async () => new Map()),
      }));
      jest.doMock('../services/annual-prepay-renewals', () => ({
        getCardExpiryExemptions: jest.fn(async () => ({ customerIds: new Set(), chargeMethodIdsByCustomer: new Map() })),
      }));
      jest.doMock('../services/customer-dedupe', () => ({
        findDuplicateGroups: jest.fn(async () => []),
      }));
      jest.doMock('../services/specialty-quote-alerts', () => ({
        appendSpecialtyQuoteAlerts: jest.fn(async () => {}),
      }));
      jest.doMock('../models/db', () => {
        const makeChain = (table) => {
          const chain = new Proxy({}, {
            get(_target, prop) {
              if (prop === 'first') {
                return () => {
                  if (table === 'invoices') return delayResult(50, { count: '2', amount: '400' });
                  if (table === 'payments') return delayResult(10, { count: '1' });
                  return delayResult(5, null);
                };
              }
              if (prop === 'then') {
                return (resolve, reject) => delayResult(5, []).then(resolve, reject);
              }
              return (...args) => {
                if (typeof args[0] === 'function') args[0].call(chain, chain);
                return chain;
              };
            },
          });
          return chain;
        };
        const mockDb = jest.fn((table) => makeChain(String(table)));
        mockDb.raw = jest.fn((sql) => ({ sql, rows: [] }));
        mockDb.schema = { hasTable: jest.fn(async () => false) };
        return mockDb;
      });

      const { computeDashboardAlertsUncached } = require('../services/dashboard-alerts');
      const { alerts } = await computeDashboardAlertsUncached();
      const ids = alerts.map((a) => a.id);
      expect(ids).toEqual(['ar_overdue_60', 'payments_failed_today', 'at_risk_mrr']);
      expect(peak).toBeGreaterThan(1);
      expect(peak).toBeLessThanOrEqual(4);
    });
  });
});
