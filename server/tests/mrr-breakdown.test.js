jest.mock('../services/annual-prepay-renewals', () => ({
  getPaymentPendingCustomerIds: jest.fn(),
}));

const { MONTHLY_LANE_SQL } = require('../services/billing-lane');
const { getPaymentPendingCustomerIds } = require('../services/annual-prepay-renewals');
const {
  computeMrrBreakdown,
  listAtRiskMrrAccounts,
  AT_RISK_PREDICATE,
} = require('../services/mrr-breakdown');

// Minimal fake Knex: the helper chains where/whereNull/where/select off the
// table builder and then awaits it for an array of {id, monthly_rate, at_risk}
// rows. We make the builder thenable so `await` / Promise.all resolve it to the
// canned rows, and capture raw() calls to assert the asOf binding.
function makeFakeDb(rows) {
  const rawCalls = [];
  const builder = {
    // .where(fn) grouped-callback form runs the callback against the builder
    // (that's where the lane-or-pending union lives).
    where: (a) => { if (typeof a === 'function') a.call(builder, builder); return builder; },
    whereNull: () => builder,
    whereRaw: (sql) => { rawCalls.push({ whereRaw: sql }); return builder; },
    whereNotIn: () => builder,
    orWhereIn: (col, ids) => { rawCalls.push({ orWhereIn: [col, ids] }); return builder; },
    modify: (fn) => { fn(builder); return builder; },
    select: () => builder,
    then: (resolve, reject) => Promise.resolve(rows).then(resolve, reject),
  };
  const db = () => builder;
  db.raw = (sql, bindings) => {
    rawCalls.push({ sql, bindings });
    return { sql, bindings };
  };
  db._rawCalls = rawCalls;
  return db;
}

describe('computeMrrBreakdown', () => {
  beforeEach(() => {
    getPaymentPendingCustomerIds.mockResolvedValue(new Set());
  });

  test('splits total into committed + at-risk with counts', async () => {
    const db = makeFakeDb([
      { id: 1, monthly_rate: '100', at_risk: false },
      { id: 2, monthly_rate: '50', at_risk: true },
      { id: 3, monthly_rate: '25.50', at_risk: false },
    ]);
    const out = await computeMrrBreakdown(db, '2026-06-19');
    expect(out).toEqual({
      total: 175.5,
      committed: 125.5,
      atRisk: 50,
      totalCount: 3,
      atRiskCount: 1,
    });
    expect(out.committed + out.atRisk).toBeCloseTo(out.total, 2);
  });

  test('empty population collapses to zero, not NaN', async () => {
    const db = makeFakeDb([]);
    const out = await computeMrrBreakdown(db, '2026-06-19');
    expect(out).toEqual({ total: 0, committed: 0, atRisk: 0, totalCount: 0, atRiskCount: 0 });
  });

  test('annual-prepay payment-pending customer is at-risk even when the SQL predicate says committed', async () => {
    getPaymentPendingCustomerIds.mockResolvedValue(new Set(['7']));
    const db = makeFakeDb([{ id: 7, monthly_rate: '80', at_risk: false }]);
    const out = await computeMrrBreakdown(db, '2026-06-19');
    expect(out.atRisk).toBe(80);
    expect(out.committed).toBe(0);
    expect(out.atRiskCount).toBe(1);
  });

  test('a customer flagged by BOTH the SQL predicate and the pending set counts once', async () => {
    getPaymentPendingCustomerIds.mockResolvedValue(new Set(['7']));
    const db = makeFakeDb([{ id: 7, monthly_rate: '80', at_risk: true }]);
    const out = await computeMrrBreakdown(db, '2026-06-19');
    expect(out.atRisk).toBe(80);
    expect(out.atRiskCount).toBe(1);
  });

  test('asOf flows into the predicate binding and the prepay helper', async () => {
    const db = makeFakeDb([]);
    await computeMrrBreakdown(db, '2026-06-19');
    // Headline population = monthly LANE, not merely monthly_rate > 0 (#3140).
    expect(db._rawCalls.some((c) => c.whereRaw === MONTHLY_LANE_SQL)).toBe(true);
    const atRiskRaw = db._rawCalls.find(c => c.sql && c.sql.includes('at_risk'));
    expect(atRiskRaw.bindings).toEqual(['2026-06-19', '2026-06-19']);
    expect(getPaymentPendingCustomerIds).toHaveBeenCalledWith('2026-06-19', db);
  });

  test('payment-pending prepay ids are unioned INTO the population past the lane predicate (#3669 r1)', async () => {
    // A payment_pending annual-prepay customer sits on billing_mode
    // 'per_application' until the prepay invoice is paid, so MONTHLY_LANE_SQL
    // alone would drop the row before the at-risk union ran.
    getPaymentPendingCustomerIds.mockResolvedValue(new Set(['cust-pending-1']));
    const db = makeFakeDb([
      { id: 'cust-mm-1', monthly_rate: '100', at_risk: false },
      { id: 'cust-pending-1', monthly_rate: '80', at_risk: false },
    ]);
    const out = await computeMrrBreakdown(db, '2026-06-19');
    // The pending id reaches the SQL population as an OR-union…
    expect(db._rawCalls).toContainEqual({ orWhereIn: ['c.id', ['cust-pending-1']] });
    // …and is still flagged at-risk by the JS union.
    expect(out).toEqual({ total: 180, committed: 100, atRisk: 80, totalCount: 2, atRiskCount: 1 });
  });

  test('no pending prepay ids -> no OR-union widening the lane population', async () => {
    getPaymentPendingCustomerIds.mockResolvedValue(new Set());
    const db = makeFakeDb([]);
    await computeMrrBreakdown(db, '2026-06-19');
    expect(db._rawCalls.some((c) => c.orWhereIn)).toBe(false);
  });

  test('a prepay-helper failure fails soft (does not throw, no false at-risk)', async () => {
    getPaymentPendingCustomerIds.mockRejectedValue(new Error('prepay table missing'));
    const db = makeFakeDb([{ id: 1, monthly_rate: '100', at_risk: false }]);
    const out = await computeMrrBreakdown(db, '2026-06-19');
    expect(out).toEqual({ total: 100, committed: 100, atRisk: 0, totalCount: 1, atRiskCount: 0 });
  });
});

