jest.mock('../services/mrr-breakdown', () => ({
  computeMrrBreakdown: jest.fn(),
  // The population query is the REAL shared builder — the snapshot's whole
  // contract is that its tier / per-customer rows come from the same
  // population as the breakdown, so the tests assert against the real chain.
  mrrPopulationQuery: jest.requireActual('../services/mrr-breakdown').mrrPopulationQuery,
  // Real as well: plan price rows leave out the same internal/test accounts.
  excludeInternalTestCustomers: jest.requireActual('../services/mrr-breakdown').excludeInternalTestCustomers,
}));
jest.mock('../services/annual-prepay-renewals', () => ({
  getPaymentPendingCustomerIds: jest.fn(async () => new Set()),
}));

const { MONTHLY_LANE_SQL, MEMBERSHIP_TIER_SQL } = require('../services/billing-lane');
const { etMonthStart } = require('../utils/datetime-et');
const { computeMrrBreakdown } = require('../services/mrr-breakdown');
const { getPaymentPendingCustomerIds } = require('../services/annual-prepay-renewals');
const {
  recordMrrSnapshot,
  recordCustomerMrrSnapshots,
  recordCustomerPlanSnapshots,
  customerRateRows,
  tierBreakdown,
} = require('../services/mrr-snapshot');

// Fake Knex.
//  - customers queries: a FRESH builder per db('customers') call. The grouped
//    (tierBreakdown) query resolves to `tierRows`; the per-customer query
//    (customerRateRows, no groupBy) resolves to `customerRows`.
//  - mrr_snapshots / customer_mrr_snapshots capture the upsert (insert →
//    onConflict → merge). `custFail` makes the per-customer merge reject so we
//    can prove it can't break the aggregate.
function makeFakeDb({ tierRows = [], customerRows = [], capture = {}, custFail = false, planFail = false, removedCount = 0 } = {}) {
  function makeCustomers() {
    let grouped = false;
    const b = {
      where: (a, ...rest) => {
        if (typeof a === 'function') a.call(b, b);
        else (capture.wheres = capture.wheres || []).push([a, ...rest]);
        return b;
      },
      whereNull: () => b,
      whereRaw: (sql) => { capture.whereRaw = sql; return b; },
      orWhereRaw: (sql) => { capture.orWhereRaw = sql; return b; },
      whereNotIn: (col, list) => { capture.tierExcluded = list; return b; },
      orWhereIn: (col, ids) => { capture.pendingUnion = [col, ids]; return b; },
      modify: (fn) => { fn(b); return b; },
      select: () => b,
      groupBy: () => { grouped = true; return b; },
      then: (res, rej) => Promise.resolve(grouped ? tierRows : customerRows).then(res, rej),
    };
    return b;
  }
  const snapshots = {
    insert: (row) => { capture.row = row; return snapshots; },
    onConflict: (col) => { capture.conflict = col; return snapshots; },
    merge: () => { capture.merged = true; return Promise.resolve(); },
  };
  const custSnapshots = {
    insert: (rows) => { capture.custRows = rows; return custSnapshots; },
    onConflict: (cols) => { capture.custConflict = cols; return custSnapshots; },
    merge: () => {
      capture.custMerged = true;
      return custFail ? Promise.reject(custFail instanceof Error ? custFail : new Error('boom')) : Promise.resolve();
    },
    // prune chain: .where({period_month}).whereNotIn('customer_id', keepIds).del()
    where: (cond) => {
      capture.pruneWhere = cond;
      return {
        whereNotIn: (col, list) => {
          capture.pruneCol = col;
          capture.pruneKeep = list;
          return { del: () => { capture.pruneDel = true; return Promise.resolve(removedCount); } };
        },
      };
    },
  };
  // customer_plan_snapshots: same upsert + prune chain; `planFail` rejects its merge.
  const planSnapshots = {
    insert: (rows) => { capture.planRows = rows; return planSnapshots; },
    onConflict: (cols) => { capture.planConflict = cols; return planSnapshots; },
    merge: () => (planFail ? Promise.reject(planFail instanceof Error ? planFail : new Error('plan boom')) : Promise.resolve()),
    where: (cond) => {
      capture.planPruneWhere = cond;
      return {
        whereNotIn: (col, list) => {
          capture.planPruneKeep = list;
          return { del: () => { capture.planPruneDel = true; return Promise.resolve(removedCount); } };
        },
      };
    },
  };
  const db = (table) => {
    const t = String(table);
    if (t.startsWith('customer_mrr_snapshots')) return custSnapshots;
    if (t.startsWith('customer_plan_snapshots')) return planSnapshots;
    if (t.startsWith('mrr_snapshots')) return snapshots;
    return makeCustomers();
  };
  db.raw = (sql) => ({ sql });
  db.transaction = (fn) => fn(db); // the month's upsert + prune run in one transaction
  return db;
}

