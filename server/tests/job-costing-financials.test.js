jest.mock('../services/logger', () => ({
  info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(),
}));
jest.mock('../services/ad-attribution-sync', () => ({
  syncCustomerAdAttribution: jest.fn().mockResolvedValue({}),
}));

const {
  computeServiceRecordFinancials,
  calculateJobCost,
  calcProductsCost,
  backfillServiceRecordFinancials,
} = require('../services/job-costing');

describe('computeServiceRecordFinancials', () => {
  test('rolls up costs, margin, and revenue-per-man-hour', () => {
    const fin = computeServiceRecordFinancials({
      revenue: 100,
      laborHours: 0.5,
      laborCost: 17.5,
      productsCost: 10,
      driveCost: 6,
    });
    expect(fin.total_job_cost).toBe(33.5);
    expect(fin.gross_profit).toBe(66.5);
    expect(fin.gross_margin_pct).toBe(66.5);
    expect(fin.revenue_per_man_hour).toBe(200);
    expect(fin.material_cost).toBe(10);
    expect(fin.labor_hours).toBe(0.5);
  });

  test('a margin past the decimal(5,2) columns is stored at -999.99, not a failed write', () => {
    const fin = computeServiceRecordFinancials({ revenue: 1, laborHours: 0.42, laborCost: 14.58, driveCost: 11.67 });
    expect(fin.gross_profit).toBe(-25.25);
    expect(fin.gross_margin_pct).toBe(-999.99);
  });

  test('margin and rpmh are null (not 0) when revenue/labor are absent', () => {
    const fin = computeServiceRecordFinancials({
      revenue: 0,
      laborHours: 0,
      laborCost: 0,
      productsCost: 0,
      driveCost: 6,
    });
    expect(fin.revenue).toBe(0);
    expect(fin.gross_margin_pct).toBeNull();
    expect(fin.revenue_per_man_hour).toBeNull();
    // A free visit still carries its drive cost → negative profit, which is true.
    expect(fin.gross_profit).toBe(-6);
  });

  test('a free callback with labor logged still reports null margin but real RPMH=0 guard', () => {
    const fin = computeServiceRecordFinancials({
      revenue: 0,
      laborHours: 0.4,
      laborCost: 14,
      productsCost: 0,
      driveCost: 6,
    });
    expect(fin.gross_margin_pct).toBeNull();
    // revenue is 0 so rpmh is 0/hours = 0, a real (if unflattering) number.
    expect(fin.revenue_per_man_hour).toBe(0);
  });

  test('rounds to cents', () => {
    const fin = computeServiceRecordFinancials({
      revenue: 100,
      laborHours: 0.333,
      laborCost: 11.655,
      productsCost: 3.337,
      driveCost: 6,
    });
    expect(fin.labor_cost).toBe(11.66);
    expect(fin.material_cost).toBe(3.34);
    expect(fin.total_job_cost).toBe(21);
  });
});

