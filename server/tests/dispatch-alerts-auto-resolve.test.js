jest.mock('../models/db', () => jest.fn());
jest.mock('../sockets', () => ({
  getIo: jest.fn(),
}));
jest.mock('../services/logger', () => ({
  warn: jest.fn(),
  error: jest.fn(),
}));

const { getIo } = require('../sockets');
const dispatchAlerts = require('../services/dispatch-alerts');

// codex P1, pre-push audit on 925e9e977: distinguish a SYSTEM-driven
// resolve (a status transition, a reassignment clearing staleness, a
// tracking-key supersession) from a person explicitly clicking Resolve.
// no-show-detector.js's alreadyHasOpenAlert treats a resolved row WITHOUT
// payload.superseded_at as a human ack that must keep blocking recreation
// under the same tracking_key forever — autoResolveOverdueAlertsForJob
// (cancellation/completion/arrival/skip/no-show) resolved tracking alerts
// with no stamp, so reversing an erroneous status change under the same
// promise + technician permanently starved a fresh office alert.

// A single dispatch_alerts UPDATE chain (where -> whereNull -> update ->
// returning), reused for both autoResolveOverdueAlertsForJob's own
// open-alerts SELECT and resolveAlert's per-row UPDATE. clearTrackingBells
// separately touches 'notifications' when the resolved row is
// no_show_detector-sourced — a harmless passthrough chain here.
function fakeTrx({ openAlertIds = [], openAlerts = null, updateReturns = [] } = {}) {
  const selectForOpenAlerts = jest.fn().mockResolvedValue(openAlerts || openAlertIds.map((id) => ({ id })));
  const whereRaw = jest.fn(() => openAlertsChain);
  const openAlertsChain = { whereIn: () => openAlertsChain, where: () => openAlertsChain, whereNull: () => openAlertsChain, whereRaw, select: selectForOpenAlerts };

  const returning = jest.fn();
  updateReturns.forEach((rows) => returning.mockResolvedValueOnce(rows));
  if (!updateReturns.length) returning.mockResolvedValue([]);
  const update = jest.fn(() => ({ returning }));
  // `select`: autoResolveUnassignedAlertsForJob reads its open alerts
  // through where -> whereNull -> select.
  const whereNull = jest.fn(() => ({ update, select: selectForOpenAlerts }));
  const where = jest.fn(() => ({ whereNull }));

  const notificationsUpdate = jest.fn();
  const notificationsChain = { whereIn: () => notificationsChain, whereNull: () => notificationsChain, where: () => notificationsChain, whereRaw: () => notificationsChain, orWhere: () => notificationsChain, update: notificationsUpdate };

  const trx = jest.fn((table) => {
    if (table === 'notifications') return notificationsChain;
    if (table !== 'dispatch_alerts') throw new Error(`fake trx: unexpected table ${table}`);
    return { whereIn: openAlertsChain.whereIn, where };
  });
  trx.fn = { now: jest.fn(() => 'NOW()') };
  trx.raw = jest.fn((sql, bindings) => ({ __raw: sql, bindings }));
  trx.transaction = jest.fn(async (fn) => fn(trx));
  return { trx, where, whereNull, whereRaw, update, returning, selectForOpenAlerts, notificationsUpdate };
}

beforeEach(() => {
  jest.clearAllMocks();
  const emit = jest.fn();
  getIo.mockReturnValue({ to: jest.fn(() => ({ emit })) });
});