describe('tierBreakdown', () => {
  test('maps rows and labels a null tier "None"', async () => {
    const db = makeFakeDb({ tierRows: [
      { waveguard_tier: 'Gold', mrr: '600.00', count: '15' },
      { waveguard_tier: null, mrr: '400', count: '10' },
    ] });
    const tiers = await tierBreakdown(db);
    expect(tiers).toEqual([
      { tier: 'Gold', mrr: 600, count: 15 },
      { tier: 'None', mrr: 400, count: 10 },
    ]);
  });

  test('excludes internal/test accounts (same population as the live trend)', async () => {
    const { INTERNAL_TEST_CUSTOMERS } = require('../services/internal-test-customers');
    const capture = {};
    const db = makeFakeDb({ tierRows: [], capture });
    await tierBreakdown(db);
    expect(capture.tierExcluded).toEqual(INTERNAL_TEST_CUSTOMERS);
    // Snapshot population = monthly LANE, not merely monthly_rate > 0 (#3140).
    expect(capture.whereRaw).toBe(MONTHLY_LANE_SQL);
  });

  test('payment-pending prepay ids are unioned into the tier population (#3669 r1)', async () => {
    const capture = {};
    getPaymentPendingCustomerIds.mockResolvedValueOnce(new Set(['cust-pending-1']));
    await tierBreakdown(makeFakeDb({ tierRows: [], capture }));
    expect(capture.pendingUnion).toEqual(['c.id', ['cust-pending-1']]);
    expect(capture.whereRaw).toBe(MONTHLY_LANE_SQL);
  });
});

describe('customerRateRows', () => {
  test('maps id/rate/tier and coerces rate to a number, null tier stays null', async () => {
    const db = makeFakeDb({ customerRows: [
      { customer_id: 'c1', monthly_rate: '120.00', waveguard_tier: 'Gold' },
      { customer_id: 'c2', monthly_rate: '0', waveguard_tier: null },
    ] });
    const rows = await customerRateRows(db);
    expect(rows).toEqual([
      { customer_id: 'c1', monthly_rate: 120, waveguard_tier: 'Gold' },
      { customer_id: 'c2', monthly_rate: 0, waveguard_tier: null },
    ]);
  });

  test('excludes internal/test accounts (same population as the aggregate)', async () => {
    const { INTERNAL_TEST_CUSTOMERS } = require('../services/internal-test-customers');
    const capture = {};
    await customerRateRows(makeFakeDb({ customerRows: [], capture }));
    expect(capture.tierExcluded).toEqual(INTERNAL_TEST_CUSTOMERS);
    // Snapshot population = monthly LANE, not merely monthly_rate > 0 (#3140).
    expect(capture.whereRaw).toBe(MONTHLY_LANE_SQL);
  });

  test('payment-pending prepay ids are NOT unioned into the longitudinal per-customer population (#3669 r2)', async () => {
    // The pending-prepay set is an aggregate-only at-risk overlay. Unioning it
    // here would put a pending customer into month M's per-customer snapshot;
    // paying the prepay stamps billing_mode 'annual_prepay' and drops the id
    // from month M+1, so the Net MRR bridge would report the successful
    // collection as churned MRR (mrr-bridge prior-only branch).
    const capture = {};
    // No mockResolvedValueOnce here: customerRateRows must not even CALL the
    // pending lookup (a queued once-value would leak into later tests).
    getPaymentPendingCustomerIds.mockClear();
    await customerRateRows(makeFakeDb({ customerRows: [], capture }));
    expect(getPaymentPendingCustomerIds).not.toHaveBeenCalled();
    expect(capture.pendingUnion).toBeUndefined();
    expect(capture.whereRaw).toBe(MONTHLY_LANE_SQL);
  });
});