describe('listAtRiskMrrAccounts', () => {
  beforeEach(() => {
    getPaymentPendingCustomerIds.mockResolvedValue(new Set());
  });

  test('per-account causes from the shared sub-predicates, prepay-pending unioned, rate-desc, clear accounts dropped', async () => {
    getPaymentPendingCustomerIds.mockResolvedValue(new Set(['4']));
    const db = makeFakeDb([
      { id: 1, first_name: 'Paused', last_name: 'Svc', monthly_rate: '50', risk_service_paused: true, risk_autopay_paused: false, risk_overdue: false },
      { id: 2, first_name: 'All', last_name: 'Clear', monthly_rate: '80', risk_service_paused: false, risk_autopay_paused: false, risk_overdue: false },
      // 't' exercises the non-pg-driver boolean tolerance.
      { id: 3, first_name: 'Both', last_name: 'Risks', monthly_rate: '120', risk_service_paused: false, risk_autopay_paused: 't', risk_overdue: true },
      { id: 4, first_name: 'Prepay', last_name: 'Pending', monthly_rate: '90', risk_service_paused: false, risk_autopay_paused: false, risk_overdue: false },
    ]);
    const out = await listAtRiskMrrAccounts(db, '2026-07-02');

    // Highest monthly rate first; the clear account never appears.
    expect(out.map((a) => a.id)).toEqual([3, 4, 1]);
    expect(out[0]).toMatchObject({
      firstName: 'Both',
      lastName: 'Risks',
      monthlyRate: 120,
      causes: ['autopay_paused', 'overdue'],
    });
    expect(out[1].causes).toEqual(['prepay_payment_pending']);
    expect(out[2].causes).toEqual(['service_paused']);
  });

  test('cause selects carry the asOf binding; the composite population matches the breakdown', async () => {
    const db = makeFakeDb([]);
    await listAtRiskMrrAccounts(db, '2026-07-02');
    const bound = db._rawCalls.filter((c) => Array.isArray(c.bindings) && c.bindings.includes('2026-07-02'));
    // autopay-paused + overdue each bind asOf once.
    expect(bound.length).toBe(2);
    expect(getPaymentPendingCustomerIds).toHaveBeenCalledWith('2026-07-02', db);
  });

  test('a prepay-helper failure fails soft — SQL-flagged causes still list', async () => {
    getPaymentPendingCustomerIds.mockRejectedValue(new Error('prepay table missing'));
    const db = makeFakeDb([
      { id: 9, first_name: 'Over', last_name: 'Due', monthly_rate: '60', risk_service_paused: false, risk_autopay_paused: false, risk_overdue: true },
    ]);
    const out = await listAtRiskMrrAccounts(db, '2026-07-02');
    expect(out).toHaveLength(1);
    expect(out[0].causes).toEqual(['overdue']);
  });
});