describe('resolveAlert auto stamp', () => {
  test('auto: true stamps payload.superseded_at on the same UPDATE', async () => {
    const row = { id: 'alert-1', type: 'tech_late', payload: { source: 'no_show_detector', tracking_key: 'k' }, resolved_at: 'NOW()' };
    const { trx, where, whereNull, update } = fakeTrx({ updateReturns: [[row]] });

    await dispatchAlerts.resolveAlert({ id: 'alert-1', trx, auto: true });

    expect(where).toHaveBeenCalledWith({ id: 'alert-1' });
    expect(whereNull).toHaveBeenCalledWith('resolved_at');
    const patch = update.mock.calls[0][0];
    expect(patch.payload).toEqual(expect.objectContaining({
      __raw: expect.stringContaining("jsonb_build_object('superseded_at'"),
    }));
  });

  test('auto omitted (default) never touches payload — a human resolve stays quiet', async () => {
    const row = { id: 'alert-1', type: 'tech_late', payload: { source: 'no_show_detector' }, resolved_at: 'NOW()' };
    const { trx, update } = fakeTrx({ updateReturns: [[row]] });

    await dispatchAlerts.resolveAlert({ id: 'alert-1', resolvedBy: 'tech-1', trx });

    const patch = update.mock.calls[0][0];
    expect(patch).toEqual({ resolved_at: 'NOW()', resolved_by: 'tech-1' });
    expect(patch.payload).toBeUndefined();
  });
});

describe('autoResolveOverdueAlertsForJob stamps every resolve as automatic', () => {
  test('a cancellation/completion/arrival/skip/no-show transition stamps superseded_at on the tracking alert it clears', async () => {
    const row = { id: 'alert-1', type: 'tech_late', payload: { source: 'no_show_detector', tracking_key: 'k' }, resolved_at: 'NOW()' };
    const { trx, update } = fakeTrx({ openAlertIds: ['alert-1'], updateReturns: [[row]] });

    const result = await dispatchAlerts.autoResolveOverdueAlertsForJob({ jobId: 'visit-1', trx, toStatus: 'cancelled' });

    expect(result).toEqual({ resolved: 1 });
    const patch = update.mock.calls[0][0];
    expect(patch.payload).toEqual(expect.objectContaining({
      __raw: expect.stringContaining("jsonb_build_object('superseded_at'"),
    }));
  });

  test('the arrival (on_site) transition stamps too — a wrong arrival reversed later must still allow a fresh alert', async () => {
    const row = { id: 'alert-1', type: 'unassigned_overdue', payload: { source: 'no_show_detector', tracking_key: 'k' }, resolved_at: 'NOW()' };
    const { trx, update } = fakeTrx({ openAlertIds: ['alert-1'], updateReturns: [[row]] });

    await dispatchAlerts.autoResolveOverdueAlertsForJob({ jobId: 'visit-1', trx, toStatus: 'on_site' });

    expect(update.mock.calls[0][0].payload).toEqual(expect.objectContaining({
      __raw: expect.stringContaining("jsonb_build_object('superseded_at'"),
    }));
  });

  test('no-op statuses never touch dispatch_alerts at all', async () => {
    const { trx } = fakeTrx();
    const result = await dispatchAlerts.autoResolveOverdueAlertsForJob({ jobId: 'visit-1', trx, toStatus: 'rescheduled' });
    expect(result).toEqual({ resolved: 0 });
    expect(trx).not.toHaveBeenCalled();
  });
});

describe('autoResolveUnassignedAlertsForJob (a visit gains a technician)', () => {
  test('resolves the job\'s open unassigned_overdue alerts as automatic, on the caller\'s transaction', async () => {
    const row = { id: 'alert-1', type: 'unassigned_overdue', payload: { source: 'no_show_detector', tracking_key: 'k' }, resolved_at: 'NOW()' };
    const { trx, where, update } = fakeTrx({ openAlertIds: ['alert-1'], updateReturns: [[row]] });

    await dispatchAlerts.autoResolveUnassignedAlertsForJob({ jobId: 'visit-1', resolvedBy: 'tech-1', trx });

    expect(where).toHaveBeenCalledWith({ type: 'unassigned_overdue', job_id: 'visit-1' });
    expect(where).toHaveBeenCalledWith({ id: 'alert-1' });
    expect(update.mock.calls[0][0]).toEqual(expect.objectContaining({
      resolved_by: 'tech-1',
      payload: expect.objectContaining({ __raw: expect.stringContaining("jsonb_build_object('superseded_at'") }),
    }));
  });
});