describe('recordCustomerMrrSnapshots', () => {
  test('batch-upserts one row per customer, conflict on (period_month, customer_id)', async () => {
    const capture = {};
    const db = makeFakeDb({
      customerRows: [
        { customer_id: 'c1', monthly_rate: '120', waveguard_tier: 'Gold' },
        { customer_id: 'c2', monthly_rate: '40', waveguard_tier: 'Bronze' },
      ],
      capture,
    });
    const out = await recordCustomerMrrSnapshots('2026-10-01', db);

    expect(out).toEqual({ period_month: '2026-10-01', count: 2, removed: 0 });
    expect(capture.custConflict).toEqual(['period_month', 'customer_id']);
    expect(capture.custMerged).toBe(true);
    expect(capture.custRows).toEqual([
      expect.objectContaining({ period_month: '2026-10-01', customer_id: 'c1', monthly_rate: 120, waveguard_tier: 'Gold' }),
      expect.objectContaining({ period_month: '2026-10-01', customer_id: 'c2', monthly_rate: 40, waveguard_tier: 'Bronze' }),
    ]);
  });

  test('prunes this month\'s rows for customers who left the population', async () => {
    const capture = {};
    const db = makeFakeDb({
      customerRows: [{ customer_id: 'c1', monthly_rate: '120', waveguard_tier: 'Gold' }],
      capture,
      removedCount: 3, // 3 stale rows (deactivated/soft-deleted/rate→0 mid-month) deleted
    });
    const out = await recordCustomerMrrSnapshots('2026-10-01', db);

    expect(out).toEqual({ period_month: '2026-10-01', count: 1, removed: 3 });
    expect(capture.pruneWhere).toEqual({ period_month: '2026-10-01' });
    expect(capture.pruneCol).toBe('customer_id');
    expect(capture.pruneKeep).toEqual(['c1']); // only the surviving population is kept
    expect(capture.pruneDel).toBe(true);
  });

  test('writes nothing AND prunes nothing when the population is empty', async () => {
    const capture = {};
    const out = await recordCustomerMrrSnapshots('2026-10-01', makeFakeDb({ customerRows: [], capture }));
    expect(out).toEqual({ period_month: '2026-10-01', count: 0, removed: 0 });
    expect(capture.custRows).toBeUndefined();
    expect(capture.pruneDel).toBeUndefined(); // a transient empty read must not wipe the month
  });

  test('a PRE-BOUNDARY month is never rewritten to the corrected population (Codex #3669 r6 P1)', async () => {
    // Deploy before the 11:50pm ET month-end capture: the closing month must
    // keep its old-definition rows, or the bridge's prior→closing diff reads
    // every pruned residue row as churn while the boundary still calls that
    // month old-definition.
    const capture = {};
    const out = await recordCustomerMrrSnapshots('2026-08-01', makeFakeDb({
      customerRows: [{ customer_id: 'c1', monthly_rate: '120', waveguard_tier: 'Gold' }],
      capture,
    }));
    expect(out).toEqual({ period_month: '2026-08-01', count: 0, removed: 0, skipped: 'lane_definition_boundary' });
    expect(capture.custRows).toBeUndefined(); // no insert
    expect(capture.pruneDel).toBeUndefined(); // and no prune
  });
});