describe('AT_RISK_PREDICATE definition', () => {
  test('flags service-paused accounts (billing cron skips these entirely)', () => {
    expect(AT_RISK_PREDICATE).toContain('c.service_paused_at IS NOT NULL');
  });

  test('flags paused autopay (future pause date)', () => {
    expect(AT_RISK_PREDICATE).toContain('c.autopay_enabled = true');
    expect(AT_RISK_PREDICATE).toContain('c.autopay_paused_until IS NOT NULL');
    expect(AT_RISK_PREDICATE).toContain('c.autopay_paused_until >= ?::date');
  });

  test('flags overdue accounts via correlated outstanding/past-due invoice', () => {
    expect(AT_RISK_PREDICATE).toContain('FROM invoices iv');
    expect(AT_RISK_PREDICATE).toContain('iv.customer_id = c.id');
    // "Outstanding" mirrors the AR query's exclusion model, not an inclusion
    // list: unpaid (paid_at IS NULL) and not a non-collectible status.
    expect(AT_RISK_PREDICATE).toContain('iv.paid_at IS NULL');
    expect(AT_RISK_PREDICATE).toContain("iv.status NOT IN ('void', 'cancelled', 'draft')");
    expect(AT_RISK_PREDICATE).toContain("iv.status = 'overdue' OR iv.due_date < ?::date");
  });

  test('does NOT treat autopay-disabled (invoice-on-receipt customers) as at-risk', () => {
    expect(AT_RISK_PREDICATE).not.toContain('autopay_enabled = false');
  });
});

describe('whereRecurringPlanCustomer', () => {
  // Records every where() call so the monthly-price filter's presence shows.
  function recorder() {
    const calls = [];
    const qb = {
      where: (...args) => { calls.push(args); return qb; },
      whereNull: () => qb,
      whereRaw: () => qb,
      whereNotIn: () => qb,
    };
    return { qb, calls };
  }
  const db = { raw: (sql) => ({ sql }) };

  test('keeps priced members only, unless the plan price snapshot asks for every member', () => {
    const { whereRecurringPlanCustomer } = require('../services/mrr-breakdown');
    const priced = recorder();
    whereRecurringPlanCustomer(priced.qb, db, 'c');
    expect(priced.calls).toContainEqual(['c.monthly_rate', '>', 0]);

    const everyMember = recorder();
    whereRecurringPlanCustomer(everyMember.qb, db, 'c', { includeUnpriced: true });
    expect(everyMember.calls).toContainEqual(['c.active', true]);
    expect(everyMember.calls).not.toContainEqual(['c.monthly_rate', '>', 0]);
  });
});

describe('computeRecurringPlans', () => {
  test('counts every WaveGuard plan member across billing lanes — membership audience, not the monthly-dues lane', async () => {
    const { MEMBERSHIP_TIER_SQL } = require('../services/billing-lane');
    const { computeRecurringPlans } = require('../services/mrr-breakdown');
    const db = makeFakeDb([{ customers: '233', monthly: '12482.495' }]);
    await expect(computeRecurringPlans(db)).resolves.toEqual({ customers: 233, monthly: 12482.5 });
    const lanes = db._rawCalls.filter((c) => c.whereRaw).map((c) => c.whereRaw);
    expect(lanes).toEqual([MEMBERSHIP_TIER_SQL]);
    expect(lanes).not.toContain(MONTHLY_LANE_SQL);
  });

  test('an empty population is zero, not NaN', async () => {
    const { computeRecurringPlans } = require('../services/mrr-breakdown');
    await expect(computeRecurringPlans(makeFakeDb([{ customers: '0', monthly: null }]))).resolves.toEqual({ customers: 0, monthly: 0 });
  });
});