describe('calculateJobCost — durable backfill labor guard (Codex P1)', () => {
  // The completion route passes { untrustedLifecycleSpan, explicitLaborMinutes }
  // for its own calc, but admin-job-costs recalc, admin-job-expenses CRUD,
  // admin-billing-recovery recompute, admin-projects costing, and the
  // financials backfill all call calculateJobCost with NO opts. The guard must
  // therefore re-derive itself from the record's persisted
  // structured_notes.backfill marker, or any later recalc overwrites the
  // financials with the fabricated stale span.

  // A stale on_site closeout: checked in 2026-06-20, closed out from the
  // office 29 days later. Span = 41,880 min = 698 h → $24,430 at $35/hr.
  const STALE_SVC = {
    id: 'svc-1',
    customer_id: 'cust-1',
    technician_id: 'tech-1',
    // An unstandardized specialty name has no standard minutes (job-costing.js JOB_COST_STANDARD), so these cases keep pinning the measured labor paths.
    service_type: 'Wildlife Exclusion',
    scheduled_date: '2026-06-20',
    status: 'completed',
    estimated_price: 129,
    actual_start_time: '2026-06-20T14:00:00Z',
    actual_end_time: '2026-07-19T16:00:00Z',
    service_time_minutes: null,
  };
  // A normal same-day visit: 90 real minutes on site.
  const NORMAL_SVC = {
    ...STALE_SVC,
    actual_start_time: '2026-06-20T14:00:00Z',
    actual_end_time: '2026-06-20T15:30:00Z',
  };
  const BACKFILLED_RECORD = {
    id: 'rec-1',
    status: 'completed',
    structured_notes: { backfill: true, visitOutcome: 'completed' },
  };
  const NORMAL_RECORD = {
    id: 'rec-1',
    status: 'completed',
    structured_notes: { visitOutcome: 'completed' },
  };

  // Minimal chainable knex fake covering exactly the queries calculateJobCost
  // issues (FK record resolution — srCols advertises scheduled_service_id — so
  // the legacy soft-join/count path never runs). time_entries queries are told
  // apart by their where shape: { job_id } = direct job entries, { technician_id }
  // = the clock-in-window fallback, whose use is tracked so tests can pin that
  // an untrusted span never even consults it.
  // Applies a getFinancials query to in-memory rows: `effective_date <= x`
  // filters, then the orderBy spec sorts (strings compare as dates, ISO form).
  function pickFinancialRow(rows, whereArgs, orderSpec) {
    let list = rows.slice();
    for (const [col, op, val] of whereArgs) {
      if (op === '<=') list = list.filter((r) => r[col] <= val);
    }
    list.sort((a, b) => {
      for (const { column, order } of orderSpec) {
        if (a[column] === b[column]) continue;
        const cmp = a[column] < b[column] ? -1 : 1;
        return order === 'desc' ? -cmp : cmp;
      }
      return 0;
    });
    return list[0] || null;
  }

  function fakeCostingDb({
    svc,
    record,
    jobEntries = [],
    windowEntries = [],
    financials = null,
    // Several effective-dated rows: the fake then honors the where/orderBy that
    // getFinancials sends. Without it, `financials` is returned for any query.
    financialRows = null,
    existingJobCost = null,
    transactionHook = null,
  } = {}) {
    const SR_COLS = {
      scheduled_service_id: {},
      status: {},
      revenue: {},
      material_cost: {},
      labor_hours: {},
      labor_cost: {},
      drive_cost: {},
      total_job_cost: {},
      gross_profit: {},
      gross_margin_pct: {},
      revenue_per_man_hour: {},
    };
    let currentRecord = record;
    let currentJobCost = existingJobCost;
    const writes = {
      jobCosts: [],
      jobCostUpdates: [],
      serviceRecordUpdates: [],
      plucks: [],
      windowQueried: false,
      financialQueries: [],
      get currentJobCost() { return currentJobCost; },
    };
    const db = (table) => {
      const wheres = [];
      const whereArgs = [];
      let orderSpec = [];
      const chain = {
        where: (...args) => { wheres.push(args[0]); whereArgs.push(args); return chain; },
        whereNot: () => chain,
        whereNotNull: () => chain,
        distinct: () => chain,
        // The backfill's id lists: this visit, from either source.
        pluck: () => {
          writes.plucks.push({ table, wheres: whereArgs });
          return Promise.resolve([svc.id]);
        },
        whereBetween: () => chain,
        leftJoin: () => chain,
        orderBy: (spec, dir) => {
          orderSpec = Array.isArray(spec) ? spec : [{ column: spec, order: dir || 'asc' }];
          return chain;
        },
        limit: () => Promise.resolve(currentRecord ? [currentRecord] : []),
        columnInfo: () => Promise.resolve(SR_COLS),
        select: () => {
          if (table === 'time_entries') {
            if (wheres[0] && wheres[0].job_id) return Promise.resolve(jobEntries);
            writes.windowQueried = true;
            return Promise.resolve(windowEntries);
          }
          return Promise.resolve([]);
        },
        first: () => {
          if (table === 'scheduled_services') return Promise.resolve(svc);
          if (table === 'service_records') return Promise.resolve(currentRecord);
          if (table === 'company_financials') {
            if (!financialRows) return Promise.resolve(financials);
            writes.financialQueries.push({ wheres: whereArgs, orderSpec });
            return Promise.resolve(pickFinancialRow(financialRows, whereArgs, orderSpec));
          }
          if (table === 'job_costs') return Promise.resolve(currentJobCost);
          return Promise.resolve(null); // customers / dispositions
        },
        insert: (row) => {
          if (table === 'job_costs') {
            currentJobCost = { id: currentJobCost?.id || 'cost-1', ...row };
            writes.jobCosts.push(row);
          }
          return Promise.resolve([1]);
        },
        update: (upd) => {
          if (table === 'job_costs') {
            currentJobCost = { ...currentJobCost, ...upd };
            writes.jobCostUpdates.push(upd);
          } else if (table === 'service_records') {
            Object.assign(currentRecord, upd);
            writes.serviceRecordUpdates.push(upd);
          }
          return Promise.resolve(1);
        },
        forUpdate: () => chain,
      };
      return chain;
    };
    // The stamp fence wraps the financial writes in a transaction holding
    // the scheduled_services row lock (codex P2 #3152 round 9) — the fake
    // hands the same handle back as the trx.
    let transactionCount = 0;
    db.transaction = async (fn) => {
      transactionCount += 1;
      if (transactionHook) await transactionHook(transactionCount);
      return fn(db);
    };
    db.setRecord = (nextRecord) => { currentRecord = nextRecord; };
    db.writes = writes;
    return db;
  }

  test('a bare recalc (no opts) on a backfilled record yields $0 labor — never the weeks-long span, never the clock window', async () => {
    const db = fakeCostingDb({ svc: STALE_SVC, record: BACKFILLED_RECORD });
    const res = await calculateJobCost('svc-1', db);
    expect(res.labor_cost).toBe(0);
    expect(res.laborHours).toBe(0);
    expect(db.writes.windowQueried).toBe(false);
    expect(res.revenue).toBe(129);
    // The recalc DOES overwrite the record's financials — which is exactly why
    // the marker must be durable, not a caller option.
    expect(res.serviceRecordId).toBe('rec-1');
    expect(db.writes.serviceRecordUpdates[0].labor_cost).toBe(0);
    expect(db.writes.jobCosts[0].labor_cost).toBe(0);
  });

  test('the marker is honored as serialized-string jsonb too', async () => {
    const record = { ...BACKFILLED_RECORD, structured_notes: JSON.stringify(BACKFILLED_RECORD.structured_notes) };
    const db = fakeCostingDb({ svc: STALE_SVC, record });
    const res = await calculateJobCost('svc-1', db);
    expect(res.labor_cost).toBe(0);
    expect(db.writes.windowQueried).toBe(false);
  });

  test('persisted service_time_minutes (the explicit timeOnSite the closeout stored) is the labor source on recalc', async () => {
    const db = fakeCostingDb({
      svc: { ...STALE_SVC, service_time_minutes: 45 },
      record: BACKFILLED_RECORD,
    });
    const res = await calculateJobCost('svc-1', db);
    expect(res.laborHours).toBe(0.75);
    expect(res.labor_cost).toBe(26.25); // 45 min at $35/hr — not 698 h
  });

  test('direct job time entries beat the persisted duration under backfill', async () => {
    const db = fakeCostingDb({
      svc: { ...STALE_SVC, service_time_minutes: 45 },
      record: BACKFILLED_RECORD,
      jobEntries: [{ duration_minutes: 50 }],
    });
    const res = await calculateJobCost('svc-1', db);
    expect(res.labor_cost).toBe(29.17); // 50 min at $35/hr
  });

  test('caller-supplied explicit minutes win over the persisted column (completion-time call)', async () => {
    const db = fakeCostingDb({
      svc: { ...STALE_SVC, service_time_minutes: 45 },
      record: BACKFILLED_RECORD,
    });
    const res = await calculateJobCost('svc-1', db, {
      untrustedLifecycleSpan: true, explicitLaborMinutes: 30,
    });
    expect(res.labor_cost).toBe(17.5);
  });

  test('the caller option still works alone — a pre-persist calc with no marker on the record', async () => {
    const db = fakeCostingDb({ svc: STALE_SVC, record: NORMAL_RECORD });
    const res = await calculateJobCost('svc-1', db, {
      untrustedLifecycleSpan: true, explicitLaborMinutes: 45,
    });
    expect(res.labor_cost).toBe(26.25);
    expect(db.writes.windowQueried).toBe(false);
  });

  test('hazard control: without the marker the same recalc books the scheduled estimate, never the whole stale span', async () => {
    // A measured span over 480 minutes is a stale span (owner ruling 2026-10-31): the estimate, else 0.
    const withEstimate = fakeCostingDb({ svc: { ...STALE_SVC, estimated_duration_minutes: 60 }, record: NORMAL_RECORD });
    const res = await calculateJobCost('svc-1', withEstimate);
    expect(res.laborHours).toBe(1);
    expect(res.labor_cost).toBe(35);
    const noEstimate = await calculateJobCost('svc-1', fakeCostingDb({ svc: STALE_SVC, record: NORMAL_RECORD }));
    expect(noEstimate.laborHours).toBe(0);
    expect(noEstimate.labor_cost).toBe(0);
  });

  test('a normal record still uses the span fallback (live behavior unchanged)', async () => {
    const db = fakeCostingDb({ svc: NORMAL_SVC, record: NORMAL_RECORD });
    const res = await calculateJobCost('svc-1', db);
    expect(res.laborHours).toBe(1.5);
    expect(res.labor_cost).toBe(52.5);
    expect(res.drive_cost).toBe(7); // 12-min fallback at the $35 labor rate
  });

  test.each([
    ['zero', 0],
    ['unknown', null],
  ])('a grouped %s allocation blocks linked timers and the shared lifecycle span', async (_label, allocatedMinutes) => {
    const record = {
      ...NORMAL_RECORD,
      structured_notes: { visitDurationAllocation: { version: 1, allocatedMinutes } },
    };
    const db = fakeCostingDb({
      svc: NORMAL_SVC,
      record,
      jobEntries: [{ duration_minutes: 90 }],
      windowEntries: [{ duration_minutes: 90 }],
    });
    const res = await calculateJobCost('svc-1', db);
    expect(res.laborHours).toBe(0);
    expect(res.labor_cost).toBe(0);
    expect(db.writes.windowQueried).toBe(false);
  });

  test('a later authorized duration correction supersedes the frozen grouped allocation', async () => {
    const record = {
      ...NORMAL_RECORD,
      structured_notes: {
        visitDurationAllocation: { version: 1, allocatedMinutes: 20 },
        timeOnSiteAdjusted: true,
      },
    };
    const db = fakeCostingDb({
      svc: { ...NORMAL_SVC, service_time_minutes: 45, time_on_site_adjusted_minutes: 45 },
      record,
      jobEntries: [{ duration_minutes: 90 }],
    });
    const res = await calculateJobCost('svc-1', db);
    expect(res.laborHours).toBe(0.75);
    expect(res.labor_cost).toBe(26.25);
  });

  test('the marked drive owner gets exactly one stop cost in the record and ledger', async () => {
    const record = {
      ...NORMAL_RECORD,
      structured_notes: {
        visitDriveCostAllocation: { version: 1, packetId: 'packet-1', ownerServiceId: 'svc-1' },
      },
    };
    const db = fakeCostingDb({
      svc: NORMAL_SVC,
      record,
      financials: { loaded_labor_rate: 35 },
    });

    const res = await calculateJobCost('svc-1', db);

    expect(res.drive_cost).toBe(7);
    expect(res.total_cost).toBe(59.5);
    expect(db.writes.currentJobCost).toMatchObject({ drive_cost: 7, total_cost: 59.5 });
    expect(db.writes.serviceRecordUpdates[0]).toMatchObject({
      drive_cost: 7,
      total_job_cost: 59.5,
    });
  });

  test('a marked non-owner replaces legacy drive cost with zero in both stores and stays zero on rerun', async () => {
    const record = {
      ...NORMAL_RECORD,
      drive_cost: 8.75,
      total_job_cost: 61.25,
      structured_notes: {
        visitDriveCostAllocation: { version: 1, packetId: 'packet-1', ownerServiceId: 'svc-owner' },
      },
    };
    const db = fakeCostingDb({
      svc: NORMAL_SVC,
      record,
      financials: { loaded_labor_rate: 35, drive_cost_per_stop: 8.75 },
      existingJobCost: { id: 'cost-1', drive_cost: 8.75, total_cost: 61.25 },
    });

    const first = await calculateJobCost('svc-1', db);
    const second = await calculateJobCost('svc-1', db);

    expect(first.drive_cost).toBe(0);
    expect(first.total_cost).toBe(52.5);
    expect(second.drive_cost).toBe(0);
    expect(second.total_cost).toBe(52.5);
    expect(db.writes.jobCosts).toHaveLength(0);
    expect(db.writes.jobCostUpdates).toHaveLength(2);
    expect(db.writes.currentJobCost).toMatchObject({ drive_cost: 0, total_cost: 52.5 });
    expect(db.writes.serviceRecordUpdates).toHaveLength(2);
    expect(db.writes.serviceRecordUpdates[1]).toMatchObject({
      drive_cost: 0,
      total_job_cost: 52.5,
    });
  });

  test.each([
    { label: 'reportless', initialRecord: null },
    { label: 'retained legacy record', initialRecord: NORMAL_RECORD },
  ])('a stale $label calculation cannot overwrite a packet non-owner after resuming last', async ({ initialRecord }) => {
    let signalStaleAtFence;
    let releaseStale;
    const staleAtFence = new Promise((resolve) => { signalStaleAtFence = resolve; });
    const staleCanResume = new Promise((resolve) => { releaseStale = resolve; });
    const db = fakeCostingDb({
      svc: NORMAL_SVC,
      record: initialRecord,
      financials: { loaded_labor_rate: 35, drive_cost_per_stop: 6 },
      transactionHook: async (transactionNumber) => {
        if (transactionNumber !== 1) return;
        signalStaleAtFence();
        await staleCanResume;
      },
    });

    const staleCalculation = calculateJobCost('svc-1', db);
    await staleAtFence;
    db.setRecord({
      ...NORMAL_RECORD,
      structured_notes: {
        visitDriveCostAllocation: { version: 1, packetId: 'packet-1', ownerServiceId: 'svc-owner' },
      },
    });

    let current;
    try {
      current = await calculateJobCost('svc-1', db);
    } finally {
      releaseStale();
    }
    const stale = await staleCalculation;

    expect(current.drive_cost).toBe(0);
    expect(current.total_cost).toBe(52.5);
    expect(stale.staleSkipped).toBe(true);
    expect(db.writes.jobCosts).toHaveLength(1);
    expect(db.writes.jobCostUpdates).toHaveLength(0);
    expect(db.writes.currentJobCost).toMatchObject({ drive_cost: 0, total_cost: 52.5 });
    expect(db.writes.serviceRecordUpdates).toHaveLength(1);
    expect(db.writes.serviceRecordUpdates[0]).toMatchObject({
      drive_cost: 0,
      total_job_cost: 52.5,
    });
  });

  test('only boolean true triggers — a string "true" marker never flips the policy', async () => {
    const record = { ...NORMAL_RECORD, structured_notes: { backfill: 'true' } };
    const db = fakeCostingDb({ svc: NORMAL_SVC, record });
    const res = await calculateJobCost('svc-1', db);
    expect(res.labor_cost).toBe(52.5);
  });

  test('garbage structured_notes never crash the calc — normal path applies', async () => {
    const record = { ...NORMAL_RECORD, structured_notes: 'not json{' };
    const db = fakeCostingDb({ svc: NORMAL_SVC, record });
    const res = await calculateJobCost('svc-1', db);
    expect(res.labor_cost).toBe(52.5);
  });

  describe('scheduled estimate — a completed visit nothing measured', () => {
    test('a backfilled close with no typed time books its scheduled estimate, never the stale span', async () => {
      const db = fakeCostingDb({ svc: { ...STALE_SVC, estimated_duration_minutes: 45 }, record: BACKFILLED_RECORD });
      const res = await calculateJobCost('svc-1', db);
      expect(res.laborHours).toBe(0.75);
      expect(res.labor_cost).toBe(26.25); // 45 min at $35/hr — not 0, not 698 h
      expect(db.writes.windowQueried).toBe(false);
      expect(db.writes.serviceRecordUpdates[0].labor_hours).toBe(0.75);
    });

    test('typed time on site and job time entries both outrank the estimate', async () => {
      const typed = fakeCostingDb({
        svc: { ...STALE_SVC, service_time_minutes: 30, estimated_duration_minutes: 45 },
        record: BACKFILLED_RECORD,
      });
      expect((await calculateJobCost('svc-1', typed)).laborHours).toBe(0.5);
      const clocked = fakeCostingDb({
        svc: { ...STALE_SVC, estimated_duration_minutes: 45 },
        record: BACKFILLED_RECORD,
        jobEntries: [{ duration_minutes: 50 }],
      });
      expect((await calculateJobCost('svc-1', clocked)).labor_cost).toBe(29.17);
    });

    test('a measured same-day span outranks the estimate (live behavior unchanged)', async () => {
      const db = fakeCostingDb({ svc: { ...NORMAL_SVC, estimated_duration_minutes: 45 }, record: NORMAL_RECORD });
      expect((await calculateJobCost('svc-1', db)).laborHours).toBe(1.5);
    });

    test('a completed close with no start stamp books the estimate', async () => {
      const db = fakeCostingDb({
        svc: { ...NORMAL_SVC, actual_start_time: null, estimated_duration_minutes: 60 },
        record: NORMAL_RECORD,
      });
      const res = await calculateJobCost('svc-1', db);
      expect(res.laborHours).toBe(1);
      expect(res.labor_cost).toBe(35);
    });

    test('a visit that is not completed never books an estimate', async () => {
      const db = fakeCostingDb({
        svc: {
          ...NORMAL_SVC, status: 'confirmed', actual_start_time: null, actual_end_time: null, estimated_duration_minutes: 60,
        },
        record: NORMAL_RECORD,
      });
      const res = await calculateJobCost('svc-1', db);
      expect(res.laborHours).toBe(0);
      expect(res.labor_cost).toBe(0);
    });

    test.each([
      ['zero', 0],
      ['unknown', null],
    ])('a grouped %s allocation is never replaced by the estimate', async (_label, allocatedMinutes) => {
      const record = {
        ...NORMAL_RECORD,
        structured_notes: { visitDurationAllocation: { version: 1, allocatedMinutes } },
      };
      const db = fakeCostingDb({ svc: { ...NORMAL_SVC, estimated_duration_minutes: 60 }, record });
      expect((await calculateJobCost('svc-1', db)).laborHours).toBe(0);
    });
  });

  test.each([
    ['a positive', 120, 120],
    ['a $0', 0, 129], // a recorded $0 falls to the visit's own price (owner ruling 2026-10-31)
  ])('a dated costing re-run keeps %s written revenue and asks only for visits since the date', async (_label, written, booked) => {
    const db = fakeCostingDb({ svc: NORMAL_SVC, record: { ...NORMAL_RECORD, revenue: written } });
    const res = await backfillServiceRecordFinancials(db, { since: '2026-04-01', keepRecordedRevenue: true });
    expect(res).toEqual({ processed: 1, updated: 1, skipped: 0 });
    expect(db.writes.serviceRecordUpdates[0].revenue).toBe(booked); // a positive written amount is never re-derived to the $129 visit price
    expect(db.writes.plucks).toEqual(expect.arrayContaining([
      expect.objectContaining({
        table: 'scheduled_services',
        wheres: expect.arrayContaining([['scheduled_date', '>=', '2026-04-01']]),
      }),
      expect.objectContaining({
        table: 'service_records',
        wheres: expect.arrayContaining([['service_date', '>=', '2026-04-01']]),
      }),
    ]));
  });

  describe('cost settings in effect on the visit date', () => {
    const ROWS = [
      { id: 'fin-a', effective_date: '2026-01-01', created_at: '2026-01-01T05:00:00Z', loaded_labor_rate: '35.00', drive_cost_per_stop: '6.00' },
      { id: 'fin-b', effective_date: '2026-11-01', created_at: '2026-11-01T15:00:00Z', loaded_labor_rate: '30.00', drive_cost_per_stop: '12.00' },
    ];

    test.each([
      { label: 'before the new row', date: '2026-10-31', labor: 52.5, drive: 7 },
      { label: 'on the new row date', date: '2026-11-01', labor: 45, drive: 6 }, // 12-min fallback at the row's labor rate
      { label: 'before every row (oldest row)', date: '2025-12-15', labor: 52.5, drive: 7 },
    ])('a visit $label ($date) is costed at the row in effect that day', async ({ date, labor, drive }) => {
      const db = fakeCostingDb({
        svc: { ...NORMAL_SVC, scheduled_date: date },
        record: NORMAL_RECORD,
        financialRows: ROWS,
      });
      const res = await calculateJobCost('svc-1', db);
      expect(res.labor_cost).toBe(labor); // 90 on-site minutes
      expect(res.drive_cost).toBe(drive);
      expect(db.writes.currentJobCost).toMatchObject({ labor_cost: labor, drive_cost: drive });
      expect(db.writes.serviceRecordUpdates[0]).toMatchObject({ labor_cost: labor, drive_cost: drive });
    });

    test('a node-postgres local-midnight Date reads the same row as the string', async () => {
      const asDate = fakeCostingDb({
        svc: { ...NORMAL_SVC, scheduled_date: new Date(2026, 9, 31) },
        record: NORMAL_RECORD,
        financialRows: ROWS,
      });
      const asString = fakeCostingDb({
        svc: { ...NORMAL_SVC, scheduled_date: '2026-10-31' },
        record: NORMAL_RECORD,
        financialRows: ROWS,
      });
      const fromDate = await calculateJobCost('svc-1', asDate);
      const fromString = await calculateJobCost('svc-1', asString);
      expect(fromDate.labor_cost).toBe(52.5);
      expect(fromString.labor_cost).toBe(52.5);
      expect(asDate.writes.financialQueries[0].wheres).toEqual([['effective_date', '<=', '2026-10-31']]);
    });
  });

});

