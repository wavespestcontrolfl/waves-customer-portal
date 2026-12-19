'use strict';

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const mockUpdates = [];
const mockUpdateFilters = [];
const mockInserts = [];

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
      whereNull() { return q; },
      whereNotNull() { return q; },
      whereRaw() { return q; },
      forShare() { return q; },
      orderBy() { return q; },
      limit() { return q; },
      select() { return q; },
      count() { return q; },
      first() {
        if (table === 'customers') return Promise.resolve({ id: 'cust-risk', status: 'active', created_at: new Date('2025-01-01T00:00:00Z') });
        return Promise.resolve(null);
      },
      then(resolve, reject) { return Promise.resolve([]).then(resolve, reject); },
      update(patch) {
        mockUpdateFilters.push({ table, filters });
        mockUpdates.push(patch);
        // Report 1 row auto-resolved when a 'new' rule alert recovers.
        return Promise.resolve(1);
      },
      insert(row) {
        mockInserts.push({ table, row });
        const inserted = [{ id: `ins-${mockInserts.length}`, ...row }];
        const p = Promise.resolve(inserted);
        p.returning = () => Promise.resolve(inserted);
        return p;
      },
    };
    return q;
  });
  fn.transaction = jest.fn(async (cb) => cb(fn));
  fn.raw = jest.fn(async () => ({ rows: [] }));
  return fn;
}

jest.mock('../models/db', () => mockAlertDb());

const healthAlerts = require('../services/health-alerts');
const { generateAlerts, autoResolveRecoveredAlerts } = healthAlerts;
const customerHealth = require('../services/customer-health');

beforeEach(() => {
  mockUpdates.length = 0;
  mockUpdateFilters.length = 0;
  mockInserts.length = 0;
});