describe('recordCustomerPlanSnapshots', () => {
  const month = etMonthStart();

  test('saves every plan member, plan level or monthly dues, with the two columns the monthly-dues rule reads', async () => {
    const { INTERNAL_TEST_CUSTOMERS } = require('../services/internal-test-customers');
    const capture = {};
    const out = await recordCustomerPlanSnapshots(month, makeFakeDb({
      customerRows: [
        { customer_id: 'c1', monthly_rate: '55.50', waveguard_tier: 'Gold', billing_mode: 'per_application' },
        { customer_id: 'c2', monthly_rate: '40', waveguard_tier: 'Silver', billing_mode: null },
        { customer_id: 'c3', monthly_rate: null, waveguard_tier: 'Gold', billing_mode: 'per_visit' },
        { customer_id: 'c4', monthly_rate: '35', waveguard_tier: null, billing_mode: 'monthly_membership' },
      ],
      capture,
    }));

    expect(out).toEqual({ period_month: month, count: 4, removed: 0 });
    // Either audience: a plan level (computeRecurringPlans' rule) or the monthly-dues lane, so a
    // monthly member with no level stays in, and members with no monthly price on file stay in at 0.
    expect(capture.whereRaw).toBe(MEMBERSHIP_TIER_SQL);
    expect(capture.orWhereRaw).toBe(MONTHLY_LANE_SQL);
    expect(capture.wheres).toContainEqual(['c.active', true]);
    expect(capture.wheres).not.toContainEqual(['c.monthly_rate', '>', 0]);
    expect(capture.tierExcluded).toEqual(INTERNAL_TEST_CUSTOMERS);
    expect(capture.planConflict).toEqual(['period_month', 'customer_id']);
    expect(capture.planRows).toEqual([
      expect.objectContaining({ period_month: month, customer_id: 'c1', monthly_rate: 55.5, waveguard_tier: 'Gold', billing_mode: 'per_application' }),
      expect.objectContaining({ period_month: month, customer_id: 'c2', monthly_rate: 40, waveguard_tier: 'Silver', billing_mode: null }),
      expect.objectContaining({ period_month: month, customer_id: 'c3', monthly_rate: 0, waveguard_tier: 'Gold', billing_mode: 'per_visit' }),
      expect.objectContaining({ period_month: month, customer_id: 'c4', monthly_rate: 35, waveguard_tier: null, billing_mode: 'monthly_membership' }),
    ]);
  });

  test('drops this month\'s rows for plans that ended since the last refresh', async () => {
    const capture = {};
    const out = await recordCustomerPlanSnapshots(month, makeFakeDb({
      customerRows: [{ customer_id: 'c1', monthly_rate: '55', waveguard_tier: 'Gold', billing_mode: null }],
      capture,
      removedCount: 2,
    }));
    expect(out).toEqual({ period_month: month, count: 1, removed: 2 });
    expect(capture.planPruneWhere).toEqual({ period_month: month });
    expect(capture.planPruneKeep).toEqual(['c1']);
  });

  test('writes and drops nothing when the population read comes back empty', async () => {
    const capture = {};
    const out = await recordCustomerPlanSnapshots(month, makeFakeDb({ customerRows: [], capture }));
    expect(out).toEqual({ period_month: month, count: 0, removed: 0 });
    expect(capture.planRows).toBeUndefined();
    expect(capture.planPruneDel).toBeUndefined();
  });

  test('never writes today\'s prices into another month', async () => {
    const capture = {};
    const out = await recordCustomerPlanSnapshots('2026-10-01', makeFakeDb({
      customerRows: [{ customer_id: 'c1', monthly_rate: '55', waveguard_tier: 'Gold', billing_mode: null }],
      capture,
    }));
    expect(out).toEqual({ period_month: '2026-10-01', count: 0, removed: 0, skipped: 'not_current_month' });
    expect(capture.planRows).toBeUndefined();
    expect(capture.planPruneDel).toBeUndefined();
  });
});