describe('calcProductsCost — an application amount is priced per unit, never per package', () => {
  // Chainable fake for exactly calcProductsCost's queries: the usage movements,
  // the application rows, and the catalog row. vendor_pricing must never be
  // read (the catalog's best_price already ranks the vendor rows).
  function fakeProductsDb({ movements = [], applications = [], products = {} } = {}) {
    return (table) => {
      let productId = null;
      const chain = {
        leftJoin: () => chain,
        where: (arg) => {
          if (arg && typeof arg === 'object') productId = arg.id || arg.product_id || productId;
          return chain;
        },
        whereNull: () => chain,
        orderBy: () => chain,
        select: () => Promise.resolve(table.startsWith('product_inventory_movements') ? movements : applications),
        first: () => {
          if (table === 'vendor_pricing') throw new Error('vendor_pricing read');
          // The record's notes come from the caller: a second read inside calcProductsCost lengthens a job that outlives its
          // request and, in the Postgres suites, reaches into the next test's transaction.
          if (table === 'service_records') throw new Error('calcProductsCost must not re-read the service record');
          if (table === 'products_catalog') return Promise.resolve(products[productId] || null);
          return Promise.resolve(null);
        },
      };
      return chain;
    };
  }
  // A 2.5-gal (320 fl oz) jug at $38.95.
  const JUG = { inventory_unit: 'fl_oz', unit_size_oz: 320, best_price: 38.95, cost_per_unit: null };

  test('a liquid amount costs its share of one best_price package', async () => {
    const db = fakeProductsDb({
      applications: [{ product_id: 'p-jug', quantity_applied: 31.5, quantity_unit: 'fl_oz' }],
      products: { 'p-jug': JUG },
    });
    const { productsCost, breakdown } = await calcProductsCost(db, 'rec-1');
    expect(productsCost).toBe(3.83); // the old fallback booked 31.5 × the jug price
    expect(breakdown).toEqual([
      expect.objectContaining({ product_id: 'p-jug', qty: 31.5, unit: 'fl_oz', line: 3.83 }),
    ]);
  });

  test('a granular amount in lb is converted to ounces of the bag', async () => {
    const db = fakeProductsDb({
      applications: [{ product_id: 'p-bag', quantity_applied: 16.968, quantity_unit: 'lb' }],
      products: { 'p-bag': { inventory_unit: 'lb', unit_size_oz: 800, best_price: 44.23, cost_per_unit: null } },
    });
    expect((await calcProductsCost(db, 'rec-1')).productsCost).toBe(15.01); // 50-lb bag at $44.23
  });

  test('cost_per_unit is applied in its own unit', async () => {
    const db = fakeProductsDb({
      applications: [{ product_id: 'p-unit', quantity_applied: 9.25, quantity_unit: 'fl_oz' }],
      products: { 'p-unit': { inventory_unit: 'fl_oz', cost_per_unit: 0.2835, cost_unit: 'fl_oz', unit_size_oz: 320, best_price: 89.31 } },
    });
    expect((await calcProductsCost(db, 'rec-1')).productsCost).toBe(2.62);
  });

  // A 13.5 g packet (0.48 oz by weight) at $12, on a product with no stock unit.
  const PACKET = { inventory_unit: null, container_size: '13.5 g', unit_size_oz: 0.48, best_price: 12, cost_per_unit: null };

  test('a weight amount costs its share of a weight package', async () => {
    const db = fakeProductsDb({
      applications: [{ product_id: 'p-packet', quantity_applied: 0.9, quantity_unit: 'g' }],
      products: { 'p-packet': PACKET },
    });
    expect((await calcProductsCost(db, 'rec-1')).productsCost).toBe(0.79);
  });

  test.each([
    ['a product with no catalog price', { quantity_applied: 6, quantity_unit: 'fl_oz' }, { inventory_unit: 'fl_oz', unit_size_oz: null, best_price: null, cost_per_unit: null }],
    ['an amount with no unit', { quantity_applied: 6, quantity_unit: null }, JUG],
    ['a count amount on a measured product', { quantity_applied: 2, quantity_unit: 'each' }, JUG],
    // Half a gallon (a spray mix) logged against the 13.5 g packet once booked 133 packets for one visit.
    ['a volume amount on a weight package', { quantity_applied: 0.5, quantity_unit: 'gal' }, PACKET],
    ['a weight amount on a volume package', { quantity_applied: 2, quantity_unit: 'lb' }, { ...JUG, container_size: '2.5 gal' }],
  ])('%s stays uncosted instead of fabricated', async (_label, application, product) => {
    const db = fakeProductsDb({
      applications: [{ product_id: 'p-1', ...application }],
      products: { 'p-1': product },
    });
    const { productsCost, breakdown } = await calcProductsCost(db, 'rec-1');
    expect(productsCost).toBe(0);
    expect(breakdown).toEqual([]);
  });

  test.each([
    ['saved as an object', (notes) => notes],
    ['saved as text', (notes) => JSON.stringify(notes)],
  ])('a line the completion refused as an implausible amount is not priced from the ledger (%s)', async (_label, save) => {
    const db = fakeProductsDb({
      applications: [
        { product_id: 'p-jug', quantity_applied: 1000000, quantity_unit: 'fl_oz' },
        { product_id: 'p-bag', quantity_applied: 16.968, quantity_unit: 'lb' },
      ],
      products: { 'p-jug': JUG, 'p-bag': { inventory_unit: 'lb', unit_size_oz: 800, best_price: 44.23, cost_per_unit: null } },
    });
    const notes = save({ inventoryDeductions: [{ productId: 'p-jug', amount: 1000000, amountUnit: 'fl_oz', status: 'not_deducted_implausible' }, { productId: 'p-bag', amount: 16.968, amountUnit: 'lb', status: 'deducted' }] });
    const { productsCost, breakdown } = await calcProductsCost(db, 'rec-1', notes);
    expect(productsCost).toBe(15.01);
    expect(breakdown).toEqual([expect.objectContaining({ product_id: 'p-bag' })]);
  });

  describe('a refusal is bound to the amount it refused', () => {
    const refusedNotes = { inventoryDeductions: [{ productId: 'p-jug', amount: 1000000, amountUnit: 'fl_oz', status: 'not_deducted_implausible' }] };
    const cost = async (applied, notes = refusedNotes) => calcProductsCost(
      fakeProductsDb({ applications: [applied], products: { 'p-jug': JUG } }), 'rec-1', notes,
    );

    test('the same product, amount and unit stays excluded (also when the amount arrives as numeric text)', async () => {
      expect((await cost({ product_id: 'p-jug', quantity_applied: 1000000, quantity_unit: 'fl_oz' })).productsCost).toBe(0);
      expect((await cost({ product_id: 'p-jug', quantity_applied: '1000000.0000', quantity_unit: 'fl_oz' })).productsCost).toBe(0);
    });

    test('after a correction to a different amount, the corrected usage is costed', async () => {
      const { productsCost, breakdown } = await cost({ product_id: 'p-jug', quantity_applied: 31.5, quantity_unit: 'fl_oz' });
      expect(productsCost).toBe(3.83);
      expect(breakdown).toEqual([expect.objectContaining({ product_id: 'p-jug' })]);
    });

    test('the same number in a different unit is a different line and is costed', async () => {
      expect((await cost({ product_id: 'p-jug', quantity_applied: 1000000, quantity_unit: 'oz' })).productsCost).toBeGreaterThan(0);
    });

    test('a flagged line is skipped by the service product it was recorded on, not by an amount key (406.0005 lb stores as 406.001)', async () => {
      const notes = { inventoryDeductions: [{ productId: 'p-jug', serviceProductId: 'sp-1', amount: 406.0005, amountUnit: 'fl_oz', status: 'not_deducted_implausible' }] };
      const row = { product_id: 'p-jug', service_product_id: 'sp-1', quantity_applied: '406.001', quantity_unit: 'fl_oz' };
      expect((await cost(row, notes)).productsCost).toBe(0);
      // A pest recap re-saves the product: a new service product id, the same stored quantity. Still the flagged line.
      expect((await cost({ ...row, service_product_id: 'sp-2' }, notes)).productsCost).toBe(0);
      // A corrected amount on a new service product is a different line and is costed.
      expect((await cost({ ...row, service_product_id: 'sp-2', quantity_applied: '31.500' }, notes)).productsCost).toBeGreaterThan(0);
    });

    test('the amount rounds once, on its decimal text: 406.00049999999 stores as 406.000, so 406.001 is a different line and is costed', async () => {
      const notes = { inventoryDeductions: [{ productId: 'p-jug', amount: 406.00049999999, amountUnit: 'fl_oz', status: 'not_deducted_implausible' }] };
      expect((await cost({ product_id: 'p-jug', quantity_applied: '406.000', quantity_unit: 'fl_oz' }, notes)).productsCost).toBe(0);
      expect((await cost({ product_id: 'p-jug', quantity_applied: '406.001', quantity_unit: 'fl_oz' }, notes)).productsCost).toBeGreaterThan(0);
    });

    test('a deduction saved before the service product id was kept still matches 406.0005 to the stored 406.001', async () => {
      const notes = { inventoryDeductions: [{ productId: 'p-jug', amount: 406.0005, amountUnit: 'fl_oz', status: 'not_deducted_implausible' }] };
      expect((await cost({ product_id: 'p-jug', quantity_applied: '406.001', quantity_unit: 'fl_oz' }, notes)).productsCost).toBe(0);
    });

    test('a refused amount with more decimals than the ledger keeps still matches the stored decimal(8,3) row', async () => {
      const notes = { inventoryDeductions: [{ productId: 'p-jug', amount: 641.1234, amountUnit: 'fl_oz', status: 'not_deducted_implausible' }] };
      expect((await cost({ product_id: 'p-jug', quantity_applied: '641.123', quantity_unit: 'fl_oz' }, notes)).productsCost).toBe(0);
      expect((await cost({ product_id: 'p-jug', quantity_applied: '641.124', quantity_unit: 'fl_oz' }, notes)).productsCost).toBeGreaterThan(0);
    });
  });

  test('a product an inventory movement already costed is not costed again', async () => {
    const db = fakeProductsDb({
      movements: [{ product_id: 'p-jug', quantity: 31.5, unit: 'fl_oz', unit_cost: 0.1217, cost_used: 3.83 }],
      applications: [{ product_id: 'p-jug', quantity_applied: 31.5, quantity_unit: 'fl_oz' }],
      products: { 'p-jug': JUG },
    });
    const { productsCost, breakdown } = await calcProductsCost(db, 'rec-1');
    expect(productsCost).toBe(3.83);
    expect(breakdown).toHaveLength(1);
  });
});