describe('autoResolveOverdueAlertsForReschedule (visit moved to a future date or window)', () => {
  const NOW = new Date('2026-12-04T19:00:00Z'); // 2:00 PM ET on Dec 4

  test('automated reschedules (no resolvedBy) resolve schedule-based alerts with auto: true while keeping no_show_detector rows excluded', async () => {
    const row = { id: 'alert-late-1', type: 'tech_late', payload: { source: 'tech_late_detector' }, resolved_at: 'NOW()' };
    const { trx, update, whereRaw } = fakeTrx({ openAlertIds: ['alert-late-1'], updateReturns: [[row]] });

    const res = await dispatchAlerts.autoResolveOverdueAlertsForReschedule({
      jobId: 'visit-1', newDate: '2026-12-11', newWindowEnd: '12:00', resolvedBy: null, trx, now: NOW,
    });
    expect(res).toEqual({ resolved: 1 });
    expect(whereRaw).toHaveBeenCalledWith("COALESCE(payload->>'source', '') <> 'no_show_detector'");
    expect(update.mock.calls[0][0].payload).toEqual(expect.objectContaining({
      __raw: expect.stringContaining("jsonb_build_object('superseded_at'"),
    }));
  });

  test('explicit human admin reschedules also resolve no_show_detector rows with auto: false and clear their linked admin bell', async () => {
    const noShowRow = { id: 'alert-noshow-1', type: 'tech_late', payload: { source: 'no_show_detector', tracking_key: 'k1' }, resolved_at: 'NOW()' };
    const { trx, update, whereRaw, notificationsUpdate } = fakeTrx({
      openAlerts: [{ id: 'alert-noshow-1', payload: { source: 'no_show_detector' } }],
      updateReturns: [[noShowRow]],
    });

    const res = await dispatchAlerts.autoResolveOverdueAlertsForReschedule({
      jobId: 'visit-1', newDate: '2026-12-17', newWindowEnd: '17:00', resolvedBy: 'admin-1', trx, now: NOW,
    });
    expect(res).toEqual({ resolved: 1 });
    expect(whereRaw).not.toHaveBeenCalledWith("COALESCE(payload->>'source', '') <> 'no_show_detector'");
    // Resolved as human action (no superseded_at) so no-show-detector does not recreate the old window alert 5m later.
    expect(update.mock.calls[0][0]).toEqual({ resolved_at: 'NOW()', resolved_by: 'admin-1' });
    expect(update.mock.calls[0][0].payload).toBeUndefined();
    expect(notificationsUpdate).toHaveBeenCalledTimes(1);
  });

  test('resolves when rescheduled to a later future window today, and leaves alerts open for past dates or elapsed windows', async () => {
    const row = { id: 'alert-late-2', type: 'tech_late', payload: { source: 'no_show_detector' }, resolved_at: 'NOW()' };
    const futureSameDay = fakeTrx({ openAlertIds: ['alert-late-2'], updateReturns: [[row]] });
    expect(await dispatchAlerts.autoResolveOverdueAlertsForReschedule({
      jobId: 'visit-1', newDate: '2026-12-04', newWindowEnd: '16:00', trx: futureSameDay.trx, now: NOW,
    })).toEqual({ resolved: 1 });

    // Start-only future window today (newWindowEnd null) and 2-hour customer arrival window (13:00-13:30 -> due 15:00 > 14:00) clear alerts.
    const futureStartOnly = fakeTrx({ openAlertIds: ['alert-late-2b'], updateReturns: [[row]] });
    expect(await dispatchAlerts.autoResolveOverdueAlertsForReschedule({
      jobId: 'visit-1', newDate: '2026-12-04', newWindowStart: '16:00', newWindowEnd: null, trx: futureStartOnly.trx, now: NOW,
    })).toEqual({ resolved: 1 });
    const arrivalWindow = fakeTrx({ openAlertIds: ['alert-late-2c'], updateReturns: [[row]] });
    expect(await dispatchAlerts.autoResolveOverdueAlertsForReschedule({
      jobId: 'visit-1', newDate: '2026-12-04', newWindowStart: '13:00', newWindowEnd: '13:30', trx: arrivalWindow.trx, now: NOW,
    })).toEqual({ resolved: 1 });

    const pastWindow = fakeTrx({ openAlertIds: ['alert-late-3'] });
    expect(await dispatchAlerts.autoResolveOverdueAlertsForReschedule({
      jobId: 'visit-1', newDate: '2026-12-04', newWindowEnd: '12:00', trx: pastWindow.trx, now: NOW,
    })).toEqual({ resolved: 0 });
    expect(pastWindow.trx).not.toHaveBeenCalled();

    const pastDay = fakeTrx({ openAlertIds: ['alert-late-4'] });
    expect(await dispatchAlerts.autoResolveOverdueAlertsForReschedule({
      jobId: 'visit-1', newDate: '2026-12-03', newWindowEnd: '16:00', trx: pastDay.trx, now: NOW,
    })).toEqual({ resolved: 0 });
    expect(pastDay.trx).not.toHaveBeenCalled();
  });

  test('admin-initiated reschedules without actorId still resolve no_show_detector alerts as human action', async () => {
    const noShowRow = { id: 'alert-noshow-2', type: 'tech_late', payload: { source: 'no_show_detector', tracking_key: 'k2' }, resolved_at: 'NOW()' };
    const { trx, update, whereRaw } = fakeTrx({
      openAlerts: [{ id: 'alert-noshow-2', payload: { source: 'no_show_detector' } }],
      updateReturns: [[noShowRow]],
    });

    const res = await dispatchAlerts.autoResolveOverdueAlertsForReschedule({
      jobId: 'visit-1', newDate: '2026-12-17', newWindowEnd: '17:00', resolvedBy: null, initiatedBy: 'admin', trx, now: NOW,
    });
    expect(res).toEqual({ resolved: 1 });
    expect(whereRaw).not.toHaveBeenCalledWith("COALESCE(payload->>'source', '') <> 'no_show_detector'");
    expect(update.mock.calls[0][0].payload).toBeUndefined();
  });

  test('never auto-resolves overdue alerts on reschedule when arrival or completion is already logged', async () => {
    const arrived = fakeTrx({ openAlertIds: ['alert-arrived'] });
    expect(await dispatchAlerts.autoResolveOverdueAlertsForReschedule({
      jobId: 'visit-1', newDate: '2026-12-17', newWindowEnd: '17:00', resolvedBy: 'admin-1', arrivedAt: '2026-12-04T18:00:00Z', trx: arrived.trx, now: NOW,
    })).toEqual({ resolved: 0 });
    expect(arrived.trx).not.toHaveBeenCalled();

    const completed = fakeTrx({ openAlertIds: ['alert-completed'] });
    expect(await dispatchAlerts.autoResolveOverdueAlertsForReschedule({
      jobId: 'visit-1', newDate: '2026-12-17', newWindowEnd: '17:00', resolvedBy: 'admin-1', completedAt: '2026-12-04T18:30:00Z', trx: completed.trx, now: NOW,
    })).toEqual({ resolved: 0 });
    expect(completed.trx).not.toHaveBeenCalled();

    const seriesSkip = fakeTrx({ openAlertIds: ['alert-series-arrived'] });
    expect(await dispatchAlerts.autoResolveOverdueAlertsForReschedules({
      moves: [{
        id: 'visit-arrived',
        before: { scheduled_date: '2026-12-04', window_start: '09:00', window_end: '11:00' },
        after: { scheduled_date: '2026-12-17', window_start: '09:00', window_end: '11:00' },
      }],
      resolvedBy: 'admin-1', initiatedBy: 'admin', skipJobIds: new Set(['visit-arrived']), trx: seriesSkip.trx, now: NOW,
    })).toEqual({ resolved: 0 });
    expect(seriesSkip.trx).not.toHaveBeenCalled();
  });
});
