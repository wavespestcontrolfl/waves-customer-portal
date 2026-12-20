'use strict';

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

describe('TaxAdvisor syncReportAlerts deduplication', () => {
  const { syncReportAlerts, normalizeAlertKey } = require('../services/tax-advisor');

  function makeFakeTaxDb(initialRows = []) {
    const rows = initialRows.map((r) => ({ ...r }));
    const inserted = [];
    const updated = [];
    const conn = jest.fn((table) => {
      if (table !== 'tax_advisor_alerts') throw new Error(`Unexpected table ${table}`);
      const filters = [];
      const builder = {
        leftJoin() { return builder; },
        whereIn(col, vals) { filters.push((r) => vals.includes(r[col.split('.').pop()])); return builder; },
        where(cond) { filters.push((r) => Object.entries(cond).every(([k, v]) => r[k] === v)); return builder; },
        orderBy() { return builder; },
        select() { return builder; },
        then(resolve, reject) {
          return Promise.resolve(rows.filter((r) => filters.every((f) => f(r)))).then(resolve, reject);
        },
        update(patch) {
          let count = 0;
          for (const r of rows) {
            if (filters.every((f) => f(r))) {
              Object.assign(r, patch);
              updated.push({ id: r.id, patch });
              count += 1;
            }
          }
          return Promise.resolve(count);
        },
        insert(batch) {
          const items = Array.isArray(batch) ? batch : [batch];
          for (const item of items) {
            const created = { id: `new-${inserted.length + 1}`, status: 'new', ...item };
            rows.push(created);
            inserted.push(created);
          }
          return Promise.resolve(items);
        },
      };
      return builder;
    });
    conn.raw = jest.fn(async () => ({ rows: [] }));
    conn.transaction = jest.fn(async (fn) => fn(conn));
    return { conn, rows, inserted, updated };
  }

  test('updates oldest open/reviewed row, separates distinct deadlines, dismisses duplicates, and locks inside a transaction', async () => {
    const { conn, rows } = makeFakeTaxDb([
      { id: 'old-1', alert_type: 'compliance', title: 'FL Sales Tax Return (DR-15)', action_by_date: new Date('2027-01-20T00:00:00.000Z'), status: 'reviewed', report_id: 'rep-1', created_at: '2026-12-06' },
      { id: 'dup-1', alert_type: 'compliance', title: '  fl sales tax return (dr-15) ', action_by_date: new Date('2027-01-20T00:00:00.000Z'), status: 'new', report_id: 'rep-2', created_at: '2026-12-13' },
      { id: 'unmentioned-1', alert_type: 'compliance', title: 'Annual Report Due', action_by_date: new Date('2027-05-01T00:00:00.000Z'), status: 'new', report_id: 'rep-1', created_at: '2026-12-06' },
    ]);

    const out = await syncReportAlerts([
      { report_id: 'rep-3', alert_type: 'compliance', priority: 'high', title: 'FL Sales Tax Return (DR-15)', action_by_date: '2027-01-20', description: 'File Q4 online' },
      { report_id: 'rep-3', alert_type: 'compliance', priority: 'high', title: 'FL Sales Tax Return (DR-15)', action_by_date: '2027-04-20', description: 'File Q1 online' },
      { report_id: 'rep-3', alert_type: 'compliance', priority: 'low', title: 'FL Sales Tax Return (DR-15)', action_by_date: '2027-01-20', description: 'Duplicate in same report' },
      { report_id: 'rep-3', alert_type: 'savings', priority: 'medium', title: 'Claim vehicle mileage', description: 'Track miles', estimated_savings: 400 },
    ], conn, new Date('2026-12-20T12:00:00Z'));

    expect(out).toEqual({ inserted: 2, updated: 1, dismissedDuplicates: 1 });
    expect(conn.transaction).toHaveBeenCalledTimes(1);
    expect(conn.raw).toHaveBeenCalledWith('SELECT pg_advisory_xact_lock(hashtext(?))', ['tax_advisor_alerts:sync']);
    expect(rows.find((r) => r.id === 'old-1')).toMatchObject({ status: 'reviewed', report_id: 'rep-3', description: 'File Q4 online' });
    expect(rows.find((r) => r.id === 'dup-1').status).toBe('dismissed');
    expect(rows.find((r) => r.id === 'unmentioned-1').status).toBe('new');
    expect(rows.filter((r) => ['new', 'reviewed'].includes(r.status))).toHaveLength(4);
  });

  test('normalizeAlertKey normalizes case, whitespace, and action_by_date', () => {
    expect(normalizeAlertKey(' Compliance ', '  FL  DR-15  ', '2027-01-20')).toBe('compliance::fl dr-15::2027-01-20');
    expect(normalizeAlertKey('Compliance', 'FL DR-15', '2027-04-20')).not.toBe(normalizeAlertKey('Compliance', 'FL DR-15', '2027-01-20'));
  });
});