describe('getFinancials — the company_financials row in effect on a date', () => {
  const { getFinancials } = require('../services/job-costing');

  const ROWS = [
    { id: 'fin-a', effective_date: '2026-01-01', created_at: '2026-01-01T05:00:00Z', loaded_labor_rate: '35.00', drive_cost_per_stop: '6.00' },
    { id: 'fin-b', effective_date: '2026-11-01', created_at: '2026-11-01T15:00:00Z', loaded_labor_rate: '30.00', drive_cost_per_stop: '12.00' },
  ];

  // Applies exactly what getFinancials sends: where(col, '<=', x), orderBy([...]).
  function fakeFinancialsDb(rows, { fail = false } = {}) {
    const queries = [];
    const db = (table) => {
      if (table !== 'company_financials') throw new Error(`unexpected table ${table}`);
      const q = { wheres: [], orderSpec: [] };
      queries.push(q);
      const chain = {
        where: (...args) => { q.wheres.push(args); return chain; },
        orderBy: (spec, dir) => {
          q.orderSpec = Array.isArray(spec) ? spec : [{ column: spec, order: dir || 'asc' }];
          return chain;
        },
        first: () => {
          if (fail) return Promise.reject(new Error('relation does not exist'));
          let list = rows.slice();
          for (const [col, op, val] of q.wheres) {
            if (op === '<=') list = list.filter((r) => r[col] <= val);
          }
          list.sort((a, b) => {
            for (const { column, order } of q.orderSpec) {
              if (a[column] === b[column]) continue;
              const cmp = a[column] < b[column] ? -1 : 1;
              return order === 'desc' ? -cmp : cmp;
            }
            return 0;
          });
          return Promise.resolve(list[0]);
        },
      };
      return chain;
    };
    db.queries = queries;
    return db;
  }

  test('reads the row with the greatest effective_date on or before the visit', async () => {
    const db = fakeFinancialsDb(ROWS);
    expect(await getFinancials(db, '2026-10-31')).toEqual({ laborRate: 35, driveCostPerStop: 6 });
    expect(await getFinancials(db, '2026-11-01')).toEqual({ laborRate: 30, driveCostPerStop: 12 });
    expect(await getFinancials(db, '2027-03-15')).toEqual({ laborRate: 30, driveCostPerStop: 12 });
  });

  test('a visit older than every row reads the oldest row', async () => {
    const db = fakeFinancialsDb(ROWS);
    expect(await getFinancials(db, '2025-12-15')).toEqual({ laborRate: 35, driveCostPerStop: 6 });
  });

  test('two rows on one effective_date: the newer created_at wins (and id breaks a created_at tie)', async () => {
    const sameDay = [
      { id: 'fin-1', effective_date: '2026-05-01', created_at: '2026-05-01T09:00:00Z', loaded_labor_rate: '31', drive_cost_per_stop: '7' },
      { id: 'fin-2', effective_date: '2026-05-01', created_at: '2026-05-01T17:00:00Z', loaded_labor_rate: '33', drive_cost_per_stop: '8' },
    ];
    expect(await getFinancials(fakeFinancialsDb(sameDay), '2026-05-02')).toEqual({ laborRate: 33, driveCostPerStop: 8 });
    // Visit older than both: oldest date, same tiebreak.
    expect(await getFinancials(fakeFinancialsDb(sameDay), '2026-04-01')).toEqual({ laborRate: 33, driveCostPerStop: 8 });
    const tied = [
      { id: 'fin-1', effective_date: '2026-05-01', created_at: '2026-05-01T09:00:00Z', loaded_labor_rate: '31', drive_cost_per_stop: '7' },
      { id: 'fin-9', effective_date: '2026-05-01', created_at: '2026-05-01T09:00:00Z', loaded_labor_rate: '34', drive_cost_per_stop: '9' },
    ];
    expect(await getFinancials(fakeFinancialsDb(tied), '2026-05-02')).toEqual({ laborRate: 34, driveCostPerStop: 9 });
  });

  test('every row read once (newest first) answers each day as its own read does, ties and days before the first row included', async () => {
    const rows = [
      { id: 'fin-9', effective_date: '2026-11-01', created_at: '2026-11-01T15:00:00Z', loaded_labor_rate: '30', drive_cost_per_stop: '12' },
      { id: 'fin-2', effective_date: '2026-05-01', created_at: '2026-05-01T17:00:00Z', loaded_labor_rate: '33', drive_cost_per_stop: '8' },
      { id: 'fin-1', effective_date: '2026-05-01', created_at: '2026-05-01T09:00:00Z', loaded_labor_rate: '31', drive_cost_per_stop: '7' },
    ];
    for (const day of ['2026-04-01', '2026-05-01', '2026-10-31', '2026-11-01', '2027-01-01']) {
      const unread = () => { throw new Error('asked again'); };
      expect(await getFinancials(unread, day, rows)).toEqual(await getFinancials(fakeFinancialsDb(rows), day));
    }
  });

  test('no rows: the defaults', async () => {
    expect(await getFinancials(fakeFinancialsDb([]), '2026-10-31')).toEqual({ laborRate: 35, driveCostPerStop: 6 });
    expect(await getFinancials(fakeFinancialsDb([]))).toEqual({ laborRate: 35, driveCostPerStop: 6 });
  });

  test('a read error: the defaults', async () => {
    expect(await getFinancials(fakeFinancialsDb(ROWS, { fail: true }), '2026-10-31'))
      .toEqual({ laborRate: 35, driveCostPerStop: 6 });
  });

  test('a local-midnight Date and a string read the same row, in any process time zone', async () => {
    const db = fakeFinancialsDb(ROWS);
    // new Date(y, m, d) is what node-postgres builds for a DATE cell.
    expect(await getFinancials(db, new Date(2026, 9, 31))).toEqual({ laborRate: 35, driveCostPerStop: 6 });
    expect(await getFinancials(db, new Date(2026, 10, 1))).toEqual({ laborRate: 30, driveCostPerStop: 12 });
    expect(db.queries[0].wheres).toEqual([['effective_date', '<=', '2026-10-31']]);
    expect(db.queries[1].wheres).toEqual([['effective_date', '<=', '2026-11-01']]);
  });

  test.each([undefined, null, '', 'not-a-date', new Date('nope')])('missing or unparseable date %p: the newest row, no date filter', async (bad) => {
    const db = fakeFinancialsDb(ROWS);
    expect(await getFinancials(db, bad)).toEqual({ laborRate: 30, driveCostPerStop: 12 });
    expect(db.queries[0].wheres).toEqual([]);
  });
});

