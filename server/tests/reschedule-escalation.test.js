jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/visit-groups', () => ({ handleChildStopChanged: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../services/scheduling/quality-after-change', () => ({
  refreshScheduleQualityAfterChange: jest.fn().mockResolvedValue(undefined),
}));

const logger = require('../services/logger');
const { DAY_MOVE_SQL } = require('../services/auto-dispatch/move-limit');
const {
  AUTO_ESCALATION_INITIATORS,
  isAutoDayMove,
  recordAutoRescheduleEscalation,
} = require('../services/scheduling/reschedule-escalation');
const { afterMoveEffects } = require('../services/day-replan/after-move');

function buildConn({ count = '0', latestId = 'log-99' } = {}) {
  const ops = { whereCalls: [], whereInCalls: [], whereRawCalls: [], updates: [] };
  const conn = jest.fn((table) => {
    if (table !== 'reschedule_log') throw new Error(`Unexpected table ${table}`);
    const builder = {
      where: jest.fn((arg) => {
        ops.whereCalls.push(arg);
        return builder;
      }),
      whereIn: jest.fn((col, vals) => {
        ops.whereInCalls.push([col, vals]);
        return builder;
      }),
      whereRaw: jest.fn((sql) => {
        ops.whereRawCalls.push(sql);
        return builder;
      }),
      orderBy: jest.fn(() => builder),
      count: jest.fn(() => ({
        first: jest.fn().mockResolvedValue({ count: String(count) }),
      })),
      first: jest.fn().mockResolvedValue(latestId ? { id: latestId } : undefined),
      update: jest.fn(async (patch) => {
        ops.updates.push(patch);
        return 1;
      }),
    };
    return builder;
  });
  return { conn, ops };
}

describe('reschedule-escalation', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('isAutoDayMove only matches auto_dispatch moves to another day from an existing window', () => {
    expect(isAutoDayMove({
      initiatedBy: 'auto_dispatch',
      originalDate: '2026-12-29',
      newDate: '2026-12-26',
      originalWindow: '13:00:00-15:00:00',
    })).toBe(true);

    expect(isAutoDayMove({
      initiatedBy: 'admin',
      originalDate: '2026-12-29',
      newDate: '2026-12-26',
      originalWindow: '13:00:00-15:00:00',
    })).toBe(false);

    expect(isAutoDayMove({
      initiatedBy: 'customer',
      originalDate: '2026-12-29',
      newDate: '2026-12-26',
      originalWindow: '13:00:00-15:00:00',
    })).toBe(false);

    expect(isAutoDayMove({
      initiatedBy: 'auto_dispatch',
      originalDate: '2026-12-26',
      newDate: '2026-12-26',
      originalWindow: '13:00:00-15:00:00',
    })).toBe(false);

    expect(isAutoDayMove({
      initiatedBy: 'auto_dispatch',
      originalDate: '2026-12-29',
      newDate: '2026-12-26',
      originalWindow: null,
    })).toBe(false);
  });

  test('skips DB queries and escalation for admin, customer, day_replan, same-day, or untimed moves', async () => {
    const { conn } = buildConn({ count: '5' });

    for (const args of [
      { initiatedBy: 'admin', originalDate: '2026-12-29', newDate: '2026-12-26', originalWindow: '13:00-15:00' },
      { initiatedBy: 'customer', originalDate: '2026-12-29', newDate: '2026-12-26', originalWindow: '13:00-15:00' },
      { initiatedBy: 'day_replan', originalDate: '2026-12-26', newDate: '2026-12-26', originalWindow: '13:00-15:00' },
      { initiatedBy: 'auto_dispatch', originalDate: '2026-12-26', newDate: '2026-12-26', originalWindow: '13:00-15:00' },
      { initiatedBy: 'auto_dispatch', originalDate: '2026-12-29', newDate: '2026-12-26', originalWindow: null },
    ]) {
      const escalated = await recordAutoRescheduleEscalation(conn, {
        serviceId: 'svc-1',
        customerId: 'cust-1',
        ...args,
      });
      expect(escalated).toBe(false);
    }

    expect(conn).not.toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();
  });

  test('does not escalate when automatic day-move count is under 3', async () => {
    const { conn, ops } = buildConn({ count: '1' });

    const escalated = await recordAutoRescheduleEscalation(conn, {
      serviceId: 'svc-fogel',
      customerId: 'cust-fogel',
      initiatedBy: 'auto_dispatch',
      originalDate: '2026-12-29',
      newDate: '2026-12-26',
      originalWindow: '13:00:00-15:00:00',
    });

    expect(escalated).toBe(false);
    expect(ops.whereInCalls).toEqual([['initiated_by', AUTO_ESCALATION_INITIATORS]]);
    expect(ops.whereRawCalls).toEqual([DAY_MOVE_SQL]);
    expect(ops.updates).toEqual([]);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  test('flags the latest auto day-move row and logs ID-only warning at 3+ auto day moves', async () => {
    const { conn, ops } = buildConn({ count: '3', latestId: 'log-3' });

    const escalated = await recordAutoRescheduleEscalation(conn, {
      serviceId: 'svc-3x',
      customerId: 'cust-3x',
      initiatedBy: 'auto_dispatch',
      originalDate: '2026-12-29',
      newDate: '2026-12-26',
      originalWindow: '13:00:00-15:00:00',
    });

    expect(escalated).toBe(true);
    expect(ops.whereCalls).toContainEqual({ id: 'log-3' });
    expect(ops.updates).toEqual([{ escalated: true }]);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('svc-3x'));
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('cust-3x'));
  });

  test('day-replan afterMoveEffects does not query or escalate reschedule_log on same-day window shifts', async () => {
    const conn = jest.fn((table) => {
      if (table === 'reschedule_log') throw new Error('day-replan must not escalate reschedule_log');
      if (table === 'scheduled_services') {
        return {
          where: jest.fn().mockReturnThis(),
          first: jest.fn().mockResolvedValue({ visit_id: null }),
        };
      }
      throw new Error(`Unexpected table ${table}`);
    });
    conn.raw = jest.fn().mockResolvedValue({ rows: [] });

    await afterMoveEffects(conn, { dateStr: '2026-12-10', written: [{ id: 'svc-a' }] });

    expect(conn).not.toHaveBeenCalledWith('reschedule_log');
    expect(logger.warn).not.toHaveBeenCalled();
  });
});
