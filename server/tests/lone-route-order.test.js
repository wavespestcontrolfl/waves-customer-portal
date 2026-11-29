jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/scheduling/tech-day-lock', () => ({
  lockTechDays: jest.fn(),
}));
jest.mock('../services/visit-hold', () => ({
  excludeHeld: jest.fn((query) => query),
}));

const logger = require('../services/logger');
const { lockTechDays } = require('../services/scheduling/tech-day-lock');
const { excludeHeld } = require('../services/visit-hold');
const { clearLoneSourceDayRouteOrder } = require('../services/scheduling/lone-route-order');

const DATE = '2026-12-12';
const TECH = 'tech-1';

function buildSp({ rows = [] } = {}) {
  const calls = { whereArgs: [], whereNotInArgs: [], whereNulls: [], updates: [] };
  const sp = jest.fn((table) => {
    if (table !== 'scheduled_services') throw new Error(`Unexpected table ${table}`);
    const builder = {
      where: jest.fn((arg) => {
        calls.whereArgs.push(arg);
        return builder;
      }),
      whereNotIn: jest.fn((col, vals) => {
        calls.whereNotInArgs.push([col, vals]);
        return builder;
      }),
      whereNotNull: jest.fn((col) => {
        calls.whereNulls.push(col);
        return builder;
      }),
      select: jest.fn(() => builder),
      limit: jest.fn(async () => rows),
      update: jest.fn(async (patch) => {
        calls.updates.push(patch);
        return 1;
      }),
    };
    return builder;
  });
  return { sp, calls };
}

function buildTrx(sp, { throwOnSavepoint = false } = {}) {
  return {
    isTransaction: true,
    transaction: jest.fn(async (fn) => {
      if (throwOnSavepoint) throw new Error('savepoint failed');
      return fn(sp);
    }),
  };
}

describe('clearLoneSourceDayRouteOrder', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    lockTechDays.mockResolvedValue(true);
  });

  test('clears route_order to null when a single active stop remains with route_order set', async () => {
    const { sp, calls } = buildSp({ rows: [{ id: 'solo-1', route_order: 2 }] });
    const trx = buildTrx(sp);

    const clearedId = await clearLoneSourceDayRouteOrder(trx, { date: DATE, technicianId: TECH });

    expect(clearedId).toBe('solo-1');
    expect(lockTechDays).toHaveBeenCalledWith(sp, [{ techId: TECH, date: DATE }], { wait: false });
    expect(excludeHeld).toHaveBeenCalled();
    expect(calls.whereNotInArgs).toEqual([
      ['status', ['cancelled', 'skipped', 'no_show', 'rescheduled']],
    ]);
    expect(calls.whereNulls).toEqual(['route_order']);
    expect(calls.updates).toEqual([{ route_order: null }]);
  });

  test('normalizes Date objects for the source date and filters bookedVisitOrLiveHold', async () => {
    const { sp, calls } = buildSp({ rows: [{ id: 'solo-2', route_order: 3 }] });
    const trx = buildTrx(sp);

    await clearLoneSourceDayRouteOrder(trx, {
      date: new Date('2026-12-12T00:00:00.000Z'),
      technicianId: TECH,
    });

    expect(lockTechDays).toHaveBeenCalledWith(sp, [{ techId: TECH, date: DATE }], { wait: false });
    const subQueryFn = calls.whereArgs.find((arg) => typeof arg === 'function');
    expect(typeof subQueryFn).toBe('function');
  });

  test('leaves route_order untouched when 2 active stops remain', async () => {
    const { sp, calls } = buildSp({
      rows: [
        { id: 'stop-1', route_order: 1 },
        { id: 'stop-2', route_order: 2 },
      ],
    });
    const trx = buildTrx(sp);

    const clearedId = await clearLoneSourceDayRouteOrder(trx, { date: DATE, technicianId: TECH });

    expect(clearedId).toBeNull();
    expect(calls.updates).toEqual([]);
  });

  test('leaves route_order untouched when zero stops remain or solo stop is already null', async () => {
    const empty = buildSp({ rows: [] });
    expect(await clearLoneSourceDayRouteOrder(buildTrx(empty.sp), { date: DATE, technicianId: TECH })).toBeNull();
    expect(empty.calls.updates).toEqual([]);

    const alreadyNull = buildSp({ rows: [{ id: 'solo-1', route_order: null }] });
    expect(await clearLoneSourceDayRouteOrder(buildTrx(alreadyNull.sp), { date: DATE, technicianId: TECH })).toBeNull();
    expect(alreadyNull.calls.updates).toEqual([]);
  });

  test('skips update cleanly when non-blocking tech-day lock is busy', async () => {
    lockTechDays.mockResolvedValue(false);
    const { sp, calls } = buildSp({ rows: [{ id: 'solo-1', route_order: 2 }] });
    const trx = buildTrx(sp);

    const clearedId = await clearLoneSourceDayRouteOrder(trx, { date: DATE, technicianId: TECH });

    expect(clearedId).toBeNull();
    expect(calls.updates).toEqual([]);
  });

  test('returns null safely when outside transaction or missing inputs', async () => {
    expect(await clearLoneSourceDayRouteOrder({}, { date: DATE, technicianId: TECH })).toBeNull();
    expect(await clearLoneSourceDayRouteOrder({ isTransaction: true }, { date: '', technicianId: TECH })).toBeNull();
    expect(await clearLoneSourceDayRouteOrder({ isTransaction: true }, { date: DATE, technicianId: null })).toBeNull();
    expect(lockTechDays).not.toHaveBeenCalled();
  });

  test('logs warning and returns null without throwing if savepoint errors', async () => {
    const { sp } = buildSp();
    const trx = buildTrx(sp, { throwOnSavepoint: true });

    const clearedId = await clearLoneSourceDayRouteOrder(trx, { date: DATE, technicianId: TECH });

    expect(clearedId).toBeNull();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('2026-12-12'));
  });
});
