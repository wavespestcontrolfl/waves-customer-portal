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
      jest.doMock('../services/intelligence-bar/dashboard-tools', () => ({
        executeDashboardTool: jest.fn(() => delayResult(50, { over_60_count: 2, over_60_amount: 400 })),
      }));
      jest.doMock('../models/db', () => {
        const makeChain = (table) => {
          const chain = new Proxy({}, {
            get(_target, prop) {
              if (prop === 'first') {
                return () => {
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

  test('enforces <= 4 concurrent DB queries even with unmocked closeout probes and specialty-quote fan-out', async () => {
    let active = 0;
    let peak = 0;
    let closeoutProbeCount = 0;
    let specialtyQueryCount = 0;
    const delayResult = (ms, value) => new Promise((resolve) => {
      active += 1;
      peak = Math.max(peak, active);
      setTimeout(() => {
        active -= 1;
        resolve(value);
      }, ms);
    });

    await jest.isolateModulesAsync(async () => {
      jest.dontMock('../services/closeout-alerts');
      jest.dontMock('../services/closeout-status');
      jest.dontMock('../services/specialty-quote-alerts');
      jest.doMock('../services/logger', () => ({ error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() }));
      jest.doMock('../services/mrr-breakdown', () => ({
        ...jest.requireActual('../services/mrr-breakdown'),
        listAtRiskMrrAccounts: jest.fn(() => delayResult(10, [])),
      }));
      jest.doMock('../services/annual-prepay-renewals', () => ({
        getCardExpiryExemptions: jest.fn(() => delayResult(10, { customerIds: new Set(), chargeMethodIdsByCustomer: new Map() })),
      }));
      jest.doMock('../services/customer-dedupe', () => ({
        findDuplicateGroups: jest.fn(() => delayResult(10, [])),
      }));
      jest.doMock('../services/intelligence-bar/dashboard-tools', () => ({
        executeDashboardTool: jest.fn(() => delayResult(10, { over_60_count: 0, over_60_amount: 0 })),
      }));
      jest.doMock('../models/db', () => {
        const makeChain = (table) => {
          const calls = [];
          const chain = new Proxy({}, {
            get(_target, prop) {
              if (prop === 'first') {
                return () => {
                  if (table === 'scheduled_services') {
                    const idArg = calls.find((c) => c.m === 'where' && c.a[0]?.id)?.a[0]?.id;
                    if (idArg) {
                      closeoutProbeCount += 1;
                      return delayResult(15, {
                        id: idArg, status: 'completed', scheduled_date: '2026-12-18',
                        customer_id: `cust-${idArg}`, service_type: 'General Pest Control',
                      });
                    }
                  }
                  if (['customers', 'projects', 'technicians', 'visit_billing_dispositions', 'service_photos', 'property_application_history', 'job_form_submissions'].includes(table)) {
                    closeoutProbeCount += 1;
                    return delayResult(20, table.includes('photos') || table.includes('history') || table.includes('forms') ? { n: '0' } : null);
                  }
                  return delayResult(10, null);
                };
              }
              if (prop === 'then') {
                return (resolve, reject) => {
                  if (table === 'scheduled_services' && calls.some((c) => c.m === 'limit')) {
                    return delayResult(10, [{ id: 'svc-1' }, { id: 'svc-2' }, { id: 'svc-3' }]).then(resolve, reject);
                  }
                  if (table === 'service_records') {
                    closeoutProbeCount += 1;
                    return delayResult(15, [{ id: 'rec-1', scheduled_service_id: 'svc-1', structured_notes: '{}' }]).then(resolve, reject);
                  }
                  if (table === 'estimates as e' || table === 'estimates') {
                    specialtyQueryCount += 1;
                    return delayResult(20, []).then(resolve, reject);
                  }
                  return delayResult(10, []).then(resolve, reject);
                };
              }
              return (...args) => {
                calls.push({ m: prop, a: args });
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
      await computeDashboardAlertsUncached({ fresh: true });
      expect(closeoutProbeCount).toBeGreaterThanOrEqual(6);
      expect(specialtyQueryCount).toBeGreaterThanOrEqual(2);
      expect(peak).toBeGreaterThan(1);
      expect(peak).toBeLessThanOrEqual(4);
    });
  });
});
