jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const {
  runMonthlyServiceTimeGpsCheck,
  _private: { findServiceTimeDrifts, composeGpsDriftAlert, canCloseDriftAlert, sentThisMonth },
} = require('../services/scheduling/service-time-gps-check');

describe('monthly GPS service-time drift check', () => {
  test('ignores low-sample groups (n < 10) even when individual stops differ', () => {
    const rows = Array.from({ length: 9 }, () => ({
      service_type: 'Bee / Wasp Nest Removal Service',
      gps_on_site_minutes: 55,
      shared_stop_count: 1,
    }));
    const { drifts, summaries } = findServiceTimeDrifts(rows);
    expect(summaries).toHaveLength(1);
    expect(summaries[0].n).toBe(9);
    expect(drifts).toHaveLength(0);
  });

  test('ignores minor jitter under 25% or under 8 minutes', () => {
    const rows = [
      ...Array.from({ length: 12 }, () => ({
        service_type: 'Quarterly Pest Control Service', // planned 25m -> +6m (24%) stays quiet
        gps_on_site_minutes: 31,
        shared_stop_count: 1,
      })),
      ...Array.from({ length: 10 }, () => ({
        service_type: 'Lawn Care Re-Service', // planned 15m -> +5m (33% but < 8m) stays quiet
        gps_on_site_minutes: 20,
        shared_stop_count: 1,
      })),
    ];
    const { drifts } = findServiceTimeDrifts(rows);
    expect(drifts).toHaveLength(0);
  });

  test('flags real drift when n >= 10, diff >= 8m, and ratio >= 25%', () => {
    const rows = Array.from({ length: 11 }, () => ({
      service_type: 'Quarterly Pest Control Service', // planned 30m -> median 48m (+18m, +60%)
      gps_on_site_minutes: 48,
      shared_stop_count: 1,
    }));
    const { drifts } = findServiceTimeDrifts(rows);
    expect(drifts).toHaveLength(1);
    expect(drifts[0]).toMatchObject({
      key: 'quarterly_pest',
      n: 11,
      planMinutes: 30,
      gpsMedian: 48,
      diffMinutes: 18,
    });
    const alert = composeGpsDriftAlert(drifts, '2026-12');
    expect(alert.items).toBe(1);
    expect(alert.spec.area).toBe('Schedule');
    expect(alert.detail).toContain('Quarterly Pest: GPS 48m vs plan 30m (+18m, n=11)');
  });

  test('separates quarterly pest callbacks (15m) from regular quarterly pest (30m) regardless of row order', () => {
    const callbacks = Array.from({ length: 10 }, () => ({
      service_type: 'Quarterly Pest Control Service',
      is_callback: true,
      gps_on_site_minutes: 15,
      shared_stop_count: 1,
    }));
    const regulars = Array.from({ length: 10 }, () => ({
      service_type: 'Quarterly Pest Control Service',
      is_callback: false,
      gps_on_site_minutes: 25,
      shared_stop_count: 1,
    }));
    const a = findServiceTimeDrifts([...callbacks, ...regulars]);
    const b = findServiceTimeDrifts([...regulars, ...callbacks]);
    expect(a.drifts).toHaveLength(0);
    expect(b.drifts).toHaveLength(0);
    expect(a.summaries).toEqual(b.summaries);
    expect(a.summaries.map((s) => `${s.key}:${s.planMinutes}`).sort()).toEqual([
      'pest_reservice:15',
      'quarterly_pest:30',
    ]);
  });

  test('keeps Rodent Trapping Follow-Up out of pest_reservice, excludes multi-service groups, and uses recurring/misting targets', () => {
    const rows = [
      ...Array.from({ length: 10 }, () => ({
        service_type: 'Rodent Trapping Follow-Up',
        is_callback: true,
        gps_on_site_minutes: 20,
        shared_stop_count: 1,
      })),
      ...Array.from({ length: 10 }, () => ({
        service_type: 'Bi-Monthly Lawn Care Service',
        is_recurring: true,
        gps_on_site_minutes: 20,
        shared_stop_count: 1,
      })),
      ...Array.from({ length: 10 }, () => ({
        service_type: 'Pest Control Service',
        is_recurring: true,
        gps_on_site_minutes: 25,
        shared_stop_count: 1,
      })),
      ...Array.from({ length: 10 }, () => ({
        service_type: 'Mosquito Misting Service Plan',
        is_recurring: true,
        estimated_duration_minutes: 50,
        gps_on_site_minutes: 50,
        shared_stop_count: 1,
      })),
      {
        service_type: 'Quarterly Pest Control Service',
        gps_on_site_minutes: 90,
        shared_stop_count: 1,
        visit_group_size: 2,
      },
    ];
    const { drifts, summaries } = findServiceTimeDrifts(rows);
    expect(drifts).toHaveLength(0);
    expect(summaries.map((s) => [s.key, s.planMinutes, s.n])).toEqual([
      ['misting_plan', 50, 10],
      ['quarterly_pest', 30, 10],
      ['recurring_lawn', 25, 10],
      ['rodent_check', 20, 10],
    ]);
  });

  test('skips shared stops, deliberately long (>60m) visits, and un-tabled sized big jobs cleanly', () => {
    const rows = [
      ...Array.from({ length: 15 }, () => ({
        service_type: 'Quarterly Pest Control Service',
        gps_on_site_minutes: 10,
        shared_stop_count: 2,
      })),
      ...Array.from({ length: 12 }, () => ({
        service_type: 'Every 6 Weeks Lawn Care Service',
        estimated_duration_minutes: 90,
        gps_on_site_minutes: 90,
        shared_stop_count: 1,
      })),
      ...Array.from({ length: 15 }, () => ({
        service_type: 'Rodent Exclusion Service',
        gps_on_site_minutes: 180,
        shared_stop_count: 1,
      })),
    ];
    const { drifts, summaries } = findServiceTimeDrifts(rows);
    expect(summaries).toHaveLength(0);
    expect(drifts).toHaveLength(0);
  });

  test('runMonthlyServiceTimeGpsCheck raises on drift and closes cleanly when clear', async () => {
    const writeAlert = jest.fn(async (composed) => (composed.items ? 'raised' : 'clear'));
    const stampSendMarker = jest.fn(async () => {});

    const raised = await runMonthlyServiceTimeGpsCheck({
      now: new Date('2026-12-01T12:27:00Z'),
      sentThisMonth: async () => false,
      loadVisits: async () => Array.from({ length: 12 }, () => ({
        service_type: 'Monthly Pest Control Service',
        gps_on_site_minutes: 40,
        shared_stop_count: 1,
      })),
      writeAlert,
      stampSendMarker,
    });
    expect(raised).toMatchObject({ sent: true, outcome: 'raised', driftCount: 1 });
    expect(stampSendMarker).toHaveBeenCalledTimes(1);

    const clear = await runMonthlyServiceTimeGpsCheck({
      now: new Date('2027-01-01T12:27:00Z'),
      sentThisMonth: async () => false,
      loadVisits: async () => [],
      writeAlert,
      stampSendMarker,
    });
    expect(clear).toMatchObject({ sent: false, outcome: 'clear', driftCount: 0 });
  });

  test.each([
    ['visit read', { loadVisits: async () => { throw new Error('connection terminated'); }, writeAlert: async () => 'clear' }],
    ['alert write', { loadVisits: async () => [], writeAlert: async () => { throw new Error('connection terminated'); } }],
  ])('a failed %s fails the run and does not mark the month sent', async (_name, deps) => {
    const stampSendMarker = jest.fn(async () => {});
    await expect(runMonthlyServiceTimeGpsCheck({
      now: new Date('2026-12-01T12:27:00Z'), sentThisMonth: async () => false, stampSendMarker, ...deps,
    })).rejects.toThrow('connection terminated');
    expect(stampSendMarker).not.toHaveBeenCalled();
  });

  test('the later ticks of the month (2nd to 7th) do nothing once a run has finished, and run when none has', async () => {
    const conn = (at) => () => ({ where: () => ({ first: async () => ({ last_sent_at: at }) }) });
    const now = new Date('2026-12-02T12:27:00Z');
    expect(await sentThisMonth(now, conn('2026-12-01T12:27:05Z'))).toBe(true);
    expect(await sentThisMonth(now, conn('2026-11-01T11:27:05Z'))).toBe(false);
    const loadVisits = jest.fn();
    await expect(runMonthlyServiceTimeGpsCheck({ now, sentThisMonth: async () => true, loadVisits })).resolves.toEqual({ skipped: 'recent_send' });
    expect(loadVisits).not.toHaveBeenCalled();
  });

  test('canCloseDriftAlert preserves full key:planMinutes identity so misting_plan:30 never clears misting_plan:50', () => {
    const prevQuarterly = [{ dedupeKey: 'service-time-gps-monthly', itemKeys: ['quarterly_pest:35'] }];
    expect(canCloseDriftAlert(prevQuarterly, composeGpsDriftAlert([], '2026-12', { summaries: [], rowsCount: 0 }))).toBe(false);
    expect(canCloseDriftAlert(prevQuarterly, composeGpsDriftAlert([], '2026-12', {
      summaries: [{ key: 'quarterly_pest', planMinutes: 35, n: 5 }],
      rowsCount: 5,
    }))).toBe(false);
    expect(canCloseDriftAlert(prevQuarterly, composeGpsDriftAlert([], '2026-12', {
      summaries: [{ key: 'quarterly_pest', planMinutes: 35, n: 10 }],
      rowsCount: 10,
    }))).toBe(true);

    const prevMisting50 = [{ dedupeKey: 'service-time-gps-monthly', itemKeys: ['misting_plan:50'] }];
    expect(canCloseDriftAlert(prevMisting50, composeGpsDriftAlert([], '2026-12', {
      summaries: [
        { key: 'misting_plan', planMinutes: 30, n: 12 },
        { key: 'misting_plan', planMinutes: 50, n: 4 },
      ],
      rowsCount: 16,
    }))).toBe(false);
    expect(canCloseDriftAlert(prevMisting50, composeGpsDriftAlert([], '2026-12', {
      summaries: [
        { key: 'misting_plan', planMinutes: 30, n: 12 },
        { key: 'misting_plan', planMinutes: 50, n: 10 },
      ],
      rowsCount: 22,
    }))).toBe(true);
  });
});
