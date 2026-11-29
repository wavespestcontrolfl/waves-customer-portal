'use strict';

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const mockUpdates = [];
const mockUpdateFilters = [];

function mockAlertDb() {
  const fn = jest.fn((table) => {
    const filters = [];
    const q = {
      _table: table,
      where(cond, val) {
        if (typeof cond === 'object') filters.push(cond);
        else filters.push({ [cond]: val });
        return q;
      },
      whereIn() { return q; },
      first() { return Promise.resolve(null); },
      update(patch) {
        mockUpdateFilters.push({ table, filters });
        mockUpdates.push(patch);
        // Report 1 row auto-resolved when a 'new' rule alert recovers.
        return Promise.resolve(1);
      },
    };
    return q;
  });
  fn.transaction = jest.fn(async (cb) => cb(fn));
  return fn;
}

jest.mock('../models/db', () => mockAlertDb());

const { generateAlerts } = require('../services/health-alerts');

beforeEach(() => {
  mockUpdates.length = 0;
  mockUpdateFilters.length = 0;
});

describe('Track 5A: generateAlerts auto-resolves recovered status=new alerts', () => {
  test('only resolves status=new rows when !rule.check(scoreData) and never touches acknowledged', async () => {
    const healthyScore = {
      overall: 92,
      grade: 'A',
      churnRisk: 'low',
      churnProbability: 5,
      churnSignals: [],
      components: { payment: 100 },
    };

    const created = await generateAlerts('cust-healthy', healthyScore);
    expect(created).toEqual([]);
    expect(mockUpdateFilters.length).toBeGreaterThanOrEqual(4);
    for (const entry of mockUpdateFilters) {
      expect(entry.table).toBe('customer_health_alerts');
      expect(entry.filters).toContainEqual({
        customer_id: 'cust-healthy',
        alert_type: expect.any(String),
        status: 'new',
      });
    }
    for (const patch of mockUpdates) {
      expect(patch).toMatchObject({
        status: 'resolved',
        resolution_notes: 'Auto-resolved on health score recovery.',
      });
      expect(patch.resolved_at).toBeInstanceOf(Date);
    }
  });
});
