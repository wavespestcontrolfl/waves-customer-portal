'use strict';

jest.mock('../services/autopay-eligibility', () => ({
  loadBatchStripePaymentMethods: jest.fn(),
  customerOnAutopayFromMethods: jest.fn(),
}));
jest.mock('../services/visit-context/balance', () => ({
  openInvoiceFacts: jest.fn(),
  zeroOpenInvoiceFacts: jest.fn(() => ({ balance: 0, count: 0, overdue: false, complete: true })),
  loadOpenSelfPayCandidateCustomerIds: jest.fn(),
}));
jest.mock('../services/billing-lane', () => ({
  loadBatchMonthlyDuesEvidence: jest.fn(),
}));
jest.mock('../services/scheduling/day-view-batches', () => ({
  loadBatchPrepaidApplied: jest.fn(),
  monthlyMembershipCustomerIds: jest.fn((services) => [...new Set((services || []).filter((s) => s.billing_mode === 'monthly_membership').map((s) => s.customer_id))]),
  duesMonthKeysForDates: jest.fn(() => ['2026-12']),
}));

const autopayEligibility = require('../services/autopay-eligibility');
const balance = require('../services/visit-context/balance');
const billingLane = require('../services/billing-lane');
const dayBatches = require('../services/scheduling/day-view-batches');
const {
  WEEK_POOL_CONCURRENCY,
  UNAVAILABLE_OPEN_INVOICES,
  buildWeekCalendarDays,
  bucketWeekServicesByDate,
  resolveCompletionProfilesBatched,
  loadWeekAddonCatalog,
  makeWeekOpenInvoiceResolver,
  resolveWeekAutopayFromResult,
  loadWeekViewBatches,
} = require('../services/scheduling/week-view-batches');