describe('Equipment maintenance overdue resolves superseded due-soon alert', () => {
  test('resolves open maintenance_due rows when isOverdue is true (both new and existing overdue)', async () => {
    jest.resetModules();
    const calls = [];
    const makeBuilder = (table, existingRow) => {
      const state = { table, ops: [] };
      const b = {
        where(...args) { state.ops.push(['where', args]); return b; },
        whereIn(...args) { state.ops.push(['whereIn', args]); return b; },
        first: jest.fn(async () => existingRow),
        insert(row) {
          state.ops.push(['insert', row]);
          calls.push(state);
          return { returning: async () => [row] };
        },
        update(patch) {
          state.ops.push(['update', patch]);
          calls.push(state);
          return Promise.resolve(1);
        },
      };
      return b;
    };

    let existingAlert = null;
    const mockDb = jest.fn((table) => makeBuilder(table, existingAlert));
    mockDb.fn = { now: () => 'NOW()' };
    jest.doMock('../models/db', () => mockDb);
    jest.doMock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

    const { generateMaintenanceAlert } = require('../services/equipment-maintenance');
    const schedule = {
      id: 'sched-1', equipment_id: 'eq-1', task_name: 'Oil change',
      equipment_name: 'Truck 1', priority: 'high', next_due_at: '2026-12-01',
    };

    // 1. isOverdue = false: inserts maintenance_due and does NOT resolve anything.
    await generateMaintenanceAlert(schedule, false);
    expect(calls.filter((c) => c.ops.some(([op]) => op === 'update'))).toHaveLength(0);

    // 2. isOverdue = true (new overdue row): inserts maintenance_overdue AND resolves open maintenance_due.
    calls.length = 0;
    await generateMaintenanceAlert(schedule, true);
    const updatesAfterNew = calls.filter((c) => c.ops.some(([op]) => op === 'update'));
    expect(updatesAfterNew).toHaveLength(1);
    expect(updatesAfterNew[0].ops).toEqual(expect.arrayContaining([
      ['where', ['schedule_id', 'sched-1']],
      ['where', ['alert_type', 'maintenance_due']],
      ['whereIn', ['status', ['new', 'acknowledged']]],
      ['update', { status: 'resolved', resolved_at: 'NOW()', updated_at: 'NOW()' }],
    ]));

    // 3. isOverdue = true (existing overdue row): still resolves any stray open maintenance_due.
    calls.length = 0;
    existingAlert = { id: 'existing-overdue', alert_type: 'maintenance_overdue', status: 'new' };
    const returned = await generateMaintenanceAlert(schedule, true);
    expect(returned).toBe(existingAlert);
    const updatesAfterExisting = calls.filter((c) => c.ops.some(([op]) => op === 'update'));
    expect(updatesAfterExisting).toHaveLength(1);
  });
});

describe('admin-alert-retention promiseOpen live check for email-commitment-thread', () => {
  test('keeps email-commitment-thread bell live while any listed commitment is open and expires when none is', async () => {
    jest.resetModules();
    const retention = require('../services/admin-alert-retention');
    const openIds = new Set(['c-open-1']);
    const fakeConn = jest.fn(() => {
      let requested = [];
      const q = {
        whereRaw(_sql, [ids]) { requested = ids; return q; },
        where() { return q; },
        whereNull() { return q; },
        select() {
          return Promise.resolve(requested.filter((id) => openIds.has(id)).map((ref) => ({ ref })));
        },
      };
      return q;
    });
    fakeConn.raw = (sql) => sql;

    const rows = [
      { id: 'bell-still-open', metadata: { dedupeKey: 'email-commitment-thread:cust-1:thr-1', commitment_ids: ['c-open-1', 'c-closed-2'] } },
      { id: 'bell-all-closed', metadata: { dedupeKey: 'email-commitment-thread:cust-1:thr-2', commitment_ids: ['c-closed-2'] } },
    ];
    const live = await retention.LIVE_CHECKS.promiseOpen(fakeConn, rows);
    expect(live.has('bell-still-open')).toBe(true);
    expect(live.has('bell-all-closed')).toBe(false);
  });
});