describe('Track 5A: generateAlerts auto-resolves recovered status=new alerts', () => {
  test('only resolves status=new rows when known metrics establish recovery and preserves acknowledged alerts', async () => {
    const healthyScore = {
      overall: 92,
      grade: 'A',
      payment: 100,
      engagement: 85,
      satisfaction: 95,
      scoreChange30d: 4,
      churnRisk: 'low',
      churnProbability: 5,
      churnSignals: [],
      signalsVerified: true,
      serviceDetails: { daysSinceLastService: 14, verified: true },
      paymentDetails: { source: 'invoices', failedCount: 0, verified: true },
      engagementDetails: { daysSinceLastContact: 3, verified: true },
      satisfactionDetails: { complaintCount: 0, verified: true },
      loyaltyDetails: { tenureMonths: 18, verified: true },
      growthDetails: { verified: true },
    };

    const created = await generateAlerts('cust-healthy', healthyScore);
    expect(created).toEqual([]);
    expect(mockUpdateFilters).toHaveLength(7);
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

  test('does NOT resolve critical_risk when customer_signals failed (signalsVerified=false) even if churnRisk fell back to low', async () => {
    const signalFailureScore = {
      overall: 85,
      payment: 90,
      engagement: 80,
      satisfaction: 85,
      scoreChange30d: 0,
      churnRisk: 'low',
      churnSignals: [],
      signalsVerified: false,
      serviceDetails: { daysSinceLastService: 14, verified: true },
      paymentDetails: { source: 'invoices', failedCount: 0, verified: true },
      engagementDetails: { daysSinceLastContact: 3, verified: true },
      satisfactionDetails: { complaintCount: 0, verified: true },
      loyaltyDetails: { tenureMonths: 18, verified: true },
      growthDetails: { verified: true },
    };

    await generateAlerts('cust-signal-err', signalFailureScore);
    const signalResolved = mockUpdateFilters.map((f) => f.filters[0].alert_type);
    expect(signalResolved).not.toContain('critical_risk');
    expect(signalResolved).not.toContain('new_customer_risk');

    mockUpdateFilters.length = 0;
    await generateAlerts('cust-svc-err', {
      ...signalFailureScore,
      signalsVerified: true,
      serviceDetails: { daysSinceLastService: null, verified: false },
    });
    const svcResolved = mockUpdateFilters.map((f) => f.filters[0].alert_type);
    expect(svcResolved).not.toContain('critical_risk');
    expect(svcResolved).not.toContain('new_customer_risk');
  });

  test('does NOT resolve alerts on numeric default fallbacks when queries fail or return unverified defaults', async () => {
    const degradedScore = {
      overall: 60,
      payment: 60,
      engagement: 50,
      satisfaction: 50,
      scoreChange30d: null,
      churnRisk: null,
      churnSignals: [],
      serviceDetails: { daysSinceLastService: null },
      paymentDetails: { source: 'none', failedCount: 0, verified: false },
      engagementDetails: { daysSinceLastContact: null },
      satisfactionDetails: { complaintCount: 0, verified: false },
      loyaltyDetails: { tenureMonths: 0, verified: false },
    };

    await generateAlerts('cust-errored', degradedScore);
    expect(mockUpdateFilters).toEqual([]);
  });

  test('autoResolveRecoveredAlerts resolves recovered alerts while creating zero new customer_health_alerts', async () => {
    const recoveredScore = {
      overall: 95,
      grade: 'A',
      payment: 100,
      engagement: 90,
      satisfaction: 95,
      scoreChange30d: 3,
      churnRisk: 'low',
      churnProbability: 4,
      churnSignals: [],
      signalsVerified: true,
      serviceDetails: { daysSinceLastService: 10, verified: true },
      paymentDetails: { source: 'invoices', failedCount: 0, verified: true },
      engagementDetails: { daysSinceLastContact: 2, verified: true },
      satisfactionDetails: { complaintCount: 0, verified: true },
      loyaltyDetails: { tenureMonths: 14, verified: true },
      growthDetails: { verified: true },
    };

    const created = await autoResolveRecoveredAlerts('cust-healthy', recoveredScore);
    expect(created).toEqual([]);
    expect(mockUpdateFilters).toHaveLength(7);

    // Even a critical-risk score creates 0 new alerts under autoResolveRecoveredAlerts.
    mockUpdateFilters.length = 0;
    const criticalScore = {
      overall: 32,
      grade: 'F',
      payment: 40,
      engagement: 20,
      satisfaction: 40,
      scoreChange30d: -22,
      churnRisk: 'critical',
      churnProbability: 88,
      churnSignals: [{ signal: 'missed_payment' }],
      signalsVerified: true,
      serviceDetails: { daysSinceLastService: 120, verified: true },
      paymentDetails: { source: 'invoices', failedCount: 2, verified: true },
      engagementDetails: { daysSinceLastContact: 75, verified: true },
      satisfactionDetails: { complaintCount: 2, verified: true },
      loyaltyDetails: { tenureMonths: 2, verified: true },
      growthDetails: { verified: true },
    };
    // Control check: generateAlerts WOULD insert alerts under this mock.
    const wouldCreate = await generateAlerts('cust-risk', criticalScore);
    expect(wouldCreate.length).toBeGreaterThan(0);
    expect(mockInserts.filter((x) => x.table === 'customer_health_alerts').length).toBeGreaterThan(0);

    // Even a critical-risk score creates 0 new alerts under autoResolveRecoveredAlerts.
    mockInserts.length = 0;
    const createdCritical = await autoResolveRecoveredAlerts('cust-risk', criticalScore);
    expect(createdCritical).toEqual([]);
    expect(mockInserts.filter((x) => x.table === 'customer_health_alerts')).toHaveLength(0);
  });

  test('scoreCustomer invokes autoResolveRecoveredAlerts and never creates customer_health_alerts', async () => {
    const autoResolveSpy = jest.spyOn(healthAlerts, 'autoResolveRecoveredAlerts');
    const generateSpy = jest.spyOn(healthAlerts, 'generateAlerts');
    try {
      await customerHealth.scoreCustomer('cust-risk');
      expect(autoResolveSpy).toHaveBeenCalledTimes(1);
      expect(generateSpy).not.toHaveBeenCalled();
      expect(mockInserts.filter((x) => x.table === 'customer_health_alerts')).toHaveLength(0);
    } finally {
      autoResolveSpy.mockRestore();
      generateSpy.mockRestore();
    }
  });
});