describe('bundled same-day invoice fallback and default rodent material costing', () => {
  function fakeCostingDb({
    svc,
    record = null,
    customer = { id: 'cust-1', monthly_rate: 49 },
    invoices = [],
    sameDayServices = [],
    movements = [],
    history = [],
    usageRows = [],
  }) {
    return (table) => {
      const state = {
        where: {},
        whereNull: [],
        whereNotIn: [],
      };
      const api = {
        where(objOrKey, val) {
          if (typeof objOrKey === 'object') Object.assign(state.where, objOrKey);
          else state.where[objOrKey] = val;
          return api;
        },
        whereNotNull() { return api; },
        whereRaw() { return api; },
        whereNull(col) { state.whereNull.push(col); return api; },
        whereNotIn(col, vals) { state.whereNotIn.push([col, vals]); return api; },
        whereBetween() { return api; },
        join() { return api; },
        leftJoin() { return api; },
        orderBy() { return api; },
        limit() { return api; },
        columnInfo: async () => ({ scheduled_service_id: true }),
        first: async () => {
          if (table === 'scheduled_services') return svc;
          if (table === 'service_records') return record;
          if (table === 'customers') return customer;
          if (table === 'invoices') {
            if (state.where.service_record_id) {
              return invoices.find((i) => i.service_record_id === state.where.service_record_id) || null;
            }
            return null;
          }
          return null;
        },
        select: async (...cols) => {
          if (table === 'annual_prepay_terms') return [];
          if (table === 'scheduled_services') {
            if (cols.includes('service_key')) throw new Error('column "service_key" does not exist');
            return sameDayServices;
          }
          if (table === 'invoices') {
            if (state.where.scheduled_service_id) {
              return invoices.filter((i) => i.scheduled_service_id === state.where.scheduled_service_id);
            }
            return invoices;
          }
          if (table === 'product_inventory_movements as pim') return movements;
          if (table === 'property_application_history') return history;
          if (table === 'service_product_usage as spu') {
            return usageRows.map((row) => (cols.includes('pc.cost_unit') ? row : { ...row, cost_unit: undefined }));
          }
          return [];
        },
        update: async () => 1,
        insert: async () => 1,
        del: async () => 0,
      };
      return api;
    };
  }

  test('derives revenue from bundled same-day invoice by scheduled client_id or same-day identity match with pro-rata discount, and rejects stale cross-date name match', async () => {
    const svc = {
      id: 'svc-rod-1',
      customer_id: 'cust-1',
      scheduled_date: '2026-12-02',
      service_type: 'Rodent Trapping Service',
      service_key_snapshot: 'rodent_trapping',
      status: 'completed',
    };
    const record = { id: 'rec-rod-1', service_type: 'Rodent Trapping Service', revenue: 0 };

    // 1. Direct record has no invoice; unlinked bundled same-day invoice has $350 trapping + $199 removal with $54.90 discount (10% off)
    const dbBundled = fakeCostingDb({
      svc,
      record,
      invoices: [{
        id: 'inv-1',
        service_record_id: null,
        service_date: '2026-12-02T05:00:00.000Z',
        subtotal: '549.00',
        discount_amount: '54.90',
        line_items: [
          { service_key: 'rodent_trapping', description: 'Rodent Trapping Service', amount: 350, client_id: 'scheduled_svc-rod-1_primary' },
          { service_key: 'rodent_dead_animal_removal', description: 'Dead Rodent Removal', amount: 199, client_id: 'scheduled_other-svc_primary' },
        ],
      }],
    });
    const jobCosting = require('../services/job-costing');
    const revBundled = await jobCosting.deriveRevenueFromOwnSources({
      serviceRecord: record,
      scheduledService: svc,
      customer: { id: 'cust-1', monthly_rate: 49 },
      ignoreExistingRevenue: false,
      keepRecordedRevenue: false,
      ownRevenue: {
        prepayShare: 0,
        invoiceTotal: await jobCosting._internals.loadLinkedInvoiceTotal(dbBundled, svc, record),
      },
    });
    expect(revBundled).toBe(315);

    // 2. Unlinked invoice from a DIFFERENT date must NEVER match by service name alone
    const dbCrossDate = fakeCostingDb({
      svc,
      record,
      invoices: [{
        id: 'inv-old',
        service_record_id: null,
        service_date: '2026-11-10T05:00:00.000Z',
        subtotal: '350.00',
        discount_amount: '0.00',
        line_items: [
          { service_key: 'rodent_trapping', description: 'Rodent Trapping Service', amount: 350 },
        ],
      }],
    });
    expect(await require('../services/job-costing')._internals.loadLinkedInvoiceTotal(dbCrossDate, svc, record)).toBeNull();

    // 3. Combined-closeout invoice linked to owner record allocates owner and sibling shares cleanly with no double-counting
    const siblingSvc = {
      id: 'svc-rem-2',
      customer_id: 'cust-1',
      scheduled_date: '2026-12-02',
      service_type: 'Dead Rodent Removal',
      service_key: 'rodent_dead_animal_removal',
      status: 'completed',
    };
    const siblingRecord = { id: 'rec-rem-2', service_type: 'Dead Rodent Removal', revenue: 0 };
    const combinedInvoice = {
      id: 'inv-combined',
      service_record_id: record.id,
      service_date: '2026-12-02T05:00:00.000Z',
      subtotal: '549.00',
      discount_amount: '54.90',
      line_items: [
        { service_key: 'rodent_trapping', description: 'Rodent Trapping Service', amount: 350, scheduled_service_id: svc.id },
        { service_key: 'rodent_dead_animal_removal', description: 'Dead Rodent Removal', amount: 199, scheduled_service_id: siblingSvc.id },
      ],
    };
    const ownerShare = await jobCosting._internals.loadLinkedInvoiceTotal(
      fakeCostingDb({ svc, record, invoices: [combinedInvoice] }),
      svc,
      record,
    );
    const siblingShare = await jobCosting._internals.loadLinkedInvoiceTotal(
      fakeCostingDb({ svc: siblingSvc, record: siblingRecord, invoices: [combinedInvoice] }),
      siblingSvc,
      siblingRecord,
    );
    expect(ownerShare).toBe(315);
    expect(siblingShare).toBe(179.1);
    expect(Number((ownerShare + siblingShare).toFixed(2))).toBe(494.1);

    // 4. Waived fee ($100 service + $50 setup fee - $50 fee waiver = $100 net service revenue) allocates full $100 to the service line
    const dbWaivedFee = fakeCostingDb({
      svc,
      record,
      invoices: [{
        id: 'inv-waived',
        service_record_id: null,
        service_date: '2026-12-02T05:00:00.000Z',
        subtotal: '100.00',
        discount_amount: '0.00',
        line_items: [
          { service_key: 'rodent_trapping', description: 'Rodent Trapping Service', amount: 100, scheduled_service_id: svc.id },
          { category: 'setup_fee', description: 'Setup Fee', amount: 50 },
          { category: 'fee_waiver', description: 'Setup Fee Waiver', amount: -50 },
        ],
      }],
    });
    expect(await jobCosting._internals.loadLinkedInvoiceTotal(dbWaivedFee, svc, record)).toBe(100);

    // 5. Name fallback rejects conflicting scheduled_service_id/service_record_id and refuses ambiguous duplicate same-day visits
    const dbConflictingId = fakeCostingDb({
      svc,
      record,
      sameDayServices: [svc],
      invoices: [{
        id: 'inv-conflict',
        service_record_id: null,
        service_date: '2026-12-02T05:00:00.000Z',
        subtotal: '350.00',
        discount_amount: '0.00',
        line_items: [
          { service_key: 'rodent_trapping', description: 'Rodent Trapping Service', amount: 350, scheduled_service_id: 'svc-other' },
        ],
      }],
    });
    expect(await jobCosting._internals.loadLinkedInvoiceTotal(dbConflictingId, svc, record)).toBeNull();

    const dbAmbiguousSameDay = fakeCostingDb({
      svc,
      record,
      sameDayServices: [svc, { ...svc, id: 'svc-rod-dup' }],
      invoices: [{
        id: 'inv-untagged',
        service_record_id: null,
        service_date: '2026-12-02T05:00:00.000Z',
        subtotal: '350.00',
        discount_amount: '0.00',
        line_items: [
          { service_key: 'rodent_trapping', description: 'Rodent Trapping Service', amount: 350 },
        ],
      }],
    });
    expect(await jobCosting._internals.loadLinkedInvoiceTotal(dbAmbiguousSameDay, svc, record)).toBeNull();

    // 6. Owner gets $0 when every usable line on an owner-linked invoice belongs to siblings (incl. scheduled_price_topup_<id>)
    const allSiblingInvoice = {
      id: 'inv-all-sib',
      service_record_id: record.id,
      service_date: '2026-12-02T05:00:00.000Z',
      subtotal: '115.00',
      discount_amount: '0.00',
      line_items: [
        { description: 'Dead Rodent Removal', amount: 100, client_id: `scheduled_${siblingSvc.id}_primary` },
        { description: 'Scheduled price adjustment', amount: 15, client_id: `scheduled_price_topup_${siblingSvc.id}` },
      ],
    };
    expect(await jobCosting._internals.loadLinkedInvoiceTotal(
      fakeCostingDb({ svc, record, invoices: [allSiblingInvoice] }),
      svc,
      record,
    )).toBe(0);
    expect(await jobCosting._internals.loadLinkedInvoiceTotal(
      fakeCostingDb({ svc: siblingSvc, record: siblingRecord, invoices: [allSiblingInvoice] }),
      siblingSvc,
      siblingRecord,
    )).toBe(115);

    // 7. Penny-exact remainder allocation: two $50 visits sharing a $0.01 discount sum to $99.99 (never $100.00)
    const pennyInvoice = {
      id: 'inv-penny',
      service_record_id: record.id,
      service_date: '2026-12-02T05:00:00.000Z',
      subtotal: '100.00',
      discount_amount: '0.01',
      line_items: [
        { description: 'Visit A', amount: 50, scheduled_service_id: svc.id },
        { description: 'Visit B', amount: 50, scheduled_service_id: siblingSvc.id },
      ],
    };
    const shareA = await jobCosting._internals.loadLinkedInvoiceTotal(
      fakeCostingDb({ svc, record, invoices: [pennyInvoice] }),
      svc,
      record,
    );
    const shareB = await jobCosting._internals.loadLinkedInvoiceTotal(
      fakeCostingDb({ svc: siblingSvc, record: siblingRecord, invoices: [pennyInvoice] }),
      siblingSvc,
      siblingRecord,
    );
    expect(shareA).toBe(50);
    expect(shareB).toBe(49.99);
    expect(Number((shareA + shareB).toFixed(2))).toBe(99.99);

    // 8. Unique same-day untagged invoice matches cleanly using service_key_snapshot
    const dbUniqueSameDay = fakeCostingDb({
      svc,
      record,
      sameDayServices: [svc],
      invoices: [{
        id: 'inv-unique',
        service_record_id: null,
        service_date: '2026-12-02T05:00:00.000Z',
        subtotal: '350.00',
        discount_amount: '0.00',
        line_items: [
          { service_key: 'rodent_trapping', description: 'Rodent Trapping Service', amount: 350 },
        ],
      }],
    });
    expect(await jobCosting._internals.loadLinkedInvoiceTotal(dbUniqueSameDay, svc, record)).toBe(350);

    // 9. Visit-specific discount_scheduled_price_<visit> applies to its own visit before proration ($60 / $100, not $80 / $80)
    const visitDiscountInv = {
      id: 'inv-vdisc',
      service_record_id: record.id,
      service_date: '2026-12-02T05:00:00.000Z',
      subtotal: '160.00',
      discount_amount: '0.00',
      line_items: [
        { description: 'Visit A', amount: 100, client_id: `scheduled_${svc.id}_primary` },
        { description: 'Scheduled discount', amount: -40, client_id: `discount_scheduled_price_${svc.id}` },
        { description: 'Visit B', amount: 100, client_id: `scheduled_${siblingSvc.id}_primary` },
      ],
    };
    expect(await jobCosting._internals.loadLinkedInvoiceTotal(
      fakeCostingDb({ svc, record, invoices: [visitDiscountInv] }),
      svc,
      record,
    )).toBe(60);
    expect(await jobCosting._internals.loadLinkedInvoiceTotal(
      fakeCostingDb({ svc: siblingSvc, record: siblingRecord, invoices: [visitDiscountInv] }),
      siblingSvc,
      siblingRecord,
    )).toBe(100);

    // 10. Explicit visit link on an older invoice beats a newer unlinked same-day name match
    const dbExplicitBeatsName = fakeCostingDb({
      svc,
      record,
      sameDayServices: [svc],
      invoices: [
        {
          id: 'inv-newer-untagged',
          service_record_id: null,
          service_date: '2026-12-02T05:00:00.000Z',
          subtotal: '999.00',
          discount_amount: '0.00',
          line_items: [{ service_key: 'rodent_trapping', description: 'Rodent Trapping Service', amount: 999 }],
        },
        {
          id: 'inv-older-tagged',
          service_record_id: null,
          service_date: '2026-12-02T05:00:00.000Z',
          subtotal: '350.00',
          discount_amount: '0.00',
          line_items: [{ description: 'Rodent Trapping Service', amount: 350, client_id: `scheduled_${svc.id}_primary` }],
        },
      ],
    });
    expect(await jobCosting._internals.loadLinkedInvoiceTotal(dbExplicitBeatsName, svc, record)).toBe(350);

    // 11. Conflicting service_key blocks description match, and ambiguous text-only line matching two same-day visits is rejected
    const followupSvc = {
      id: 'svc-follow-1',
      customer_id: 'cust-1',
      scheduled_date: '2026-12-02',
      service_type: 'Rodent Trapping Service Follow-Up',
      service_key_snapshot: 'rodent_trapping_followup',
      status: 'completed',
    };
    const dbKeyConflict = fakeCostingDb({
      svc,
      record,
      sameDayServices: [svc, followupSvc],
      invoices: [{
        id: 'inv-key-diff',
        service_record_id: null,
        service_date: '2026-12-02T05:00:00.000Z',
        subtotal: '125.00',
        discount_amount: '0.00',
        line_items: [{ service_key: 'rodent_trapping_followup', description: 'Rodent Trapping Service Follow-Up', amount: 125 }],
      }],
    });
    expect(await jobCosting._internals.loadLinkedInvoiceTotal(dbKeyConflict, svc, record)).toBeNull();
    const dbTextAmbiguous = fakeCostingDb({
      svc,
      record,
      sameDayServices: [svc, followupSvc],
      invoices: [{
        id: 'inv-text-ambig',
        service_record_id: null,
        service_date: '2026-12-02T05:00:00.000Z',
        subtotal: '125.00',
        discount_amount: '0.00',
        line_items: [{ description: 'Rodent Trapping Service Follow-Up', amount: 125 }],
      }],
    });
    expect(await jobCosting._internals.loadLinkedInvoiceTotal(dbTextAmbiguous, svc, record)).toBeNull();

    // 12. Targeted discount_for pointing to parent line's client_id applies to visit A ($60 / $100, not $80 / $80)
    const discountForInv = {
      id: 'inv-dfor',
      service_record_id: record.id,
      service_date: '2026-12-02T05:00:00.000Z',
      subtotal: '160.00',
      discount_amount: '0.00',
      line_items: [
        { description: 'Visit A', amount: 100, client_id: `scheduled_${svc.id}_primary` },
        { description: 'Promo discount', amount: -40, discount_for: `scheduled_${svc.id}_primary` },
        { description: 'Visit B', amount: 100, client_id: `scheduled_${siblingSvc.id}_primary` },
      ],
    };
    expect(await jobCosting._internals.loadLinkedInvoiceTotal(
      fakeCostingDb({ svc, record, invoices: [discountForInv] }),
      svc,
      record,
    )).toBe(60);
    expect(await jobCosting._internals.loadLinkedInvoiceTotal(
      fakeCostingDb({ svc: siblingSvc, record: siblingRecord, invoices: [discountForInv] }),
      siblingSvc,
      siblingRecord,
    )).toBe(100);

    // 13. Conflicting scheduled_service_id vs client_id on a single line is rejected for BOTH visits
    const conflictedLineInv = {
      id: 'inv-self-conflict',
      service_record_id: null,
      service_date: '2026-12-02T05:00:00.000Z',
      subtotal: '200.00',
      discount_amount: '0.00',
      line_items: [
        { description: 'Conflicted line', amount: 200, scheduled_service_id: svc.id, client_id: `scheduled_${siblingSvc.id}_primary` },
      ],
    };
    expect(await jobCosting._internals.loadLinkedInvoiceTotal(
      fakeCostingDb({ svc, record, invoices: [conflictedLineInv] }),
      svc,
      record,
    )).toBeNull();
    expect(await jobCosting._internals.loadLinkedInvoiceTotal(
      fakeCostingDb({ svc: siblingSvc, record: siblingRecord, invoices: [conflictedLineInv] }),
      siblingSvc,
      siblingRecord,
    )).toBeNull();

    // 14. Invoice linked directly to another visit via invoices.scheduled_service_id rejects name match
    const dbOtherInvScheduled = fakeCostingDb({
      svc,
      record,
      sameDayServices: [svc],
      invoices: [{
        id: 'inv-other-sched',
        service_record_id: null,
        scheduled_service_id: 'svc-someone-else',
        service_date: '2026-12-02T05:00:00.000Z',
        subtotal: '350.00',
        discount_amount: '0.00',
        line_items: [{ service_key: 'rodent_trapping', description: 'Rodent Trapping Service', amount: 350 }],
      }],
    });
    expect(await jobCosting._internals.loadLinkedInvoiceTotal(dbOtherInvScheduled, svc, record)).toBeNull();

    // 15. Partially tagged same-day invoice combines explicit visit line ($100) + uniquely matched untagged line ($50) = $150
    const dbPartiallyTagged = fakeCostingDb({
      svc,
      record,
      sameDayServices: [svc],
      invoices: [{
        id: 'inv-partial',
        service_record_id: null,
        scheduled_service_id: null,
        service_date: '2026-12-02T05:00:00.000Z',
        subtotal: '150.00',
        discount_amount: '0.00',
        line_items: [
          { description: 'Rodent Trapping Service', amount: 100, client_id: `scheduled_${svc.id}_primary` },
          { service_key: 'rodent_trapping', description: 'Rodent Trapping Service Add-On', amount: 50 },
        ],
      }],
    });
    expect(await jobCosting._internals.loadLinkedInvoiceTotal(dbPartiallyTagged, svc, record)).toBe(150);

    // 16. Cancelled visit cannot claim replacement visit's invoice even when active candidate list has length 1
    const cancelledSvc = { ...svc, id: 'svc-cancelled', status: 'cancelled' };
    const dbCancelledVsReplacement = fakeCostingDb({
      svc: cancelledSvc,
      record: null,
      sameDayServices: [svc],
      invoices: [{
        id: 'inv-replacement',
        service_record_id: null,
        service_date: '2026-12-02T05:00:00.000Z',
        subtotal: '350.00',
        discount_amount: '0.00',
        line_items: [{ service_key: 'rodent_trapping', description: 'Rodent Trapping Service', amount: 350 }],
      }],
    });
    expect(await jobCosting._internals.loadLinkedInvoiceTotal(dbCancelledVsReplacement, cancelledSvc, null)).toBeNull();

    // 17. Document-scoped discount (document_scope_service_key) reduces only the eligible visit bucket ($60 / $100, not $80 / $80)
    const scopedDocDiscInv = {
      id: 'inv-scoped-doc',
      service_record_id: record.id,
      service_date: '2026-12-02T05:00:00.000Z',
      subtotal: '160.00',
      discount_amount: '0.00',
      line_items: [
        { service_key: 'rodent_trapping', service_category: 'rodent', description: 'Rodent Trapping Service', amount: 100, client_id: `scheduled_${svc.id}_primary` },
        { service_key: 'rodent_dead_animal_removal', service_category: 'rodent', description: 'Dead Rodent Removal', amount: 100, client_id: `scheduled_${siblingSvc.id}_primary` },
        { description: 'Trapping Promo', amount: -40, document_scope_service_key: 'rodent_trapping' },
      ],
    };
    expect(await jobCosting._internals.loadLinkedInvoiceTotal(
      fakeCostingDb({ svc, record, invoices: [scopedDocDiscInv] }),
      svc,
      record,
    )).toBe(60);
    expect(await jobCosting._internals.loadLinkedInvoiceTotal(
      fakeCostingDb({ svc: siblingSvc, record: siblingRecord, invoices: [scopedDocDiscInv] }),
      siblingSvc,
      siblingRecord,
    )).toBe(100);
  });

  test('falls back to service_product_usage default cost for rodent trapping (6 traps) and rodent bait (448g Contrac) when $0 logged, but skips follow-ups or logged usage', async () => {
    const trappingUsage = [{
      product_id: 'prod-trap',
      usage_amount: '6.0000',
      usage_unit: 'traps',
      name: 'Victor Expanded Trigger Rat Snap Trap',
      inventory_unit: 'each',
      unit_size_oz: null,
      cost_per_unit: '2.6042',
      best_price: '31.25',
    }];
    const dbTrap = fakeCostingDb({ svc: null, usageRows: trappingUsage });
    const trapRes = await calcProductsCost(dbTrap, 'rec-trap', null, {
      serviceKey: 'rodent_trapping',
      serviceType: 'Rodent Trapping Service',
    });
    expect(trapRes.productsCost).toBe(15.63);
    expect(trapRes.breakdown[0].source).toBe('service_product_usage_default');

    // Rodent bait: 448g out of 288 oz ($107.09 bucket)
    const baitUsage = [{
      product_id: 'prod-blox',
      usage_amount: '448.0000',
      usage_unit: 'g',
      name: 'Contrac Blox',
      inventory_unit: 'lb',
      unit_size_oz: '288.00',
      cost_per_unit: null,
      best_price: '107.09',
    }];
    const dbBait = fakeCostingDb({ svc: null, usageRows: baitUsage });
    const baitRes = await calcProductsCost(dbBait, null, null, {
      serviceKey: 'rodent_bait_quarterly',
      serviceType: 'Quarterly Rodent Bait Station Service',
    });
    expect(baitRes.productsCost).toBe(5.88);

    // The list is for one station: a completed check costs every station the technician checked, home or business
    const baitSvc = { id: 'svc-bait', status: 'completed', service_key_snapshot: 'rodent_bait_quarterly', service_type: 'Quarterly Rodent Bait Station Service' };
    const { buildTypedReportSnapshot } = require('../services/service-report/activity-indicators');
    const checked = (values) => ({ id: 'rec-bait', service_data: { typedReportSnapshot: buildTypedReportSnapshot({ projectType: 'rodent_bait_station', values }) } });
    const { loadVisitProductsCost } = require('../services/job-costing')._internals;
    const costChecked = (values) => loadVisitProductsCost(fakeCostingDb({ svc: baitSvc, usageRows: baitUsage }), baitSvc, checked(values));
    expect((await costChecked({ stations_checked: '4' })).productsCost).toBe(23.5);
    expect((await costChecked({})).productsCost).toBe(5.88);

    // Follow-up trap checks (by name OR followup_included / followup_source_service_id) never invent snap trap setup cost
    const followupRes = await calcProductsCost(dbTrap, 'rec-check', null, {
      serviceKey: 'rodent_trap_check_additional',
      serviceType: 'Rodent Trap Check - Additional',
    });
    expect(followupRes.productsCost).toBe(0);

    const includedChildRes = await calcProductsCost(dbTrap, 'rec-child', null, {
      serviceKey: 'rodent_trapping',
      serviceType: 'Rodent Trapping Service',
      followupIncluded: true,
      followupSourceServiceId: 'svc-visit-1',
    });
    expect(includedChildRes.productsCost).toBe(0);

    // Existing movement cost skips fallback so costs never double
    const dbLogged = fakeCostingDb({
      svc: null,
      movements: [{ product_id: 'prod-logged', quantity: 2, unit: 'each', unit_cost: 2.6, cost_used: 5.2, stock_after: 10, product_name: 'Trap' }],
      usageRows: trappingUsage,
    });
    const loggedRes = await calcProductsCost(dbLogged, 'rec-logged', null, {
      serviceKey: 'rodent_trapping',
      serviceType: 'Rodent Trapping Service',
    });
    expect(loggedRes.productsCost).toBe(5.2);
    expect(loggedRes.breakdown).toHaveLength(1);

    // Recorded $0-cost material entry on a non-rodent visit is preserved in breakdown
    const dbZeroLogged = fakeCostingDb({
      svc: null,
      movements: [{ product_id: 'prod-free', quantity: 1, unit: 'each', unit_cost: 0, cost_used: 0, stock_after: 5, product_name: 'Sample Glue Board' }],
      usageRows: trappingUsage,
    });
    const zeroLoggedRes = await calcProductsCost(dbZeroLogged, 'rec-zero', null, {
      serviceKey: 'pest_control',
      serviceType: 'Quarterly Pest Control',
    });
    expect(zeroLoggedRes.productsCost).toBe(0);
    expect(zeroLoggedRes.breakdown).toHaveLength(1);
    expect(zeroLoggedRes.breakdown[0].product_name).toBe('Sample Glue Board');

    // cost_unit differing from inventory_unit (448g bait stocked in lb, priced $1/oz -> $15.80, not $0.99)
    const baitOzCostUsage = [{
      product_id: 'prod-blox-oz',
      usage_amount: '448.0000',
      usage_unit: 'g',
      name: 'Contrac Blox Oz-Cost',
      inventory_unit: 'lb',
      unit_size_oz: null,
      cost_unit: 'oz',
      cost_per_unit: '1.00',
      best_price: null,
    }];
    const ozCostRes = await calcProductsCost(fakeCostingDb({ svc: null, usageRows: baitOzCostUsage }), null, null, {
      serviceKey: 'rodent_bait_quarterly',
      serviceType: 'Quarterly Rodent Bait Station Service',
    });
    expect(ozCostRes.productsCost).toBe(15.8);

    // Non-performed outcomes (customer_declined / inspection_only) skip default trapping fallback while keeping recorded usage
    const jobCosting = require('../services/job-costing');
    const trappingSvc = {
      id: 'svc-declined',
      status: 'completed',
      service_key_snapshot: 'rodent_trapping',
      service_type: 'Rodent Trapping Service',
    };
    const declinedNoUsage = await jobCosting._internals.loadVisitProductsCost(
      fakeCostingDb({ svc: trappingSvc, usageRows: trappingUsage }),
      trappingSvc,
      { id: 'rec-declined', structured_notes: { visitOutcome: 'customer_declined' } },
    );
    expect(declinedNoUsage.productsCost).toBe(0);
    const inspectionOnlyNoUsage = await jobCosting._internals.loadVisitProductsCost(
      fakeCostingDb({ svc: trappingSvc, usageRows: trappingUsage }),
      trappingSvc,
      { id: 'rec-insp-only', structured_notes: JSON.stringify({ visitOutcome: 'inspection_only' }) },
    );
    expect(inspectionOnlyNoUsage.productsCost).toBe(0);
    const declinedWithActual = await jobCosting._internals.loadVisitProductsCost(
      fakeCostingDb({
        svc: trappingSvc,
        movements: [{ product_id: 'prod-trap', quantity: 1, unit: 'each', unit_cost: 2.6, cost_used: 2.6, stock_after: 9, product_name: 'Trap' }],
        usageRows: trappingUsage,
      }),
      trappingSvc,
      { id: 'rec-declined-actual', structured_notes: { visitOutcome: 'customer_declined' } },
    );
    expect(declinedWithActual.productsCost).toBe(2.6);
  });
});

