'use strict';

jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/equipment-maintenance', () => ({}));
jest.mock('../services/time-tracking', () => ({}));
jest.mock('../services/push-notifications', () => ({ deactivateStaffUser: jest.fn(async () => 1) }));
jest.mock('../sockets', () => ({ disconnectStaffSockets: jest.fn() }));
jest.mock('../services/tech-photo', () => ({ resolveTechPhotoUrl: jest.fn(async (k, f) => f) }));
jest.mock('@aws-sdk/client-s3', () => ({
  S3Client: jest.fn().mockImplementation(() => ({ send: jest.fn() })),
  PutObjectCommand: jest.fn(),
  GetObjectCommand: jest.fn(),
  DeleteObjectCommand: jest.fn(),
}));
jest.mock('@aws-sdk/s3-request-presigner', () => ({ getSignedUrl: jest.fn() }));

const { effectivePoolConcurrency } = require('../utils/bounded-pool');
const { _test: equipmentTest } = require('../routes/admin-equipment-maintenance');
const { _test: timetrackingTest } = require('../routes/admin-timetracking');

function makeRecordingConn(resolvers) {
  const queries = [];
  const conn = jest.fn((table) => {
    const chain = { _table: table, _whereIn: [] };
    for (const method of ['where', 'leftJoin', 'select', 'orderBy', 'orderByRaw', 'groupBy']) {
      chain[method] = jest.fn(() => chain);
    }
    chain.whereIn = jest.fn((col, vals) => {
      chain._whereIn.push([col, vals]);
      return chain;
    });
    const run = () => {
      queries.push(table);
      return Promise.resolve(resolvers[table] ? resolvers[table](chain) : []);
    };
    chain.then = (resolve, reject) => run().then(resolve, reject);
    chain.catch = (reject) => run().catch(reject);
    return chain;
  });
  conn.raw = jest.fn((sql) => sql);
  conn.queries = queries;
  return conn;
}

describe('effectivePoolConcurrency', () => {
  test('drops to 1 on transacting Knex connections and keeps cap on pooled connections', () => {
    expect(effectivePoolConcurrency({ isTransaction: true }, 4)).toBe(1);
    // As knex hands it over: a function with a `connection` function of its own.
    expect(effectivePoolConcurrency(Object.assign(() => {}, { isTransaction: true, connection: () => {} }), 4)).toBe(1);
    expect(effectivePoolConcurrency(Object.assign(() => {}, { connection: () => {} }), 4)).toBe(4);
    expect(effectivePoolConcurrency({ client: { transacting: true } }, 4)).toBe(1);
    expect(effectivePoolConcurrency({ connection: { isTransaction: true } }, 4)).toBe(1);
    expect(effectivePoolConcurrency({ client: { transacting: false } }, 4)).toBe(4);
    expect(effectivePoolConcurrency(null, 4)).toBe(4);
  });
});

describe('enrichEquipmentWithMaintenance batching', () => {
  test('skips DB queries when equipment list is empty', async () => {
    const conn = makeRecordingConn({});
    expect(await equipmentTest.enrichEquipmentWithMaintenance(conn, [])).toEqual([]);
    expect(conn.queries).toHaveLength(0);
  });

  test('uses exactly 2 queries for N equipment items and preserves overdue-first priority, counts, and avg cost', async () => {
    const conn = makeRecordingConn({
      maintenance_schedules: () => [
        { equipment_id: 'eq-1', task_name: 'Overdue Oil', next_due_at: '2026-01-01', is_overdue: true, priority: 'high' },
        { equipment_id: 'eq-1', task_name: 'Overdue Filter', next_due_at: '2026-01-05', is_overdue: true, priority: 'normal' },
        { equipment_id: 'eq-1', task_name: 'Upcoming Belt', next_due_at: '2026-02-01', is_overdue: false, priority: 'low' },
        { equipment_id: 'eq-2', task_name: 'Calibrate', next_due_at: '2026-03-01', is_overdue: false, priority: 'normal' },
      ],
      maintenance_records: () => [
        { equipment_id: 'eq-1', avg_cost: '42.50' },
      ],
    });
    const rows = await equipmentTest.enrichEquipmentWithMaintenance(conn, [
      { id: 'eq-1', name: 'Sprayer 1' },
      { id: 'eq-2', name: 'Sprayer 2' },
      { id: 'eq-3', name: 'Sprayer 3' },
    ]);

    expect(conn.queries).toEqual(['maintenance_schedules', 'maintenance_records']);
    expect(rows).toEqual([
      {
        id: 'eq-1',
        name: 'Sprayer 1',
        next_maintenance: { task_name: 'Overdue Oil', next_due_at: '2026-01-01', is_overdue: true, priority: 'high' },
        overdue_count: 2,
        avg_maintenance_cost: 42.5,
      },
      {
        id: 'eq-2',
        name: 'Sprayer 2',
        next_maintenance: { task_name: 'Calibrate', next_due_at: '2026-03-01', is_overdue: false, priority: 'normal' },
        overdue_count: 0,
        avg_maintenance_cost: 0,
      },
      {
        id: 'eq-3',
        name: 'Sprayer 3',
        next_maintenance: null,
        overdue_count: 0,
        avg_maintenance_cost: 0,
      },
    ]);
  });
});

describe('enrichActiveShiftsWithLiveStatus batching', () => {
  test('skips DB queries when no active shifts exist', async () => {
    const conn = makeRecordingConn({});
    expect(await timetrackingTest.enrichActiveShiftsWithLiveStatus(conn, [])).toEqual([]);
    expect(conn.queries).toHaveLength(0);
  });

  test('uses exactly 1 query for N active shifts and maps first active job + break flag per technician', async () => {
    const conn = makeRecordingConn({
      time_entries: () => [
        { id: 'job-1', technician_id: 't-1', entry_type: 'job', first_name: 'Jane', last_name: 'Doe' },
        { id: 'job-2', technician_id: 't-1', entry_type: 'job', first_name: 'Second', last_name: 'Ignored' },
        { id: 'brk-1', technician_id: 't-2', entry_type: 'break' },
      ],
    });
    const shifts = [
      { id: 's-1', technician_id: 't-1', tech_name: 'Alex' },
      { id: 's-2', technician_id: 't-2', tech_name: 'Sam' },
      { id: 's-3', technician_id: 't-3', tech_name: 'Pat' },
    ];
    const enriched = await timetrackingTest.enrichActiveShiftsWithLiveStatus(conn, shifts);

    expect(conn.queries).toEqual(['time_entries']);
    expect(enriched[0].currentJob).toMatchObject({ id: 'job-1', first_name: 'Jane', last_name: 'Doe' });
    expect(enriched[0].onBreak).toBe(false);
    expect(enriched[1].currentJob).toBeNull();
    expect(enriched[1].onBreak).toBe(true);
    expect(enriched[2].currentJob).toBeNull();
    expect(enriched[2].onBreak).toBe(false);
  });
});