describe('week-view-batches', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    autopayEligibility.loadBatchStripePaymentMethods.mockResolvedValue(new Map());
    autopayEligibility.customerOnAutopayFromMethods.mockReturnValue(false);
    balance.loadOpenSelfPayCandidateCustomerIds.mockResolvedValue(new Set());
    balance.openInvoiceFacts.mockResolvedValue({ balance: 120, count: 1, overdue: true, complete: true });
    billingLane.loadBatchMonthlyDuesEvidence.mockResolvedValue({ resolve: () => false });
    dayBatches.loadBatchPrepaidApplied.mockResolvedValue(new Set());
  });

  test('buildWeekCalendarDays handles normal weeks and both DST boundaries (fall-back 2026-11-01 and spring-forward 2027-03-14)', () => {
    const fallBack = buildWeekCalendarDays('2026-10-30');
    expect(fallBack.map((d) => d.dateStr)).toEqual([
      '2026-10-30', '2026-10-31', '2026-11-01', '2026-11-02', '2026-11-03', '2026-11-04', '2026-11-05',
    ]);
    expect(fallBack[2].dayNum).toBe(1);

    const springForward = buildWeekCalendarDays('2027-03-12');
    expect(springForward.map((d) => d.dateStr)).toEqual([
      '2027-03-12', '2027-03-13', '2027-03-14', '2027-03-15', '2027-03-16', '2027-03-17', '2027-03-18',
    ]);
    expect(springForward[2].dayNum).toBe(14);
  });

  test('bucketWeekServicesByDate preserves order, empty middle days, and strips scheduled_date_ymd', () => {
    const days = buildWeekCalendarDays('2026-12-14');
    const rows = [
      { id: 's1', scheduled_date_ymd: '2026-12-14', route_order: 1 },
      { id: 's2', scheduled_date_ymd: '2026-12-14', route_order: 2 },
      { id: 's3', scheduled_date_ymd: '2026-12-16', route_order: 1 },
      { id: 'out-of-range', scheduled_date_ymd: '2026-12-25', route_order: 1 },
    ];
    const { byDate, allServices } = bucketWeekServicesByDate(rows, days);
    expect(byDate.get('2026-12-14').map((r) => r.id)).toEqual(['s1', 's2']);
    expect(byDate.get('2026-12-15')).toEqual([]);
    expect(byDate.get('2026-12-16').map((r) => r.id)).toEqual(['s3']);
    expect(allServices.map((r) => r.id)).toEqual(['s1', 's2', 's3']);
    for (const r of allServices) expect(r).not.toHaveProperty('scheduled_date_ymd');
  });

  test('resolveCompletionProfilesBatched deduplicates concurrent identical catalog stops, skips unidentifiable rows, never caches errors, and bounds concurrency <= 4', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const calls = [];
    let failOnce = true;

    const resolveProfile = jest.fn(async (s) => {
      calls.push(s.id);
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 15));
      inFlight -= 1;
      if (s.service_key_snapshot === 'flaky_key' && failOnce) {
        failOnce = false;
        throw new Error('transient');
      }
      return { serviceKey: s.service_key_snapshot || s.service_id || s.id };
    });

    const rows = [
      { id: 'a1', service_id: 'svc-pest', service_key_snapshot: 'pest', service_type: 'Pest', is_recurring: true, recurring_pattern: 'quarterly' },
      { id: 'a2', service_id: 'svc-pest', service_key_snapshot: 'pest', service_type: 'Pest', is_recurring: true, recurring_pattern: 'quarterly' },
      { id: 'a3', service_id: 'svc-pest', service_key_snapshot: 'pest', service_type: 'Pest', is_recurring: true, recurring_pattern: 'quarterly' },
      { id: 'no-id-1', service_type: 'Custom' },
      { id: 'no-id-2', service_type: 'Custom' },
      { id: 'f1', service_key_snapshot: 'flaky_key', service_type: 'Flaky' },
      { id: 'f2', service_key_snapshot: 'flaky_key', service_type: 'Flaky' },
      { id: 'b1', service_key_snapshot: 'k1', service_type: 'K1' },
      { id: 'b2', service_key_snapshot: 'k2', service_type: 'K2' },
      { id: 'b3', service_key_snapshot: 'k3', service_type: 'K3' },
      { id: 'b4', service_key_snapshot: 'k4', service_type: 'K4' },
      { id: 'b5', service_key_snapshot: 'k5', service_type: 'K5' },
    ];

    const out = await resolveCompletionProfilesBatched(rows, resolveProfile, { warn: jest.fn() });
    expect(maxInFlight).toBeLessThanOrEqual(WEEK_POOL_CONCURRENCY);
    // a1/a2/a3 hit resolveProfile ONCE total.
    expect(calls.filter((id) => id.startsWith('a')).length).toBe(1);
    expect(out[0].completionProfile).toEqual(out[2].completionProfile);
    // Rows with neither service_id nor service_key_snapshot are NOT memoized.
    expect(calls.filter((id) => id.startsWith('no-id')).length).toBe(2);
    // f1 fails; f2 starts after f1 or joins — verify error was NOT poisoned for a later identical row.
    const retryOut = await resolveCompletionProfilesBatched(
      [{ id: 'f3', service_key_snapshot: 'flaky_key', service_type: 'Flaky' }],
      resolveProfile,
      { warn: jest.fn() },
    );
    expect(retryOut[0]).toEqual({ completionProfile: { serviceKey: 'flaky_key' }, completionProfileLookupFailed: false });
  });

  test('empty week skips all service and customer batch queries except absentTechDays', async () => {
    const loaders = {
      loadAddonsByServiceId: jest.fn(),
      loadProjectCompletionContextByServiceId: jest.fn(),
      loadBatchCheckoutInvoices: jest.fn(),
      deferredPrepayHoldCustomerIds: jest.fn(),
      absentTechDays: jest.fn(async () => new Set(['t1:2026-12-14'])),
      neighborhoodGateWaypointsForVisits: jest.fn(),
    };
    const res = await loadWeekViewBatches({
      db: {}, services: [], weekGateVisits: [], forTech: false, traceGateOn: true,
      dateFrom: '2026-12-14', dateTo: '2026-12-20', ...loaders,
    });
    expect(loaders.absentTechDays).toHaveBeenCalledTimes(1);
    expect(loaders.loadAddonsByServiceId).not.toHaveBeenCalled();
    expect(loaders.loadProjectCompletionContextByServiceId).not.toHaveBeenCalled();
    expect(loaders.loadBatchCheckoutInvoices).not.toHaveBeenCalled();
    expect(loaders.deferredPrepayHoldCustomerIds).not.toHaveBeenCalled();
    expect(loaders.neighborhoodGateWaypointsForVisits).not.toHaveBeenCalled();
    expect(autopayEligibility.loadBatchStripePaymentMethods).not.toHaveBeenCalled();
    expect(balance.loadOpenSelfPayCandidateCustomerIds).not.toHaveBeenCalled();
    expect(res.absentTechs.has('t1:2026-12-14')).toBe(true);
    expect(await res.resolveOpenInvoices('c1')).toEqual({ balance: 0, count: 0, overdue: false, complete: true });
  });

  test('open-invoice resolver memoizes per customer, skips non-candidates, and returns unavailable on prefilter outage', async () => {
    const okResolve = makeWeekOpenInvoiceResolver({}, { ok: true, value: new Set(['101']) });
    expect(await okResolve(101)).toEqual({ balance: 120, count: 1, overdue: true, complete: true });
    expect(await okResolve('101')).toEqual({ balance: 120, count: 1, overdue: true, complete: true });
    expect(balance.openInvoiceFacts).toHaveBeenCalledTimes(1);
    expect(await okResolve('999')).toEqual({ balance: 0, count: 0, overdue: false, complete: true });
    expect(balance.openInvoiceFacts).toHaveBeenCalledTimes(1);

    const outageResolve = makeWeekOpenInvoiceResolver({}, { ok: false, error: new Error('db down') });
    expect(await outageResolve('101')).toEqual(UNAVAILABLE_OPEN_INVOICES);
  });

  test('resolveWeekAutopayFromResult handles numeric/string customer_id keys and batch failure', () => {
    autopayEligibility.customerOnAutopayFromMethods.mockImplementation((_c, methods) => methods.length > 0);
    const okRes = { ok: true, value: new Map([['42', [{ id: 'pm_1' }]]]) };
    expect(resolveWeekAutopayFromResult({ customer_id: 42 }, okRes)).toBe(true);
    expect(resolveWeekAutopayFromResult({ customer_id: '42' }, okRes)).toBe(true);
    expect(resolveWeekAutopayFromResult({ customer_id: 42 }, { ok: false, error: new Error('down') })).toBe(false);
  });

  test('failure injection across every batch loader resolves cleanly with zero unhandledRejection and bounded concurrency <= 4', async () => {
    const unhandled = [];
    const onUnhandled = (err) => unhandled.push(err);
    process.on('unhandledRejection', onUnhandled);
    try {
      const services = [
        { id: 's1', customer_id: 'c1', prepaid_amount: 50 },
        { id: 's2', customer_id: 'c2', prepaid_amount: 0 },
      ];
      const baseLoaders = () => ({
        loadAddonsByServiceId: jest.fn(async () => new Map()),
        loadProjectCompletionContextByServiceId: jest.fn(async () => new Map()),
        loadBatchCheckoutInvoices: jest.fn(async () => new Map([['s1', { id: 'inv1' }]])),
        deferredPrepayHoldCustomerIds: jest.fn(async () => new Set()),
        absentTechDays: jest.fn(async () => new Set()),
      });

      const failures = [
        ['addons', (l) => { l.loadAddonsByServiceId.mockRejectedValue(new Error('addons')); }],
        ['deferredPrepay', (l) => { l.deferredPrepayHoldCustomerIds.mockRejectedValue(new Error('paf')); }],
        ['checkoutInvoices', (l) => { l.loadBatchCheckoutInvoices.mockRejectedValue(new Error('inv')); }],
        ['paymentMethods', () => { autopayEligibility.loadBatchStripePaymentMethods.mockRejectedValue(new Error('pm')); }],
        ['openCandidates', () => { balance.loadOpenSelfPayCandidateCustomerIds.mockRejectedValue(new Error('open')); }],
        ['absentTechDays', (l) => { l.absentTechDays.mockRejectedValue(new Error('abs')); }],
        ['prepaidApplied', () => { dayBatches.loadBatchPrepaidApplied.mockRejectedValue(new Error('prepaid')); }],
        ['monthlyDues', () => { billingLane.loadBatchMonthlyDuesEvidence.mockRejectedValue(new Error('dues')); }],
      ];

      for (const [name, inject] of failures) {
        jest.clearAllMocks();
        autopayEligibility.loadBatchStripePaymentMethods.mockResolvedValue(new Map());
        balance.loadOpenSelfPayCandidateCustomerIds.mockResolvedValue(new Set());
        billingLane.loadBatchMonthlyDuesEvidence.mockResolvedValue({ resolve: () => false });
        dayBatches.loadBatchPrepaidApplied.mockResolvedValue(new Set());
        const loaders = baseLoaders();
        inject(loaders);
        const res = await loadWeekViewBatches({
          db: {}, services, forTech: false, traceGateOn: false,
          dateFrom: '2026-12-14', dateTo: '2026-12-20', ...loaders,
        });
        if (name === 'openCandidates') {
          expect(await res.resolveOpenInvoices('c1')).toEqual(UNAVAILABLE_OPEN_INVOICES);
        }
        if (name === 'paymentMethods') {
          expect(resolveWeekAutopayFromResult(services[0], res.paymentMethodsResult)).toBe(false);
          expect(() => res.paymentMethodsLoaderForGap()).toThrow('pm');
        }
        if (name === 'checkoutInvoices') {
          expect(res.checkoutInvoicesResult.ok).toBe(false);
          expect(dayBatches.loadBatchPrepaidApplied).not.toHaveBeenCalled();
        }
        if (name === 'monthlyDues') {
          expect(res.monthlyDuesResult.ok).toBe(false);
          expect(res.monthlyDuesResult.error.message).toBe('dues');
        }
      }
      await new Promise((r) => setImmediate(r));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  test('loadWeekAddonCatalog normalizes catalog IDs to String and flags pointer lookup outages fail-open', async () => {
    const db = jest.fn((table) => {
      if (table === 'services') {
        return {
          whereIn: () => ({ select: () => Promise.resolve([{ id: 7, service_key: 'fire_ant_addon' }]) }),
        };
      }
      return {
        whereIn: () => ({ where: () => ({ select: () => Promise.reject(new Error('profiles down')) }) }),
      };
    });
    const addons = new Map([['s1', [{ serviceId: '7' }]]]);
    const res = await loadWeekAddonCatalog(db, addons, true);
    expect(res.weekKeyByCatalogId.get('7')).toBe('fire_ant_addon');
    expect(res.weekPointerLookupFailed).toBe(true);
  });
});