describe('recordMrrSnapshot', () => {
  beforeEach(() => {
    computeMrrBreakdown.mockResolvedValue({ total: 1000, committed: 800, atRisk: 200, totalCount: 25, atRiskCount: 4 });
  });

  test('a PRE-BOUNDARY month is never written at all — aggregate included (Codex #3669 r14)', async () => {
    computeMrrBreakdown.mockClear();
    const capture = {};
    const db = makeFakeDb({ tierRows: [], customerRows: [], capture });
    const out = await recordMrrSnapshot('2026-08-01', db);
    expect(out).toEqual({ period_month: '2026-08-01', skipped: 'lane_definition_boundary' });
    expect(capture.row).toBeUndefined(); // no aggregate upsert
    expect(computeMrrBreakdown).not.toHaveBeenCalled();
  });

  test('a FAILED pending-prepay lookup skips the write — an empty union must never be persisted as truth (Codex #3669 r14)', async () => {
    const { getPaymentPendingCustomerIds } = require('../services/annual-prepay-renewals');
    computeMrrBreakdown.mockClear();
    getPaymentPendingCustomerIds.mockReset(); // drop any stale once-queue before rejecting
    getPaymentPendingCustomerIds.mockRejectedValueOnce(new Error('prepay table down'));
    const capture = {};
    const db = makeFakeDb({ tierRows: [], customerRows: [], capture });
    const out = await recordMrrSnapshot('2026-10-01', db);
    expect(out).toEqual({ period_month: '2026-10-01', skipped: 'pending_prepay_unavailable' });
    expect(capture.row).toBeUndefined(); // previous snapshot row stands
    expect(computeMrrBreakdown).not.toHaveBeenCalled();
    getPaymentPendingCustomerIds.mockImplementation(async () => new Set()); // restore default for later tests
  });

  test('upserts the aggregate snapshot AND per-customer rows', async () => {
    const capture = {};
    const db = makeFakeDb({
      tierRows: [{ waveguard_tier: 'Gold', mrr: '600', count: '15' }, { waveguard_tier: 'None', mrr: '400', count: '10' }],
      customerRows: [{ customer_id: 'c1', monthly_rate: '600', waveguard_tier: 'Gold' }],
      capture,
    });
    const out = await recordMrrSnapshot('2026-10-01', db);

    // ONE pending-prepay set fetched up front and shared with the breakdown
    // (and tierBreakdown) so the persisted aggregate cannot be internally
    // inconsistent across a transient lookup failure (Codex #3669 r4).
    expect(computeMrrBreakdown).toHaveBeenCalledWith(db, expect.any(String), expect.any(Array));
    // aggregate
    expect(capture.conflict).toBe('period_month');
    expect(capture.merged).toBe(true);
    expect(capture.row).toMatchObject({
      period_month: '2026-10-01',
      total_mrr: 1000,
      committed_mrr: 800,
      at_risk_mrr: 200,
      customer_count: 25,
    });
    expect(JSON.parse(capture.row.by_tier)).toEqual([
      { tier: 'Gold', mrr: 600, count: 15 },
      { tier: 'None', mrr: 400, count: 10 },
    ]);
    // per-customer
    expect(capture.custConflict).toEqual(['period_month', 'customer_id']);
    expect(capture.custRows).toEqual([
      expect.objectContaining({ period_month: '2026-10-01', customer_id: 'c1', monthly_rate: 600 }),
    ]);
    expect(out).toMatchObject({ period_month: '2026-10-01', total: 1000, customerSnapshot: { period_month: '2026-10-01', count: 1 } });
  });

  test('a per-customer failure does not break the aggregate snapshot', async () => {
    const capture = {};
    const db = makeFakeDb({
      tierRows: [{ waveguard_tier: 'Gold', mrr: '600', count: '15' }],
      customerRows: [{ customer_id: 'c1', monthly_rate: '600', waveguard_tier: 'Gold' }],
      capture,
      custFail: true,
    });
    const out = await recordMrrSnapshot('2026-10-01', db);

    // aggregate still committed; the call resolves; per-customer is isolated to null
    expect(capture.merged).toBe(true);
    expect(capture.custMerged).toBe(true); // it tried, then rejected internally
    expect(out).toMatchObject({ period_month: '2026-10-01', total: 1000, customerSnapshot: null });
  });

  test('saves plan prices for the current month beside the MRR rows', async () => {
    const month = etMonthStart();
    const capture = {};
    const out = await recordMrrSnapshot(month, makeFakeDb({
      tierRows: [{ waveguard_tier: 'Gold', mrr: '600', count: '15' }],
      customerRows: [{ customer_id: 'c1', monthly_rate: '600', waveguard_tier: 'Gold', billing_mode: 'monthly_membership' }],
      capture,
    }));
    expect(capture.merged).toBe(true);
    expect(capture.custRows).toHaveLength(1);
    expect(capture.planRows).toEqual([
      expect.objectContaining({ period_month: month, customer_id: 'c1', monthly_rate: 600, billing_mode: 'monthly_membership' }),
    ]);
    expect(out).toMatchObject({ total: 1000, planSnapshot: { period_month: month, count: 1 } });
  });

  test('a plan price failure does not stop the MRR snapshot', async () => {
    const capture = {};
    const out = await recordMrrSnapshot(etMonthStart(), makeFakeDb({
      tierRows: [],
      customerRows: [{ customer_id: 'c1', monthly_rate: '600', waveguard_tier: 'Gold' }],
      capture,
      planFail: true,
    }));
    expect(capture.merged).toBe(true);
    expect(capture.custMerged).toBe(true);
    expect(out).toMatchObject({ total: 1000, customerSnapshot: { count: 1 }, planSnapshot: null });
  });

  test.each([
    ['plan price', 'planFail', 'plan price snapshot failed'],
    ['per-customer', 'custFail', 'per-customer snapshot failed'],
  ])('a failed %s write logs the database reason, never the statement with its prices', async (_label, failKey, logText) => {
    const logger = require('../services/logger');
    const spy = jest.spyOn(logger, 'error').mockImplementation(() => {});
    // Knex puts the whole statement, values included, before " - " and Postgres's reason.
    const err = Object.assign(new Error(
      'insert into "snapshots" ("customer_id", "monthly_rate") values (\'cust-77aa\', 987.65) - value too long for type character varying(8)',
    ), { code: '22001' });
    try {
      await recordMrrSnapshot(etMonthStart(), makeFakeDb({
        customerRows: [{ customer_id: 'cust-77aa', monthly_rate: '987.65', waveguard_tier: 'Gold', billing_mode: null }],
        [failKey]: err,
      }));
      const line = spy.mock.calls.map((call) => String(call[0])).find((text) => text.includes(logText));
      expect(line).toMatch(/: 22001 value too long for type character varying\(8\)$/);
      expect(line).not.toMatch(/insert into|987\.65|cust-77aa/);
    } finally {
      spy.mockRestore();
    }
  });

  test('a failed pending-prepay lookup still saves plan prices, which never read it', async () => {
    const month = etMonthStart();
    getPaymentPendingCustomerIds.mockReset();
    getPaymentPendingCustomerIds.mockRejectedValueOnce(new Error('prepay table down'));
    const capture = {};
    const out = await recordMrrSnapshot(month, makeFakeDb({
      customerRows: [{ customer_id: 'c1', monthly_rate: '55', waveguard_tier: 'Gold' }],
      capture,
    }));
    expect(out).toEqual({ period_month: month, skipped: 'pending_prepay_unavailable' });
    expect(capture.row).toBeUndefined(); // the MRR month keeps its previous row
    expect(capture.planRows).toHaveLength(1);
    getPaymentPendingCustomerIds.mockImplementation(async () => new Set()); // restore default for later tests
  });
});