describe('scheduled_service_id invoice fallback & customer_plan_rates multi-service isolation', () => {
  function fakeCostingDb(tables = {}) {
    const stores = {
      scheduled_services: [],
      service_records: [],
      customers: [{ id: 'cust-1', monthly_rate: 185.66 }],
      customer_plan_rates: [],
      company_financials: [{ loaded_labor_rate: 35, drive_cost_per_stop: 6, effective_date: '2026-01-01' }],
      annual_prepay_terms: [],
      invoices: [],
      time_entries: [],
      visit_billing_dispositions: [],
      expenses: [],
      ...tables,
    };
    const writes = { jobCosts: [] };
    const db = (table) => {
      const preds = [];
      let counting = false;
      const rows = () => (stores[table] || []).filter((r) => preds.every((p) => p(r)));
      const chain = {
        where: (a, op, val) => {
          if (a && typeof a === 'object') preds.push((r) => Object.entries(a).every(([k, v]) => r[k] === v));
          else if (op === '<=') preds.push((r) => r[a] <= val);
          else if (val === undefined && op !== undefined) preds.push((r) => r[a] === op);
          return chain;
        },
        whereIn: (col, list) => { preds.push((r) => Array.isArray(list) && list.includes(r[col])); return chain; },
        whereNot: () => chain,
        whereNotIn: (col, list) => { preds.push((r) => !list.includes(r[col])); return chain; },
        whereNotNull: () => chain,
        whereNull: (col) => { preds.push((r) => r[col] == null); return chain; },
        whereBetween: () => chain,
        orderBy: () => chain,
        forUpdate: () => chain,
        limit: () => Promise.resolve(rows()),
        columnInfo: () => Promise.resolve({
          revenue: {}, total_job_cost: {}, gross_profit: {}, gross_margin_pct: {},
          revenue_per_man_hour: {}, labor_hours: {}, material_cost: {},
        }),
        select: () => Promise.resolve(rows()),
        pluck: (col) => Promise.resolve(rows().map((r) => r[col])),
        count: () => { counting = true; return chain; },
        first: () => (counting ? Promise.resolve({ c: rows().length }) : Promise.resolve(rows()[0] || null)),
        insert: (row) => { if (table === 'job_costs') writes.jobCosts.push(row); return Promise.resolve([1]); },
        update: () => Promise.resolve(1),
      };
      return chain;
    };
    db.schema = { hasTable: async () => false };
    db.transaction = async (fn) => fn(db);
    db.writes = writes;
    return db;
  }

  const baseSvc = (patch = {}) => ({
    id: 'svc-1',
    customer_id: 'cust-1',
    service_type: 'Lawn Care',
    service_key_snapshot: 'lawn_care_6week',
    recurring_pattern: 'lawn_rounds_9',
    status: 'completed',
    scheduled_date: '2026-11-15',
    estimated_price: null,
    ...patch,
  });

  const baseRec = (patch = {}) => ({
    id: 'rec-1',
    scheduled_service_id: 'svc-1',
    revenue: 0,
    actual_duration_minutes: 25,
    ...patch,
  });

  test('falls back to scheduled_service_id invoice when service_record_id is absent or unmatched', async () => {
    const db = fakeCostingDb({
      scheduled_services: [baseSvc()],
      service_records: [baseRec()],
      invoices: [{
        id: 'inv-svc',
        scheduled_service_id: 'svc-1',
        service_record_id: null,
        status: 'paid',
        annual_prepay_term_id: null,
        line_items: [{ description: 'Lawn Care Treatment', amount: 145 }],
      }],
    });
    const res = await calculateJobCost('svc-1', db, { recomputeRevenue: true });
    expect(res.revenue).toBe(145);

    // A combined multi-visit first-application invoice stamped via first_application_invoice_id
    // must NOT credit the full bundle total to the anchor visit alone.
    const comboDb = fakeCostingDb({
      scheduled_services: [
        baseSvc({ first_application_invoice_id: 'inv-combo' }),
        baseSvc({ id: 'svc-2', service_type: 'Pest Control', first_application_invoice_id: 'inv-combo' }),
      ],
      service_records: [baseRec()],
      customers: [{ id: 'cust-1', monthly_rate: 185.66 }],
      customer_plan_rates: [
        { customer_id: 'cust-1', family_key: 'lawn_care', monthly_rate: 83.99 },
        { customer_id: 'cust-1', family_key: 'pest_control', monthly_rate: 101.67 },
      ],
      invoices: [{
        id: 'inv-combo',
        scheduled_service_id: 'svc-1',
        service_record_id: null,
        status: 'paid',
        annual_prepay_term_id: null,
        line_items: [{ description: 'Lawn + Pest First App Bundle', amount: 299 }],
      }],
    });
    expect((await calculateJobCost('svc-1', comboDb, { recomputeRevenue: true })).revenue).toBe(111.99);

    // Unstamped legacy combined invoice identified by scheduled_<sibling>_primary line items is also excluded.
    const unstampedComboDb = fakeCostingDb({
      scheduled_services: [baseSvc()],
      service_records: [baseRec()],
      customers: [{ id: 'cust-1', monthly_rate: 185.66 }],
      customer_plan_rates: [
        { customer_id: 'cust-1', family_key: 'lawn_care', monthly_rate: 83.99 },
        { customer_id: 'cust-1', family_key: 'pest_control', monthly_rate: 101.67 },
      ],
      invoices: [{
        id: 'inv-unstamped-combo',
        scheduled_service_id: 'svc-1',
        service_record_id: null,
        status: 'paid',
        annual_prepay_term_id: null,
        line_items: [
          { client_id: 'scheduled_svc-1_primary', description: 'Lawn Care', amount: 112 },
          { client_id: 'scheduled_svc-2_primary', description: 'Pest Control', amount: 187 },
        ],
      }],
    });
    expect((await calculateJobCost('svc-1', unstampedComboDb, { recomputeRevenue: true })).revenue).toBe(111.99);

    // Explicit standalone (is_recurring: false, no parent/pattern) never inherits recurring plan revenue.
    const standaloneDb = fakeCostingDb({
      scheduled_services: [baseSvc({ is_recurring: false, recurring_pattern: null, recurring_parent_id: null, service_key_snapshot: 'lawn_care' })],
      service_records: [baseRec()],
      customers: [{ id: 'cust-1', monthly_rate: 83.99 }],
      customer_plan_rates: [{ customer_id: 'cust-1', family_key: 'lawn_care', monthly_rate: 83.99 }],
    });
    expect((await calculateJobCost('svc-1', standaloneDb, { recomputeRevenue: true })).revenue).toBe(0);
  });

  test('uses per-service customer_plan_rates per-visit share instead of leaking bundled customers.monthly_rate', async () => {
    const db = fakeCostingDb({
      scheduled_services: [baseSvc()],
      service_records: [baseRec()],
      customers: [{ id: 'cust-1', monthly_rate: 185.66 }],
      customer_plan_rates: [
        { customer_id: 'cust-1', family_key: 'lawn_care', monthly_rate: 83.99 },
        { customer_id: 'cust-1', family_key: 'pest_control', monthly_rate: 101.67 },
      ],
    });
    const res = await calculateJobCost('svc-1', db, { recomputeRevenue: true });
    expect(res.revenue).toBe(111.99);
  });

  test('suppresses customers.monthly_rate fallback when account holds other-family customer_plan_rates without the visit family', async () => {
    const db = fakeCostingDb({
      scheduled_services: [baseSvc()],
      service_records: [baseRec()],
      customers: [{ id: 'cust-1', monthly_rate: 101.67 }],
      customer_plan_rates: [
        { customer_id: 'cust-1', family_key: 'pest_control', monthly_rate: 101.67 },
      ],
    });
    const res = await calculateJobCost('svc-1', db, { recomputeRevenue: true });
    expect(res.revenue).toBe(0);
  });

  test('keepRecordedRevenue never falls back to today’s customer_plan_rates when recorded revenue is $0', async () => {
    const db = fakeCostingDb({
      scheduled_services: [baseSvc()],
      service_records: [baseRec({ revenue: 0 })],
      customers: [{ id: 'cust-1', monthly_rate: 185.66 }],
      customer_plan_rates: [
        { customer_id: 'cust-1', family_key: 'lawn_care', monthly_rate: 83.99 },
      ],
    });
    const res = await calculateJobCost('svc-1', db, { keepRecordedRevenue: true });
    expect(res.revenue).toBe(0);
  });

  test('routes palm injection visits to the palm_injection ledger family rather than tree_shrub', async () => {
    const db = fakeCostingDb({
      scheduled_services: [baseSvc({
        service_type: 'Palm Injection Semiannual',
        service_key_snapshot: 'palm_injection_semiannual',
        recurring_pattern: 'semiannual',
      })],
      service_records: [baseRec()],
      customers: [{ id: 'cust-1', monthly_rate: 120 }],
      customer_plan_rates: [
        { customer_id: 'cust-1', family_key: 'tree_shrub', monthly_rate: 75 },
        { customer_id: 'cust-1', family_key: 'palm_injection', monthly_rate: 45 },
      ],
    });
    const res = await calculateJobCost('svc-1', db, { recomputeRevenue: true });
    expect(res.revenue).toBe(270);
  });

  test('divides biweekly and triannual patterns by 26 and 3 visits per year, and falls back to services.visits_per_year', async () => {
    const biweeklyDb = fakeCostingDb({
      scheduled_services: [baseSvc({
        service_type: 'Pest Control',
        service_key_snapshot: 'pest_biweekly',
        recurring_pattern: 'biweekly',
      })],
      service_records: [baseRec()],
      customers: [{ id: 'cust-1', monthly_rate: 130 }],
      customer_plan_rates: [{ customer_id: 'cust-1', family_key: 'pest_control', monthly_rate: 130 }],
    });
    expect((await calculateJobCost('svc-1', biweeklyDb, { recomputeRevenue: true })).revenue).toBe(60);

    const triannualDb = fakeCostingDb({
      scheduled_services: [baseSvc({
        service_type: 'Lawn Care',
        service_key_snapshot: 'lawn_triannual',
        recurring_pattern: 'triannual',
      })],
      service_records: [baseRec()],
      customers: [{ id: 'cust-1', monthly_rate: 75 }],
      customer_plan_rates: [{ customer_id: 'cust-1', family_key: 'lawn_care', monthly_rate: 75 }],
    });
    expect((await calculateJobCost('svc-1', triannualDb, { recomputeRevenue: true })).revenue).toBe(300);

    const catalogVisitsDb = fakeCostingDb({
      scheduled_services: [baseSvc({
        service_type: 'Lawn Care',
        service_key_snapshot: 'lawn_10x',
        recurring_pattern: null,
      })],
      service_records: [baseRec()],
      customers: [{ id: 'cust-1', monthly_rate: 100 }],
      services: [{ service_key: 'lawn_10x', visits_per_year: 10 }],
      customer_plan_rates: [{ customer_id: 'cust-1', family_key: 'lawn_care', monthly_rate: 100 }],
    });
    expect((await calculateJobCost('svc-1', catalogVisitsDb, { recomputeRevenue: true })).revenue).toBe(120);
  });

  test('ignores mismatched advisory customer_plan_rates when GATE_PLAN_RATE_LEDGER is off, but honors authoritative ledger when enabled', async () => {
    const { gates } = require('../config/feature-gates');
    const prevGate = gates.planRateLedger;
    const disagreedDb = fakeCostingDb({
      scheduled_services: [baseSvc()],
      service_records: [baseRec()],
      customers: [{ id: 'cust-1', monthly_rate: 185.66 }],
      customer_plan_rates: [{ customer_id: 'cust-1', family_key: 'lawn_care', monthly_rate: 83.99 }],
    });
    try {
      gates.planRateLedger = false;
      expect((await calculateJobCost('svc-1', disagreedDb, { recomputeRevenue: true })).revenue).toBe(185.66);
      gates.planRateLedger = true;
      expect((await calculateJobCost('svc-1', disagreedDb, { recomputeRevenue: true })).revenue).toBe(111.99);
    } finally {
      gates.planRateLedger = prevGate;
    }
  });

  test('propagates transient customer_plan_rates lookup failures instead of falling back to customers.monthly_rate', async () => {
    const base = fakeCostingDb({
      scheduled_services: [baseSvc()],
      service_records: [baseRec()],
      customers: [{ id: 'cust-1', monthly_rate: 185.66 }],
    });
    const transientErrDb = Object.assign((table) => {
      if (table === 'customer_plan_rates') {
        const failChain = {
          where: () => failChain,
          select: () => Promise.reject(Object.assign(new Error('connection reset'), { code: 'ECONNRESET' })),
        };
        return failChain;
      }
      return base(table);
    }, { schema: base.schema, transaction: async (fn) => fn(transientErrDb) });
    await expect(calculateJobCost('svc-1', transientErrDb, { recomputeRevenue: true })).rejects.toThrow('connection reset');

    const missingTableDb = Object.assign((table) => {
      if (table === 'customer_plan_rates') {
        const errChain = {
          where: () => errChain,
          select: () => Promise.reject(Object.assign(new Error('relation "customer_plan_rates" does not exist'), { code: '42P01' })),
        };
        return errChain;
      }
      return base(table);
    }, { schema: base.schema, transaction: async (fn) => fn(missingTableDb) });
    expect((await calculateJobCost('svc-1', missingTableDb, { recomputeRevenue: true })).revenue).toBe(185.66);

    const { gates } = require('../config/feature-gates');
    const prevGate = gates.planRateLedger;
    try {
      gates.planRateLedger = true;
      await expect(calculateJobCost('svc-1', missingTableDb, { recomputeRevenue: true })).rejects.toThrow('customer_plan_rates');
    } finally {
      gates.planRateLedger = prevGate;
    }

    const missingColumnDb = Object.assign((table) => {
      if (table === 'customer_plan_rates') {
        const errChain = {
          where: () => errChain,
          select: () => Promise.reject(Object.assign(new Error('column "family_key" does not exist'), { code: '42703' })),
        };
        return errChain;
      }
      return base(table);
    }, { schema: base.schema, transaction: async (fn) => fn(missingColumnDb) });
    await expect(calculateJobCost('svc-1', missingColumnDb, { recomputeRevenue: true })).rejects.toThrow('column "family_key" does not exist');

    const editedCatalogVisitsDb = fakeCostingDb({
      scheduled_services: [baseSvc({ service_type: 'Lawn Care', service_key_snapshot: 'lawn_care_6week', recurring_pattern: null })],
      service_records: [baseRec()],
      customers: [{ id: 'cust-1', monthly_rate: 100 }],
      services: [{ service_key: 'lawn_care_6week', visits_per_year: 10 }],
      customer_plan_rates: [{ customer_id: 'cust-1', family_key: 'lawn_care', monthly_rate: 100 }],
    });
    expect((await calculateJobCost('svc-1', editedCatalogVisitsDb, { recomputeRevenue: true })).revenue).toBe(120);

    const dailyDb = fakeCostingDb({
      scheduled_services: [baseSvc({ service_type: 'Pest Control', recurring_pattern: 'daily', service_key_snapshot: 'pest_daily' })],
      service_records: [baseRec()],
      customers: [{ id: 'cust-1', monthly_rate: 100 }],
      customer_plan_rates: [{ customer_id: 'cust-1', family_key: 'pest_control', monthly_rate: 100 }],
    });
    expect((await calculateJobCost('svc-1', dailyDb, { recomputeRevenue: true })).revenue).toBe(3.29);

    const catalogErrBase = fakeCostingDb({
      scheduled_services: [baseSvc({ service_type: 'Lawn Care', service_key_snapshot: 'lawn_10x', recurring_pattern: null })],
      service_records: [baseRec()],
      customers: [{ id: 'cust-1', monthly_rate: 100 }],
      customer_plan_rates: [{ customer_id: 'cust-1', family_key: 'lawn_care', monthly_rate: 100 }],
    });
    const catalogErrDb = Object.assign((table) => {
      if (table === 'services') {
        const failChain = {
          where: () => failChain,
          first: () => Promise.reject(Object.assign(new Error('statement timeout'), { code: '57014' })),
        };
        return failChain;
      }
      return catalogErrBase(table);
    }, { schema: catalogErrBase.schema, transaction: async (fn) => fn(catalogErrDb) });
    await expect(calculateJobCost('svc-1', catalogErrDb, { recomputeRevenue: true })).rejects.toThrow('statement timeout');

    const oneTimePatternDb = fakeCostingDb({
      scheduled_services: [baseSvc({ service_type: 'Lawn Care', service_key_snapshot: 'lawn_care', recurring_pattern: 'one_time' })],
      service_records: [baseRec()],
      customers: [{ id: 'cust-1', monthly_rate: 83.99 }],
      customer_plan_rates: [{ customer_id: 'cust-1', family_key: 'lawn_care', monthly_rate: 83.99 }],
    });
    expect((await calculateJobCost('svc-1', oneTimePatternDb, { recomputeRevenue: true })).revenue).toBe(0);
  });
});
