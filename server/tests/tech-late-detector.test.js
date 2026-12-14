// db is callable for the held-visit and ended-visit alert sweeps (a chain that finds nothing).
jest.mock('../models/db', () => {
  const chain = {};
  for (const m of ['join', 'whereIn', 'whereNull', 'whereNotNull', 'whereExists']) chain[m] = jest.fn(() => chain);
  chain.select = jest.fn(async () => []);
  const db = jest.fn(() => chain);
  return db;
});
jest.mock('../services/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));
jest.mock('../services/dispatch-alerts', () => ({
  resolveAlert: jest.fn(async () => ({})),
  OVERDUE_ALERT_TYPES: ['tech_late', 'unassigned_overdue'],
  OVERDUE_ALERT_AUTO_RESOLVE_STATUSES: new Set(['on_site', 'completed', 'cancelled', 'skipped', 'no_show']),
}));
jest.mock('../services/no-show-detector', () => ({ sweep: jest.fn() }));
jest.mock('../utils/cron-lock', () => ({ runExclusive: jest.fn(), recordJobStart: jest.fn(async () => {}), recordJobEnd: jest.fn(async () => {}) }));

const db = require('../models/db');
const logger = require('../services/logger');
const { resolveAlert } = require('../services/dispatch-alerts');
const detector = require('../services/tech-late-detector');

describe('tech-late detector runner', () => {
  const chain = db();

  beforeEach(() => {
    jest.clearAllMocks();
    chain.select.mockResolvedValue([]);
    require('../services/no-show-detector').sweep.mockResolvedValue({ alerted: 0 });
    require('../utils/cron-lock').runExclusive.mockImplementation(async (_key, work) => work());
  });

  test('runs no-show-detector.sweep under runExclusive and preserves skipped-job health', async () => {
    const tracking = require('../services/no-show-detector');
    const locks = require('../utils/cron-lock');
    tracking.sweep.mockResolvedValueOnce({ alerted: 1 });

    expect(await detector.runTechLateCheck()).toEqual({ alerted: 1 });
    expect(locks.runExclusive).toHaveBeenCalledWith('no-show-detector', expect.any(Function));
    expect(tracking.sweep).toHaveBeenCalledWith(db);
    expect(logger.warn).not.toHaveBeenCalled();

    // A skipped tick surfaces as a throw, without double-recording cron health.
    locks.runExclusive.mockResolvedValueOnce({ skipped: true, reason: 'no_connection' });
    await expect(detector.runTechLateCheck()).rejects.toThrow('no_connection');
    expect(locks.recordJobStart).not.toHaveBeenCalled();
    expect(locks.recordJobEnd).not.toHaveBeenCalled();

    // Another instance holding the lease is normal, not a failed tick.
    locks.runExclusive.mockResolvedValueOnce({ skipped: true, reason: 'lease_held' });
    await expect(detector.runTechLateCheck()).resolves.toEqual({ skipped: true, reason: 'lease_held' });
    expect(locks.recordJobEnd).not.toHaveBeenCalled();
  });

  // The held-visit sweep runs first and takes the chain's first select; the ended-visit sweep takes the second.
  describe('ended-visit sweep', () => {
    test('resolves each open late card whose visit has ended, auto: true, before tracking.sweep', async () => {
      const tracking = require('../services/no-show-detector');
      chain.select.mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: 'alert-1' }, { id: 'alert-2' }]);

      await detector.runTechLateCheck();

      expect(db).toHaveBeenCalledWith('dispatch_alerts as a');
      expect(chain.join).toHaveBeenCalledWith('scheduled_services as s', 's.id', 'a.job_id');
      expect(chain.whereIn).toHaveBeenCalledWith('a.type', ['tech_late', 'unassigned_overdue']);
      expect(chain.whereIn).toHaveBeenCalledWith('s.status', ['on_site', 'completed', 'cancelled', 'skipped', 'no_show']);
      expect(chain.whereNull).toHaveBeenCalledWith('a.resolved_at');
      expect(chain.select).toHaveBeenLastCalledWith('a.id');
      expect(resolveAlert).toHaveBeenCalledTimes(2);
      expect(resolveAlert).toHaveBeenNthCalledWith(1, { id: 'alert-1', auto: true });
      expect(resolveAlert).toHaveBeenNthCalledWith(2, { id: 'alert-2', auto: true });
      expect(resolveAlert.mock.invocationCallOrder[0]).toBeLessThan(tracking.sweep.mock.invocationCallOrder[0]);
      expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('resolved 2 late alert(s) for visits that have already ended'));
      expect(logger.warn).not.toHaveBeenCalled();
    });

    test('a failing sweep query logs a warning and tracking.sweep still runs', async () => {
      const tracking = require('../services/no-show-detector');
      chain.select.mockResolvedValueOnce([]).mockRejectedValueOnce(new Error('boom'));

      await expect(detector.runTechLateCheck()).resolves.toEqual({ alerted: 0 });

      expect(logger.warn).toHaveBeenCalledWith('[tech-late-detector] ended-visit alert resolve failed: boom');
      expect(resolveAlert).not.toHaveBeenCalled();
      expect(tracking.sweep).toHaveBeenCalledTimes(1);
    });

    test('no ended-visit cards means no resolve call and no info log', async () => {
      await detector.runTechLateCheck();

      expect(resolveAlert).not.toHaveBeenCalled();
      expect(logger.info).not.toHaveBeenCalled();
    });
  });
});
